import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { Errors } from './errors.js';
import { clientIp } from './client-ip.js';

/**
 * 边界处统一校验：控制器只拿「已校验」的数据。
 * 校验失败抛 ZodError，由全局处理器输出规范化结构。
 */
export function parseBody<T extends ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw result.error;
  return result.data;
}

export function parseQuery<T extends ZodTypeAny>(schema: T, query: unknown): z.infer<T> {
  const result = schema.safeParse(query ?? {});
  if (!result.success) throw result.error;
  return result.data;
}

export function parseParams<T extends ZodTypeAny>(schema: T, params: unknown): z.infer<T> {
  const result = schema.safeParse(params ?? {});
  if (!result.success) throw result.error;
  return result.data;
}

export function pickUserId(req: FastifyRequest): string {
  if (!req.auth) throw Errors.unauthorized('请先登录');
  return req.auth.sub;
}

export function clientContext(req: FastifyRequest) {
  return {
    userAgent: req.headers['user-agent'] ?? null,
    // 与限流 / 局域网判定同一口径：trustProxy 时 req.ip 取 XFF 最左项（客户端可控）
    ip: clientIp(req),
  };
}

/** 统一成功响应外壳 */
export function ok<T>(_reply: FastifyReply, data: T) {
  return { data };
}

export { ZodError };
