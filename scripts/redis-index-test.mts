/**
 * 过期索引验证：起一个最小 Redis 服务（RESP2），走真实的客户端与业务路径。
 *
 * 为什么必须起假服务而不是 mock 客户端：
 * 这里最容易写错的是两处——RESP 增量解析（半包、粘包、错误回复）和
 * 「索引挂了要退回全表」的降级分支。mock 掉客户端，这两处就永远测不到，
 * 而那正是线上会出问题的地方。
 *
 * 覆盖：
 *   A. RESP 编解码（单条 / 粘包 / 半包 / 错误回复 / null / AUTH / SELECT）
 *   B. 索引语义（ZADD score 用毫秒、ZRANGEBYSCORE 只取到期、ZREM 幂等）
 *   C. 业务闭环（登记 → 到期 → 清理 → 摘除；实体删除失败不得摘除）
 *   D. 降级（Redis 不可用 → 自动退回全表扫，业务结果不变）
 *
 * 运行：tsx scripts/redis-index-test.ts
 */
import net from 'node:net';

/* ─────────────── 假 Redis ─────────────── */

type ZSet = Map<string, number>; // member -> score

class FakeRedis {
  private readonly server: net.Server;
  /** 追踪所有连接：close() 必须主动销毁，否则 server.close() 会一直等它们断开 */
  private readonly sockets = new Set<net.Socket>();
  readonly zsets = new Map<string, ZSet>();
  readonly strings = new Map<string, string>();
  readonly commands: string[][] = [];
  password: string | null = null;
  /** 强制指定 AUTH 后的库号，用于验证 SELECT */
  requireAuth = false;

  constructor(private readonly port: number) {
    this.server = net.createServer((socket) => this.handle(socket));
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(this.port, '127.0.0.1', resolve));
  }

  close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private handle(socket: net.Socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const parsed = FakeRedis.readCommand(buf);
        if (!parsed) break;
        buf = buf.slice(parsed.consumed);
        this.commands.push(parsed.args);
        socket.write(this.reply(parsed.args));
      }
    });
    socket.on('error', () => socket.destroy());
  }

  /** 解析一条 RESP 多批量串；不完整返回 null */
  static readCommand(buf: string): { args: string[]; consumed: number } | null {
    if (!buf.startsWith('*')) return null;
    const firstCrlf = buf.indexOf('\r\n');
    if (firstCrlf === -1) return null;
    const count = Number(buf.slice(1, firstCrlf));
    let pos = firstCrlf + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const crlf = buf.indexOf('\r\n', pos);
      if (crlf === -1) return null;
      const len = Number(buf.slice(pos + 1, crlf));
      const start = crlf + 2;
      if (buf.length < start + len + 2) return null;
      args.push(buf.slice(start, start + len));
      pos = start + len + 2;
    }
    return { args, consumed: pos };
  }

  private reply(args: string[]): string {
    const cmd = (args[0] ?? '').toUpperCase();

    if (cmd === 'AUTH') {
      const pass = args.length >= 3 ? args[2] : args[1];
      if (this.requireAuth && pass !== this.password) {
        return '-WRONGPASS invalid password\r\n';
      }
      return '+OK\r\n';
    }
    if (cmd === 'SELECT') return '+OK\r\n';
    if (cmd === 'PING') return '+PONG\r\n';

    if (cmd === 'ZADD') {
      const [, key, score, member] = args;
      if (!key || score === undefined || member === undefined) return '-ERR syntax\r\n';
      const set = this.zsets.get(key) ?? new Map<string, number>();
      const isNew = !set.has(member);
      set.set(member, Number(score));
      this.zsets.set(key, set);
      return `:${isNew ? 1 : 0}\r\n`;
    }

    if (cmd === 'ZRANGEBYSCORE') {
      const [, key, minRaw, maxRaw, ...rest] = args;
      const set = this.zsets.get(key) ?? new Map<string, number>();
      const min = minRaw === '-inf' ? -Infinity : Number(minRaw);
      const max = maxRaw === '+inf' ? Infinity : Number(maxRaw);
      let rows = [...set.entries()]
        .filter(([, score]) => score >= min! && score <= max!)
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));

      // 处理 LIMIT offset count
      const li = rest.findIndex((v) => v.toUpperCase() === 'LIMIT');
      if (li >= 0) {
        const offset = Number(rest[li + 1] ?? 0);
        const count = Number(rest[li + 2] ?? rows.length);
        rows = rows.slice(offset, offset + count);
      }

      const plain = rows.map(([m]) => `$${Buffer.byteLength(m)}\r\n${m}\r\n`).join('');
      return `*${rows.length}\r\n${plain}`;
    }

    if (cmd === 'ZREM') {
      const [, key, ...members] = args;
      const set = this.zsets.get(key);
      if (!set) return ':0\r\n';
      let removed = 0;
      for (const m of members) if (set.delete(m)) removed += 1;
      return `:${removed}\r\n`;
    }

    if (cmd === 'ZCARD') {
      const set = this.zsets.get(args[1] ?? '');
      return `:${set?.size ?? 0}\r\n`;
    }

    return `-ERR unknown command '${cmd}'\r\n`;
  }
}

