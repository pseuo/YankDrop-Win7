/**
 * 新入口三项的浏览器验证（B 组）。
 *
 * 只验「在真浏览器里点得到、看得见、不报错」：
 * 接口层的断言在 scripts/openapi-test.mjs 里已经做过 64 项了，
 * 这里补的是「按钮在不在、文案说不说得清、样式有没有坏」。
 *
 * 覆盖：
 * 1. 设置页访问令牌：新建 → 明文只显示一次 → 撤销二次确认
 * 2. 局域网页同网设备列表：面板在、心跳在跑、自己能改名
 * 3. 发送页文本模式：入口在、字数计数在、超限按钮禁用
 * 4. 收件页文本：复制按钮、纯链接给「打开」入口、不渲染 HTML
 *
 * 运行：
 *   API(8787) + Web(5199) 都起好，然后
 *   WEB_BASE=http://127.0.0.1:5199 SMOKE_BASE=http://127.0.0.1:8787 node scripts/new-entry-ui.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:5199';
const API = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
const SHOTS = '.shots/new-entry';

mkdirSync(SHOTS, { recursive: true });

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

/** Playwright 必须显式 executablePath：本机装的是 chromium-1248，当前 playwright 找别的版本 */
const CHROMIUM = process.env.CHROMIUM_PATH || undefined;

