import { chromium } from 'playwright';

const errors = [];
// 本机可能没装 Playwright 自带的 Chromium，退回系统 Edge/Chrome。
let browser;
for (const opts of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
  try { browser = await chromium.launch(opts); break; } catch (e) { /* 换下一个 */ }
}
if (!browser) throw new Error('没有可用的浏览器：请 npx playwright install，或装 Edge');
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

// 预览模式的设置存在 localStorage 里：先确保引导弹层不会挡住后续操作。
await page.goto('http://localhost:5199/', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => {
  try { localStorage.setItem('yankdrop.preview.settings', JSON.stringify({ onboardingDone: true })); } catch {}
});
await page.goto('http://localhost:5199/', { waitUntil: 'networkidle' });
// 浏览器预览要先等 waitForRuntime 超时降级到 mock（最长 1.5s），
// 在那之前 bindUI 还没跑，点按钮是没反应的——不是 bug，是预览模式的启动顺序。
await page.waitForSelector('.device', { timeout: 15000 });
await page.waitForTimeout(2500);
await page.screenshot({ path: '.shots/client-send.png' });

for (const v of ['recv', 'records', 'settings']) {
  await page.click(`.nav-item[data-view="${v}"]`);
  await page.waitForTimeout(350);
  await page.screenshot({ path: `.shots/client-${v}.png` });
}

// 记录页：搜索过滤
await page.click('.nav-item[data-view="records"]');
await page.fill('#recSearch', '设计稿');
await page.waitForTimeout(250);
const filtered = await page.textContent('#recTop');

// 设置页：自检 + 手机互传
await page.click('.nav-item[data-view="settings"]');
await page.click('#btnSelfCheck');
await page.waitForTimeout(700);
const checks = await page.$$eval('.check', (els) => els.length);
await page.screenshot({ path: '.shots/client-checks.png' });

await page.click('#btnShareQr');
await page.waitForTimeout(800);
const qrVisible = await page.$eval('#smQr', (el) => !el.hidden && !!el.querySelector('img')).catch(() => false);
await page.screenshot({ path: '.shots/client-share.png' });
await page.click('#smClose');

// 发送页：选文件 → 选设备 → 发送，验证任务行
await page.click('.nav-item[data-view="send"]');
await page.click('#chooseBtn');
await page.waitForTimeout(400);
await page.click('.device');
await page.click('#sendCta');
await page.waitForTimeout(1200);
const taskRows = await page.$$eval('.task', (els) => els.length);
const card = await page.$('#transferCard');
await card.scrollIntoViewIfNeeded();
await page.waitForTimeout(200);
await card.screenshot({ path: '.shots/client-taskcard.png' });
await page.screenshot({ path: '.shots/client-task.png' });

console.log(JSON.stringify({ errors, filtered, checks, qrVisible, taskRows }, null, 2));
await browser.close();
