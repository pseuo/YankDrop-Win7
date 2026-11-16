/**
 * 触达服务。
 *
 * 这是 O2 的核心：**所有通知都必须走这里，不允许各业务自己接一次 SMTP**。
 * 原因不是洁癖——如果取件通知在 transfer.service 里发、重置密码在 auth.service 里发，
 * 那么「发送失败怎么办」「要不要重试」「日志里带不带收件人」这三个问题
 * 会在每个调用点各答一次，答案还互相矛盾。
 *
 * 三件事在这里统一：
 * 1. **开关**：`config.mail.enabled` 是唯一判据。未配置时 send 直接返回 'disabled'，
 *    调用方不需要写 if——写 if 就会出现「某处漏判断，公网部署直接 500」。
 * 2. **失败不冒泡**：通知是附属动作，不能因为它失败而让用户的传输/注册失败。
 *    一律吞掉异常并记日志，返回结果让调用方决定要不要提示。
 * 3. **不落库日志**：邮件正文里有重置链接、取件地址，这些不该进业务日志。
 *    日志只记「发给谁（脱敏）+ 哪个模板 + 结果」。
 */
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { sendMail, SmtpError, type MailMessage, type SmtpConfig } from '../lib/smtp.js';

export type MailResult = 'sent' | 'disabled' | 'failed';

/** 邮箱脱敏：a***@example.com。日志里绝不出现完整地址 */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const name = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = name.slice(0, Math.min(2, name.length));
  return `${head}${'*'.repeat(Math.max(1, name.length - head.length))}@${domain}`;
}

export class MailService {
  /** 站点根地址：优先 PUBLIC_ORIGIN，否则退回首屏可用的相对地址 */
  readonly origin: string;

  constructor(private readonly publicOrigin: string | null) {
    this.origin = (publicOrigin ?? 'http://localhost:5173').replace(/\/$/, '');
  }

  get enabled(): boolean {
    return config.mail.enabled;
  }

  /**
   * 发一封。`to` 由调用方在模板里留空、在这里注入，
   * 模板函数因此不需要知道收件人是谁，可以安全地复用于批量场景。
   */
  async send(template: MailMessage, to: string): Promise<MailResult> {
    if (!this.enabled) return 'disabled';
    if (!to || !to.includes('@')) return 'failed';

    const cfg = this.smtpConfig();
    if (!cfg) return 'disabled';

    try {
      await sendMail(cfg, { ...template, to });
      logger.info('mail sent', { to: maskEmail(to), subject: template.subject });
      return 'sent';
    } catch (err) {
      /**
       * 失败的记录方式很重要：
       * - stage 能区分「连不上」和「认证失败」和「被判垃圾」，排障路径完全不同
       * - 不记 serverReply 原文里的收件地址（部分服务器回显 RCPT）
       */
      const detail =
        err instanceof SmtpError
          ? { stage: err.stage, reply: err.serverReply ?? null }
          : { stage: 'unknown', reply: null };
      logger.warn('mail send failed', {
        to: maskEmail(to),
        subject: template.subject,
        reason: err instanceof Error ? err.message : String(err),
        ...detail,
      });
      return 'failed';
    }
  }

  /** 并发发多封（告警收件人有多个时用）；任何一封失败都不影响其他 */
  async sendMany(template: MailMessage, recipients: string[]): Promise<MailResult[]> {
    return Promise.all(recipients.map((to) => this.send(template, to)));
  }

  private smtpConfig(): SmtpConfig | null {
    const m = config.mail;
    if (!m.host || !m.from) return null;
    return {
      host: m.host,
      port: m.port,
      secure: m.secure,
      user: m.user,
      pass: m.pass,
      from: m.from,
      fromName: m.fromName,
      allowInsecure: m.allowInsecure,
      allowInvalidCert: m.allowInvalidCert,
      timeoutMs: m.timeoutMs,
    };
  }
}

/* ── 单例：路由与服务共用同一个实例（origin 只解析一次） ── */

let cached: MailService | null = null;

export function getMailService(): MailService {
  if (!cached) cached = new MailService(config.http.publicOrigin);
  return cached;
}

/** 供测试重置 */
export function resetMailService() {
  cached = null;
}

export { maskEmail };
