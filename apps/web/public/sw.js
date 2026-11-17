/**
 * YankDrop 的 Service Worker（PWA 的最小可用版本）。
 *
 * ## 它做了什么，没做什么
 *
 * **做**：让应用可以被「安装到桌面」、被系统分享菜单当作目标（share_target），
 * 并在离线时给一个诚实的说明页——而不是浏览器的「没有网络」恐龙页。
 *
 * **不做**：不缓存 API 响应、不缓存文件字节。
 *
 * 为什么刻意不缓存业务数据：这个产品的核心承诺是「到期即销毁」。
 * 一旦 Service Worker 把文件或元数据缓存进本地，那个承诺就有了例外——
 * 用户会以为「6 小时后没了」，而设备上其实还躺着一份。
 * 一个连自己「不做缓存」都守不住的传输工具，没有资格说不留底。
 *
 * 因此这里只做两件事：
 * 1. 预缓存「外壳」（HTML 骨架 + 图标），让 installed 状态下的冷启动不白屏
 * 2. 网络优先、失败时给离线页——**只对导航请求**
 *
 * ## 为什么不引 Workbox
 *
 * 这个 SW 一共几十行，规则简单到可以一眼看完。引一个框架进来，
 * 换来的是「哪些路由被缓存了」需要读文档才知道——而在这个产品里，
 * 「哪些东西被存在了本地」必须是一眼可知的事实。
 */

const VERSION = 'v2';
const SHELL_CACHE = `yankdrop-shell-${VERSION}`;
/**
 * 导航页缓存（/download 的离线副本）。**必须带版本号**：
 * 它缓存的是 HTML 外壳，站点发版后旧外壳还在浏览器里——
 * 不换版本号就永远取不到新页（这正是 v1 里它「从不被清理」的原因）。
 */
const NAV_CACHE = `yankdrop-nav-pages-${VERSION}`;
const OFFLINE_URL = '/offline.html';

/** 外壳资源：只有这些进缓存 */
const SHELL_ASSETS = [
  OFFLINE_URL,
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      /*
       * 逐个 add 而不是 addAll：addAll 是「全成功或全失败」，
       * 一个图标 404 就会让整个 install 失败，SW 永远装不上，
       * 而用户看到的是「安装按钮点了没反应」。
       */
      .then((cache) => Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      /*
       * 清掉本 SW 拥有的全部旧版本缓存：
       * - yankdrop-shell-*（旧外壳）
       * - yankdrop-nav-pages-*（旧导航页）
       * 两者都以版本号结尾，规则是「除当前版本外全删」。
       * v1 只清 shell 是一个泄漏：nav-pages 永远留在设备上，还永远取不到新版本。
       */
      const keys = await caches.keys();
      const owned = ['yankdrop-shell-', 'yankdrop-nav-pages-'];
      await Promise.all(
        keys
          .filter((k) => owned.some((p) => k.startsWith(p)) && k !== SHELL_CACHE && k !== NAV_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // 只处理同源；跨域（字体、CDN）交给浏览器默认行为
  if (url.origin !== self.location.origin) return;

  /*
   * API 一律**不拦**。
   *
   * 这一条是整个文件里最重要的一行：任何对 /api 的缓存都会让
   * 「传输已销毁」这件事在客户端变成一句不确定的话。
   * 让它直接走网络，失败就是失败——诚实比可用性重要。
   */
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;

  /**
   * 导航请求：网络优先，失败给离线页。
   *
   * 为什么不是「缓存优先」：这是单页应用，改动会随发版生效；
   * 缓存优先后用户可能连续几天看到旧版本，而我们没有任何提示手段。
   * 网络优先只在真离线时才损失体验，那正是离线页要处理的情况。
   */
  /*
   * 下载页（/download）是「更新提示页」的落点：用户可能在装好 PWA 后
   * 离线打开它看版本说明/二维码。因此对它单独留一份导航缓存——
   * 只在**用户实际访问过一次**之后才有缓存，不是提前塞一份可能过期的页面。
   * 缓存的只是页面外壳（HTML），不含任何传输数据，与「不留底」承诺不冲突。
   */
  const isDownloadPage = url.pathname === '/download';

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(request);
          if (isDownloadPage && res.ok) {
            const cache = await caches.open(NAV_CACHE);
            void cache.put('/download', res.clone());
          }
          return res;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          // 下载页命中自己的缓存就返回它，离线也能看版本说明与二维码。
          if (isDownloadPage) {
            const nav = await caches.open(NAV_CACHE);
            const page = await nav.match('/download');
            if (page) return page;
          }
          const offline = await cache.match(OFFLINE_URL);
          return (
            offline ??
            new Response('离线，且离线页没有缓存。请联网后重试。', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }
      })(),
    );
    return;
  }

  /** 静态资源（图标、字体等）：缓存优先，命中就返回，同时后台更新 */
  if (url.pathname.startsWith('/icons/') || url.pathname === '/favicon.svg') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const hit = await cache.match(request);
        if (hit) {
          // 后台刷新，不阻塞当前请求
          void fetch(request)
            .then((res) => (res.ok ? cache.put(request, res.clone()) : undefined))
            .catch(() => undefined);
          return hit;
        }
        try {
          const res = await fetch(request);
          if (res.ok) void cache.put(request, res.clone());
          return res;
        } catch {
          return new Response('', { status: 504 });
        }
      })(),
    );
  }
});

