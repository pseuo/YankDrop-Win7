/**
 * 后台管理员令牌。
 *
 * 与前台令牌的三处刻意分离：
 * 1. **独立 audience**（`yankdrop-admin`）。前台令牌 audience 是 `yankdrop-web`，
 *    所以即便有人把前台令牌塞进后台请求，`jwtVerify` 也会因 audience 不符直接拒绝。
 * 2. **独立签发主体**：sub 固定为 `admin:<email>`，不指向任何 users 行——
 *    后台能看所有人的数据，但它本身不是某个「用户」。
 * 3. **独立有效期**：默认 2 小时，且**不签发刷新令牌**。
 *    后台会话不该在浏览器里长期续命：关闭标签页就重登，比「永远在线」安全得多。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { AdminIdentity } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const secretKey = new TextEncoder().encode(config.jwt.accessSecret);
const ISSUER = 'yankdrop';
const AUDIENCE = 'yankdrop-admin';
const SUBJECT_PREFIX = 'admin:';

export interface AdminClaims {
  email: string;
}

/** 后台是否已配置（未配置时所有 /api/admin/* 直接 503，不留空口令入口） */
export function isAdminEnabled(): boolean {
  return config.admin.enabled;
}

/** 后台未启用时统一抛这个，避免各处重复判断 */
export function assertAdminEnabled(): void {
  if (!config.admin.enabled) {
    // 503 而不是 500：这是「功能没开」不是「代码崩了」，且文案必须原样透出
    throw Errors.unavailable('后台管理端未启用：请先配置 ADMIN_EMAIL 与 ADMIN_PASSWORD');
  }
}

/**
 * 校验凭证。
 *
 * 两个细节：
 * - **先哈希再定长比较**：直接比明文会让响应时间随「前几位猜对多少」变化，
 *   哈希成等长摘要后用 `timingSafeEqual` 比较，时间与内容无关。
 * - **邮箱与密码都错时返回同一条消息**：不做「账号不存在」与「密码错误」的区分，
 *   否则等于告诉扫描者「这个账号是对的」。
 */
export function verifyCredentials(email: string, password: string): AdminClaims {
  assertAdminEnabled();

  const expectedEmail = config.admin.email ?? '';
  const expectedPassword = config.admin.password ?? '';

  const emailOk = safeEqual(email.trim().toLowerCase(), expectedEmail);
  const passwordOk = safeEqual(password, expectedPassword);
  // 不用 && 短路：两个比较都要跑完，时间特征才一致
  if (!(emailOk && passwordOk)) {
    logger.warn('admin login rejected', { email: email.trim().toLowerCase() });
    throw Errors.unauthorized('账号或密码不正确');
  }

  return { email: expectedEmail };
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export async function signAdminToken(claims: AdminClaims): Promise<{
  token: string;
  identity: AdminIdentity;
}> {
  const now = Math.floor(Date.now() / 1000);
  const ttl = parseTtlSeconds(config.admin.tokenTtl);

  const token = await new SignJWT({ email: claims.email })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(`${SUBJECT_PREFIX}${claims.email}`)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(secretKey);

  return {
    token,
    identity: {
      email: claims.email,
      expiresAt: new Date((now + ttl) * 1000).toISOString(),
    },
  };
}

export async function verifyAdminToken(token: string): Promise<AdminClaims> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      issuer: ISSUER,
      // audience 是这里唯一的关键隔离：前台令牌在这一步就会被拒
      audience: AUDIENCE,
    });
    return adminClaimsFromPayload(payload);
  } catch {
    throw Errors.unauthorized('后台登录已失效，请重新登录');
  }
}

function adminClaimsFromPayload(payload: JWTPayload): AdminClaims {
  const sub = payload.sub ?? '';
  if (!sub.startsWith(SUBJECT_PREFIX)) {
    throw Errors.unauthorized('令牌主体不正确');
  }
  return { email: sub.slice(SUBJECT_PREFIX.length) };
}

function parseTtlSeconds(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl.trim());
  if (!match) return 2 * 3600;
  const value = Number(match[1]);
  const unit = match[2];
  const factor = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return value * factor;
}
