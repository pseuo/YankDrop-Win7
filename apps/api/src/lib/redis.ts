/**
 * 极简 Redis 客户端（RESP2）。
 *
 * 为什么不自建连接池、不引 ioredis：
 * 本项目对 Redis 的用法只有一个 ZSET（过期索引）加一条 PING。
 * 为了这点需求引入一个带自动重连、集群、哨兵、Lua 脚本能力的客户端，
 * 换来的是更长的依赖树和更不可控的重连风暴——而我们的失败策略恰恰是
 * 「Redis 不可用就退回全表巡检」，不需要激进重连。
 *
 * 因此这里只实现：
 * - RESP2 增量解析（+简单串 / -错误 / :整数 / $批量串 / *数组，含 null）
 * - 请求-响应严格配对（FIFO，支持一次写入多条再按序读回）
 * - 每条命令独立超时，超时即销毁连接（半开连接比报错更麻烦）
 *
 * 不支持：RESP3、SUBSCRIBE、事务、集群重定向。用到再写。
 */
import net from 'node:net';

/**
 * Redis 返回的 -ERR 类回复。
 *
 * 关键：它必须是一个**值**而不是异常。
 * 错误回复同样占用了流里的一个位置，如果解析器在这里抛异常，
 * 游标就不会前进，缓冲区里永远卡着同一条错误——下一次读会死循环。
 * 所以统一作为值返回，由上层按「这个请求失败了」处理，连接继续可用。
 */
export class RedisErrorReply {
  constructor(readonly message: string) {}
  toString(): string {
    return `Redis 错误：${this.message}`;
  }
}

export type RedisReply = string | number | null | RedisReply[] | RedisErrorReply;

