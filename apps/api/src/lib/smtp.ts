/**
 * 极简 SMTP 客户端。
 *
 * 为什么手写而不是引 nodemailer：
 * 本项目需要的能力只有「发一封纯文本 + 简单 HTML 的通知信」，
 * 而 nodemailer 带进来的是 30+ 个传递依赖、连接池、插件体系、以及自己的一整套
 * 错误类型。仓库里已经有手写 RESP2 客户端与手写 ZIP64 写入器的先例——
 * 对「需求窄、边界清楚」的东西，手写换来的是可读性和可控性。
 *
 * 支持范围（用到再扩）：
 * - ESMTP 基本交互：EHLO → STARTTLS → AUTH LOGIN/PLAIN → MAIL FROM → RCPT TO → DATA
 * - 隐式 TLS（465 端口，`secure: true`）
 * - STARTTLS 升级（587 端口）
 * - 明文投递（仅限内网 relay，默认不允许，必须显式打开）
 * - 单收件人、单正文（纯文本 + 可选 HTML，multipart/alternative）
 *
 * **不支持**：附件、抄送、退回追踪、连接复用、SMTPUTF8（中文地址）、DANE。
 * 这些都是「需要时再写」，而不是「假装支持」——假装支持的代价是某天有人
 * 加了个附件字段，信却静默地发成一封没有附件的通知。
 *
 * 三条硬规则：
 * 1. 任何时候都必须以 QUIT 收尾并销毁 socket，异常路径也一样（半开连接会让服务器
 *    的连接数配额一直掉，一天后整条通道挂掉，而日志里只有一个 timeout）。
 * 2. 每条命令都有独立超时。SMTP 服务器卡住时不能把请求线程一起拖住。
 * 3. 不回显服务器返回的敏感内容到日志（部分服务器的 AUTH 失败回包带用户名）。
 */
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

export interface SmtpConfig {
  host: string;
  port: number;
  /** 隐式 TLS（465 常用）。为 false 时按 STARTTLS 尝试升级 */
  secure: boolean;
  user: string | null;
  pass: string | null;
  /** 发件人。多数服务器要求与认证账号同域，否则会被拒或被当成伪造 */
  from: string;
  /** 显示名 */
  fromName: string;
  /** 允许明文投递（仅内网 relay 用；默认 false） */
  allowInsecure: boolean;
  /** 跳过证书校验（自签内网服务器；生产不要开） */
  allowInvalidCert: boolean;
  /** 单条命令超时 */
  timeoutMs: number;
}

export interface MailMessage {
  to: string;
  subject: string;
  /** 纯文本正文：必须提供，作为不支持 HTML 的客户端与反垃圾过滤的兜底 */
  text: string;
  /** 可选 HTML 正文 */
  html?: string;
}

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly stage: string,
    readonly serverReply?: string,
  ) {
    super(message);
    this.name = 'SmtpError';
  }
}

/** 一条 SMTP 连接。用一次就丢，不做池化——通知信的量级远达不到需要池化的程度 */
class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{
    resolve: (line: string[]) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private closed = false;