/**
 * 分享目标（share_target）的 POST 处理。
 *
 * 系统分享面板把内容 POST 到 /share-target，但 SPA 无法直接处理 POST 表单。
 * 标准做法：SW 接住这个 POST，把内容塞进 Cache 存一个临时条目，
 * 然后 303 重定向到一个 GET 页面，由页面从缓存里把内容取出来。
 *
 * **这个临时条目必须在页面取走后立刻删掉**——它里面是用户的内容
 * （可能是一段文字，也可能是文件），留在 Cache 里就违反了「不留底」。
 * 页面通过 `?shared=1` 知道自己该来取，取完调 delete。
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/share-target') return;

  event.respondWith(
    (async () => {
      try {
        const formData = await event.request.formData();
        const text = String(formData.get('text') ?? '');
        const title = String(formData.get('title') ?? '');
        const link = String(formData.get('url') ?? '');
        const files = formData.getAll('files').filter((f) => f instanceof File);

        /*
         * 只处理「一段文本 / 一个链接」。
         *
         * 文件分享需要把 File 对象传进页面，而 Cache API 只能存 Response——
         * 把一个文件绕道缓存再取回，等于把用户的内容额外落一份在磁盘上。
         * 这里明确拒绝，并让页面告诉用户「请在应用内拖文件」，
         * 比静默丢文件好得多。
         */
        if (files.length > 0) {
          return Response.redirect('/share-target?unsupported=files', 303);
        }

        const payload = [title, text, link].filter(Boolean).join('\n').trim();
        const cache = await caches.open('yankdrop-share');
        await cache.put(
          '/__shared',
          new Response(JSON.stringify({ text: payload }), {
            headers: { 'Content-Type': 'application/json' },
          }),
        );
        return Response.redirect('/share-target?shared=1', 303);
      } catch {
        return Response.redirect('/share-target?failed=1', 303);
      }
    })(),
  );
});

/** 页面取走分享内容后通知 SW 删除临时条目 */
self.addEventListener('message', (event) => {
  if (event.data?.type === 'yankdrop:clear-shared') {
    event.waitUntil(caches.delete('yankdrop-share'));
  }
});

/* ── Web Push ──────────────────────────────────────────────
 * 服务端把 {title, body, url, tag} 作为 JSON 载荷推来。
 * 这里只做「显示通知」，不碰缓存、不碰业务数据——与文件头「不缓存业务数据」的承诺一致。
 * 载荷解析失败时静默：推送是附属通道，绝不能因为一条坏消息让 SW 报错。
 */
self.addEventListener('push', (event) => {
  let data = {};
  try {
    if (event.data) data = event.data.json();
  } catch {
    /* 非法 JSON：仍显示一条通用通知，总比静默丢失强 */
  }
  const title = data.title || '拽一下';
  const options = {
    body: data.body || '你有一条新消息',
    tag: data.tag || undefined,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/** 点击通知：聚焦已开的页面，没有就新开，并跳到通知带的站内路径 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) client.navigate(target);
          return;
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});

