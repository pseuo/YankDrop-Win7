// 验证 Go 客户端前端两项修复：
//  1) 浏览器预览模式能正确识别（不误判为桌面端）
//  2) 改设备名立即反映到侧栏/收件信息，且刷新后仍保留（localStorage 持久化）
//  3) 预览模式下点窗口按钮给出明确提示，而不是静默无反应
import { chromium } from 'playwright';

const URL = process.env.CLIENT_URL || 'http://localhost:4188/';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || chromium.executablePath(),
});
const ctx = await browser.newContext();
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(URL, { waitUntil: 'domcontentloaded' });
// 等待 waitForRuntime 超时降级（1500ms）后完成初始化
await page.waitForTimeout(2200);

const out = {};
out.titleBarStatus = await page.locator('#titlebarStatus').textContent();
out.selfNameInitial = await page.locator('#selfName').textContent();

// 进入设置页并改名
await page.locator('.nav-item[data-view="settings"]').click();
const nameInput = page.locator('#setDeviceName');
await nameInput.fill('测试设备 Alpha');
await nameInput.press('Tab'); // 触发 change
await page.waitForTimeout(150);

out.selfNameAfter = await page.locator('#selfName').textContent();
out.riNameAfter = await page.locator('#riName').textContent();

// 刷新页面，验证持久化
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2200);
out.selfNameAfterReload = await page.locator('#selfName').textContent();
await page.locator('.nav-item[data-view="settings"]').click();
out.inputAfterReload = await page.locator('#setDeviceName').inputValue();

// 预览模式窗口按钮提示
await page.locator('#btnMin').click();
await page.waitForTimeout(100);
out.toast = await page.locator('#toastMsg').textContent();
out.toastVisible = await page.locator('#toast').evaluate((el) => el.classList.contains('show'));

console.log(JSON.stringify(out, null, 2));
console.log('PAGE_ERRORS=' + JSON.stringify(errors));

const checks = {
  '预览模式状态正确': out.titleBarStatus?.includes('浏览器预览模式'),
  '改名即时反映到侧栏': out.selfNameAfter === '测试设备 Alpha',
  '改名即时反映到收件页': out.riNameAfter === '测试设备 Alpha',
  '改名刷新后保留(侧栏)': out.selfNameAfterReload === '测试设备 Alpha',
  '改名刷新后保留(输入框)': out.inputAfterReload === '测试设备 Alpha',
  '窗口按钮有明确提示': out.toastVisible && out.toast?.includes('桌面客户端'),
  '无页面异常': errors.length === 0,
};
let failed = 0;
for (const [k, v] of Object.entries(checks)) {
  console.log((v ? 'PASS ' : 'FAIL ') + k);
  if (!v) failed++;
}
await browser.close();
process.exit(failed ? 1 : 0);
