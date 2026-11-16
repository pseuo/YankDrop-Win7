/**
 * 前后端集成测试：走真实 API（不打 mock），验证
 * 注册 → 上传 → 发送 → 记录 → 收件 全链路。
 */
import { chromium } from 'playwright';

const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const BASE = 'http://localhost:5174';
const OUT = 'C:/Users/ASUS/Downloads/YankDrop/.shots';

const browser = await chromium.launch({ executablePath: EXE });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 980 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();

const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log(`  ${ok ? '✓' : '✗'} ${name} ${ok ? '' : extra}`);
};

// 1. 注册（真实后端，唯一邮箱）
const email = `e2e-${Date.now()}@yankdrop.dev`;
await page.goto(BASE + '/login', { waitUntil: 'networkidle' });
await page.getByRole('tab', { name: '注册' }).click();
await page.waitForTimeout(200);
await page.getByLabel('昵称').fill('联调测试');
await page.getByLabel('邮箱').fill(email);
await page.getByLabel('密码').fill('yankdrop2026');
await page.getByRole('button', { name: /注册并进去/ }).click();
await page.waitForTimeout(2200);

check('注册后跳转首页', page.url().endsWith('/'), page.url());
const loggedIn = await page.getByText('联调测试').first().isVisible().catch(() => false);
check('顶栏显示用户名', loggedIn);

// 2. 上传文件
await page.waitForTimeout(600);
const chooserPromise = page.waitForEvent('filechooser');
await page.getByRole('button', { name: '选择文件' }).click();
const chooser = await chooserPromise;
await chooser.setFiles([
  { name: 'integration-test.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024 * 512) },
]);
await page.waitForTimeout(2500);

const hasFileList = await page.getByText('1 个文件').isVisible().catch(() => false);
check('文件清单出现', hasFileList);
const hasRoutePreview = await page.getByText(/预期：/).isVisible().catch(() => false);
check('选路预览出现', hasRoutePreview);
await page.screenshot({ path: `${OUT}/e2e-selected.png`, fullPage: true });

// 3. 点击发送（真实 POST /api/transfers）
//    当前版本点击后会先进入「打洞 → 降级 → 上传」的编排流程，
//    因此这里断言的是「进入传输流程」，而不是立刻弹成功框。
await page.getByRole('button', { name: /拽过去/ }).click();
await page.waitForTimeout(3000);

const inProgress =
  (await page.getByText(/正在打通|正在拽|直连没打通|上传中/).first().isVisible().catch(() => false)) ||
  (await page.getByText('正在拽……').isVisible().catch(() => false));
check('进入传输流程（打洞/中转）', inProgress);
await page.screenshot({ path: `${OUT}/e2e-result.png`, fullPage: true });

// 接收码统一从记录页读取：无论直连成功还是降级中转，记录都已落库
await page.waitForTimeout(4000);
await page.goto(BASE + '/transfers', { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);

let receiveCode = '';
const codeEl = await page
  .locator('article code')
  .first()
  .textContent()
  .catch(() => '');
receiveCode = (codeEl ?? '').trim().split('\n')[0].trim();
check('拿到 8 位接收码', /^[a-z0-9]{8}$/.test(receiveCode), receiveCode);

// 4. 记录页（真实 GET /api/transfers）
const hasRecord = await page.getByText('integration-test.bin').first().isVisible().catch(() => false);
check('记录页出现新传输', hasRecord);
await page.screenshot({ path: `${OUT}/e2e-transfers.png`, fullPage: true });

// 5. 零安装收件（新无痕上下文，不带登录态）
if (receiveCode) {
  const anonCtx = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 2 });
  const anonPage = await anonCtx.newPage();
  await anonPage.goto(`${BASE}/receive/${receiveCode}`, { waitUntil: 'networkidle' });
  await anonPage.waitForTimeout(1600);

  const recvOk = await anonPage.getByText('integration-test.bin').first().isVisible().catch(() => false);
  check('匿名用户凭链接可收件', recvOk);
  const hasDlBtn = await anonPage.getByRole('button', { name: /下载全部/ }).isVisible().catch(() => false);
  check('展示下载按钮', hasDlBtn);
  await anonPage.screenshot({ path: `${OUT}/e2e-receive.png`, fullPage: true });
  await anonCtx.close();
}

// 6. 会话与设置
await page.goto(BASE + '/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(1400);
const hasSession = await page.getByText('登录的设备').isVisible().catch(() => false);
check('设置页加载设备会话', hasSession);

console.log('\n' + '─'.repeat(46));
const pass = results.filter((r) => r.ok).length;
console.log(`集成测试：通过 ${pass} / ${results.length}`);
if (errors.length) {
  console.log('\n控制台错误：');
  for (const e of errors.slice(0, 8)) console.log('  -', e);
}

await browser.close();
process.exit(pass === results.length ? 0 : 1);
