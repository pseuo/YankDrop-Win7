/**
 * API 客户端：类型化 fetch 封装
 * - Base URL 走环境变量，默认走 Vite 代理的同源 /api
 * - 访问令牌只存内存（绝不落 localStorage / URL）
 * - 401 自动刷新一次并重放原请求；刷新失败则清空会话并通知上层
 * - 4xx 不重试；5xx 与网络错误最多重试 3 次（指数退避）
 */

const BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }

  get isNetwork() {
    return this.status === 0;
  }
  get isUnauthorized() {
    return this.status === 401;
  }
  get isRetryable() {
    return this.status >= 500;
  }
}

/* ── 内存会话 ── */
let accessToken: string | null = null;
let onSessionLost: (() => void) | null = null;
let refreshInFlight: Promise<boolean> | null = null;

export function setAccessToken(token: string | null) {
  accessToken = token;
}
export function getAccessToken() {
  return accessToken;
}
export function onAuthFailure(handler: () => void) {
  onSessionLost = handler;
}

/* ── 错误映射：后端错误 → 可读文案 ── */
const FRIENDLY_BY_CODE: Record<string, string> = {
  UNAUTHORIZED: '登录已过期，请重新登录',
  FORBIDDEN: '没有权限执行这个操作',
  NOT_FOUND: '找不到了，可能已被删除或过期',
  CONFLICT: '当前状态不允许这个操作',
  VALIDATION_FAILED: '输入内容有问题，请检查后重试',
  PAYLOAD_TOO_LARGE: '文件太大，超出了单次上限',
  RATE_LIMITED: '操作太频繁了，缓一下再试',
  INTERNAL: '服务器开小差了，稍后再试',
  UNAVAILABLE: '该功能暂不可用',
};

export function friendlyMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return '网络已断开，请检查连接后重试';
    // 后端已给出中文文案时优先用它
    if (err.message && /[\u4e00-\u9fa5]/.test(err.message)) return err.message;
    return FRIENDLY_BY_CODE[err.code] ?? '出了点问题，请重试';
  }
  if (err instanceof Error) return err.message;
  return '未知错误';
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  /** 跳过自动附加 Authorization */
  anonymous?: boolean;
  /** 内部使用：标记这是刷新后重放，避免无限循环 */
  _retried?: boolean;
  timeoutMs?: number;
}