export interface RedisOptions {
  /** redis://[:password@]host:port[/db] */
  url: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

interface ParsedUrl {
  host: string;
  port: number;
  password: string | null;
  username: string | null;
  db: number | null;
}

export function parseRedisUrl(raw: string): ParsedUrl {
  const url = new URL(raw);
  if (url.protocol === 'rediss:') {
    // 不做 TLS 静默降级：宁可在启动时明确失败，也不要把明文密码发到公网
    throw new Error('暂不支持 rediss://（TLS），请走内网 redis:// 或使用隧道');
  }
  if (url.protocol !== 'redis:') {
    throw new Error(`不支持的 Redis 协议：${url.protocol}`);
  }
  const dbRaw = url.pathname.replace(/^\//, '');
  const db = dbRaw === '' ? null : Number(dbRaw);
  if (db !== null && (!Number.isInteger(db) || db < 0)) {
    throw new Error(`Redis 库序号非法：${dbRaw}`);
  }
  return {
    host: url.hostname || '127.0.0.1',
    port: url.port ? Number(url.port) : 6379,
    password: url.password ? decodeURIComponent(url.password) : null,
    username: url.username ? decodeURIComponent(url.username) : null,
    db,
  };
}

/* ─────────────── RESP2 增量解析 ─────────────── */

/**
 * 一个解析器实例对应一条连接。
 * 每次收到数据就 push 进去，返回本次解析出的完整回复（可能 0 条或多条）。
 * 数据不足一条完整回复时保留在内部缓冲，等下次 push。
 */
export class RespParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RedisReply[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    const replies: RedisReply[] = [];
    let pos = 0;
    for (;;) {
      const res = this.readValue(pos);
      if (!res.complete) break;
      replies.push(res.value);
      pos = res.pos;
    }

    // 消费掉已解析字节，避免 buffer 无限增长
    this.buffer = pos > 0 ? this.buffer.subarray(pos) : this.buffer;
    return replies;
  }

  /** 从 pos 开始解析一个值；不完整时返回 complete=false 且 pos 为原值 */
  private readValue(pos: number): { value: RedisReply; complete: boolean; pos: number } {
    if (pos >= this.buffer.length) return { value: null, complete: false, pos };
    const type = String.fromCharCode(this.buffer[pos]!);
    const lineEnd = this.buffer.indexOf('\r\n', pos);
    if (lineEnd === -1) return { value: null, complete: false, pos };

    const line = this.buffer.toString('utf8', pos + 1, lineEnd);
    const next = lineEnd + 2;

    switch (type) {
      case '+':
        return { value: line, complete: true, pos: next };
      case '-':
        // 作为值返回而不是抛异常：见 RedisErrorReply 的注释
        return { value: new RedisErrorReply(line), complete: true, pos: next };
      case ':':
        return { value: Number(line), complete: true, pos: next };
      case '$': {
        const len = Number(line);
        if (len === -1) return { value: null, complete: true, pos: next };
        if (!Number.isInteger(len) || len < 0) {
          throw new Error(`批量串长度非法：${line}`);
        }
        if (this.buffer.length < next + len + 2) return { value: null, complete: false, pos };
        return {
          value: this.buffer.toString('utf8', next, next + len),
          complete: true,
          pos: next + len + 2,
        };
      }
      case '*': {
        const count = Number(line);
        if (count === -1) return { value: null, complete: true, pos: next };
        if (!Number.isInteger(count) || count < 0) {
          throw new Error(`数组长度非法：${line}`);
        }
        const items: RedisReply[] = [];
        let cursor = next;
        for (let i = 0; i < count; i += 1) {
          const item = this.readValue(cursor);
          // 任一元素不完整则整条不完整（游标不前进，等更多数据）
          if (!item.complete) return { value: null, complete: false, pos };
          items.push(item.value);
          cursor = item.pos;
        }
        return { value: items, complete: true, pos: cursor };
      }
      default:
        throw new Error(`未知回复类型：${type}`);
    }
  }
}

/* ─────────────── 连接 ─────────────── */

interface Waiter {
  resolve: (v: RedisReply) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class RedisClient {
  private socket: net.Socket | null = null;
  private parser = new RespParser();
  private connecting: Promise<void> | null = null;
  /** FIFO：请求与回复严格按序配对 */
  private readonly waiters: Waiter[] = [];
  private lastError: string | null = null;
  private closed = false;

  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;

  constructor(private readonly opts: RedisOptions) {
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3_000;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 2_000;
  }

  /** 上次失败的原始信息，供日志与健康检查展示 */
  get lastFailure(): string | null {
    return this.lastError;
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && !this.closed;
  }

  async connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.isConnected) return;

