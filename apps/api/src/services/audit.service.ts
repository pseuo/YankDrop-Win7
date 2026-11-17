/**
 * 审计日志外送（C 组：webhook）。
 *
 * ## 为什么是 outbox，而不是「在请求里直接 POST」
 *
 * 下游 SIEM 超时 10 秒是常态（它在跑批量导入），而这条调用链上站着的是
 * 用户点「发送」的那个请求。把 webhook 塞进请求路径，等于让第三方的性能问题
 * 变成我们的发送失败——而这个功能存在的意义恰恰是「出了事能追」，
 * 它绝不能成为「传文件传不出去」的原因。
 *
 * 所以：业务写库成功 → 只入队 → 立刻返回。投递失败在 outbox 里重试。
 *
 * ## 三条硬约束
 *
 * 1. **载荷必须先脱敏再入队**。入队那一刻就把文件名的抹掉，
 *    而不是交给投递器「发的时候记得脱敏」——那种约定迟早会被某个新事件绕过去。
 * 2. **载荷快照不可变**。重试可能发生在几小时后，那时传输记录可能已被
 *    6 小时生命周期清理掉。重试时现查会得到「事件内容变了」，
 *    那比「没发出去」更糟：接收方会据此做错判断。
 * 3. **失败可见**。三次失败要能在后台看见原文（截断），
 *    而不是只有一个「lastDeliveryOk: false」。排障需要的是原因。
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
  AUDIT_DELIVERY_TIMEOUT_MS,
  AUDIT_EVENT_HEADER,
  AUDIT_MAX_ATTEMPTS,
  AUDIT_SECRET_PREFIX,
  AUDIT_SIGNATURE_HEADER,
  AUDIT_TIMESTAMP_HEADER,
  auditRetryDelayMs,
  type AuditDelivery,
  type AuditDeliveryPage,
  type AuditEvent,
  type AuditEventType,
  type AuditWebhook,
  type AuditWebhookInput,
  type AuditWebhookPatch,
  type CreatedAuditWebhook,
} from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { nowIso, randomToken, uuid } from '../lib/id.js';
import { logger } from '../lib/logger.js';
import type { AuditDeliveryRecord, AuditWebhookRecord, Repos } from '../repositories/types.js';

/** 明文片段，供界面辨认「这是哪一条」 */
function makeHint(secret: string): string {
  return `${secret.slice(0, AUDIT_SECRET_PREFIX.length + 4)}…${secret.slice(-4)}`;
}

/**
 * 邮箱脱敏：`alice@corp.com` → `al***@corp.com`。
 *
 * 为什么保留域名：SIEM 需要回答的是「谁和谁在哪个域之间传东西」，
 * 域是它做关联的最小单位；而本地部分（真实身份）一旦出境就收不回来了。
 */
export function maskEmailForAudit(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const name = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = name.slice(0, Math.min(2, name.length));
  return `${head}${'*'.repeat(Math.max(1, name.length - head.length))}@${domain}`;
}

/** 记录 → 管理端 DTO。**这里是密钥消失的地方**：凭据永不出现在读接口里 */
export function toWebhookDto(row: AuditWebhookRecord): AuditWebhook {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: row.events,
    enabled: row.enabled,
    secretHint: row.secretHint,
    createdAt: row.createdAt,
    lastDeliveryAt: row.lastDeliveryAt,
    lastDeliveryOk: row.lastDeliveryOk,
    lastDeliveryError: row.lastDeliveryError,
  };
}

function toDeliveryDto(row: AuditDeliveryRecord): AuditDelivery {
  return {
    id: row.id,
    webhookId: row.webhookId,
    eventId: row.eventId,
    eventType: row.eventType,
    status: row.status,
    attempts: row.attempts,
    responseStatus: row.responseStatus,
    error: row.error,
    createdAt: row.createdAt,
    lastAttemptAt: row.lastAttemptAt,
  };
}

/**
 * 投递地址校验。
 *
 * 只允许 https，唯一例外是 localhost（自建测试接收端）。
 * 为什么必须挡 http：webhook 正文里有「谁在什么时候发给了谁」，
 * 明文投递等于把内部审计数据广播到链路上——而这恰恰是最常被忽略的一项。
 */