/* ─────────────── 断言 ─────────────── */

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

const PORT = 9913;
const URL = `redis://127.0.0.1:${PORT}`;

async function main() {
  const { RespParser, RedisClient, encodeCommand, RedisErrorReply } = await import(
    '../apps/api/src/lib/redis.ts'
  );
  const { RedisExpiryIndex, NullExpiryIndex, EXPIRY_INDEX_KEY } = await import(
    '../apps/api/src/services/expiry-index.ts'
  );

  /* ── A. RESP 编解码 ── */
  console.log('\n▸ RESP2 编码');
  {
    const buf = encodeCommand(['SET', 'k', 'v']).toString();
    check(
      '多批量串格式正确',
      buf === '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n',
      JSON.stringify(buf),
    );
    const cn = encodeCommand(['ZADD', '索引', 1, '值']).toString();
    check(
      '非 ASCII 按字节长度而非字符长度',
      cn.startsWith('*4\r\n$4\r\nZADD\r\n$6\r\n'),
      JSON.stringify(cn.slice(0, 30)),
    );
  }

  console.log('\n▸ RESP2 解析（含半包 / 粘包 / 错误回复）');
  {
    const p = new RespParser();
    check('半包不返回结果', p.push(Buffer.from('$5\r\nhel')).length === 0);
    const r1 = p.push(Buffer.from('lo\r\n'));
    check('补齐后拼出完整值', r1.length === 1 && r1[0] === 'hello', JSON.stringify(r1));

    const p2 = new RespParser();
    // 粘包：一条简单串 + 一条整数 + 一条数组
    const sticky = Buffer.from('+OK\r\n:42\r\n*2\r\n$1\r\na\r\n$1\r\nb\r\n');
    const r2 = p2.push(sticky);
    check('粘包一次解析出 3 条', r2.length === 3, String(r2.length));
    check('简单串', r2[0] === 'OK');
    check('整数', r2[1] === 42);
    check('数组', Array.isArray(r2[2]) && (r2[2] as string[]).join() === 'a,b', JSON.stringify(r2[2]));

    // 数组内的半包：应整条等齐，不能吐半个数组
    const p3 = new RespParser();
    check('数组半包不吐结果', p3.push(Buffer.from('*2\r\n$1\r\na\r\n')).length === 0);
    const r3 = p3.push(Buffer.from('$1\r\nb\r\n'));
    check('数组补齐后完整', r3.length === 1 && (r3[0] as string[]).length === 2, JSON.stringify(r3));

    // 错误回复必须是「值」而不是抛出，否则游标不前进会死循环
    const p4 = new RespParser();
    let threw = false;
    let r4: unknown[] = [];
    try {
      r4 = p4.push(Buffer.from('-ERR bad\r\n+OK\r\n'));
    } catch {
      threw = true;
    }
    check('错误回复不抛异常（避免死循环）', !threw);
    check('错误回复占一个回复位', r4.length === 2, String(r4.length));
    check('错误回复被识别为错误类型', r4[0] instanceof RedisErrorReply);
    check('错误之后的回复仍能解析', r4[1] === 'OK');

    // null 批量串（ZRANGEBYSCORE 空结果可能给 *0，GET 不存在给 $-1）
    const p5 = new RespParser();
    const r5 = p5.push(Buffer.from('$-1\r\n'));
    check('null 批量串解析为 null', r5.length === 1 && r5[0] === null);
    const p6 = new RespParser();
    const r6 = p6.push(Buffer.from('*0\r\n'));
    check('空数组解析为空数组', Array.isArray(r6[0]) && (r6[0] as unknown[]).length === 0);

    // 大值跨多次 push（模拟 TCP 分片）
    const big = 'x'.repeat(70_000);
    const p7 = new RespParser();
    const frame = Buffer.from(`$${big.length}\r\n${big}\r\n`);
    let out: unknown[] = [];
    for (let i = 0; i < frame.length; i += 16_384) {
      out = out.concat(p7.push(frame.subarray(i, Math.min(i + 16_384, frame.length))));
    }
    check('7 万字节跨 5 次 push 完整还原', out.length === 1 && out[0] === big);
  }

  /* ── 起假服务 ── */
  const fake = new FakeRedis(PORT);
  await fake.listen();
  console.log(`\n▸ 假 Redis 已启动 :${PORT}`);

  /* ── A2. 真实连接与 AUTH ── */
  console.log('\n▸ 连接与鉴权');
  {
    fake.requireAuth = true;
    fake.password = 'sekret';
    const wrong = new RedisClient({ url: `redis://:wrong@127.0.0.1:${PORT}` });
    let msg = '';
    try {
      await wrong.connect();
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    check('密码错误时连接失败', msg.includes('AUTH') || msg.includes('WRONGPASS') || msg.includes('invalid'), msg);
    wrong.close();

    const right = new RedisClient({ url: `redis://:sekret@127.0.0.1:${PORT}/3` });
    await right.connect();
    check('密码正确 + SELECT 库成功', await right.ping());
    const authCmds = fake.commands.filter((c) => c[0]?.toUpperCase() === 'AUTH');
    check('发出了 AUTH 命令', authCmds.length >= 2, String(authCmds.length));
    const selCmds = fake.commands.filter((c) => c[0]?.toUpperCase() === 'SELECT');
    check('库号非 0 时发出 SELECT', selCmds.some((c) => c[1] === '3'), JSON.stringify(selCmds));
    right.close();
    fake.requireAuth = false;
  }

  console.log('\n▸ 连接失败要快速失败而不是挂住');
  {
    const dead = new RedisClient({
      url: 'redis://127.0.0.1:9', // 未监听端口
      connectTimeoutMs: 800,
    });
    const t0 = Date.now();
    let failed = false;
    try {
      await dead.connect();
    } catch {
      failed = true;
    }
    const ms = Date.now() - t0;
    check('连不上时抛错', failed);
    check(`在超时内放弃（${ms}ms）`, ms < 2_500, `${ms}ms`);
    check('ping 返回 false 而不抛', (await dead.ping()) === false);
    dead.close();
  }

  /* ── B. 索引语义 ── */
  console.log('\n▸ 索引读写语义');
  const client = new RedisClient({ url: URL });
  const index = new RedisExpiryIndex(client);
  {
    const now = Date.now();
    await index.schedule('tr-past', new Date(now - 60_000).toISOString());
    await index.schedule('tr-now', new Date(now).toISOString());
    await index.schedule('tr-future', new Date(now + 3600_000).toISOString());

    const due = await index.due(now, 100);
    check('只捞出已到期的两条', due.length === 2, JSON.stringify(due));
    check('含已过期的那条', due.includes('tr-past'), JSON.stringify(due));
    check('不含未到期的那条', !due.includes('tr-future'), JSON.stringify(due));

    const zset = fake.zsets.get(EXPIRY_INDEX_KEY);
    check('score 存的是毫秒时间戳', (zset?.get('tr-future') ?? 0) > now, String(zset?.get('tr-future')));

    const limited = await index.due(now, 1);
    check('limit 生效', limited.length === 1, JSON.stringify(limited));

    await index.forget(['tr-past']);
    const afterForget = await index.due(now, 100);
    check('摘除后不再返回', !afterForget.includes('tr-past'), JSON.stringify(afterForget));

    // 幂等：重复摘除不报错
    let forgotTwice = false;
    try {
      await index.forget(['tr-past', 'never-existed']);
      forgotTwice = true;
    } catch {
      forgotTwice = false;
    }
    check('重复摘除 / 摘除不存在的成员不报错', forgotTwice);

    // 重复登记同一 id 不得产生两条
    await index.schedule('tr-now', new Date(now + 1000).toISOString());
    const sizeNow = await index.size();
    const members = await index.due(now + 5000, 100);
    check('重复登记不产生重复成员', members.filter((m) => m === 'tr-now').length === 1, JSON.stringify(members));

    // 非法时间字符串必须被忽略而不是写入 NaN score
    const before = await index.size();
    await index.schedule('tr-bad', 'not-a-date');
    check('非法时间不写入索引', (await index.size()) === before);
  }

  /* ── C. 业务闭环 ── */
  console.log('\n▸ 业务闭环：登记 → 到期 → 清理 → 摘除');
  {
    const { createMemoryRepos } = await import('../apps/api/src/repositories/memory.ts');
    const { TransferService } = await import('../apps/api/src/services/transfer.service.ts');

    const repos = createMemoryRepos();
    const service = new TransferService(repos, index);

    const user = await repos.users.create({
      email: 'idx@example.com',
      displayName: '索引',
      passwordHash: 'x',
    });

    // 建一条中转记录（会带 expiresAt 并自动进索引）
    const relay = await service.create(
      { files: [{ name: 'a.bin', size: 100, mime: 'x' }], preferDirect: false, lanOnly: false } as never,
      { userId: user.id, senderLabel: '本机', probe: null },
    );
    check('中转记录已创建', relay.expiresAt !== null);
    check('创建即登记进索引', await index.size() >= 1, String(await index.size()));

    // 建一条直传记录（不应有过期时间，也不进索引）
    const sizeBefore = await index.size();
    const lan = await service.create(
      { files: [{ name: 'b.bin', size: 50, mime: 'x' }], preferDirect: true, lanOnly: false } as never,
      { userId: user.id, senderLabel: '本机', probe: { mode: 'lan', rttMs: 1, reason: 'x', basis: 'stun', publicIp: null } as never },
    );
    check('直传记录没有过期时间', lan.expiresAt === null);
    check('直传记录不进索引', (await index.size()) === sizeBefore);

    // 手工把它改成已过期，模拟 6 小时后
    const past = new Date(Date.now() - 1000).toISOString();
    await repos.transfers.update(relay.id, { expiresAt: past });
    await index.schedule(relay.id, past);

    const purged: string[] = [];
    const cleaned = await service.sweepExpired(async (row) => {
      purged.push(row.id);
    });
    check('清理到这条记录', cleaned.some((r) => r.id === relay.id), String(cleaned.length));
    check('实体已删', purged.includes(relay.id));
    check('状态置为 expired', cleaned[0]?.status === 'expired');
    check('清理后从索引摘除', !(await index.due(Date.now(), 100)).includes(relay.id));

    // 幂等：再扫一次不应重复处理
    const again = await service.sweepExpired(async () => undefined);
    check('重复清理不重复处理', !again.some((r) => r.id === relay.id));
  }

  console.log('\n▸ 实体删除失败不得摘除索引（否则永远清不掉）');
  {
    const { createMemoryRepos } = await import('../apps/api/src/repositories/memory.ts');
    const { TransferService } = await import('../apps/api/src/services/transfer.service.ts');
    const repos = createMemoryRepos();
    const service = new TransferService(repos, index);
    const user = await repos.users.create({
      email: 'fail@example.com',
      displayName: 'F',
      passwordHash: 'x',
    });

    const t = await service.create(
      { files: [{ name: 'f.bin', size: 10, mime: 'x' }], preferDirect: false, lanOnly: false } as never,
      { userId: user.id, senderLabel: '本机', probe: null },
    );
    const past = new Date(Date.now() - 1000).toISOString();
    await repos.transfers.update(t.id, { expiresAt: past });
    await index.schedule(t.id, past);

    const cleaned = await service.sweepExpired(async () => {
      throw new Error('对象存储 500');
    });
    check('删除失败时不标记 expired', !cleaned.some((r) => r.id === t.id));
    const row = await repos.transfers.findById(t.id);
    check('记录状态未被改写', row?.status !== 'expired', row?.status);
    check('索引仍保留该条（下轮重试）', (await index.due(Date.now(), 100)).includes(t.id));

    // 下一轮存储恢复，应当清掉
    const cleaned2 = await service.sweepExpired(async () => undefined);
    check('存储恢复后能清掉', cleaned2.some((r) => r.id === t.id));
  }

  console.log('\n▸ 索引漏条目时全表兜底仍能清理');
  {
    const { createMemoryRepos } = await import('../apps/api/src/repositories/memory.ts');
    const { TransferService } = await import('../apps/api/src/services/transfer.service.ts');
    const repos = createMemoryRepos();
    const service = new TransferService(repos, index);
    const user = await repos.users.create({
      email: 'gap@example.com',
      displayName: 'G',
      passwordHash: 'x',
    });

    const t = await service.create(
      { files: [{ name: 'g.bin', size: 10, mime: 'x' }], preferDirect: false, lanOnly: false } as never,
      { userId: user.id, senderLabel: '本机', probe: null },
    );
    // 故意只改数据库、不登记索引，模拟「Redis 当时挂了」
    const past = new Date(Date.now() - 1000).toISOString();
    await repos.transfers.update(t.id, { expiresAt: past });
    await index.forget([t.id]);
    check('索引里确实没有这条', !(await index.due(Date.now(), 200)).includes(t.id));

    const cleaned = await service.sweepExpired(async () => undefined, { useIndex: false });
    check('全表兜底扫到了漏网记录', cleaned.some((r) => r.id === t.id));
  }

  /* ── D. 降级 ── */
  console.log('\n▸ Redis 不可用时降级为全表扫（业务结果不变）');
  {
    await fake.close();

    const { createMemoryRepos } = await import('../apps/api/src/repositories/memory.ts');
    const { TransferService } = await import('../apps/api/src/services/transfer.service.ts');
    const repos = createMemoryRepos();
    // 复用同一条已断开的索引实例
    const service = new TransferService(repos, index);
    const user = await repos.users.create({
      email: 'down@example.com',
      displayName: 'D',
      passwordHash: 'x',
    });

    const t = await service.create(
      { files: [{ name: 'd.bin', size: 10, mime: 'x' }], preferDirect: false, lanOnly: false } as never,
      { userId: user.id, senderLabel: '本机', probe: null },
    );
    const past = new Date(Date.now() - 1000).toISOString();
    await repos.transfers.update(t.id, { expiresAt: past });

    // 索引拿不到东西（连不上），必须自动退回全表
    const cleaned = await service.sweepExpired(async () => undefined);
    check('Redis 挂了仍然能清理', cleaned.some((r) => r.id === t.id), String(cleaned.length));
    check('索引自报不可用', (await index.available()) === false);
  }

  console.log('\n▸ 空实现（未配置 REDIS_URL）');
  {
    const nullIndex = new NullExpiryIndex();
    await nullIndex.schedule('x', new Date().toISOString());
    check('schedule 是空操作', (await nullIndex.due(Date.now(), 10)).length === 0);
    check('available 返回 false', (await nullIndex.available()) === false);
    check('size 为 0', (await nullIndex.size()) === 0);
    await nullIndex.forget(['x']);
    nullIndex.close();
  }

  client.close();

  console.log('\n' + '─'.repeat(50));
  console.log(`过期索引：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