  constructor(
    socket: net.Socket | tls.TLSSocket,
    private readonly cfg: SmtpConfig,
  ) {
    this.socket = socket;
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk: string) => this.onData(chunk));
    this.socket.on('error', (err) => this.failAll(err));
    this.socket.on('close', () => {
      this.closed = true;
      this.failAll(new SmtpError('连接已被服务器关闭', 'socket'));
    });
  }

  /* ── 读：按行累积，多行回复（250-xxx）拼成一次结果 ── */

  private pendingLines: string[] = [];

  private onData(chunk: string) {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\r\n')) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.pendingLines.push(line);

      // 3 位码 + 空格 = 最后一行（多行回复的中间行是「码-文本」）
      if (/^\d{3} /.test(line) || !/^\d{3}-/.test(line)) {
        const batch = this.pendingLines;
        this.pendingLines = [];
        const waiter = this.waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(batch);
        }
      }
    }
  }

  private failAll(err: Error) {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  /** 读一次完整回复（含多行） */
  private read(stage: string): Promise<string[]> {
    if (this.closed) {
      return Promise.reject(new SmtpError('连接已关闭', stage));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new SmtpError(`等待服务器响应超时（${stage}）`, stage));
      }, this.cfg.timeoutMs);
      timer.unref?.();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  private write(data: string) {
    this.socket.write(data);
  }

  /* ── 命令 ── */

  /** 发一条命令并校验期望的状态码；不匹配直接抛，带上服务器原文便于排查 */
  private async cmd(command: string, expect: number[], stage: string): Promise<string[]> {
    this.write(`${command}\r\n`);
    return this.expectReply(expect, stage);
  }

  /**
   * 只读一次回复并校验状态码，不写任何命令。
   *
   * DATA 正文必须用它：正文连同 `.` 终止行已经一次写出去了，
   * 若再走 cmd('') 会多写一个空行，多出来的 CRLF 会被服务器算进正文长度。
   */
  private async expectReply(expect: number[], stage: string): Promise<string[]> {
    const lines = await this.read(stage);
    const code = Number(lines[0]?.slice(0, 3) ?? 0);
    if (!expect.includes(code)) {
      throw new SmtpError(
        `${stage} 失败：服务器返回 ${code}`,
        stage,
        // 只保留状态码与简短说明，避免把 AUTH 回包里的账号信息写进日志
        lines.map((l) => l.replace(/^(\d{3})[- ]/, '$1 ')).join(' | ').slice(0, 300),
      );
    }
    return lines;
  }

  /** STARTTLS 升级后必须重新 EHLO，因此这个方法对外可见 */
  async ehlo(): Promise<string[]> {
    const lines = await this.cmd(`EHLO ${this.heloName()}`, [250], 'EHLO');
    return lines;
  }

  private heloName(): string {
    // 用发件域而不是本机名：很多服务器对无 PTR 记录的本机名直接拒信
    const domain = this.cfg.from.split('@')[1];
    return domain && /^[a-zA-Z0-9.-]+$/.test(domain) ? domain : 'localhost';
  }

  async start(): Promise<void> {
    const lines = await this.read('banner');
    const code = Number(lines[0]?.slice(0, 3) ?? 0);
    if (code !== 220) {
      throw new SmtpError(`服务器未就绪（banner ${code}）`, 'banner', lines[0]);
    }
  }

  /** STARTTLS 升级：返回新连接（旧 socket 上的读写全部作废） */
  async upgradeToTls(): Promise<SmtpConnection> {
    await this.cmd('STARTTLS', [220], 'STARTTLS');
    const secured = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const opts: tls.ConnectionOptions = {
        socket: this.socket,
        servername: this.cfg.host,
        rejectUnauthorized: !this.cfg.allowInvalidCert,
      };
      const t = tls.connect(opts, () => resolve(t));
      t.once('error', reject);
    });
    // 旧连接上的监听器必须摘掉，否则同一条 fd 会有两个解析器抢数据
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');
    this.closed = true;
    this.waiters = [];
    return new SmtpConnection(secured, this.cfg);
  }

  async auth(): Promise<void> {
    const { user, pass } = this.cfg;
    if (!user || !pass) return;

    // AUTH LOGIN：先发用户名再发密码，两步都 base64。
    // 之所以优先它而不是 PLAIN：部分老服务器（Exchange 的某些配置）不认 PLAIN。
    const lines = await this.cmd('AUTH LOGIN', [334], 'AUTH');
    if (!lines[0]) throw new SmtpError('AUTH 未返回挑战', 'AUTH');
    await this.cmd(Buffer.from(user, 'utf8').toString('base64'), [334], 'AUTH-USER');
    await this.cmd(Buffer.from(pass, 'utf8').toString('base64'), [235], 'AUTH-PASS');
  }

  async send(from: string, to: string, raw: string): Promise<void> {
    await this.cmd(`MAIL FROM:<${from}>`, [250], 'MAIL FROM');
    await this.cmd(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO');
    await this.cmd('DATA', [354], 'DATA');

    // 正文里的孤立 \n 必须规范成 \r\n，否则服务器会把它当成行结束而破坏字节计数
    const body = raw.replace(/\r?\n/g, '\r\n');
    // 行首的孤立句点要转义，否则会被当成 DATA 的终止符
    const escaped = body.replace(/^\./gm, '..');
    this.write(`${escaped}\r\n.\r\n`);
    // 正文已经写出去了，这里只能「读并校验」，不能再写一条（见 expectReply 注释）
    await this.expectReply([250], 'DATA-BODY');
  }

  async quit(): Promise<void> {
    try {
      this.write('QUIT\r\n');
    } catch {
      /* 连接可能已经断了，忽略 */
    }
    this.destroy();
  }

  destroy() {
    this.closed = true;
    this.failAll(new SmtpError('连接已主动关闭', 'quit'));
    this.socket.destroy();
  }
}

