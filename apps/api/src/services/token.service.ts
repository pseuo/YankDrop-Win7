/**
 * 令牌服务：
 * - 访问令牌：JWT，15 分钟，随响应体返回，前端只放内存
 * - 刷新令牌：随机串，仅存哈希于服务端，通过 HttpOnly Cookie 下发
 */
import { createHash } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { RECEIVE_PASS_TTL_MINUTES } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { randomToken } from '../lib/id.js';
import { Errors } from '../lib/errors.js';

const secretKey = new TextEncoder().encode(config.jwt.accessSecret);
const ISSUER = 'yankdrop';
const AUDIENCE = 'yankdrop-web';

export interface AccessTokenClaims {
  sub: string;
  email: string;
  name: string;
}

export async function signAccessToken(claims: AccessTokenClaims): Promise<{
  token: string;
  expiresAt: string;
}> {
  const now = Math.floor(Date.now() / 1000);
  const ttlSeconds = parseTtlSeconds(config.jwt.accessTtl);

  const token = await new SignJWT({ email: claims.email, name: claims.name })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSeconds)
    .sign(secretKey);

  return { token, expiresAt: new Date((now + ttlSeconds) * 1000).toISOString() };
}

export async function verifyAccessToken(token: string): Promise<AccessTokenClaims> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    return claimsFromPayload(payload);
  } catch {
    throw Errors.unauthorized('登录态已失效，请重新登录');
  }
}

function claimsFromPayload(payload: JWTPayload): AccessTokenClaims {
  if (!payload.sub) throw Errors.unauthorized('令牌缺少主体');
  return {
    sub: payload.sub,
    email: String(payload.email ?? ''),
    name: String(payload.name ?? ''),
  };
}

/** 刷新令牌只存哈希：数据库泄露也无法直接使用 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

export function createRefreshTokenValue(): string {
  return randomToken(48);
}

export function refreshExpiry(): string {
  const ms = config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000;
  return new Date(Date.now() + ms).toISOString();
}

function parseTtlSeconds(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl.trim());
  if (!match) return 15 * 60;
  const value = Number(match[1]);
  const unit = match[2];
  const factor = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return value * factor;
}

/* ─────────────── 取件通行证（A1 定向链接）─────────────── */

/**
 * 定向链接的取件通行证。
 *
 * 存在的唯一理由：中转下载走浏览器原生下载（`<a download>`），那条路**带不上
 * Authorization 头**，服务端只能从 URL 的 query 里读身份。所以必须有一个
 * 「可以放进 URL」的短时凭证。
 *
 * 三道隔离，缺一条这个设计就不成立：
 * 1. **独立 audience**（`yankdrop-receive`）：前台登录令牌一律不认它，
 *    它也不认前台令牌——与 lanPass 一样，是加密层隔离而不是路由里加 if。
 * 2. **绑定单条接收码**：pass 里带 code，换一条链接就无效，不能横向取件。
 * 3. **短 TTL**（15 分钟）：URL 会进浏览器历史、反代日志、Referer。
 *    够完成一次下载即可，不做长期凭证。
 */
export interface ReceivePassClaims {
  /** 绑定的接收码 */
  code: string;
  /** 取件人账号 id（已登录的那个） */
  sub: string;
}

const RECEIVE_AUDIENCE = 'yankdrop-receive';

export async function signReceivePass(claims: ReceivePassClaims): Promise<{
  pass: string;
  expiresAt: string;
}> {
  const now = Math.floor(Date.now() / 1000);
  const ttlSeconds = RECEIVE_PASS_TTL_MINUTES * 60;

  const pass = await new SignJWT({ code: claims.code })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.sub)
    .setIssuer(ISSUER)
    .setAudience(RECEIVE_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSeconds)
    .sign(secretKey);

  return { pass, expiresAt: new Date((now + ttlSeconds) * 1000).toISOString() };
}

/**
 * 校验取件通行证。
 *
 * 返回 null 而不是抛错：调用方（准入判定）需要把「没带 pass」和「pass 无效」
 * 一视同仁地当成「没通过」——对外的表现必须是同一个 404，
 * 否则「pass 错了」本身就是一条可探测的信息。
 */
export async function verifyReceivePass(
  pass: string,
  expectedCode: string,
): Promise<ReceivePassClaims | null> {
  try {
    const { payload } = await jwtVerify(pass, secretKey, {
      issuer: ISSUER,
      audience: RECEIVE_AUDIENCE,
    });
    // pass 必须绑定同一条接收码；拿 A 的 pass 去取 B 一律无效
    if (String(payload.code ?? '') !== expectedCode) return null;
    if (!payload.sub) return null;
    return { code: expectedCode, sub: payload.sub };
  } catch {
    return null;
  }
}

export const REFRESH_COOKIE = 'yd_refresh';
export const REFRESH_COOKIE_PATH = '/api/auth';

export function refreshCookieOptions() {
  return {
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'lax' as const,
    path: REFRESH_COOKIE_PATH,
    maxAge: config.jwt.refreshTtlDays * 24 * 60 * 60,
  };
}
