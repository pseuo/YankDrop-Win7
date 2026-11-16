/**
 * 新功能浏览器验证（U1 / U2 / U4 / U5 / U6 / U7）。
 *
 * 只验「在真浏览器里点得到、看得见、不报错」：
 * 接口层的断言在 scripts/closure-test.mjs 里已经做过了，
 * 这里补的是「按钮在不在、文案说不说得清、坏没坏样式」。
 *
 * 运行：
 *   API(8787) + Web(5199) 都起好，然后
 *   WEB_BASE=http://127.0.0.1:5199 SMOKE_BASE=http://127.0.0.1:8787 node scripts/closure-ui.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:5199';
const API = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
const SHOTS = '.shots';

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

const stamp = Date.now();
const email = `ui${stamp}@example.com`;
const PASSWORD = 'ui-hktw-aumz-99';
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };

console.log('\n▸ 准备账号与数据');
const reg = await api('/api/auth/register', {
  method: 'POST',
  body: { email, password: PASSWORD, displayName: 'UI 测试' },
});
const token = reg.data?.accessToken;
check('注册成功', Boolean(token), JSON.stringify(reg.data));

// 一条带提取码的中转记录（U6 用）
const pinned = await api('/api/transfers', {
  method: 'POST',
  token,
  body: {
    files: [{ name: 'secret-plan.docx', size: 4096, mime: 'application/octet-stream', path: '' }],
    preferDirect: false,
    lanOnly: false,
    probe: RELAY_PROBE,
    pin: 'ui-pin-1234',
  },
});
const pinnedCode = pinned.data?.code;
check('带提取码的记录已创建', Boolean(pinnedCode), JSON.stringify(pinned.data));

// 一条已取件的中转记录（U2 用）
const picked = await api('/api/transfers', {
  method: 'POST',
  token,
  body: {
    files: [{ name: 'picked.pdf', size: 1024, mime: 'application/pdf', path: '' }],
    preferDirect: false,
    lanOnly: false,
    probe: RELAY_PROBE,
  },
});
/**
 * 必须真的把分片传完并 complete，记录才会变 completed。
 *
 * 只建单不完整上传的话，记录是 pending —— 那在 UI 上属于「发送方自己还没传完」，
 * 不该显示「对方还没取件」（自己都没传完，谈不上对方取没取）。
 * 第一次写这个脚本时正是漏了这一步，导致 U2 断言全挂。
 */
{
  const put = await fetch(
    `${API}/api/relay/${picked.data.code}/files/0/parts/1`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        Authorization: `Bearer ${token}`,
      },
      body: new Uint8Array(1024),
    },
  );
  await put.arrayBuffer();
  const done = await api(`/api/relay/${picked.data.code}/complete`, { method: 'POST', token });
  await api(`/api/receive/${picked.data?.code}/downloaded`, { method: 'POST' });
  check('已取件记录已构造（completed + 取件一次）', done.status === 200, `status=${done.status}`);
}

// 另一条「传完了但对方没取」的记录（U2 未取件 + U3 续期按钮用）
const notPicked = await api('/api/transfers', {
  method: 'POST',
  token,
  body: {
    files: [{ name: 'waiting.pdf', size: 512, mime: 'application/pdf', path: '' }],
    preferDirect: false,
    lanOnly: false,
    probe: RELAY_PROBE,
  },
});
{
  const put = await fetch(
    `${API}/api/relay/${notPicked.data.code}/files/0/parts/1`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        Authorization: `Bearer ${token}`,
      },
      body: new Uint8Array(512),
    },
  );
  await put.arrayBuffer();
  const done = await api(`/api/relay/${notPicked.data.code}/complete`, { method: 'POST', token });
  check('未取件记录已构造（completed 但没人取）', done.status === 200, `status=${done.status}`);
}

/**
 * 浏览器可执行文件。
 *
 * 不走 `chromium.launch()` 的默认解析：本机装的是 chromium-1248，
 * 而当前 playwright 版本找的是 1254，直接用默认路径会报「Executable doesn't exist」。
 * 其它 UI 脚本（quota-warn-test / direct-test）也是这么写的，保持一致。
 */
const EXE =
  process.env.CHROME_PATH ??
  'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

const browser = await chromium.launch({ executablePath: EXE });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();