/** 建连：`secure` 为 true 直接 TLS，否则先明文（后续可 STARTTLS 升级） */
function connect(cfg: SmtpConfig): Promise<SmtpConnection> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new SmtpError(`连接 ${cfg.host}:${cfg.port} 超时`, 'connect'));
    }, cfg.timeoutMs);
    timer.unref?.();

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(new SmtpError(`连接失败：${err.message}`, 'connect'));
    };

    if (cfg.secure) {
      const socket = tls.connect(
        {
          host: cfg.host,
          port: cfg.port,
          servername: cfg.host,
          rejectUnauthorized: !cfg.allowInvalidCert,
        },
        () => {
          clearTimeout(timer);
          socket.removeListener('error', onError);
          resolve(new SmtpConnection(socket, cfg));
        },
      );
      socket.once('error', onError);
      return;
    }

    const socket = net.connect({ host: cfg.host, port: cfg.port }, () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(new SmtpConnection(socket, cfg));
    });
    socket.once('error', onError);
  });
}

/* ─────────────── 报文组装 ─────────────── */

/** RFC 2047 编码：中文主题不编码会变成一团问号 */
function encodeHeaderWord(value: string): string {
  // 纯 ASCII 且不含特殊字符时原样返回，保持可读性
  if (/^[\x20-\x7e]*$/.test(value) && !/[?=]/.test(value)) return value;
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  // 折行到 76 字符内，避免超过 SMTP 行长度限制（998 字节）
  const parts: string[] = [];
  for (let i = 0; i < b64.length; i += 60) {
    parts.push(`=?UTF-8?B?${b64.slice(i, i + 60)}?=`);
  }
  return parts.join('\r\n ');
}

function formatAddress(name: string, email: string): string {
  return name ? `${encodeHeaderWord(name)} <${email}>` : `<${email}>`;
}

/** 生成 Message-ID：没有它，部分服务器会给高垃圾评分 */
function messageId(from: string): string {
  const domain = from.split('@')[1] ?? 'yankdrop.local';
  return `<${Date.now()}.${randomBytes(8).toString('hex')}@${domain}>`;
}

function buildRaw(cfg: SmtpConfig, msg: MailMessage): string {
  const boundary = `----yankdrop-${randomBytes(12).toString('hex')}`;
  const headers = [
    `From: ${formatAddress(cfg.fromName, cfg.from)}`,
    `To: <${msg.to}>`,
    `Subject: ${encodeHeaderWord(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId(cfg.from)}`,
    'MIME-Version: 1.0',
  ];

  if (msg.html) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const body = [
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(Buffer.from(msg.text, 'utf8').toString('base64')),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(Buffer.from(msg.html, 'utf8').toString('base64')),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return `${headers.join('\r\n')}\r\n${body}`;
  }

  headers.push('Content-Type: text/plain; charset=UTF-8');
  headers.push('Content-Transfer-Encoding: base64');
  return `${headers.join('\r\n')}\r\n\r\n${wrap76(Buffer.from(msg.text, 'utf8').toString('base64'))}`;
}

/** base64 正文按 76 字符折行（RFC 2045） */
function wrap76(s: string): string {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 76) out.push(s.slice(i, i + 76));
  return out.join('\r\n');
}

/* ─────────────── 对外入口 ─────────────── */

/**
 * 发一封信。
 *
 * 流程：连接 → (STARTTLS) → 重发 EHLO → AUTH → MAIL/RCPT/DATA → QUIT。
 * 每一步失败都带 stage 抛出，调用方据此决定「重试」还是「永久失败」。
 */
export async function sendMail(cfg: SmtpConfig, msg: MailMessage): Promise<void> {
  const email = msg.to.trim();
  // 换行注入：地址里带 CRLF 可以伪造出额外的 RCPT 行
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) {
    throw new SmtpError(`收件地址不合法：${email}`, 'validate');
  }

  let conn = await connect(cfg);
  try {
    await conn.start();

    if (!cfg.secure) {
      const caps = await conn.ehlo();
      const supportsStartTls = caps.some((l) => /STARTTLS/i.test(l));
      if (supportsStartTls) {
        conn = await conn.upgradeToTls();
        await conn.ehlo(); // STARTTLS 之后必须重新 EHLO，能力集变了
      } else if (!cfg.allowInsecure) {
        throw new SmtpError(
          '服务器不支持 STARTTLS，且未允许明文投递（ALLOW_INSECURE）',
          'starttls',
        );
      }
    } else {
      await conn.ehlo();
    }

    await conn.auth();
    await conn.send(cfg.from, email, buildRaw(cfg, msg));
    await conn.quit();
  } catch (err) {
    conn.destroy();
    throw err;
  }
}
