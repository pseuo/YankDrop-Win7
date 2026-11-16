/**
 * 同网设备（B 组：网页版设备列表）。
 *
 * ## 为什么这些接口长这样
 *
 * 浏览器拿不到 mDNS，所以「局域网里有谁」只能由服务端汇总。
 * 而一旦这件事交给服务端，规格里那句「自报字段等于让访客自己给自己发签证」
 * 就变成了这个模块唯一的设计约束：
 *
 * - **心跳接口只接收「我在这」这一件事**，不接收任何身份/地址/同网声明。
 *   来源地址由 `clientIp(req)` 在服务端取，设备键由服务端算。
 * - **列表接口的每一条判断都在服务端做**：`sameNetwork` 是
 *   `judgeLanMatch(观察到的地址, 观察到的地址)` 的结果，不是谁声称的。
 * - 唯一的用户可写字段是 `deviceName`，且只能改**自己**的设备。
 *   它的语义是「我给我的手机起个名」，不是「我声明我是谁」。
 *
 * ## 为什么心跳要单独一个接口
 *
 * 它必须能廉价地高频调用（30 秒一次）。挂在任何一个业务接口上都会导致
 * 「用户不用，设备就消失了」，而设备消失的后果是别人看不到你——
 * 这恰恰是这个功能要解决的问题。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PRESENCE_HEARTBEAT_SECONDS, type NearbyList } from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { PresenceService } from '../services/presence.service.js';
import { requireAuth } from '../lib/auth-guard.js';
import { clientIp } from '../lib/client-ip.js';
import { parseBody, parseParams, pickUserId } from '../lib/validate.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const DeviceIdParams = z.object({ id: z.string().min(1).max(64) });

const HeartbeatBody = z.object({
  /**
   * 给自己这台设备起的名字（可选）。
   *
   * 只写不读：它在首次登记时落库，之后想改名走 PATCH。
   * 长度上限 48，与服务端截断保持一致（见 PresenceService.rename）。
   */
  deviceName: z.string().max(48).optional(),
});

const RenameBody = z.object({
  deviceName: z.string().max(48, '设备名最多 48 字'),
});

export async function presenceRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const service = new PresenceService(repos);

  /**
   * 心跳：登记「我在线」。
   *
   * 限流放宽到 40/分钟（默认 30 秒一次，留 2 倍余量）：
   * 这个接口被限流会让设备从列表里消失，而那个后果由**别人**承担
   * （别人看不到你），用户自己完全无从察觉。
   */
  app.post('/api/presence/heartbeat', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 40, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = parseBody(HeartbeatBody, req.body);
    const userId = pickUserId(req);

    const record = await service
      .heartbeat({
        userId,
        ip: clientIp(req),
        userAgent: String(req.headers['user-agent'] ?? ''),
        ...(body.deviceName !== undefined ? { deviceName: body.deviceName } : {}),
      })
      .catch((err: unknown) => {
        /*
         * 拿不到来源地址时不报错，返回 204 让客户端安静地继续。
         *
         * 为什么不是 4xx：这是心跳，失败的唯一后果是「这台设备不出现在别人列表里」。
         * 每 30 秒弹一个错误提示给用户，只会让他以为产品坏了——
         * 而他本来也没在等这个接口的结果。
         */
        logger.debug('presence heartbeat skipped', {
          userId,
          reason: err instanceof Error ? err.message : String(err),
        });
        return null;
      });

    return {
      ok: true,
      deviceId: record?.id ?? null,
      /** 下次心跳的间隔（秒）。由服务端下发，避免前后端各写一个数 */
      nextHeartbeatSeconds: PRESENCE_HEARTBEAT_SECONDS,
    };
  });

  /**
   * 同网设备列表。
   *
   * 需要登录：这个列表回答的是「**我**能把这台设备上的东西甩给谁」，
   * 而配额、审计、房间归属全都按账号算。匿名校验在这里没有意义——
   * 匿名访客没有「我的设备」这个概念。
   */
  app.get('/api/presence/nearby', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req): Promise<NearbyList> => {
    return service.listNearby({
      viewerId: pickUserId(req),
      viewerIp: clientIp(req),
    });
  });

  /** 给自己的设备改名。只影响显示，不参与任何安全判定 */
  app.patch('/api/presence/devices/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(DeviceIdParams, req.params);
    const body = parseBody(RenameBody, req.body);
    const updated = await service
      .rename(pickUserId(req), id, body.deviceName)
      .catch(() => null);
    if (!updated) throw Errors.notFound('设备不存在或不是你的设备');
    return {
      ok: true,
      device: {
        id: updated.id,
        deviceName: updated.deviceName,
        platform: updated.platform,
        lastSeenAt: updated.lastSeenAt,
      },
    };
  });
}
