/**
 * PWA 注册与「安装到桌面」提示。
 *
 * ## 为什么值得做（以及为什么先做这一平台）
 *
 * 用户提出的原话是「从『打开网页』到『随手一甩』」。系统级入口有三条路：
 * 右键菜单、浏览器扩展、PWA。三者里**只有 PWA 是零分发成本的**——
 * 没有安装包、没有商店审核，一套 manifest 就能同时覆盖
 * Windows / macOS / Android / iOS 的「安装」与「分享到」。
 *
 * 所以先做 PWA 验证需求：如果装了的人真的用它发文件，
 * 再投入做右键菜单（只覆盖 Windows、要安装器）与扩展（要商店审核）。
 *
 * ## 三条刻意不做的事
 *
 * 1. **不在开发环境注册 SW**：vite 的 HMR 与 SW 缓存会打架，
 *    而且调试「改了没生效」会浪费掉半天。
 * 2. **不拦截 beforeinstallprompt 自动弹窗**：浏览器原生那条小横幅
 *    出现得突兀且文案不可控。这里只在**用户刚成功发完一次**之后问一次——
 *    那时候他才刚体会到「这东西有用」。
 * 3. **不缓存任何业务数据**（见 public/sw.js）：这是产品承诺，不是性能取舍。
 */

const SW_URL = '/sw.js';
const INSTALL_DISMISSED_KEY = 'yankdrop.installDismissed';

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/** 全局单例：beforeinstallprompt 只会触发一次，晚了就再也拿不到 */
let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<(available: boolean) => void>();

export function initPwa(): void {
  /*
   * 开发环境不注册 SW。
   *
   * import.meta.env.PROD 而不是 NODE_ENV：vite 的 dev 与 preview
   * 都是 development 语义，只有 build 出来才是真生产。
   */
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register(SW_URL).catch(() => {
        /*
         * 注册失败不打扰用户：SW 只影响「可安装」与「离线页」，
         * 而这两件事失败时页面本身照样能用。为它弹错误提示是本末倒置。
         */
      });
    });
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    // 阻止浏览器自己弹那条横幅，改由我们在合适的时机问
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    listeners.forEach((fn) => fn(true));
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    listeners.forEach((fn) => fn(false));
  });
}

/** 订阅「能不能安装」的状态变化。组件卸载时务必调用返回的函数 */
export function onInstallAvailability(fn: (available: boolean) => void): () => void {
  listeners.add(fn);
  fn(deferredPrompt !== null);
  return () => {
    listeners.delete(fn);
  };
}

/** 用户是否明确关掉过安装提示（关过就不再问，尊重一次拒绝） */
export function installDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return true;
  }
}

export function dismissInstall(): void {
  try {
    localStorage.setItem(INSTALL_DISMISSED_KEY, '1');
  } catch {
    /* 隐私模式：忽略 */
  }
}

/**
 * 触发安装。
 *
 * 返回 'unavailable' 时说明浏览器没给过 beforeinstallprompt——
 * iOS Safari 从不给（只能手动「分享 → 添加到主屏幕」），
 * 所以调用方必须准备好那句手动指引，而不能只说「安装失败」。
 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt) return 'unavailable';
  await deferredPrompt.prompt();
  const choice = await deferredPrompt.userChoice;
  deferredPrompt = null;
  listeners.forEach((fn) => fn(false));
  return choice.outcome;
}

/** 是否已经在「安装后」的独立窗口里运行 */
export function isStandalone(): boolean {
  if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  // iOS Safari 的老写法
  return Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
}