const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(err.message));
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`);
});

/* ── 登录（把令牌放进内存） ───────────────────── */

console.log('\n▸ 登录后进入发送页');
{
  await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
  // 登录页有两个页签，默认就在 login 模式；这里显式确认一下
  await page.getByRole('tab', { name: '登录' }).click().catch(() => {});
  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(PASSWORD);
  await page.locator('button[type="submit"]').first().click();

  /**
   * 等待「离开登录页」而不是固定 sleep：
   * 登录成功后是客户端路由跳转，networkidle 不会等它，
   * 固定等待要么太长要么刚好错过，两种都让测试变得不可靠。
   */
  await page
    .waitForFunction(() => !window.location.pathname.startsWith('/login'), { timeout: 20000 })
    .catch(() => {});
  const loggedIn = !page.url().includes('/login');
  if (!loggedIn) {
    // 把页面上的报错抓出来，否则只能看到一条「登录失败」无从排查
    const err = await page.locator('[role="alert"]').first().textContent().catch(() => '');
    check('登录成功并离开登录页', false, `${page.url()} ${err ?? ''}`);
  } else {
    check('登录成功并离开登录页', true);
  }
  await page.screenshot({ path: join(SHOTS, 'closure-01-login.png'), fullPage: true });
}

/* ── U5 目录拖拽入口 ──────────────────────────── */

console.log('\n▸ U5 目录拖拽：投放区必须有「选文件夹」入口');
{
  await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  const dirButton = page.getByRole('button', { name: '选文件夹' });
  check('存在「选文件夹」按钮', (await dirButton.count()) > 0);

  // webkitdirectory 属性必须真的挂上去了（React 里容易被当成无效属性丢掉）
  const hasWebkitDir = await page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    return inputs.some((el) => el.hasAttribute('webkitdirectory'));
  });
  check('目录选择器挂了 webkitdirectory', hasWebkitDir);
  await page.screenshot({ path: join(SHOTS, 'closure-02-send-dropzone.png'), fullPage: true });
}

/* ── U6 发送端：链接保护表单 ──────────────────── */

console.log('\n▸ U6 发送端：链接保护面板可展开');
{
  // 造一个可发送的文件
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['hello yankdrop'], 'note.txt', { type: 'text/plain' }));
    const input = document.querySelector('input[type="file"]:not([webkitdirectory])');
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  await page.waitForTimeout(900);

  const guardToggle = page.getByRole('button', { name: /加一道锁/ });
  check('存在「加一道锁」折叠入口', (await guardToggle.count()) > 0);

  if ((await guardToggle.count()) > 0) {
    await guardToggle.first().click();
    await page.waitForTimeout(300);
    const pinField = page.locator('#share-pin');
    check('展开后出现提取码输入框', (await pinField.count()) > 0);
    const maxField = page.locator('#share-max');
    check('展开后出现下载次数输入框', (await maxField.count()) > 0);
    // 「单独告诉对方」这条文案必须存在：不写这句，用户会把码和链接一起发出去
    const hint = await page.getByText(/提取码单独告诉他|不要和链接放在一起/).count();
    check('有「提取码要单独告诉对方」的提示', hint > 0);
    await page.screenshot({ path: join(SHOTS, 'closure-03-share-guard.png'), fullPage: true });
  }
}

/* ── U6 接收端：锁定视图 ──────────────────────── */

console.log('\n▸ U6 接收端：带锁链接必须先输提取码');
{
  const anon = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const p2 = await anon.newPage();
  await p2.goto(`${WEB}/receive/${pinnedCode}`, { waitUntil: 'networkidle' });

  const gateTitle = p2.getByText('这条链接带锁');
  check('显示「这条链接带锁」', (await gateTitle.count()) > 0);
  // 关键：文件名一个都不能出现
  const leaked = await p2.getByText('secret-plan.docx').count();
  check('未解锁时文件名不泄露', leaked === 0, `出现 ${leaked} 次`);
  // 但仍要告知有几个文件
  const countShown = await p2.getByText(/1 个文件/).count();
  check('未解锁时仍告知文件数', countShown > 0);

  await p2.screenshot({ path: join(SHOTS, 'closure-04-locked-gate.png'), fullPage: true });

  // 输错提取码
  await p2.locator('input').first().fill('wrong-pin');
  await p2.getByRole('button', { name: '解锁' }).click();
  await p2.waitForTimeout(900);
  const stillLocked = await p2.getByText('这条链接带锁').count();
  check('错误提取码不解锁', stillLocked > 0);

  // 输对
  await p2.locator('input').first().fill('ui-pin-1234');
  await p2.getByRole('button', { name: '解锁' }).click();
  await p2.waitForTimeout(1200);
  const unlocked = await p2.getByText('secret-plan.docx').count();
  check('正确提取码后看到文件名', unlocked > 0);
  await p2.screenshot({ path: join(SHOTS, 'closure-05-unlocked.png'), fullPage: true });
  await anon.close();
}

/* ── U2 记录页：取件状态 ──────────────────────── */

console.log('\n▸ U2 记录页：已取件 / 未取件说清');
{
  await page.goto(`${WEB}/transfers`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  const pickedLabel = await page.getByText(/对方已取件/).count();
  check('已取件的记录显示「对方已取件」', pickedLabel > 0);
  const countLabel = await page.getByText(/共 \d+ 次/).count();
  check('显示取件次数', countLabel > 0);
  const notPicked = await page.getByText(/对方还没取件/).count();
  check('未取件的记录显示「对方还没取件」', notPicked > 0);
  // 续约入口：改成「只能一次 + 固定 3 小时」之后，按钮文案跟着变了
  const extendBtn = await page.getByRole('button', { name: /续约 3 小时/ }).count();
  check('未取件记录提供续约按钮', extendBtn > 0);

  // 保留期一行：剩余时间与删除入口必须同时可见（提前删除是本次新增的能力）
  const deleteBtn = await page.getByRole('button', { name: /^删除$/ }).count();
  check('记录上提供「提前删除」入口', deleteBtn > 0);
  // 档位标签在 24 小时以上会写成「天」，所以这里不能只认「小时」
  const retentionLabel = await page.getByText(/保留档 \d+(\.\d+)?\s*(小时|天)/).count();
  check('显示了这条记录用的是哪一档', retentionLabel > 0);

  await page.screenshot({ path: join(SHOTS, 'closure-06-transfers-pickup.png'), fullPage: true });
}

/* ── U7 设置页：自助能力 ──────────────────────── */

console.log('\n▸ U7 设置页：改昵称 / 导出 / 注销');
{
  await page.goto(`${WEB}/settings`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  check('存在「修改密码」区块', (await page.getByText('修改密码').count()) > 0);
  check('存在「我的数据」区块', (await page.getByText('我的数据').count()) > 0);
  check('存在「导出我的数据」按钮', (await page.getByRole('button', { name: /导出我的数据/ }).count()) > 0);
  check('存在「注销」按钮', (await page.getByRole('button', { name: '注销' }).count()) > 0);
  check('存在修改昵称入口', (await page.locator('[aria-label="修改昵称"]').count()) > 0);

  // 注销弹窗：必须要求手打邮箱才亮按钮
  await page.getByRole('button', { name: '注销' }).click();
  await page.waitForTimeout(400);
  const confirmBtn = page.getByRole('button', { name: /确认注销/ });
  check('注销弹窗出现', (await confirmBtn.count()) > 0);
  check('未填邮箱时「确认注销」是禁用的', await confirmBtn.isDisabled());
  await page.screenshot({ path: join(SHOTS, 'closure-07-settings.png'), fullPage: true });
  await page.keyboard.press('Escape');
}

/* ── U4 发送完成弹窗的二维码 ──────────────────── */

console.log('\n▸ U4 发送完成页：二维码');
{
  /**
   * 这一段刻意让前端**走中转**。
   *
   * 默认情况下页面探测到「有公网出口」就按同网直传处理，于是发送方会停在
   * 「正在等对方进入链接」——那是正确行为（没人在对面等），但会让测试永远等不到结果弹窗。
   * 所以这里把 RTCPeerConnection 打桩成不可用，让探测落到 relay 分支，
   * 走的正是「跨网发给外部访客」那条最需要二维码的路径。
   */
  await page.addInitScript(() => {
    // @ts-ignore 测试桩：让探测认为浏览器不支持 WebRTC
    delete window.RTCPeerConnection;
  });
  await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['qr test payload'], 'qr.txt', { type: 'text/plain' }));
    const input = document.querySelector('input[type="file"]:not([webkitdirectory])');
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  await page.waitForTimeout(1500);
  const sendBtn = page.getByRole('button', { name: /拽过去/ });
  check('发送按钮存在', (await sendBtn.count()) > 0);
  if ((await sendBtn.count()) > 0 && (await sendBtn.isEnabled())) {
    await sendBtn.first().click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
    const hasDialog = (await dialog.count()) > 0 && (await dialog.first().isVisible().catch(() => false));
    check('发送完成后出现结果弹窗', hasDialog);
    if (hasDialog) {
      const qr = dialog.locator('svg').first();
      check('结果弹窗里有二维码（svg）', (await qr.count()) > 0);
      const qrHint = await dialog.getByText(/手机相机扫一下/).count();
      check('二维码带扫码提示', qrHint > 0);
      await page.screenshot({ path: join(SHOTS, 'closure-08-send-result-qr.png'), fullPage: true });
    } else {
      await page.screenshot({ path: join(SHOTS, 'closure-08-send-failed.png'), fullPage: true });
    }
  } else {
    check('发送按钮可用（跳过二维码断言）', false, '按钮不可用');
  }
}

/* ── 页面错误 ─────────────────────────────────── */

console.log('\n▸ 页面无 JS 报错');
{
  // 忽略网络类的预期噪音（例如未配置 SMTP 时的邮件能力探测）
  const real = pageErrors.filter(
    (e) => !/Failed to load resource|net::ERR|401 \(Unauthorized\)/.test(e),
  );
  check('没有未捕获的页面错误', real.length === 0, real.slice(0, 3).join(' | '));
}

await browser.close();

console.log('\n' + '─'.repeat(46));
console.log(`新功能 UI：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
