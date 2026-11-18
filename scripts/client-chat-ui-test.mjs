import { chromium } from 'playwright';

/**
 * 客户端聊天 UI 验收：本次四个改动的可见行为。
 *   ① 聊天页头部按钮不再显示原始 i18n key（此前是 chat.searchBtn / chat.exportBtn）；
 *   ② 「补拉缺失消息」提示条可以关掉，且关掉后不再冒出来；
 *   ③ 截图按钮弹出「截图方式」菜单；
 *   ④ 「框选区域」能进到框选层，拖框后裁剪并发出；
 *   ⑤ 图片消息不出现浏览器默认的碎图标（读不到时给文件名兜底）。
 *
 * 前置：在 5199 端口起客户端前端开发服务
 *   cd apps/client/frontend && npx vite --port 5199
 */

const errors = [];
let browser;
for (const opts of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
  try { browser = await chromium.launch(opts); break; } catch (e) { /* 换下一个 */ }
}
if (!browser) throw new Error('没有可用的浏览器：请 npx playwright install，或装 Edge');

const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  // /wails/runtime 的 404 是预览模式的探测请求（用来判断「不在 Wails 里」），属既有现象。
  if (m.text().includes('404')) return;
  errors.push('console: ' + m.text());
});
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

await page.goto('http://localhost:5199/', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => {
  try { localStorage.setItem('yankdrop.preview.settings', JSON.stringify({ onboardingDone: true })); } catch {}
});
await page.goto('http://localhost:5199/', { waitUntil: 'networkidle' });
await page.waitForSelector('.device', { timeout: 15000 });
// 预览模式要等 waitForRuntime 超时降级到 mock（最长 1.5s），在那之前按钮点了没反应。
await page.waitForTimeout(2500);

const result = { errors };

/* ── ① 聊天页头部按钮不应显示原始 key ── */
await page.click('.nav-item[data-view="chat"]');
await page.waitForTimeout(700);
result.headButtons = await page.$$eval('#view-chat .head-actions .hint-pill', (els) => els.map((e) => e.textContent.trim()));
result.rawKeys = result.headButtons.filter((t) => /^[a-z]+\.[a-zA-Z]+$/.test(t));
await page.screenshot({ path: '.shots/chat-head.png' });

/* ── ② 补拉提示条可关 ── */
// 打开群聊（预览数据里有一个带 gap 的群）
await page.click('.chat-contact[data-room]');
await page.waitForTimeout(700);
result.gapVisibleBefore = await page.$eval('#chatGapBar', (el) => !el.hidden).catch(() => false);
await page.screenshot({ path: '.shots/chat-gapbar.png' });
if (result.gapVisibleBefore) {
  await page.click('#chatGapClose');
  await page.waitForTimeout(400);
  result.gapVisibleAfterClose = await page.$eval('#chatGapBar', (el) => !el.hidden).catch(() => false);
  // 再触发一次渲染（切走再切回），确认关掉后不会又冒出来
  await page.click('.nav-item[data-view="send"]');
  await page.waitForTimeout(250);
  await page.click('.nav-item[data-view="chat"]');
  await page.waitForTimeout(500);
  result.gapVisibleAfterReopen = await page.$eval('#chatGapBar', (el) => !el.hidden).catch(() => false);
}

/* ── ③ 截图方式菜单 ── */
await page.click('#chatShotBtn');
await page.waitForTimeout(500);
result.shotMenuItems = await page.$$eval('.chat-shot-item', (els) => els.map((e) => e.textContent.trim().replace(/\s+/g, ' ')));
result.shotMenuVisible = result.shotMenuItems.length === 3;
await page.screenshot({ path: '.shots/chat-shotmenu.png' });

/* ── ④ 框选层：拖一个框 → 裁剪 → 发出 ── */
await page.click('.chat-shot-item[data-mode="region"]');
await page.waitForSelector('.shot-overlay', { timeout: 10000 });
await page.waitForTimeout(700);
result.overlayShown = !!(await page.$('.shot-overlay'));
result.overlayHasImage = !!(await page.$('.shot-img'));
await page.screenshot({ path: '.shots/chat-shotoverlay.png' });

const stage = await page.$('.shot-stage');
const box = await stage.boundingBox();
// 拖一个 300×200 的框
await page.mouse.move(box.x + 120, box.y + 120);
await page.mouse.down();
await page.mouse.move(box.x + 420, box.y + 320, { steps: 12 });
await page.waitForTimeout(150);
result.selVisible = await page.$eval('.shot-sel', (el) => !el.hidden).catch(() => false);
result.selSizeText = await page.textContent('.shot-size').catch(() => '');
await page.mouse.up();
await page.waitForTimeout(900);
result.overlayClosedAfterDrag = !(await page.$('.shot-overlay'));
await page.screenshot({ path: '.shots/chat-shotafter.png' });

/* ── ⑤ 图片气泡不能是碎图标 ── */
result.brokenImgs = await page.$$eval('img.chat-img', (els) =>
  els.filter((e) => !e.complete || e.naturalWidth === 0).length);
result.imgFallbacks = await page.$$eval('.chat-img-fallback', (els) => els.length);
result.imgBubbles = await page.$$eval('img.chat-img', (els) => els.length);

console.log(JSON.stringify(result, null, 2));
await browser.close();

/* ── 断言：任一条不过就退出非 0 ── */
const checks = [
  ['聊天页头部按钮不再显示原始 i18n key', result.rawKeys.length === 0],
  ['补拉提示条默认可见', result.gapVisibleBefore === true],
  ['补拉提示条可关闭', result.gapVisibleAfterClose === false],
  ['关闭后切走再切回不再冒出来', result.gapVisibleAfterReopen === false],
  ['截图按钮弹出三种方式', result.shotMenuVisible === true],
  ['框选层能打开并显示抓到的图', result.overlayShown && result.overlayHasImage],
  ['拖动可选出区域并显示尺寸', result.selVisible && /已选/.test(result.selSizeText || '')],
  ['松开后框选层关闭并发出', result.overlayClosedAfterDrag],
  ['图片气泡不出现碎图标', result.brokenImgs === 0],
  ['同一张图只出现一个气泡（不重复）', result.imgBubbles === 1],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}`);
  if (!ok) failed++;
}
if (result.errors.length) {
  console.error('页面报错：', result.errors);
  failed++;
}
console.log(failed ? `\n${failed} 项未通过` : '\n全部通过');
process.exit(failed ? 1 : 0);
