/**
 * Prometheus 抓取端点。
 *
 * ## 为什么是 GET /metrics 而不是 /api/metrics
 *
 * 抓取端的默认约定就是 `/metrics`；把它挂在 `/api` 下会让每个部署都多写一条
 * Caddy 规则，而这条规则一旦写错，症状是「Prometheus 说连不上」——
 * 与真实故障（服务挂）无法区分。
 *
 * ## 为什么默认开放、可选加令牌
 *
 * 指标里没有凭据、没有文件名、没有收件人（标签只有方法 / 路由模板 / 状态码），
 * 但它确实暴露「这个实例此刻有多忙、有多少中转占用」这类运营信息。
 * 放在公网域名下而不做保护，等于把内网水位图挂在首页。
 *
 * 所以：配了 `METRICS_TOKEN` 就必须带令牌（`Authorization: Bearer <token>`），
 * 没配就只允许**非公网网络**访问 —— 判断依据是来源地址是否私网/环回，
 * 与局域网判定同一套语义。这样「本地 docker compose 抓」开箱可用，
 * 「公网抓到」必须显式开一道门。
 *
 * ## 为什么永远不缓存、不压缩
 *
 * `/metrics` 的响应必须每次都是抓取那一刻的真实快照。加缓存头或 ETag
 * 会让 Prometheus 的重试拿回上一次的数据，而两个 scrape 之间数据不变
 * 在图上看起来像「服务停摆了」。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isPrivateV4, isPrivateV6 } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { clientIp } from '../lib/client-ip.js';
import { logger } from '../lib/logger.js';
import { renderMetrics } from '../lib/metrics.js';

/** 抓取端通常每 15~60 秒一次；限流只是防止有人拿它做 DoS 放大 */
const METRICS_RATE_LIMIT_PER_MIN = 120;

function isInternalAddress(ip: string | null): boolean {
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (isPrivateV4(ip)) return true;
  if (isPrivateV6(ip)) return true;
  return false;
}

function readBearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) return null;
  return value.trim();
}

/** 常量时间比较：令牌校验不该因为「第几位不同」而泄露长度信息 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorize(req: FastifyRequest, reply: FastifyReply): boolean {
  const token = config.metrics.token;

  if (token) {
    const presented = readBearer(req);
    if (!presented || !safeEqual(presented, token)) {
      /*
       * 401 而不是 404。
       *
       * 隐藏端点（假装不存在）在这里没有收益：抓取端是运维自己的 Prometheus，
       * 它需要一条明确的错误才能告诉运维「令牌配错了」。
       * 404 会让这条线索消失，变成「地址写错了」的错误排查方向。
       */
      reply
        .status(401)
        .header('www-authenticate', 'Bearer realm="metrics"')
        .send('unauthorized\n');
      return false;
    }
    return true;
  }

  const ip = clientIp(req);
  if (isInternalAddress(ip)) return true;

  logger.warn('metrics access denied (public source, no token configured)', { ip });
  reply.status(403).send('metrics endpoint requires METRICS_TOKEN from public networks\n');
  return false;
}

export async function metricsRoutes(app: FastifyInstance) {
  app.get(
    '/metrics',
    { config: { rateLimit: { max: METRICS_RATE_LIMIT_PER_MIN, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (!config.metrics.enabled) {
        // 显式关闭时给 404：这是「我们不提供这个端点」，不是权限问题
        reply.status(404).send('metrics disabled\n');
        return reply;
      }
      if (!authorize(req, reply)) return reply;

      return reply
        .status(200)
        .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
        .header('cache-control', 'no-store')
        // 让抓取端知道这台实例是谁，多副本时能对上号
        .header('x-yankdrop-instance', config.instanceId)
        .send(renderMetrics());
    },
  );
}
