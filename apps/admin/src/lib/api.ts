/**
 * 后台 API 客户端。
 *
 * 与前台 `apps/web/src/lib/api.ts` 的差别，全是「后台更简单」造成的：
 * - **没有刷新令牌**：后台令牌 2 小时、不续命，过期就回登录页。
 *   少了刷新重放那一整段，也少了「刷新失败」这类需要推理的状态。
 * - **令牌存 sessionStorage**：后台没有「不落盘」的硬要求（它不是给终端用户用的），
 *   而 sessionStorage 的语义恰好合适——关掉标签页即失效，跨标签页也不共享。
 * - **401 一律直接登出**：后台不存在「刷新一下继续」的路径，绕一圈只会掩盖问题。
 */
import type {
  AdminBanner,
  AdminClientNotice,
  AdminClientNoticeList,
  AuditDelivery,
  AuditDeliveryPage,
  AuditWebhook,
  AuditWebhookInput,
  AuditWebhookPatch,
  CreatedAuditWebhook,
  AdminBannerList,
  AdminOverview,
  AdminReport,
  AdminReportPage,
  AdminSession,
  AdminStorageSetting,
  AdminStorageView,
  AdminSystem,
  AdminTransferPage,
  AdminUser,
  AdminUserDetail,
  AdminUserPage,
  BannerSlot,
  Invite,
  ReportKind,
  ReportStatus,
  ResolveReportInput,
  SiteSettings,
  StorageTestResult,
  UpdateSiteSettingsInput,
  UpdateStorageSettingInput,
  UploadBannerImageResult,
  UpsertBannerInput,
  UpsertClientNoticeInput,
} from '@yankdrop/shared';

const BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');
const TOKEN_KEY = 'yd.admin.token';

export class AdminApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
  }

  get isUnauthorized() {
    return this.status === 401;
  }
  get isDisabled() {
    // 后台未配置（503 且文案指明未启用）
    return this.status === 503;
  }
}

let token: string | null = sessionStorage.getItem(TOKEN_KEY);
let onUnauthorized: (() => void) | null = null;

export function setToken(next: string | null) {
  token = next;
  if (next) sessionStorage.setItem(TOKEN_KEY, next);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export function getToken() {
  return token;
}

export function onUnauthorizedChange(handler: () => void) {
  onUnauthorized = handler;
}

function buildUrl(path: string) {
  return /^https?:\/\//.test(path) ? path : `${BASE_URL}${path}`;
}

async function parseError(res: Response): Promise<AdminApiError> {
  let code = 'INTERNAL';
  let message = `请求失败 (${res.status})`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error) {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
    }
  } catch {
    /* 非 JSON（网关错误页），保留默认文案 */
  }
  return new AdminApiError(res.status, code, message);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** 登录接口用：不带 Authorization */
  anonymous?: boolean;
  timeoutMs?: number;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, anonymous, timeoutMs = 30_000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (!anonymous && token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(buildUrl(path), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new AdminApiError(0, 'TIMEOUT', '请求超时，请检查网络');
    }
    throw new AdminApiError(0, 'NETWORK', '网络连接失败');
  }
  clearTimeout(timer);

  if (res.status === 401 && !anonymous) {
    // 后台没有刷新令牌，401 就是终点：清掉令牌并通知上层回登录页
    setToken(null);
    onUnauthorized?.();
    throw await parseError(res);
  }

  if (!res.ok) throw await parseError(res);

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** 拼 query string：null/undefined/空串一律不出现，避免 `?mode=undefined` 这种脏参数 */
function qs(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    const str = String(value).trim();
    if (str === '') continue;
    search.set(key, str);
  }
  const out = search.toString();
  return out ? `?${out}` : '';
}

/** 把结构化筛选对象转成 query 参数（接口签名保持强类型，内部再摊平） */
function toQuery<T extends object>(filters: T): string {
  return qs({ ...filters } as Record<string, unknown>);
}

