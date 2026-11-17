import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { AppError, isAppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { safeUrl } from './http-format.js';

/**
 * 全局错误处理器：唯一把错误转成 HTTP 响应的地方。
 * 对外只暴露 { error: { code, message, requestId } }，绝不返回堆栈。
 */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error, req, reply) => {
    const requestId = req.id;

    // Zod 边界校验失败
    if (error instanceof ZodError) {
      const details = error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      logger.warn('validation failed', { requestId, path: safeUrl(req.url), details });
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: details[0]?.message ?? '请求参数不合法',
          requestId,
          details,
        },
      });
    }

    if (isAppError(error)) {
      const level = error.status >= 500 ? 'error' : 'warn';
      logger[level]('request failed', {
        requestId,
        path: safeUrl(req.url),
        method: req.method,
        code: error.code,
        status: error.status,
        message: error.message,
      });
      return reply.status(error.status).send({
        error: {
          code: error.code,
          message: error.expose ? error.message : '服务内部错误，请稍后重试',
          requestId,
          ...(error.expose && error.details !== undefined ? { details: error.details } : {}),
        },
      });
    }

    // Fastify 内建 / 插件错误（body 解析失败、路由不存在、限流等）
    // 注意：@fastify/rate-limit 等插件抛出的可能是带 statusCode 的普通对象，
    // 也可能是形如 { error: { code } } 的裸响应体，都要兜住，不能只靠 instanceof。
    const raw = error as {
      statusCode?: unknown;
      message?: unknown;
      error?: { code?: unknown; message?: unknown };
    };

    let statusCode =
      typeof raw?.statusCode === 'number' ? raw.statusCode : undefined;

    // 兜底：识别插件直接抛出的错误响应体结构（如限流）
    if (statusCode === undefined && raw?.error && typeof raw.error === 'object') {
      if (raw.error.code === 'RATE_LIMITED') statusCode = 429;
    }

    if (statusCode && statusCode >= 400 && statusCode < 500) {
      const pluginMessage =
        typeof raw.error?.message === 'string'
          ? raw.error.message
          : typeof raw.message === 'string' && raw.message.length > 0
            ? raw.message
            : undefined;

      const message =
        pluginMessage ??
        (statusCode === 429 ? '请求过于频繁，请稍后再试' : '请求不合法');

      logger.warn('client error', { requestId, path: safeUrl(req.url), status: statusCode, message });

      return reply.status(statusCode).send({
        error: {
          code:
            statusCode === 404
              ? 'NOT_FOUND'
              : statusCode === 429
                ? 'RATE_LIMITED'
                : statusCode === 413
                  ? 'PAYLOAD_TOO_LARGE'
                  : 'VALIDATION_FAILED',
          message: statusCode === 404 ? '接口不存在' : message,
          requestId,
        },
      });
    }

    logger.error('unhandled exception', {
      requestId,
      path: safeUrl(req.url),
      method: req.method,
      // 兜底序列化：兼容非 Error 对象，避免日志出现 [object Object]
      message: error instanceof Error ? error.message : safeStringify(error),
      stack: error instanceof Error ? error.stack : undefined,
    });

    return reply.status(500).send({
      error: { code: 'INTERNAL', message: '服务内部错误，请稍后重试', requestId },
    });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `接口不存在：${req.method} ${req.url}`, requestId: req.id },
    });
  });
}

/**
 * 安全序列化任意抛出值。
 * 插件可能抛出普通对象（非 Error），直接 String() 会变成 [object Object]，
 * 排障时完全无用，这里尽量取出有意义的信息。
 */
function safeStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);

  const obj = value as Record<string, unknown>;
  if (typeof obj.message === 'string') return obj.message;

  try {
    const json = JSON.stringify(value);
    // JSON.stringify 对循环引用抛错，对函数/undefined 返回 undefined
    if (json && json !== '{}') return json.slice(0, 500);
  } catch {
    /* 循环引用，走下面的键名兜底 */
  }

  try {
    const keys = Object.keys(obj);
    return keys.length > 0 ? `{${keys.join(',')}}` : Object.prototype.toString.call(value);
  } catch {
    return '[unstringifiable]';
  }
}

export { AppError };