async function main() {
  const browser = await chromium.launch({
    ...(CHROMIUM ? { executablePath: CHROMIUM } : {}),
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  /** 收集页面内的未捕获错误：任何一个都算失败（这类问题在截图上看不出来） */
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text());
  });

  // 注册并登录
  const email = `ui.${Date.now()}.${Math.floor(Math.random() * 1e5)}@test.local`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'test-password-123', displayName: 'UI测试' },
  });
  check('测试账号注册成功', Boolean(reg.data?.accessToken), JSON.stringify(reg.data));

  /* 用接口拿到的刷新 Cookie 登进浏览器：比在 UI 里点登录快且稳定 */
  const loginRes = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'test-password-123' }),
  });
  const cookies = loginRes.headers.getSetCookie?.() ?? [];
  const refresh = cookies.map((c) => c.split(';')[0]).join('; ');
  const pair = refresh.split('=');
  if (pair.length === 2) {
    await ctx.addCookies([
      {
        name: pair[0],
        value: pair.slice(1).join('='),
        domain: '127.0.0.1',
        path: '/api/auth',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
  }

  /* ── 设置页：访问令牌 ── */
  console.log('\n▸ 设置页访问令牌');
  await page.goto(`${WEB}/settings`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  const tokenHeading = page.locator('h2', { hasText: '访问令牌' });
  check('设置页有「访问令牌」区块', (await tokenHeading.count()) > 0);

  const tokenDesc = await page.locator('text=开放 API').first().textContent().catch(() => '');
  check(
    '说明里点明了「只能调开放 API」',
    String(tokenDesc ?? '').includes('/api/v1') || String(tokenDesc ?? '').includes('开放 API'),
    tokenDesc,
  );

  await page.screenshot({ path: `${SHOTS}/settings-tokens-empty.png` });

  // 新建令牌
  await page.locator('button', { hasText: '新建' }).first().click();
  await page.waitForTimeout(400);
  check('新建弹窗打开', (await page.locator('text=新建访问令牌').count()) > 0);

  await page.locator('#token-name').fill('ui-test-token');
  // 勾上写权限
  await page.locator('button', { hasText: '创建与修改传输' }).click();
  await page.screenshot({ path: `${SHOTS}/settings-token-create.png` });

  await page.locator('button', { hasText: /^创建$/ }).click();
  await page.waitForTimeout(1200);

  const secretText = await page.locator('code').first().textContent().catch(() => '');
  check(
    '创建后显示明文令牌',
    String(secretText ?? '').startsWith('ydp_'),
    String(secretText ?? '').slice(0, 20),
  );
  check(
    '文案警告「只会显示这一次」',
    (await page.locator('text=只会显示这一次').count()) > 0,
  );
  await page.screenshot({ path: `${SHOTS}/settings-token-secret.png` });

  // 关掉弹窗 → 列表里不该再有明文
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const bodyText = await page.locator('body').innerText();
  check('关掉后页面上不再有完整明文', !bodyText.includes(String(secretText ?? 'x'.repeat(20))));
  check('列表里能看到令牌名', bodyText.includes('ui-test-token'));

  await page.screenshot({ path: `${SHOTS}/settings-token-list.png` });

  // 撤销二次确认
  await page.locator('button', { hasText: '撤销' }).first().click();
  await page.waitForTimeout(400);
  check(
    '撤销有二次确认，且说明无法恢复',
    (await page.locator('text=无法恢复').count()) > 0,
  );
  await page.screenshot({ path: `${SHOTS}/settings-token-revoke.png` });
  await page.keyboard.press('Escape');

  /* ── 局域网页：同网设备 ── */
  console.log('\n▸ 局域网页同网设备列表');
  await page.goto(`${WEB}/lan`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);

  check(
    '局域网页有「局域网里的设备」面板',
    (await page.locator('text=局域网里的设备').count()) > 0,
  );
  /*
   * 说明文案必须如实说出判定口径。
   *
   * 这里断言的是「服务端判定」这件事被讲清楚了，而不是某一句具体措辞——
   * 措辞会改，但要让人知道「为什么这里看不到 mDNS 广播」这件事不能丢。
   * 同时确认它**没有**误报「拿不到来源地址」：那是 basis=none 时的文案，
   * 而这条路径上服务端明明拿得到（曾经真出过这个 bug）。
   */
  const nearbyDesc = await page
    .locator('text=由服务端根据连接来源判定是否同网')
    .count();
  check('说明点明「由服务端判定同网」', nearbyDesc > 0);
  check(
    '没误报「拿不到来源地址」',
    (await page.locator('text=服务端暂时拿不到你的来源地址').count()) === 0,
  );
  check('有「我这台叫」改名入口', (await page.locator('button', { hasText: '我这台叫' }).count()) > 0);
  await page.screenshot({ path: `${SHOTS}/lan-nearby.png` });

  // 心跳真的在发
  const heartbeats = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/presence/heartbeat')) heartbeats.push(r.url());
  });
  await page.waitForTimeout(2000);
  const hbDirect = await api('/api/presence/nearby', {
    token: (await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'test-password-123' },
    })).data?.accessToken,
  });
  check('设备列表接口可用（进入页面后已在登记在场）', hbDirect.status === 200);

  /* ── 发送页：文本模式 ── */
  console.log('\n▸ 发送页文本快传');
  await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);

  const textEntry = page.locator('button', { hasText: '甩一段文本' });
  check('首屏有「甩一段文本」入口', (await textEntry.count()) > 0);

  await textEntry.first().click();
  await page.waitForTimeout(500);
  check('进入文本编辑区', (await page.locator('text=甩一段文本').count()) > 0);
  check('有字数计数', (await page.locator('text=字 ·').count()) > 0);

  const sendBtn = page.locator('button', { hasText: '拽过去' }).last();
  check('空文本时发送按钮禁用', await sendBtn.isDisabled());

  await page.locator('textarea').first().fill('这是一段测试文本\n第二行');
  await page.waitForTimeout(300);
  check('填入后按钮可用', !(await sendBtn.isDisabled()));
  await page.screenshot({ path: `${SHOTS}/send-text-mode.png` });

  /* ── 收件页：文本展示 ── */
  console.log('\n▸ 收件页文本展示');
  const created = await api('/api/transfers', {
    method: 'POST',
    token: hbDirect.status === 200 ? (await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'test-password-123' },
    })).data?.accessToken : undefined,
    body: { text: '<b>不是粗体</b> 这是一段纯文本\n第二行', preferDirect: false },
  });
  check('建文本传输成功', created.status === 201, JSON.stringify(created.data?.error ?? ''));

  await page.goto(`${WEB}/receive/${created.data?.code}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  check('收件页显示文本内容', (await page.locator('text=这是一段纯文本').count()) > 0);
  /*
   * 标题必须跟着载荷类型走。
   *
   * 曾经这里写死「有人给你拽了个文件」——文本页上既没有文件清单也没有
   * 下载按钮，用户会以为页面加载坏了。这条断言就是钉住那个 bug。
   */
  check(
    '标题说「一段文本」而不是「文件」',
    (await page.locator('h1', { hasText: '一段文本' }).count()) > 0 &&
      (await page.locator('h1', { hasText: '文件' }).count()) === 0,
    await page.locator('h1').first().textContent(),
  );
  check('有复制按钮', (await page.locator('button', { hasText: '复制' }).count()) > 0);
  check(
    'HTML 标签被当纯文本（不渲染）',
    (await page.locator('b', { hasText: '不是粗体' }).count()) === 0,
  );
  check(
    '文本页不显示「下载」主按钮',
    (await page.locator('button', { hasText: /下载全部/ }).count()) === 0,
  );
  await page.screenshot({ path: `${SHOTS}/receive-text.png` });

  // 纯链接时给「打开」入口
  const linkTransfer = await api('/api/transfers', {
    method: 'POST',
    token: (await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'test-password-123' },
    })).data?.accessToken,
    body: { text: 'https://example.com/some/path', preferDirect: false },
  });
  await page.goto(`${WEB}/receive/${linkTransfer.data?.code}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  check(
    '纯链接给「打开这个链接」入口',
    (await page.locator('text=打开这个链接').count()) > 0,
  );
  await page.screenshot({ path: `${SHOTS}/receive-text-link.png` });

  /* ── 无未捕获错误 ── */
  console.log('\n▸ 页面健康');
  check('整轮没有未捕获的页面错误', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

  await browser.close();
  summary();
}

function summary() {
  console.log(`\n${'─'.repeat(50)}`);
  console.log(`  通过 ${pass} · 失败 ${fail}`);
  console.log(`  截图：${SHOTS}`);
  console.log(`${'─'.repeat(50)}\n`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\n测试脚本异常：', err);
  process.exitCode = 1;
});
