/**
 * 拽一下 浏览器扩展（MV3 service worker）。
 *
 * ## 它为什么值得单独做一个入口
 *
 * 网页版能「先有文件、再选人」，PWA 分享能「先有内容、再选应用」，
 * 而扩展覆盖的是第三种、也是最高频的一种：
 * **「我正在看这个页面 / 这段话，就想把它甩出去」**——
 * 此时切换标签页、找输入框、复制粘贴，是三步多余的劳动。
 *
 * ## 三条安全约束（这个扩展的能力边界）
 *
 * 1. **不申请 host_permissions**。扩展不需要读任何页面的 DOM：
 *    它只在你显式点右键时拿一次 `info.selectionText` / `info.pageUrl`，
 *    这两个是 Chrome 在菜单点击时直接给的，不需要读取权限。
 *    要求「读取所有网站数据」的传输工具，没人敢装。
 * 2. **令牌存在 chrome.storage.local，不存 sync**。sync 会把令牌同步到
 *    你的每一台登录设备——一把为这台机器配的钥匙不该漫游。
 * 3. **令牌只发给用户配置的那个源站**。请求 URL 由设置页写死成 origin + 路径，
 *    不接受任何来自页面内容的 URL 拼接（否则一个恶意页面能教扩展把令牌发给自己）。
 *
 * ## 为什么用 PAT 而不是复用网页会话
 *
 * 扩展拿不到网页的 HttpOnly 刷新 Cookie（那是 httpOnly 的，本来就读不到）。
 * 就算读得到，用「用户的前台会话」意味着扩展被攻破 = 整站账号被接管。
 * PAT 是**可撤销、作用域受限**的那把钥匙，正好为这种场景设计。
 */

/* ─────────────── 存储与请求 ─────────────── */

const KEYS = {
  origin: 'origin',
  token: 'token',
};

/**
 * 读设置。
 *
 * origin 必须是一个干净的公网/内网源：只允许 http(s)，
 * 且**去掉路径**——存成 `https://yank.example.com/hack` 这种东西
 * 会让后面的拼接悄悄指向别的地方。
 */
async function getConfig() {
  const data = await chrome.storage.local.get([KEYS.origin, KEYS.token]);
  const origin = normalizeOrigin(data[KEYS.origin]);
  const token = typeof data[KEYS.token] === 'string' ? data[KEYS.token].trim() : '';
  return { origin, token };
}

function normalizeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

/**
 * 调开放 API。
 *
 * 所有请求都走这一个函数，因此有三件事只在这里做一次：
 * - 令牌只发给 origin（不接受调用方传完整 URL）
 * - 跨源权限在**第一次请求前**按需申请（见 ensureHostPermission）
 * - 401 时清掉本地令牌（它已经无效了，留着只会让后面每次请求都失败）
 * - 错误统一转成可读文案（扩展的报错无处可查，只能弹通知）
 */
async function callApi(path, { method = 'GET', body } = {}) {
  const { origin, token } = await getConfig();
  if (!origin) throw new Error('还没填服务器地址。点扩展图标 → 设置。');
  if (!token) throw new Error('还没填访问令牌。在网页版「设置 → 访问令牌」建一把，贴到扩展设置里。');

  await ensureHostPermission(origin);

  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (res.status === 401) {
    /*
     * 令牌失效（撤销 / 过期 / 被停用）。
     *
     * 立刻清掉本地那份：留着它只会让用户以为「扩展坏了」，
     * 而真实原因是那把钥匙已经不认了。
     */
    await chrome.storage.local.remove(KEYS.token);
    throw new Error('访问令牌已失效（可能被撤销或过期）。请重新创建一把。');
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const message = data?.error?.message ?? `请求失败 (${res.status})`;
    throw new Error(message);
  }
  return data;
}

