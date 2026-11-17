/**
 * Web Push 订阅管理。
 *
 * 三个端点：
 * - GET  /api/push/config — 公钥 + 通道是否开启（公开，公钥不是密钥）
 * - POST /api/push/subscribe — 登录用户上报订阅（需登录）
 * - POST /api/push/unsubscribe — 退订当前浏览器（需登录）
 *
 * 退订用 POST 而非 DELETE + body：部分代理会丢掉 DELETE 的请求体，
 * 而 endpoint 是长 URL 不适合放进 path 参数，于是 POST 是最稳的承载方式。
 *
 * 权限边界：订阅永远归属**当前登录用户**（pickUserId），请求体里不接受 userId。
 * 否则任何登录用户都能把订阅挂到别人账号下，形成骚扰。
 * endpoint 是浏览器给的推送 URL，服务端用它做幂等键与越权校验。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getRepos } from '../repositories/index.js';
import { getPushService } from '../services/push.service.js';
import { requireAuth } from '../lib/auth-guard.js';
import { parseBody, pickUserId } from '../lib/validate.js';
import { Errors } from '../lib/errors.js';

/** 与浏览器 PushSubscription.toJSON() 的键对应 */
const SubscribeBody = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(256),
  }),
  /** UA 摘要，仅用于设置页展示「哪台设备」 */
  deviceLabel: z.string().max(80).optional().default(''),
});

const UnsubscribeBody = z.object({
  endpoint: z.string().url().max(2048),
});

export async function pushRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const push = getPushService(repos);

  /** 前端据此决定是否尝试订阅：通道没开就不请求通知权限（避免无谓的弹窗） */
  app.get('/api/push/config', async () => ({
    enabled: push.enabled,
    publicKey: push.publicKey,
  }));

  app.post('/api/push/subscribe', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req) => {
    if (!push.enabled) {
      throw Errors.unavailable('Web Push 通道未配置');
    }
    const body = parseBody(SubscribeBody, req.body);
    const userId = pickUserId(req);
    const record = await repos.pushSubscriptions.upsert({
      userId,
      endpoint: body.endpoint,
      p256dh: body.keys.p256dh,
      auth: body.keys.auth,
      deviceLabel: body.deviceLabel,
    });
    return { ok: true, id: record.id };
  });

  app.post('/api/push/unsubscribe', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = parseBody(UnsubscribeBody, req.body);
    const userId = pickUserId(req);
    // repo 里 where 同时带 userId + endpoint：删不到别人的订阅
    const removed = await repos.pushSubscriptions.remove(userId, body.endpoint);
    return { ok: true, removed };
  });
}
