import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from '../lib/errors.js';
import { verifyAccessToken, type AccessTokenClaims } from '../services/token.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AccessTokenClaims;
  }
}

function readBearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) return null;
  return value.trim();
}

/** 挂载到实例上：解析可选身份（不拦截） */
export async function attachOptionalAuth(req: FastifyRequest) {
  const token = readBearer(req);
  if (!token) return;
  try {
    req.auth = await verifyAccessToken(token);
  } catch {
    // 可选认证失败不阻断，由 requireAuth 决定是否拒绝
  }
}

/** preHandler：强制登录 */
export async function requireAuth(req: FastifyRequest, _reply: FastifyReply) {
  const token = readBearer(req);
  if (!token) {
    await attachOptionalAuth(req);
    if (!req.auth) throw Errors.unauthorized('请先登录');
    return;
  }
  req.auth = await verifyAccessToken(token);
}