/**
 * 跨源权限：**检查**，不申请。
 *
 * ## 为什么不能在 SW 里申请
 *
 * `chrome.permissions.request()` 必须在**用户手势**的调用栈里执行。
 * 从 `contextMenus.onClicked` 触发时尚可，但从 popup / options 转发过来的
 * 消息里就已经没有手势了，会直接抛
 * 「This function must be called during a user gesture」。
 *
 * 所以申请放在**设置页点「保存」那一刻**（真实点击），SW 只负责检查。
 * 少了权限时的报错要指路到设置页，而不是说「网络错误」——
 * 后者会让用户去查防火墙，而真实原因是浏览器没给权限。
 *
 * ## 为什么不用 host_permissions 写死
 *
 * 服务器是用户自己部署的，扩展发布时并不知道域名。
 * 写 `["<all_urls>"]` 等于要求「读取你访问的所有网站」——
 * 一个传输工具提这种要求，没人会装。
 */
async function ensureHostPermission(origin) {
  const pattern = `${origin}/*`;
  const has = await chrome.permissions.contains({ origins: [pattern] });
  if (has) return;

  throw new Error(
    `扩展还没有访问 ${origin} 的权限。打开扩展设置页点一次「保存」` +
      `（那一步会向浏览器申请这个站点的权限），然后重试。`,
  );
}

/* ─────────────── 甩内容 ─────────────── */

/**
 * 把一段内容甩过去。
 *
 * 只传**文本**：扩展能拿到的是 URL、选中文字、页面标题，
 * 拿不到「页面本身」（也不该拿）。而把整页 HTML 甩出去，
 * 对方打开看到的是一个来源不明的富文本 —— 那正是钓鱼的形状。
 *
 * 所以这里的口径是：**甩的是「你看到的那几个字」，不是「那个页面」**。
 */
async function yank(text, sourceTitle) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) throw new Error('没有可发送的内容。');

  const transfer = await callApi('/api/v1/transfers', {
    method: 'POST',
    body: {
      // 扩展不做打洞探测，服务端本来也会按中转处理（文本必走中转）
      text: trimmed,
      preferDirect: false,
      // note 记来源，方便对方知道这是从哪来的（也方便你自己回头认）
      ...(sourceTitle ? { note: `来自：${String(sourceTitle).slice(0, 120)}` } : {}),
    },
  });
  return transfer;
}

/** 成功提示：给一个能直接复制链接的通知，而不是只弹个 toast 就没了 */
async function notifyOk(transfer) {
  const { origin } = await getConfig();
  const url = `${origin}/receive/${transfer.code}`;
  const notificationId = `ok-${transfer.id}`;

  chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'icons/icon-128.png',
    title: '已经甩过去了',
    message: `${transfer.code} · 点这里复制接收链接`,
    priority: 2,
    requireInteraction: false,
  });

  /*
   * 通知被点开时把链接写进剪贴板。
   *
   * 为什么不在通知里直接放链接：Chrome 通知无法承载可点击 URL。
   * 而「复制链接」是甩完之后的第一个动作，替用户省掉一次手动操作。
   * 剪贴板写入要 offscreen document（MV3 的限制），这里退一步：
   * 点开通知就把收件页打开到新标签——他也能从地址栏复制。
   */
  chrome.notifications.onClicked.addListener((clicked) => {
    if (clicked !== notificationId) return;
    void chrome.tabs.create({ url });
  });
}

async function notifyErr(err) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon-128.png',
    title: '没甩成功',
    message: String(err?.message ?? err).slice(0, 200),
    priority: 2,
  });
}

/* ─────────────── 右键菜单 ─────────────── */

const MENU = {
  page: 'yank-page',
  selection: 'yank-selection',
  link: 'yank-link',
};

/**
 * 菜单在 onInstalled 与 onStartup 都建一次。
 *
 * 只在 onInstalled 建是不够的：菜单偶尔会因为浏览器更新 / 配置同步
 * 而丢失，用户看到的是「右键菜单不见了」，而他不会想到要重装扩展。
 * 建之前先 removeAll，避免重复注册抛错（Chrome 对重名 id 直接报错）。
 */
