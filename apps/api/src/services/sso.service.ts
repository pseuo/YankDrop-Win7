/**
 * 第三方 SSO（OIDC 授权码模式，NEW-7）。
 *
 * 形态选择：**code flow + userinfo**，不在服务端校验 id_token 签名。
 * 理由：校验 id_token 需要维护 JWKS 缓存与 kid 轮换逻辑，而它的全部价值
 * （「拿到的人确实是从 IdP 来的」）由「先换 access_token 再取 userinfo」同样提供——
 * access_token 是用 client_secret 从 token endpoint 换来的，中间人拿不到。
 * 这是 OIDC 规范允许的轻量形态，与企业内 Keycloak / Auth0 均兼容。
 *
 * state 防护：内存表、10 分钟 TTL、一次性（用后即删）。多副本部署时
 * 「发起与回调落在不同副本」会拿到未知 state——这种情况回调直接失败，
 * 用户重试即可；要跨副本请把 state 放共享存储（目前单副本部署，不做）。
 */
import { logger } from '../lib/logger.js';
import { config } from '../lib/env.js';

export interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
}

export interface SsoUserInfo {
  /** IdP 鉴定过的邮箱。SSO 建账号与找人的唯一锚点 */
  email: string;
  /** IdP 里的显示名；取不到时用邮箱本地部分 */
  name: string | null;
  /** IdP 侧的用户标识。同邮箱更换 IdP 账号时它可能不同，这里只作日志参考 */
  sub: string;
}

const DISCOVERY_TTL_MS = 60 * 60_000;
const STATE_TTL_MS = 10 * 60_000;
const HTTP_TIMEOUT_MS = 8_000;

let discoveryCache: { at: number; data: OidcDiscovery } | null = null;

/** 发起过的授权请求：state → 发起时刻。一次性、过期清理 */
const pendingStates = new Map<string, number>();
/** state 对应的登录后回跳路径（站内相对路径） */
const stateNext = new Map<string, string>();

export function ssoEnabled(): boolean {
  return config.sso.enabled;
}

function assertConfig(): { issuer: string; clientId: string; clientSecret: string } {
  if (!config.sso.enabled) throw new Error('SSO 未启用');
  return {
    issuer: config.sso.issuer!.replace(/\/$/, ''),
    clientId: config.sso.clientId!,
    clientSecret: config.sso.clientSecret!,
  };
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function discovery(): Promise<OidcDiscovery> {
  const cached = discoveryCache;
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.data;

  const { issuer } = assertConfig();
  const raw = (await fetchJson(`${issuer}/.well-known/openid-configuration`)) as Record<
    string,
    unknown
  >;
  const data: OidcDiscovery = {
    authorization_endpoint: String(raw.authorization_endpoint ?? ''),
    token_endpoint: String(raw.token_endpoint ?? ''),
    userinfo_endpoint: String(raw.userinfo_endpoint ?? ''),
  };
  for (const [key, value] of Object.entries(data)) {
    if (!value) throw new Error(`OIDC Discovery 缺少 ${key}`);
  }
  discoveryCache = { at: Date.now(), data };
  return data;
}

/**
 * 生成 authorize 跳转地址，并把 state 登记为待消费。
 * next 是登录成功后前端要回的本地路径（只接受站内路径，防开放跳转）。
 */
export async function buildAuthorizeUrl(redirectUri: string, next: string): Promise<string> {
  const { issuer, clientId } = assertConfig();
  const endpoints = await discovery();

  // 清一清过期的 state，避免 map 无限增长（发起频率低，线性清理足够）
  const now = Date.now();
  for (const [key, at] of pendingStates) {
    if (now - at > STATE_TTL_MS) {
      pendingStates.delete(key);
      stateNext.delete(key);
    }
  }

  const state = crypto.randomUUID() + crypto.randomUUID();
  pendingStates.set(state, now);
  stateNext.set(state, next.startsWith('/') && !next.startsWith('//') ? next : '/');

  const url = new URL(endpoints.authorization_endpoint);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', config.sso.scopes);
  url.searchParams.set('state', state);
  void issuer;
  logger.info('sso authorize started', { next });
  return url.toString();
}

/** 取走 next（一次性）。与 state 同生命周期 */
function consumeNext(state: string): string {
  const next = stateNext.get(state);
  stateNext.delete(state);
  return next ?? '/';
}

/** state 校验（一次性）：未知 / 过期都按失败处理 */
export function consumeState(state: string): string | null {
  const at = pendingStates.get(state);
  if (at === undefined) return null;
  pendingStates.delete(state);
  if (Date.now() - at > STATE_TTL_MS) return null;
  return consumeNext(state);
}

export async function exchangeCode(
  code: string,
  redirectUri: string,
): Promise<{ accessToken: string }> {
  const { token_endpoint } = await discovery();
  const { clientId, clientSecret } = assertConfig();

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) {
    logger.warn('sso token exchange failed', { status: res.status });
    throw new Error(`token endpoint HTTP ${res.status}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('token endpoint 未返回 access_token');
  return { accessToken: data.access_token };
}

export async function fetchUserInfo(accessToken: string): Promise<SsoUserInfo> {
  const { userinfo_endpoint } = await discovery();
  const raw = (await fetchJson(userinfo_endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })) as Record<string, unknown>;

  const email = typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : '';
  if (!email || !email.includes('@')) {
    throw new Error('IdP 未返回可用邮箱（检查 SSO_SCOPES 是否包含 email）');
  }
  return {
    email,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    sub: String(raw.sub ?? ''),
  };
}

/** 测试用：清空内部缓存与 state 表 */
export function resetSsoForTest() {
  discoveryCache = null;
  pendingStates.clear();
  stateNext.clear();
}