export function assertWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Errors.validation('请填一个完整的地址，例如 https://siem.corp.example/hooks/yankdrop');
  }
  if (url.protocol === 'https:') return url.toString();
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.toString();

  throw Errors.validation(
    '投递地址必须是 https（http 会把审计数据明文发到链路上）。仅 localhost 允许 http，供自建测试',
  );
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

/**
 * 签名。
 *
 * `HMAC-SHA256(secret, "${timestamp}.${body}")`，与 Stripe / GitHub 同一形态。
 *
 * 为什么把 timestamp 一起签进去：只签 body 的话，攻击者可以把一条旧请求
 * 重放给接收方，而接收方无法分辨「这是三小时前那条」。把时间戳纳入签名后，
 * 接收方只要拒绝「时间戳超出 5 分钟」的请求，重放窗口就被封死了。
 */
export function signAuditPayload(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export class AuditService {
  constructor(private readonly repos: Repos) {}

  /* ─────────────── 配置管理 ─────────────── */

  async list(): Promise<AuditWebhook[]> {
    const rows = await this.repos.auditWebhooks.list();
    return rows.map(toWebhookDto);
  }

  async create(input: AuditWebhookInput, actor: string | null): Promise<CreatedAuditWebhook> {
    const url = assertWebhookUrl(input.url);
    const name = input.name.trim();
    if (!name) throw Errors.validation('请给这条订阅起个名字');

    /*
     * 密钥格式：`whsec_<32 字节 base64url>`。
     * 带前缀的理由与 PAT 一致：让人一眼认出这是什么东西，也便于泄露扫描。
     */
    const secret = `${AUDIT_SECRET_PREFIX}${randomToken(32)}`;

    const record = await this.repos.auditWebhooks.create({
      name,
      url,
      events: input.events,
      enabled: input.enabled,
      secret,
      secretHint: makeHint(secret),
      createdBy: actor,
    });

    // 明文只在这一行出现一次。绝不写进日志（它等同于下游的验签私钥）
    logger.info('audit webhook created', {
      webhookId: record.id,
      events: record.events,
      by: actor,
    });

    return { webhook: toWebhookDto(record), secret };
  }

  async update(id: string, patch: AuditWebhookPatch): Promise<AuditWebhook> {
    const existing = await this.repos.auditWebhooks.findById(id);
    if (!existing) throw Errors.notFound('这条订阅不存在');

    const next: Parameters<Repos['auditWebhooks']['update']>[1] = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw Errors.validation('名字不能为空');
      next.name = name;
    }
    if (patch.url !== undefined) next.url = assertWebhookUrl(patch.url);
    if (patch.events !== undefined) next.events = patch.events;
    if (patch.enabled !== undefined) next.enabled = patch.enabled;

    /*
     * 轮换密钥：只有显式传 rotateSecret 才换（不是 patch 的字段）。
     * 换密钥必须是一次显式动作——顺手换掉会让下游静默验签失败，
     * 而症状是「他们那边收不到」，排查方向完全错。
     */
    const updated = await this.repos.auditWebhooks.update(id, next);
    if (!updated) throw Errors.notFound('这条订阅不存在');

    logger.info('audit webhook updated', { webhookId: id, enabled: updated.enabled });
    return toWebhookDto(updated);
  }

  /** 轮换签名密钥。返回新明文（仅此一次） */
  async rotateSecret(id: string): Promise<CreatedAuditWebhook> {
    const existing = await this.repos.auditWebhooks.findById(id);
    if (!existing) throw Errors.notFound('这条订阅不存在');

    const secret = `${AUDIT_SECRET_PREFIX}${randomToken(32)}`;
    const updated = await this.repos.auditWebhooks.update(id, {
      secret,
      secretHint: makeHint(secret),
    });
    if (!updated) throw Errors.notFound('这条订阅不存在');

    logger.warn('audit webhook secret rotated', { webhookId: id });
    return { webhook: toWebhookDto(updated), secret };
  }

  async remove(id: string): Promise<void> {
    const ok = await this.repos.auditWebhooks.delete(id);
    if (!ok) throw Errors.notFound('这条订阅不存在');
    // 投递记录随配置级联删除（schema 的 onDelete: Cascade），
    // 因此这里不需要再清 audit_deliveries
    logger.info('audit webhook deleted', { webhookId: id });
  }

  /* ─────────────── 事件入队 ─────────────── */

  /**
   * 发出一个审计事件。
   *
   * 语义是「**尽力而为，绝不影响调用方**」：
   * 任何异常都在这里吞掉并记日志。审计外送失败不该让「用户传了个文件」
   * 这件事失败——那会把一个可观测性问题升级成可用性问题。
   *
   * 返回投递条数，仅供测试断言（生产调用方不需要关心）。
   */
  async emit(type: AuditEventType, payload: Record<string, unknown>): Promise<number> {
    try {
      /*
       * 一个事件 = 一个 eventId，被本地留存与全部订阅者共用。
       *
       * 为什么不让每条投递各自生成 id：接收方去重靠的是 eventId，
       * 而「同一个事件发给了两个下游」不该产生两个不同的 id——那样
       * 当两个下游把数据汇总到同一个 SIEM 时会出现重复条目。
       */
      const eventId = uuid();
      const occurredAt = nowIso();
      const snapshot = { ...payload, occurredAt };

      /**
       * 先落本地一份（NEW-3），与投递完全解耦。
       *
       * 没有这一步时，「没配任何 webhook」的部署一份审计都没有——
       * 而本地留存恰恰是合规最低限度的要求：下游可以没有，
       * 「发生过什么」这件事不能只活在日志文件里。
       * 写入失败仍然不阻断业务（audit_events 挂了记 error，主流程继续）。
       */
      try {
        await this.repos.auditEvents.append({ eventId, eventType: type, payload: snapshot });
      } catch (err) {
        logger.error('audit event persist failed', {
          type,
          reason: err instanceof Error ? err.message : String(err),
        });
      }

      const hooks = await this.repos.auditWebhooks.listEnabledForEvent(type);
      if (hooks.length === 0) return 0;

      let queued = 0;
      for (const hook of hooks) {
        const delivery = await this.repos.auditDeliveries.enqueue({
          webhookId: hook.id,
          eventId,
          eventType: type,
          payload: snapshot,
        });
        if (delivery) queued += 1;
      }

      if (queued > 0) {
        logger.info('audit events queued', { type, eventId, queued });
      }
      return queued;
    } catch (err) {
      logger.error('audit emit failed', {
        type,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /* ─────────────── 投递 ─────────────── */

  /**
   * 投递一批到点的 pending。
   *
   * 由巡检任务调用（与过期清理共享同一个「每分钟醒一次」的节拍）。
   * 返回本轮结果摘要，供日志与测试断言。
   */
  async dispatchDue(limit = 20): Promise<{ attempted: number; delivered: number; failed: number }> {
    const now = nowIso();
    const rows = await this.repos.auditDeliveries.due(now, limit);

    let delivered = 0;
    let failed = 0;

    for (const row of rows) {
      const webhook = await this.repos.auditWebhooks.findById(row.webhookId);
      if (!webhook) {
        // 配置被删了：这条投递没有意义，直接判为终态而不是无限重试
        await this.repos.auditDeliveries.markAttempt(row.id, {
          status: 'dead',
          attempts: AUDIT_MAX_ATTEMPTS,
          nextAttemptAt: now,
          responseStatus: null,
          error: '这条订阅已被删除，投递终止',
          atIso: now,
        });
        continue;
      }
      if (!webhook.enabled) {
        /*
         * 停用的订阅不投递，但**也不判死**。
         *
         * 停在 pending：运维重新启用后，积压的事件会在下一轮自动补发。
         * 判成 dead 等于「停用期间的审计数据永久丢失」，而停用往往只是
         * 「下游在维护」，不是「我不要这些数据了」。
         */
        await this.repos.auditDeliveries.markAttempt(row.id, {
          status: 'pending',
          attempts: row.attempts,
          // 推后一小时再看，避免每分钟空转同一条
          nextAttemptAt: new Date(Date.now() + 3600_000).toISOString(),
          responseStatus: null,
          error: null,
          atIso: now,
        });
        continue;
      }

      const ok = await this.deliverOne(webhook, row, now);
      if (ok) delivered += 1;
      else failed += 1;
    }

    return { attempted: rows.length, delivered, failed };
  }

  /** 投递一条，并把结果写回（含下次重试时刻） */
  private async deliverOne(
    webhook: AuditWebhookRecord,
    row: AuditDeliveryRecord,
    nowIsoStr: string,
  ): Promise<boolean> {
    const event: AuditEvent = {
      id: row.eventId,
      type: row.eventType,
      occurredAt: row.createdAt,
      payload: row.payload,
    };
    const body = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signAuditPayload(webhook.secret, timestamp, body);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUDIT_DELIVERY_TIMEOUT_MS);

    let responseStatus: number | null = null;
    let error: string | null = null;

    try {
      const res = await fetch(webhook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'YankDrop-Audit/1',
          [AUDIT_EVENT_HEADER]: row.eventType,
          [AUDIT_TIMESTAMP_HEADER]: timestamp,
          [AUDIT_SIGNATURE_HEADER]: `sha256=${signature}`,
        },
        body,
        signal: controller.signal,
        // 不跟随重定向：3xx 到别的域名会把审计数据送去未经配置的地方
        redirect: 'manual',
      });
      responseStatus = res.status;

      /*
       * 2xx 才算成功。
       *
       * 为什么把 3xx 也算失败：我们明确用 redirect:'manual' 不跟随，
       * 一个返回 301 的下游等于「配置的地址已经不是接收端了」，
       * 把它当成功会让事件静默消失在某台跳转机上。
       */
      if (res.status >= 200 && res.status < 300) {
        await this.repos.auditDeliveries.markAttempt(row.id, {
          status: 'delivered',
          attempts: row.attempts + 1,
          nextAttemptAt: nowIsoStr,
          responseStatus,
          error: null,
          atIso: nowIsoStr,
        });
        await this.repos.auditWebhooks.recordDeliveryOutcome(webhook.id, nowIsoStr, true, null);
        return true;
      }

      // 读到一小段响应体：下游常把拒绝原因写在 body 里，而状态码只有 400
      const snippet = await res
        .text()
        .then((t) => t.slice(0, 200))
        .catch(() => '');
      error = `HTTP ${res.status}${snippet ? `：${snippet}` : ''}`;
    } catch (err) {
      error =
        err instanceof Error
          ? err.name === 'AbortError'
            ? `超时（>${AUDIT_DELIVERY_TIMEOUT_MS}ms）`
            : err.message
          : String(err);
    } finally {
      clearTimeout(timer);
    }

    const attempts = row.attempts + 1;
    /*
     * 4xx 不重试，直接进死信。
     *
     * 4xx 意味着「这条请求本身下游不接受」（地址错、签名对不上、载荷不合规），
     * 重试一百次也是同样的结果，只会把队列堵住。
     * 唯一的例外是 408 / 429 —— 那是明确可重试的。
     * 5xx 与网络错误才走指数退避。
     */
    const retriable =
      responseStatus === null ||
      responseStatus >= 500 ||
      responseStatus === 408 ||
      responseStatus === 429;

    const exhausted = attempts >= AUDIT_MAX_ATTEMPTS;
    const status: AuditDeliveryRecord['status'] =
      retriable && !exhausted ? 'pending' : 'dead';

    const nextAttemptAt =
      status === 'pending'
        ? new Date(Date.now() + auditRetryDelayMs(attempts)).toISOString()
        : nowIsoStr;

    await this.repos.auditDeliveries.markAttempt(row.id, {
      status,
      attempts,
      nextAttemptAt,
      responseStatus,
      error: error?.slice(0, 500) ?? null,
      atIso: nowIsoStr,
    });

    await this.repos.auditWebhooks.recordDeliveryOutcome(
      webhook.id,
      nowIsoStr,
      false,
      error?.slice(0, 200) ?? null,
    );

    logger.warn('audit delivery failed', {
      webhookId: webhook.id,
      eventType: row.eventType,
      attempts,
      status,
      responseStatus,
      reason: error?.slice(0, 200) ?? null,
    });

    return false;
  }

  /* ─────────────── 后台排障 ─────────────── */

  async deliveries(input: {
    webhookId: string | null;
    page: number;
    pageSize: number;
  }): Promise<AuditDeliveryPage> {
    const page = await this.repos.auditDeliveries.page(input);
    return { rows: page.rows.map(toDeliveryDto), total: page.total };
  }

  /** 手动重投（死信救援）。返回更新后的投递记录 */
  async requeue(deliveryId: string): Promise<AuditDelivery> {
    const row = await this.repos.auditDeliveries.requeue(deliveryId, nowIso());
    if (!row) throw Errors.notFound('这条投递记录不存在');
    logger.info('audit delivery requeued', { deliveryId, eventType: row.eventType });
    return toDeliveryDto(row);
  }
}

/** 供测试：生成一个合法密钥（不落库） */
export function makeAuditSecret(): string {
  return `${AUDIT_SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}
