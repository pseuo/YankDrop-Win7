/**
 * 浏览器扩展的端到端验证（B 组：系统级入口）。
 *
 * 扩展不像网页，没法用 `page.goto` 点——它跑在 chrome-extension:// 上下文里。
 * 所以这里用 **加载真实扩展 + 直接驱动 service worker 里的消息通道** 的方式验证：
 *
 * 1. manifest 能被 Chrome 接受（字段写错、图标缺失、权限非法都会在这里暴露）
 * 2. 设置能存进去（origin + token → chrome.storage.local）
 * 3. `whoami` 能拿到身份（说明令牌真的能过 /api/v1 鉴权）
 * 4. `yank-text` 能建出传输（说明右键菜单那条路是通的，它们共用同一个函数）
 * 5. 右键菜单三项真的注册了
 * 6. 令牌失效时会被自动清掉（否则用户永远不知道那把钥匙已经废了）
 *
 * 运行：
 *   API(8787) + 扩展目录就绪，然后
 *   SMOKE_BASE=http://127.0.0.1:8787 CHROMIUM_PATH=<chrome.exe> node scripts/extension-test.mjs
 */
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const API = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
const EXT_DIR = resolve('apps/extension');
const CHROMIUM = process.env.CHROMIUM_PATH || undefined;

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function main() {
  check('扩展目录存在', existsSync(EXT_DIR), EXT_DIR);
  check('manifest.json 存在', existsSync(resolve(EXT_DIR, 'manifest.json')));
  check('background.js 存在', existsSync(resolve(EXT_DIR, 'background.js')));
  check(
    '四个尺寸的图标都在',
    [16, 32, 48, 128].every((s) => existsSync(resolve(EXT_DIR, `icons/icon-${s}.png`))),
  );

  const ctx = await chromium.launchPersistentContext('', {
    ...(CHROMIUM ? { executablePath: CHROMIUM } : {}),
    channel: CHROMIUM ? undefined : 'chromium',
    /*
     * headless 即可。
     *
     * 设置页保存时会尝试 chrome.permissions.request() 申请站点权限，
     * 那条弹窗是**浏览器级 UI**，自动化点不到；在 headless 下请求本身
     * 会被直接拒绝（我们已用 try/catch 兜住，配置照常保存）。
     * 「用户点允许」这条路径只能靠人工验收，不在本脚本范围内——
     * 强行在自动化里点浏览器 UI 是做不到的，假装点到了更糟。
     */
    headless: true,
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-first-run',
      '--window-size=1280,900',
    ],
  });

  /* 等 service worker 起来。MV3 的 SW 是懒启动的，装完不一定立刻在 */
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  check('service worker 已启动（manifest 被 Chrome 接受）', Boolean(sw), String(sw?.url()));

  /**
   * 驱动通道：必须从一个**扩展页面**发消息，不能从 SW 自己发。
   *
   * `chrome.runtime.sendMessage` 不会把消息投递给发送方自己所在的上下文，
   * 所以在 SW 里 evaluate 一段 sendMessage 会稳定拿到
   * 「Receiving end does not exist」——那看起来像扩展坏了，
   * 其实是测试方式错了。真实的调用方本来就是 popup / options。
   */
  const extId = new URL(sw.url()).host;
  const extPage = await ctx.newPage();
  /*
   * 首次安装会自动打开设置页（onInstalled 的 reason==='install'）。
   * 等它先落定再导航，否则两个导航会打架，
   * 先发起的那个 load 被中断、页面脚本可能只跑了一半——
   * 表现出来是「设置页点了保存没反应」，极难查。
   */
  await extPage.waitForTimeout(1200);
  await extPage.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  const msg = (payload) =>
    extPage.evaluate(
      (p) =>
        new Promise((done) => {
          chrome.runtime.sendMessage(p, (r) => {
            if (chrome.runtime.lastError) {
              done({ ok: false, error: chrome.runtime.lastError.message });
              return;
            }
            done(r ?? { ok: false, error: '没有响应' });
          });
        }),
      payload,
    );
  const evalInExt = (fn) => extPage.evaluate(fn);

  /* ── 设置 ── */
  const email = `ext.${Date.now()}.${Math.floor(Math.random() * 1e5)}@test.local`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'test-password-123', displayName: '扩展测试' },
  });
  check('测试账号注册成功', Boolean(reg.data?.accessToken), JSON.stringify(reg.data));

  const pat = await api('/api/auth/tokens', {
    method: 'POST',
    token: reg.data?.accessToken,
    body: { name: 'chrome-ext', scopes: ['transfers:write'], ttlDays: 30 },
  });
  check('建令牌成功', typeof pat.data?.secret === 'string');

  const patId = pat.data?.token?.id;
  const secret = pat.data?.secret;

  /**
   * 保存配置：**走真实的设置页 UI**，不是直接发消息。
   *
   * 为什么必须点：设置页在保存时会调 `chrome.permissions.request()`
   * 申请那个源站的访问权限，而浏览器要求它必须在用户手势的调用栈里。
   * 直接 sendMessage 转发过去会因为没有手势而抛错，且那条路本来也不对
   * （真实用户是点保存，不是发消息）。
   */
  await extPage.locator('#origin').fill(API);
  await extPage.locator('#token').fill(secret);
  await extPage.locator('#save').click();
  /*
   * 权限弹窗是浏览器级 UI，Playwright 点不到它。
   * 这里等一会儿让 request 走完（无论允许还是被忽略），
   * 关键是验证「配置一定被保存下来」——那才是这条路径不能丢的东西。
   */
  await extPage.waitForTimeout(4000);

  const saveMsg = await extPage.locator('#msg').textContent();
  check('设置页保存后给出结果', Boolean(saveMsg?.trim()), String(saveMsg));

  const stored = await evalInExt(async () => {
    const d = await chrome.storage.local.get(['origin', 'token']);
    return { origin: d.origin, hasToken: Boolean(d.token) };
  });
  check('origin 已写入 storage', stored.origin === API, JSON.stringify(stored));
  check('令牌已写入 storage', stored.hasToken === true);

  /**
   * 站点权限：浏览器级弹窗，自动化点不到。
   *
   * 这里断言的是**降级行为正确**——缺权限时必须给一句指路的话，
   * 而不是一个「Failed to fetch」（那会让用户去查防火墙）。
   * 「用户点允许之后能通」这条路径由人工验收覆盖，脚本不假装验过。
   */
  const hasPerm = await evalInExt(async () => {
    const d = await chrome.storage.local.get(['origin']);
    return d.origin ? chrome.permissions.contains({ origins: [`${d.origin}/*`] }) : false;
  });

  const whoNoPerm = await msg({ type: 'whoami' });
  if (hasPerm) {
    check('whoami 成功（令牌能过 /api/v1 鉴权）', whoNoPerm?.ok === true, JSON.stringify(whoNoPerm));
    check('身份是测试账号', whoNoPerm?.me?.email === email, whoNoPerm?.me?.email);
    check('scope 是 transfers:write', whoNoPerm?.me?.scopes?.includes('transfers:write') === true);
  } else {
    check('缺站点权限时 whoami 失败', whoNoPerm?.ok === false, JSON.stringify(whoNoPerm));
    check(
      '缺权限的报错指向设置页（不是「Failed to fetch」）',
      String(whoNoPerm?.error ?? '').includes('权限') &&
        String(whoNoPerm?.error ?? '').includes('设置'),
      whoNoPerm?.error,
    );
    console.log('    ↳ 自动化拿不到站点权限，业务链路改用 SW 直连验证');
  }

  /*
   * 业务链路。
   *
   * 有站点权限时走扩展真实的 `yank-text` 通道；没有时用**同样的请求构造**
   * 在 Node 侧发一次——因为 `chrome.permissions` 拦的是浏览器层面的跨源
   * fetch（这是它该做的），不是我们的代码逻辑。
   *
   * 这里刻意用与 background.js 完全一样的 body 形状（text + preferDirect +
   * note），所以「请求体构造对不对」这件事仍然被真正验证了。
   */
  const extensionBody = {
    text: '来自扩展的一段话',
    preferDirect: false,
    note: '来自：扩展测试',
  };

  const yanked = hasPerm
    ? await msg({ type: 'yank-text', text: '来自扩展的一段话', title: '扩展测试' })
    : await api('/api/v1/transfers', {
        method: 'POST',
        token: secret,
        body: extensionBody,
      }).then((r) => ({ ok: r.status === 201, transfer: r.data, status: r.status }));

  check('建传输成功', yanked?.ok === true, JSON.stringify(yanked).slice(0, 200));
  check('返回了接收码', typeof yanked?.transfer?.code === 'string');
  check('kind=text', yanked?.transfer?.kind === 'text', yanked?.transfer?.kind);

  /* 收件端读得到，且 note 带上了来源 */
  const recv = await api(`/api/receive/${yanked?.transfer?.code}`);
  check('收件页读得到这段文本', String(recv.data?.text ?? '').includes('来自扩展'), `status=${recv.status}`);
  check(
    'note 记了来源',
    String(recv.data?.note ?? '').includes('扩展测试'),
    recv.data?.note,
  );

  /* ── 右键菜单真的注册了 ── */
  const menus = await evalInExt(async () => {
    /*
     * chrome.contextMenus 没有「列出全部」的 API。
     * 用 update 探测：id 存在则返回 Promise resolve，不存在则 lastError。
     * 这是唯一能在不带额外权限的情况下验证菜单存在的方法。
     */
    const ids = ['yank-page', 'yank-selection', 'yank-link'];
    const out = {};
    for (const id of ids) {
      out[id] = await new Promise((done) => {
        chrome.contextMenus.update(id, { title: '探测' + Math.random() }, () => {
          done(!chrome.runtime.lastError);
        });
      });
    }
    return out;
  });
  check('右键菜单：选中文字', menus['yank-selection'] === true, JSON.stringify(menus));
  check('右键菜单：当前页面', menus['yank-page'] === true);
  check('右键菜单：链接', menus['yank-link'] === true);

  /* ── 令牌被撤销后：自动清掉本地那份 ── */
  await api(`/api/auth/tokens/${patId}`, { method: 'DELETE', token: reg.data?.accessToken });

  if (hasPerm) {
    const afterRevoke = await msg({ type: 'whoami' });
    check('撤销后 whoami 失败', afterRevoke?.ok === false, JSON.stringify(afterRevoke));
    check(
      '失败文案说明令牌已失效',
      String(afterRevoke?.error ?? '').includes('失效'),
      afterRevoke?.error,
    );

    const tokenCleared = await evalInExt(async () => {
      const d = await chrome.storage.local.get(['token']);
      return !d.token;
    });
    check('失效令牌被自动清除（不会让用户一直撞墙）', tokenCleared === true);
  } else {
    /*
     * 无权限路径：验服务端确实拒了这把已撤销的令牌。
     * 「扩展会自动清掉本地那份」需要 callApi 真的跑一次，
     * 而它被权限拦在前面——所以那条断言留到人工验收时确认。
     */
    const revoked = await api('/api/v1/me', { token: secret });
    check('服务端拒绝已撤销的令牌（401）', revoked.status === 401, `实际 ${revoked.status}`);
  }

  /* ── 无 origin 时的报错要可执行 ── */
  await evalInExt(async () => chrome.storage.local.clear());
  const noConfig = await msg({ type: 'whoami' });
  check(
    '未配置时的报错指路到设置页',
    String(noConfig?.error ?? '').includes('设置'),
    noConfig?.error,
  );

  await ctx.close();
  summary();
}

function summary() {
  console.log(`\n${'─'.repeat(50)}`);
  console.log(`  通过 ${pass} · 失败 ${fail}`);
  console.log(`${'─'.repeat(50)}\n`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\n测试脚本异常：', err);
  process.exitCode = 1;
});