export interface TransferFilters {
  search?: string;
  mode?: string;
  status?: string;
  lanOnly?: boolean;
  senderId?: string;
  page?: number;
  pageSize?: number;
}

export interface UserFilters {
  search?: string;
  state?: 'active' | 'disabled';
  page?: number;
  pageSize?: number;
}

export interface ReportFilters {
  status?: ReportStatus;
  /** 票据类型筛选：举报 / 反馈 / 申诉。省略 = 三类混排 */
  kind?: ReportKind;
  page?: number;
  pageSize?: number;
}

/**
 * 本地审计事件（服务端 audit_events 表的一行）。
 *
 * 形状来自 `apps/api/src/repositories/types.ts` 的 AuditEventRecord：
 * 与外送用的 `AuditEvent`（shared 里的那个信封）**不是同一个东西**——
 * 外送信封是 { id, type, occurredAt, payload }，本地留存这行是
 * { id, eventType, payload, createdAt }，字段名不一样，别混用。
 */
export interface LocalAuditEvent {
  id: string;
  /** 事件类型；服务端存的是字符串（如 transfer.completed） */
  eventType: string;
  /** 已脱敏的载荷快照。与外送 payload 完全一致 */
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface LocalAuditEventPage {
  rows: LocalAuditEvent[];
  total: number;
}

export interface LocalAuditEventFilters {
  /** 按事件类型精确过滤；省略 = 不限 */
  eventType?: string;
  page?: number;
  pageSize?: number;
}

export const adminApi = {
  ping: () =>
    request<{ enabled: boolean; service: string }>('/api/admin/ping', { anonymous: true }),

  login: (email: string, password: string) =>
    request<AdminSession>('/api/admin/login', {
      method: 'POST',
      body: { email, password },
      anonymous: true,
    }),

  me: () => request<{ email: string }>('/api/admin/me'),

  overview: () => request<AdminOverview>('/api/admin/overview'),

  transfers: (filters: TransferFilters) =>
    request<AdminTransferPage>(`/api/admin/transfers${toQuery(filters)}`),

  revokeTransfer: (id: string) =>
    request<unknown>(`/api/admin/transfers/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),

  users: (filters: UserFilters) => request<AdminUserPage>(`/api/admin/users${toQuery(filters)}`),

  user: (id: string) =>
    request<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}`),

  setUserDisabled: (id: string, disabled: boolean) =>
    request<AdminUser>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { disabled },
    }),

  /**
   * 授予 / 收回「永久保存」上传权限。
   *
   * 与 setUserDisabled 打同一个端点但**只传这一个字段**：
   * 服务端只处理传了的字段，所以这次请求不会顺手改动封禁状态。
   */
  setUserCanUploadPermanent: (id: string, canUploadPermanent: boolean) =>
    request<AdminUser>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { canUploadPermanent },
    }),

  system: () => request<AdminSystem>('/api/admin/system'),

  /* ── 站点设置（运行模式切换）── */
  settings: () => request<SiteSettings>('/api/admin/settings'),

  /**
   * 局部更新。
   *
   * 只把**确实存在的字段**放进 body：把 undefined 也序列化进去，
   * 服务端会当成「显式传了 undefined」而无法区分「不动它」——
   * 虽然 JSON.stringify 会丢掉 undefined，但显式挑字段更不容易被将来改动破坏。
   */
  updateSettings: (patch: UpdateSiteSettingsInput) => {
    const body: UpdateSiteSettingsInput = {};
    if (patch.mode !== undefined) body.mode = patch.mode;
    if (patch.inviteRequired !== undefined) body.inviteRequired = patch.inviteRequired;
    if (patch.anonSendEnabled !== undefined) body.anonSendEnabled = patch.anonSendEnabled;
    return request<SiteSettings>('/api/admin/settings', { method: 'PATCH', body });
  },

  /* ── 对象存储配置 ── */
  storage: () => request<AdminStorageView>('/api/admin/storage'),

  /**
   * 保存存储配置（局部更新）。
   *
   * 与 updateSettings 同一条规矩：只把**确实存在**的字段放进 body。
   * 密钥字段留空 = 保持不变（服务端合并）；显式 null = 清除。
   */
  updateStorage: (patch: UpdateStorageSettingInput) => {
    const body: UpdateStorageSettingInput = {};
    if (patch.driver !== undefined) body.driver = patch.driver;
    if (patch.provider !== undefined) body.provider = patch.provider;
    if (patch.endpoint !== undefined) body.endpoint = patch.endpoint;
    if (patch.bucket !== undefined) body.bucket = patch.bucket;
    if (patch.region !== undefined) body.region = patch.region;
    if (patch.accessKey !== undefined) body.accessKey = patch.accessKey;
    if (patch.secretKey !== undefined) body.secretKey = patch.secretKey;
    if (patch.forcePathStyle !== undefined) body.forcePathStyle = patch.forcePathStyle;
    return request<AdminStorageSetting>('/api/admin/storage', { method: 'PATCH', body });
  },

  /** 恢复「跟随部署配置」：删掉后台记录 */
  resetStorage: () => request<{ ok: boolean }>('/api/admin/storage', { method: 'DELETE' }),

  /** 用草稿配置真实探测（建桶 + 写探针），不落库 */
  testStorage: (draft: UpdateStorageSettingInput) =>
    request<StorageTestResult>('/api/admin/storage/test', { method: 'POST', body: draft }),

  /* ── 审计日志外送（C 组）── */
  webhooks: () => request<AuditWebhook[]>('/api/admin/webhooks'),

  createWebhook: (body: AuditWebhookInput) =>
    request<CreatedAuditWebhook>('/api/admin/webhooks', { method: 'POST', body }),

  updateWebhook: (id: string, patch: AuditWebhookPatch) => {
    // 与其它 patch 同一条规矩：只挑有值的键，不把 undefined 序列化进去
    const body: AuditWebhookPatch = {};
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.url !== undefined) body.url = patch.url;
    if (patch.events !== undefined) body.events = patch.events;
    if (patch.enabled !== undefined) body.enabled = patch.enabled;
    return request<AuditWebhook>(`/api/admin/webhooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body,
    });
  },

  rotateWebhookSecret: (id: string) =>
    request<CreatedAuditWebhook>(`/api/admin/webhooks/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
    }),

  deleteWebhook: (id: string) =>
    request<void>(`/api/admin/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  webhookDeliveries: (filters: { webhookId?: string; page?: number; pageSize?: number }) =>
    request<AuditDeliveryPage>(`/api/admin/webhooks/deliveries${toQuery(filters)}`),

  requeueDelivery: (id: string) =>
    request<AuditDelivery>(
      `/api/admin/webhooks/deliveries/${encodeURIComponent(id)}/requeue`,
      { method: 'POST' },
    ),

  /* ── 本地审计事件（与 webhook 外送无关的本地留存）── */

  /**
   * 本地留存的事件流。
   *
   * 与 `webhookDeliveries` 的区别：这份数据**没配 webhook 也存在**——
   * 下游可以没有，「发生过什么」不能只活在日志文件里。
   */
  localAuditEvents: (filters: LocalAuditEventFilters) =>
    request<LocalAuditEventPage>(`/api/admin/audit/events${toQuery(filters)}`),

  /* ── 首页公告 / 广告位 ── */
  banners: (slot?: BannerSlot) =>
    request<AdminBannerList>(`/api/admin/banners${qs({ slot })}`),

  createBanner: (body: UpsertBannerInput) =>
    request<AdminBanner>('/api/admin/banners', { method: 'POST', body }),

  /**
   * 局部更新。
   *
   * 与 updateSettings 同样只挑「确实有值」的键：把 undefined 序列化进去，
   * 服务端会当成「显式传了 undefined」而无法区分「不动它」。
   */
  updateBanner: (id: string, patch: UpsertBannerInput) => {
    const body: UpsertBannerInput = {};
    for (const key of Object.keys(patch) as Array<keyof UpsertBannerInput>) {
      const value = patch[key];
      if (value !== undefined) {
        // 显式 null 是「清空这一列」的有效语义，必须保留
        (body as Record<string, unknown>)[key] = value;
      }
    }
    return request<AdminBanner>(`/api/admin/banners/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body,
    });
  },

  deleteBanner: (id: string) =>
    request<void>(`/api/admin/banners/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /* ── 桌面客户端公告 ── */

  clientNotices: () => request<AdminClientNoticeList>('/api/admin/client-notices'),

  createClientNotice: (body: UpsertClientNoticeInput) =>
    request<AdminClientNotice>('/api/admin/client-notices', { method: 'POST', body }),

  /** 与 updateBanner 同一套「只挑真的传了的键」的规则，undefined 不能进 body */
  updateClientNotice: (id: string, patch: UpsertClientNoticeInput) => {
    const body: UpsertClientNoticeInput = {};
    for (const key of Object.keys(patch) as Array<keyof UpsertClientNoticeInput>) {
      const value = patch[key];
      if (value !== undefined) {
        (body as Record<string, unknown>)[key] = value;
      }
    }
    return request<AdminClientNotice>(`/api/admin/client-notices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body,
    });
  },

  deleteClientNotice: (id: string) =>
    request<void>(`/api/admin/client-notices/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /**
   * 上传公告图片。
   *
   * 走原生 fetch：request<T> 只会 JSON.stringify 请求体，
   * 而这里要发的是**裸二进制**。Content-Type 用文件的真实类型，
   * 服务端会拿文件头再核一遍（见 admin.routes 的 sniffImageMime）。
   */
  uploadBannerImage: async (file: File): Promise<UploadBannerImageResult> => {
    const res = await fetch(
      buildUrl(`/api/admin/banners/upload${qs({ filename: file.name })}`),
      {
        method: 'POST',
        headers: {
          'Content-Type': file.type,
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: file,
      },
    );

    if (res.status === 401) {
      setToken(null);
      onUnauthorized?.();
      throw await parseError(res);
    }
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as UploadBannerImageResult;
  },

  /* ── 内容举报（O4）── */
  reports: (filters: ReportFilters) =>
    request<AdminReportPage>(`/api/admin/reports${toQuery(filters)}`),

  resolveReport: (id: string, body: ResolveReportInput) =>
    request<AdminReport>(`/api/admin/reports/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body,
    }),

  /* ── 邀请码（O2）── */
  invites: () => request<Invite[]>('/api/admin/invites'),

  createInvite: (body: { email?: string; maxUses?: number; ttlHours?: number; sendTo?: string }) =>
    request<{ invite: Invite; mailed: boolean }>('/api/admin/invites', {
      method: 'POST',
      body,
    }),

  revokeInvite: (id: string) =>
    request<Invite>(`/api/admin/invites/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /**
   * 导出走原生 fetch 而不是 request<T>：
   * 响应是 CSV 二进制流，不能被 JSON.parse 走一遍。
   */
  exportCsv: async (filters: TransferFilters) => {
    const res = await fetch(buildUrl(`/api/admin/export${toQuery(filters)}`), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw await parseError(res);
    return res.blob();
  },
};

export function friendlyError(err: unknown): string {
  if (err instanceof AdminApiError) {
    if (err.status === 0) return '网络已断开，请检查连接后重试';
    if (err.isDisabled && err.message) return err.message;
    if (/[\u4e00-\u9fa5]/.test(err.message)) return err.message;
    return '操作失败，请重试';
  }
  if (err instanceof Error) return err.message;
  return '未知错误';
}