async function rebuildMenus() {
  await chrome.contextMenus.removeAll();
  const { origin } = await getConfig();
  const suffix = origin ? '' : '（先在设置里填服务器地址）';

  chrome.contextMenus.create({
    id: MENU.selection,
    title: `拽一下：选中文字${suffix}`,
    contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: MENU.page,
    title: `拽一下：这个页面${suffix}`,
    contexts: ['page'],
  });
  chrome.contextMenus.create({
    id: MENU.link,
    title: `拽一下：这个链接${suffix}`,
    contexts: ['link'],
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  void rebuildMenus();

  /*
   * 只在**首次安装**时把设置页打开一次。
   *
   * 必须判 reason === 'install'：
   * - 'update' 时也打开，等于每次扩展升级都从你手上抢走一个标签页
   * - 更糟的是它会和用户正在做的导航打架（实测：同时导航同一个
   *   扩展页面会让先发起的那个 load 被中断，页面脚本可能只跑了一半）
   *
   * 为什么首次要打开：不填 origin + token 什么都做不了，
   * 而「装完不知道要配置」是这类扩展最常见的死法。
   */
  if (details.reason === 'install') {
    void chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onStartup.addListener(() => {
  void rebuildMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    try {
      switch (info.menuItemId) {
        case MENU.selection: {
          /*
           * 选中文字 + 出处。
           *
           * 只给选中的那几个字，不附加整页内容：用户选了一段话，
           * 意思就是「这段」，多给他会意外泄露上下文。
           */
          const t = await yank(info.selectionText, tab?.title);
          await notifyOk(t);
          break;
        }
        case MENU.page: {
          // 页面：甩标题 + URL（不是 HTML）
          const title = tab?.title ?? '';
          const url = info.pageUrl ?? tab?.url ?? '';
          const t = await yank(url ? `${title}\n${url}` : title, title);
          await notifyOk(t);
          break;
        }
        case MENU.link: {
          const t = await yank(info.linkUrl ?? '', tab?.title);
          await notifyOk(t);
          break;
        }
        default:
          break;
      }
    } catch (err) {
      await notifyErr(err);
      // 令牌失效时顺手打开设置页：他下一步本来就要去建一把
      if (String(err?.message ?? '').includes('令牌已失效')) {
        void chrome.runtime.openOptionsPage();
      }
    }
  })();
});

/* ─────────────── 快捷键 ─────────────── */

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'yank-current-page') return;
  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const title = tab?.title ?? '';
      const url = tab?.url ?? '';
      if (!url) throw new Error('当前标签页没有可发送的地址。');
      const t = await yank(`${title}\n${url}`, title);
      await notifyOk(t);
    } catch (err) {
      await notifyErr(err);
    }
  })();
});

/* ─────────────── 给 popup / options 用的消息通道 ─────────────── */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  void (async () => {
    try {
      switch (msg?.type) {
        case 'yank-text': {
          const t = await yank(msg.text, msg.title);
          sendResponse({ ok: true, transfer: t });
          break;
        }
        case 'whoami': {
          const me = await callApi('/api/v1/me');
          sendResponse({ ok: true, me });
          break;
        }
        case 'save-config': {
          /*
           * 保存设置后重建菜单：菜单标题里带着「先在设置里填服务器地址」的提示，
           * 配好之后那句提示必须消失，否则用户会以为自己没保存成功。
           */
          await chrome.storage.local.set({
            [KEYS.origin]: normalizeOrigin(msg.origin),
            ...(typeof msg.token === 'string' && msg.token.trim()
              ? { [KEYS.token]: msg.token.trim() }
              : {}),
          });
          await rebuildMenus();
          sendResponse({ ok: true });
          break;
        }
        case 'clear-token': {
          await chrome.storage.local.remove(KEYS.token);
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: '未知请求' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message ?? err) });
    }
  })();
  // 必须返回 true：异步 sendResponse 需要保持消息通道打开
  return true;
});