    this.closed = false;
    this.connecting = (async () => {
      const target = parseRedisUrl(this.opts.url);
      const socket = await this.openSocket(target);
      this.socket = socket;
      this.parser = new RespParser();
      this.attach(socket);

      // AUTH → SELECT：顺序固定，后者依赖前者成功
      if (target.password) {
        await this.send(
          target.username
            ? ['AUTH', target.username, target.password]
            : ['AUTH', target.password],
        );
      }
      if (target.db !== null && target.db !== 0) {
        await this.send(['SELECT', String(target.db)]);
      }
      this.lastError = null;
    })()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.destroy();
        throw new Error(`Redis 连接失败：${msg}`);
      })
      .finally(() => {
        this.connecting = null;
      });

    return this.connecting;
  }

  private openSocket(target: ParsedUrl): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ host: target.host, port: target.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`连接超时（${this.connectTimeoutMs}ms）`));
      }, this.connectTimeoutMs);
      timer.unref?.();

      socket.once('error', (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        socket.setNoDelay(true);
        resolve(socket);
      });
    });
  }

  private attach(socket: net.Socket) {
    socket.on('error', (err) => {
      this.lastError = err.message;
      this.rejectAll(new Error(`Redis 连接异常：${err.message}`));
      this.destroy();
    });
    socket.on('close', () => {
      this.rejectAll(new Error('Redis 连接已关闭'));
      if (this.socket === socket) this.socket = null;
    });
    // socket 'data' 的回调签名是 string | Buffer（取决于是否 setEncoding）。
    // 我们没设编码，实际只会拿到 Buffer；这里显式收窄并作类型守卫，
    // 避免把 string 分支静默塞进解析器导致协议解析错乱。
    socket.on('data', (chunk: Buffer | string) => {
      if (typeof chunk === 'string') {
        this.onData(Buffer.from(chunk, 'utf8'));
        return;
      }
      this.onData(chunk);
    });
  }

  private onData(chunk: Buffer) {
    let replies: RedisReply[];
    try {
      replies = this.parser.push(chunk);
    } catch (err) {
      // 协议错误（长度字段非法、未知类型）：连接不可信，整体销毁
      this.lastError = err instanceof Error ? err.message : String(err);
      this.rejectAll(new Error(this.lastError));
      this.destroy();
      return;
    }

    for (const reply of replies) {
      const waiter = this.waiters.shift();
      if (!waiter) break; // 无对应请求的多余回复，丢弃
      clearTimeout(waiter.timer);
      // Redis 的错误回复只让这一个请求失败，连接仍然可用
      if (reply instanceof RedisErrorReply) waiter.reject(new Error(reply.toString()));
      else waiter.resolve(reply);
    }
  }

  private rejectAll(err: Error) {
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private destroy() {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) socket.destroy();
  }

  /** 发一条命令并等它的回复 */
  private send(args: Array<string | number>): Promise<RedisReply> {
    return new Promise<RedisReply>((resolve, reject) => {
      const socket = this.socket;
      if (this.closed || !socket || socket.destroyed) {
        reject(new Error('Redis 未连接'));
        return;
      }

      const timer = setTimeout(() => {
        this.lastError = `命令超时：${String(args[0])}（${this.commandTimeoutMs}ms）`;
        // 半开连接不可信：直接销毁，下次调用会重连
        this.rejectAll(new Error(this.lastError!));
        this.destroy();
      }, this.commandTimeoutMs);
      timer.unref?.();

      this.waiters.push({ resolve, reject, timer });
      socket.write(encodeCommand(args), (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.lastError = err.message;
        reject(err);
      });
    });
  }

  async command(args: Array<string | number>): Promise<RedisReply> {
    await this.connect();
    return this.send(args);
  }

  /**
   * 多条命令一次写入、按序读回。
   * 批量 ZADD / ZREM 用它省往返，也保证这批语义在同一条连接上完成。
   */
  async pipeline(commands: Array<Array<string | number>>): Promise<RedisReply[]> {
    if (commands.length === 0) return [];
    await this.connect();

    const socket = this.socket;
    if (this.closed || !socket || socket.destroyed) throw new Error('Redis 未连接');

    // 先全部入队（不 await），一次性写入，再统一等回复
    const promises = commands.map((args) => this.send(args));
    return Promise.all(promises);
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.command(['PING'])) === 'PONG';
    } catch {
      return false;
    }
  }

  /* ── 本项目用到的数据结构封装 ── */

  async zadd(key: string, score: number, member: string): Promise<number> {
    const reply = await this.command(['ZADD', key, String(score), member]);
    return typeof reply === 'number' ? reply : 0;
  }

  async zrangeByScore(
    key: string,
    min: number | string,
    max: number | string,
    limit?: number,
  ): Promise<string[]> {
    const args: Array<string | number> = ['ZRANGEBYSCORE', key, String(min), String(max)];
    if (limit !== undefined) args.push('LIMIT', 0, limit);
    const reply = await this.command(args);
    if (!Array.isArray(reply)) return [];
    return reply.filter((v): v is string => typeof v === 'string');
  }

  async zrem(key: string, members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const reply = await this.command(['ZREM', key, ...members]);
    return typeof reply === 'number' ? reply : 0;
  }

  async zcard(key: string): Promise<number> {
    const reply = await this.command(['ZCARD', key]);
    return typeof reply === 'number' ? reply : 0;
  }

  close() {
    this.closed = true;
    this.rejectAll(new Error('Redis 客户端已关闭'));
    this.destroy();
  }
}

/** RESP2 命令编码：统一走多批量串（RESP2 唯一通用形态） */
export function encodeCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}
