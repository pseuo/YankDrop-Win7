import type { FastifyRequest } from 'fastify';
import { normalizeIp, isPrivateV4 } from '@yankdrop/shared';
import { config } from './env.js';

/**
 * 取「真实来源地址」。
 *
 * 为什么不能直接用 req.ip：
 * Fastify 开了 trustProxy 后，req.ip 取 X-Forwarded-For 的**最左**一项——
 * 那正是客户端自己填的值。局域网房间的同网判断完全建立在来源地址上，
 * 取错等于把门禁交给访客自己。
 *
 * 规则：
 * - 没开 trustProxy（或直连来源不是我们的代理）→ 只信 socket.remoteAddress，
 *   忽略 XFF。客户端随便发的头一律不认。
 * - 开了 trustProxy 且直连来源是可信代理 → 取 XFF **最右**项：
 *   XFF 是逐跳追加的，最后一项才是我们自己的代理写进去的真实地址。
 */
export function clientIp(req: FastifyRequest): string | null {
  const direct = normalizeIp(req.socket?.remoteAddress ?? null);

  if (!config.http.trustProxy) return direct ?? normalizeIp(req.ip);

  // 直连来源不在可信代理名单里：说明这是绕过代理的直连，XFF 不可信
  if (!isTrustedProxy(direct)) return direct ?? normalizeIp(req.ip);

  const chain = readForwardedChain(req);
  if (chain.length === 0) return direct ?? normalizeIp(req.ip);

  // 从右往左：最右项由我们自己的代理追加，最接近真实客户端
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const ip = normalizeIp(chain[i]);
    if (ip) return ip;
  }

  return direct ?? normalizeIp(req.ip);
}

function readForwardedChain(req: FastifyRequest): string[] {
  const header = req.headers['x-forwarded-for'];
  if (!header) return [];
  const value = Array.isArray(header) ? header.join(',') : header;
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * 可信代理判断。
 *
 * - 环回地址永远可信：vite dev proxy、本机 nginx 都是这种来源。
 * - 私网地址只在生产环境可信：docker compose 里 Caddy 与 API 同处内部网络，
 *   来源必然是 172.x 这类私网地址。
 *
 * 为什么开发环境不信任私网：开发时 API 直接暴露在局域网上，
 * 同网的任何人只要伪造一个 X-Forwarded-For 就能冒充成「和你在同一个网」。
 * 收紧到环回后，直连来源一律按 socket 地址算，伪造头直接失效。
 */
function isTrustedProxy(ip: string | null): boolean {
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (!config.isProd) return false;

  if (isPrivateV4(ip)) return true;
  // IPv6 唯一本地地址 fc00::/7 与链路本地 fe80::/10
  const head = ip.split(':')[0]?.toLowerCase() ?? '';
  const first = parseInt(head, 16);
  if (!Number.isNaN(first) && first >= 0xfc00 && first <= 0xfdff) return true;
  return head === 'fe80';
}
