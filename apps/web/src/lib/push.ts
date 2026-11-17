/**
 * Web Push 订阅（浏览器侧）。
 *
 * 设计取舍：
 * 1. **不自动请求通知权限**。权限弹窗只在用户主动点「开启推送」时触发——
 *    一进站就弹权限是反面模式，用户只会条件反射地拒绝，之后再也打不开。
 * 2. 订阅状态以**浏览器 PushSubscription 为准**，localStorage 只存「用户意愿」。
 *    因为订阅可能被浏览器自己清掉（清站点数据 / 改权限），服务端记录会变陈旧；
 *    每次开启都重新读一次实际订阅，能顺带自愈。
 * 3. 公钥从服务端取（`/api/push/config`），不写进前端 env——
 *    前端 env 与后端 env 是两份文件，写死会出现「前端拿 A 公钥、后端用 B 私钥」的错位。
 */

export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
}

/** 用户意愿的本地标记。真正有没有订阅，以浏览器为准 */
const CONSENT_KEY = 'yankdrop.pushConsent';

export function isPushSupported(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function pushConsent(): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === '1';
  } catch {
    return false;
  }
}

function setConsent(on: boolean): void {
  try {
    if (on) localStorage.setItem(CONSENT_KEY, '1');
    else localStorage.removeItem(CONSENT_KEY);
  } catch {
    /* 隐私模式：忽略，订阅本身仍然生效 */
  }
}

/** VAPID 公钥（base64url）→ Uint8Array。pushManager.subscribe 要的是原始字节 */
function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

async function fetchConfig(): Promise<PushConfig> {
  const res = await fetch('/api/push/config');
  if (!res.ok) return { enabled: false, publicKey: null };
  return (await res.json()) as PushConfig;
}

/** UA 摘要：只取关键片段给设置页显示「哪台设备」，不做完整解析 */
function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /Windows/i.test(ua)
    ? 'Windows'
    : /Android/i.test(ua)
      ? 'Android'
      : /iPhone|iPad|iOS/i.test(ua)
        ? 'iOS'
        : /Mac/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '未知系统';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '浏览器';
  return `${os} · ${browser}`;
}

export type SubscribeResult =
  | 'subscribed'
  | 'unsupported'
  | 'disabled'
  | 'permission-denied'
  | 'failed';

/**
 * 开启推送。调用前应先确认已登录（未登录的订阅没有归属，服务端会拒绝上报）。
 * 权限被拒时返回 'permission-denied'——调用方据此提示用户去浏览器设置里放行。
 */
export async function subscribePush(
  post: (path: string, body?: unknown) => Promise<unknown>,
): Promise<SubscribeResult> {
  if (!isPushSupported()) return 'unsupported';
  const config = await fetchConfig();
  if (!config.enabled || !config.publicKey) return 'disabled';

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return 'permission-denied';

    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey) as BufferSource,
    });

    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return 'failed';

    await post('/api/push/subscribe', {
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      deviceLabel: deviceLabel(),
    });

    setConsent(true);
    return 'subscribed';
  } catch {
    return 'failed';
  }
}

/** 关闭推送：退订浏览器订阅 + 通知服务端删除。失败也清本地意愿（宁可少推，不骚扰） */
export async function unsubscribePush(
  post: (path: string, body?: unknown) => Promise<unknown>,
): Promise<void> {
  setConsent(false);
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe();
      try {
        await post('/api/push/unsubscribe', { endpoint });
      } catch {
        /* 服务端删除失败：浏览器已退订，不会再收到，服务端那条是死订阅，下次发送自动清理 */
      }
    }
  } catch {
    /* 退订失败不打扰用户 */
  }
}
