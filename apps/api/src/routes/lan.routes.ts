/**
 * 局域网房间路由。
 *
 * 与 /api/receive/:code 的区别：
 * - 收件码页面是「零安装、谁拿到链接都能收」，靠 6 小时中转保存；
 * - 局域网房间是「只有同一个局域网的人能进」，服务端在**加入那一刻**校验来源地址，
 *   不通过则连文件名都看不到，更进不了信令房间。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateLanRoomInput,
  JoinLanRoomInput,
  LAN_PASS_HEADER,
  type LanJoinResult,
  type LanRoom,
  type LanRoomCreated,
} from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { LanService } from '../services/lan.service.js';
import { requireAuth } from '../lib/auth-guard.js';
import { parseBody, parseParams, pickUserId } from '../lib/validate.js';
import { clientIp } from '../lib/client-ip.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const CodeParams = z.object({ code: z.string().min(4).max(32) });

/** 加入失败返回 200 + allowed:false：这不是接口错误，是业务判定结果 */
export async function lanRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const service = new LanService(repos);

  /* ── 建房：发送方登录后才能建（要认人、要记审计） ── */
  app.post('/api/lan/rooms', { preHandler: requireAuth }, async (req, reply) => {
    const body = parseBody(CreateLanRoomInput, req.body);
    const userId = pickUserId(req);
    // 服务端自己看来源地址，不信客户端自报的那份 XFF 最左项
    const serverIp = clientIp(req);

    const created = await service.createRoom(
      { files: body.files, label: body.label, fingerprint: body.fingerprint },
      {
        userId,
        label: req.auth?.name || body.label,
        serverIp,
      },
    );

    reply.status(201);
    return created satisfies LanRoomCreated;
  });

  /* ── 房间概览：匿名可看「有几个文件、多久过期」，但看不到文件名 ── */
  app.get('/api/lan/rooms/:code', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    return service.peek(code) satisfies Promise<LanRoom>;
  });

  /* ── 申请加入：同网校验发生在这里 ── */
  app.post('/api/lan/rooms/:code/join', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const body = parseBody(JoinLanRoomInput, req.body);
    const guestIp = clientIp(req);

    createRoomGuard(guestIp ?? 'unknown');

    const result = await service.join(code, body.fingerprint, guestIp);

    if (!result.allowed) noteJoinFailure(guestIp ?? 'unknown');

    logger.info('lan join attempt', {
      code,
      allowed: result.allowed,
      basis: result.basis,
      ip: guestIp,
    });

    return result satisfies LanJoinResult;
  });

  /* ── 凭通行证读文件名清单（加入时已给过，这里用于刷新页面后恢复） ── */
  app.get('/api/lan/rooms/:code/files', async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const pass = readPass(req.headers[LAN_PASS_HEADER]);
    if (!pass) throw Errors.forbidden('缺少通行证，请重新扫码进入');

    await service.verifyPass(pass, code);
    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('房间号无效或已失效');
    return { files: record.files, totalBytes: record.totalBytes };
  });

  /* ── 关房：发送方主动结束 ── */
  app.delete('/api/lan/rooms/:code', { preHandler: requireAuth }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const userId = pickUserId(req);
    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('房间号无效或已失效');
    if (!record.lanOnly) throw Errors.conflict('这不是局域网房间');
    if (record.senderId !== userId) throw Errors.forbidden('只有发送方可以关闭房间');

    await repos.transfers.update(record.id, {
      status: 'canceled',
      errorMessage: '发送方已关闭房间',
    });
    return { ok: true };
  });
}

function readPass(raw: string | string[] | undefined): string | null {
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw && raw.length > 0 ? raw : null;
}

/**
 * 漏斗式防枚举：加入接口按 IP 限流（见 route config），
 * 另加一层「同一 IP 短时间大量失败」的熔断，避免有人拿字典刷接收码。
 */
const failures = new Map<string, { count: number; resetAt: number }>();
const FAILURE_WINDOW_MS = 60_000;
const FAILURE_LIMIT = 20;

function createRoomGuard(ip: string) {
  const now = Date.now();
  const entry = failures.get(ip);

  if (!entry || entry.resetAt <= now) {
    failures.set(ip, { count: 0, resetAt: now + FAILURE_WINDOW_MS });
    return;
  }
  if (entry.count >= FAILURE_LIMIT) {
    throw Errors.rateLimited('尝试次数过多，请稍后再试');
  }
}

/** 加入失败时累加计数（成功不累加） */
export function noteJoinFailure(ip: string) {
  const now = Date.now();
  const entry = failures.get(ip);
  if (!entry || entry.resetAt <= now) {
    failures.set(ip, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
    return;
  }
  entry.count += 1;

  // 顺手清理过期条目，避免 Map 无限增长
  if (failures.size > 1000) {
    for (const [key, value] of failures) {
      if (value.resetAt <= now) failures.delete(key);
    }
  }
}
