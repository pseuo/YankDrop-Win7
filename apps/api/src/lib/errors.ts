/**
 * 类型化错误体系。
 * 服务层抛 AppError 子类，控制器不用关心 HTTP 细节，
 * 由全局错误处理器统一映射为规范化 JSON 响应。
 */

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INTERNAL'
  | 'UNAVAILABLE';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
};

/**
 * 这几个码的文案是「给人照着做」的，5xx 也要原样透出。
 * 例如「后台未启用：请配置 ADMIN_EMAIL」——模糊成「服务内部错误」等于把可排查信息删了。
 */
const EXPOSE_EVEN_IF_5XX: ReadonlySet<ErrorCode> = new Set(['UNAVAILABLE']);

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;
  readonly expose: boolean;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
    // 5xx 一律对外模糊化，避免泄露内部细节；UNAVAILABLE 例外（见上）
    this.expose = this.status < 500 || EXPOSE_EVEN_IF_5XX.has(code);
  }
}

export const Errors = {
  validation: (message: string, details?: unknown) =>
    new AppError('VALIDATION_FAILED', message, details),
  unauthorized: (message = '请先登录') => new AppError('UNAUTHORIZED', message),
  forbidden: (message = '没有权限执行该操作') => new AppError('FORBIDDEN', message),
  notFound: (message = '资源不存在') => new AppError('NOT_FOUND', message),
  conflict: (message: string) => new AppError('CONFLICT', message),
  tooLarge: (message: string) => new AppError('PAYLOAD_TOO_LARGE', message),
  rateLimited: (message = '操作过于频繁，请稍后再试') =>
    new AppError('RATE_LIMITED', message),
  internal: (message = '服务内部错误') => new AppError('INTERNAL', message),
  /** 功能未启用 / 依赖缺失：503 + 原文案，让运维知道该改哪里 */
  unavailable: (message: string) => new AppError('UNAVAILABLE', message),
};

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