function buildUrl(path: string) {
  if (/^https?:\/\//.test(path)) return path;
  return `${BASE_URL}${path}`;
}

/**
 * SSE 订阅地址。
 *
 * EventSource 带不了自定义 Authorization 头，只能把令牌放进 query
 * （服务端 realtime/sse.routes.ts 本来就支持 ?token=）。
 * 代价与取件通行证一样：令牌会进浏览器历史与反代日志。
 * SSE 的订阅对象是「传输记录」不是「文件内容」，风险面比取件通行证小一档，
 * 但仍然是明文，所以只用于有身份的场景——没登录就不订阅。
 */
export function sseUrl(path: string, token: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${buildUrl(path)}${sep}token=${encodeURIComponent(token)}`;
}

async function parseError(res: Response): Promise<ApiError> {
  let code = 'INTERNAL';
  let message = `请求失败 (${res.status})`;
  let requestId: string | undefined;
  let details: unknown;

  try {
    const body = await res.json();
    if (body?.error) {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
      requestId = body.error.requestId;
      details = body.error.details;
    }
  } catch {
    // 非 JSON 响应（网关错误页等），保留默认文案
  }

  return new ApiError(res.status, code, message, requestId, details);
}

/**
 * 主动恢复会话（应用启动时调用）。
 * 复用同一个单飞 Promise，避免与首屏其他请求并发轮转令牌。
 * 成功后返回新的访问令牌，失败返回 null。
 */
export async function restoreSession(): Promise<string | null> {
  const ok = await refreshSession();
  return ok ? accessToken : null;
}

async function refreshSession(): Promise<boolean> {
  // 单飞：并发请求共享同一次刷新，避免多个请求同时轮转令牌
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const res = await fetch(buildUrl('/api/auth/refresh'), {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { accessToken: string };
      accessToken = data.accessToken;
      return true;
    } catch {
      return false;
    } finally {
      // 留一点余量再放开，让同一批并发请求都复用这次结果
      setTimeout(() => {
        refreshInFlight = null;
      }, 200);
    }
  })();

  return refreshInFlight;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, anonymous, _retried, timeoutMs = 30_000, headers, ...rest } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const finalHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(headers as Record<string, string> | undefined),
  };

  if (!anonymous && accessToken) {
    finalHeaders.Authorization = `Bearer ${accessToken}`;
  }

  let res: Response;
  try {
    res = await fetch(buildUrl(path), {
      ...rest,
      headers: finalHeaders,
      credentials: 'include',
      signal: controller.signal,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(0, 'TIMEOUT', '请求超时，请检查网络后重试');
    }
    throw new ApiError(0, 'NETWORK', '网络连接失败');
  }
  clearTimeout(timer);

  // 401：尝试刷新一次，然后重放（刷新接口自身不参与，避免死循环）
  if (res.status === 401 && !anonymous && !_retried && !path.includes('/api/auth/refresh')) {
    const refreshed = await refreshSession();
    if (refreshed) {
      return request<T>(path, { ...options, _retried: true });
    }
    onSessionLost?.();
    throw await parseError(res);
  }

  if (!res.ok) {
    throw await parseError(res);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** 5xx / 网络错误退避重试；4xx 永不重试 */
async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retryable =
        err instanceof ApiError ? err.isRetryable || err.isNetwork : false;
      if (!retryable || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
  }
  throw lastErr;
}

export const api = {
  get: <T>(path: string, opts?: RequestOptions) =>
    withRetry(() => request<T>(path, { ...opts, method: 'GET' })),

  post: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    // POST 只在网络错误时重试（避免重复创建）
    request<T>(path, { ...opts, method: 'POST', body }),

  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: 'PATCH', body }),

  del: <T>(path: string, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: 'DELETE' }),
};

/** 生成与后端一致的接口路径，避免散落硬编码 */
export const endpoints = {
  login: '/api/auth/login',
  register: '/api/auth/register',
  refresh: '/api/auth/refresh',
  logout: '/api/auth/logout',
  me: '/api/auth/me',
  profile: '/api/auth/profile',
  changePassword: '/api/auth/change-password',
  exportData: '/api/auth/export',
  deleteAccount: '/api/auth/delete',
  capabilities: '/api/auth/capabilities',
  forgotPassword: '/api/auth/forgot-password',
  resetPassword: '/api/auth/reset-password',
  sessions: '/api/auth/sessions',
  transfers: '/api/transfers',
  /** 常用收件人（A5）：只返回本人历史里投过的邮箱 */
  transferRecipients: '/api/transfers/recipients',
  transfer: (id: string) => `/api/transfers/${id}`,
  transferStatus: (id: string) => `/api/transfers/${id}`,
  /** SSE 订阅：状态变化实时推给发送方页面（令牌走 query，见 sseUrl） */
  transferStream: (id: string) => `/api/transfers/${id}/stream`,
  degrade: (id: string) => `/api/transfers/${id}/degrade`,
  receive: (code: string) => `/api/receive/${code}`,
  /** 定向链接的准入探针（A1）：只回两个布尔，不含任何内容信息 */
  receiveGate: (code: string) => `/api/receive/${code}/gate`,
  /** 换取件通行证（A1）：原生下载带不上 Authorization，只能放 URL */
  receivePass: (code: string) => `/api/receive/${code}/pass`,
  receiveUnlock: (code: string) => `/api/receive/${code}/unlock`,
  acceptReceive: (code: string) => `/api/receive/${code}/accept`,
  receiveDownloaded: (code: string) => `/api/receive/${code}/downloaded`,
  receiveVerify: (code: string) => `/api/receive/${code}/verify`,
  receiveReport: (code: string) => `/api/receive/${code}/report`,
  extendTransfer: (id: string) => `/api/transfers/${id}/extend`,
  /** 提前删除（撤回）：服务端先删实体再改状态 */
  deleteTransfer: (id: string) => `/api/transfers/${id}`,
  /* ── 局域网房间 ── */
  lanRooms: '/api/lan/rooms',
  lanRoom: (code: string) => `/api/lan/rooms/${code}`,
  lanJoin: (code: string) => `/api/lan/rooms/${code}/join`,
  lanFiles: (code: string) => `/api/lan/rooms/${code}/files`,
} as const;

/**
 * 开放 API 与设备在场（B 组）。
 *
 * 与上面那组分开是因为它们回答的是「新入口」这一类需求：
 * - tokens / nearby 是**前台会话**管理的资源（设置页、局域网页用）
 * - v1 是**别人**（脚本 / CI）调我们的入口，前端不消费它
 */
export const newEntryEndpoints = {
  /* 个人访问令牌：用前台会话管理，令牌本身用来调 /api/v1 */
  tokens: '/api/auth/tokens',
  token: (id: string) => `/api/auth/tokens/${id}`,
  /* 用量周报（C 组） */
  weeklyDigest: '/api/auth/weekly-digest',
  weeklyDigestPreview: '/api/auth/weekly-digest/preview',
  /* 同网设备在场 */
  heartbeat: '/api/presence/heartbeat',
  nearby: '/api/presence/nearby',
  presenceDevice: (id: string) => `/api/presence/devices/${id}`,
  /* Web Push 订阅 */
  pushConfig: '/api/push/config',
  pushSubscribe: '/api/push/subscribe',
  pushUnsubscribe: '/api/push/unsubscribe',
  /* 桌面客户端更新通道：纯拉取，服务端不接收任何上报 */
  clientRelease: '/api/client/release',
} as const;
