/**
 * 后台鉴权守卫。
 *
 * 与前台 `requireAuth` 完全独立的一套：读同一个 Authorization 头，
 * 但令牌必须带 `yankdrop-admin` audience 且 sub 以 `admin:` 开头。
 * 这两条任一不满足，前台令牌就会被挡在门外——共用一套守卫是最容易写错的偷懒。
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from '../lib/errors.js';
import { assertAdminEnabled, verifyAdminToken, type AdminClaims } from '../services/admin-token.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminClaims;
  }
}

function readBearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) return null;
  return value.trim();
}

/**
 * preHandler：后台必须登录。
 * 先判「后台是否启用」，未启用直接 503——不要让它退化成 401，
 * 否则运维会以为是密码错了，实际上是忘了配环境变量。
 */
export async function requireAdmin(req: FastifyRequest, _reply: FastifyReply) {
  assertAdminEnabled();
  const token = readBearer(req);
  if (!token) throw Errors.unauthorized('请先登录后台');
  req.admin = await verifyAdminToken(token);
}
