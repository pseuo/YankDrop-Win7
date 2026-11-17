/**
 * Web Push 触达服务。
 *
 * 与 MailService 同样的三条纪律（见 mail.service.ts 文件头）：
 * 1. 开关唯一判据 = config.webPush.enabled，未配置时 send 直接返回 'disabled'
 * 2. 失败不冒泡：推送是附属动作，绝不能让「传文件 / 取件」主流程失败
 * 3. 不记订阅密钥：p256dh / auth / endpoint 是敏感凭据，日志只记结果与条数
 *
 * 与邮件的不同点：
 * - 订阅按 userId 存多条（每台设备一条），发送时遍历；邮件按一个地址发
 * - 推送服务会用 410 Gone / 404 明确告知「订阅已失效」，此时顺手清理该行，
 *   否则每次提醒都会对一堆死 endpoint 白发
 *
 * 关于发给谁：匿名收件人没有账号，无法订阅 Push。因此推送只覆盖登录用户
 * （发送方视角：取件回执、到期提醒）。这是产品边界，不是遗漏。
 */
import webpush from 'web-push';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Repos } from '../repositories/types.js';

export type PushResult = 'sent' | 'disabled' | 'no-subs' | 'failed';

export interface PushPayload {
  title: string;
  body: string;
  /** 点击通知后打开的站内路径（如 /receive?code=xxx、/transfers） */
  url?: string;
  /** 通知标签：同 tag 的新通知替换旧的，避免刷屏 */
  tag?: string;
}

export class PushService {
  constructor(private readonly repos: Repos) {
    if (config.webPush.enabled) {
      webpush.setVapidDetails(
        config.webPush.subject,
        config.webPush.publicKey!,
        config.webPush.privateKey!,
      );
    }
  }

  get enabled(): boolean {
    return config.webPush.enabled;
  }

  /** 供路由下发给前端做订阅的公钥；未配置返回 null */
  get publicKey(): string | null {
    return config.webPush.publicKey;
  }

  /** 给某用户的所有设备推送。吞掉一切异常，返回结果供日志记录 */
  async sendToUser(userId: string, payload: PushPayload): Promise<PushResult> {
    if (!this.enabled) return 'disabled';

    let subs;
    try {
      subs = await this.repos.pushSubscriptions.listByUser(userId);
    } catch (err) {
      logger.warn('push list subscriptions failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      return 'failed';
    }
    if (subs.length === 0) return 'no-subs';

    const serialized = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url ?? '/',
      tag: payload.tag,
    });

    let sent = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          serialized,
        );
        sent += 1;
      } catch (err) {
        // 410/404 = 订阅彻底失效，删掉它；其它错误只记日志（可能只是暂时不可达）
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 410 || status === 404) {
          try {
            await this.repos.pushSubscriptions.removeByEndpoint(sub.endpoint);
          } catch {
            /* 清理失败不影响主流程 */
          }
        }
        logger.warn('push deliver failed', {
          status: status ?? null,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const result: PushResult = sent > 0 ? 'sent' : 'failed';
    logger.info('push notification', { userId, devices: subs.length, sent, result });
    return result;
  }

  /**
   * 取件回执 → 发送方。「对方已经下载了」，点击直达记录页。
   * 只在首次取件时由调用方触发（与邮件 notifyReceipt 同一处钩子）。
   */
  async notifyPickupReceipt(input: {
    senderId: string;
    code: string;
    recipientLabel: string;
  }): Promise<PushResult> {
    return this.sendToUser(input.senderId, {
      title: '对方已取件',
      body: `${input.recipientLabel} 已下载了取件码 ${input.code} 的文件`,
      url: '/transfers',
      tag: `pickup-${input.code}`,
    });
  }

  /**
   * 到期前提醒 → 发送方。点击直达取件页，方便转告对方赶紧取。
   * 「未取件 + 中转 + 临近到期」的判断由调用方（sweeper）保证。
   */
  async notifyExpiry(input: {
    senderId: string;
    code: string;
    remainingText: string;
  }): Promise<PushResult> {
    return this.sendToUser(input.senderId, {
      title: '文件即将到期',
      body: `取件码 ${input.code} ${input.remainingText}后销毁，提醒对方尽快取件`,
      url: `/receive/${input.code}`,
      tag: `expiry-${input.code}`,
    });
  }
}

let cached: PushService | null = null;

/** 依赖仓储的单例工厂。仓储在应用启动时已就绪，这里延迟取一次即可 */
export function getPushService(repos: Repos): PushService {
  if (!cached) cached = new PushService(repos);
  return cached;
}

/** 测试用：清掉单例（换了 repos / 配置后） */
export function resetPushService(): void {
  cached = null;
}
