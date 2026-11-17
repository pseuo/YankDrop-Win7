// 验证：① 自绘窗口按钮已移除；② 手动直连输入校验与目标设置生效。
import { chromium } from 'playwright';

const URL = process.env.CLIENT_URL || 'http://localhost:4188/';
const EXE = process.env.CHROME_PATH || 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const browser = await chromium.launch({ headless: true, executablePath: EXE });
const ctx = await browser.newContext();
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2100); // 等 waitForRuntime 降级完成

const out = {};
// ① 自绘按钮不存在
out.btnMinExists = await page.locator('#btnMin').count();
out.winControlsExists = await page.locator('.win-controls').count();
out.statusText = await page.locator('#titlebarStatus').textContent();

// ② 手动直连：非法地址应被拒绝
const addr = page.locator('#manualAddr');
const btn = page.locator('#manualConnectBtn');
await addr.fill('这不是地址');
await btn.click();
await page.waitForTimeout(100);
out.toastOnInvalid = await page.locator('#toastMsg').textContent();
out.targetAfterInvalid = await page.locator('#sendTarget').textContent();

// ③ 合法地址应设置目标
await addr.fill('192.168.1.77:45888');
await btn.click();
await page.waitForTimeout(100);
out.targetAfterValid = await page.locator('#sendTarget').textContent();
out.manualActive = await page.locator('.manual-connect').evaluate((el) => el.classList.contains('manual-active'));
out.dropHint = await page.locator('#dropHint').textContent();

// ④ 回车也能提交
await addr.fill('');
await addr.press('Enter');
await addr.fill('10.0.0.5:9999');
await addr.press('Enter');
await page.waitForTimeout(100);
out.targetAfterEnter = await page.locator('#sendTarget').textContent();

console.log(JSON.stringify(out, null, 2));
console.log('PAGE_ERRORS=' + JSON.stringify(errors));

const checks = {
  '自绘最小化按钮已移除': out.btnMinExists === 0,
  '自绘控件容器已移除': out.winControlsExists === 0,
  '预览状态正确': out.statusText?.includes('浏览器预览模式'),
  '非法地址提示格式错误': out.toastOnInvalid?.includes('格式不对'),
  '非法地址不设为目标': out.targetAfterInvalid === '先选一台设备',
  '合法地址设为目标': out.targetAfterValid === '192.168.1.77:45888',
  '手动直连高亮生效': out.manualActive === true,
  '提示文案说明直连': out.dropHint?.includes('手动直连'),
  '回车可提交': out.targetAfterEnter === '10.0.0.5:9999',
  '无页面异常': errors.length === 0,
};
let failed = 0;
for (const [k, v] of Object.entries(checks)) {
  console.log((v ? 'PASS ' : 'FAIL ') + k);
  if (!v) failed++;
}
await browser.close();
process.exit(failed ? 1 : 0);
