// 验证「复制连接信息」：未开启接收时拦截；开启后复制首行为 IP:端口。
import { chromium } from 'playwright';
const URL = process.env.CLIENT_URL || 'http://localhost:4188/';
const EXE = process.env.CHROME_PATH || 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const browser = await chromium.launch({ headless: true, executablePath: EXE });
const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2100);

const out = {};
await page.locator('.nav-item[data-view="recv"]').click();
// 未开启接收时点复制
await page.locator('#copyAddr').click();
await page.waitForTimeout(100);
out.toastBeforeRecv = await page.locator('#toastMsg').textContent();

// 开启接收（mock 会 100ms 后推 receive:state）
await page.locator('#recvToggle').click();
await page.waitForTimeout(400);
await page.locator('#copyAddr').click();
await page.waitForTimeout(100);
out.toastAfterRecv = await page.locator('#toastMsg').textContent();
out.clipboard = await page.evaluate(() => navigator.clipboard.readText());

console.log(JSON.stringify(out, null, 2));
console.log('PAGE_ERRORS=' + JSON.stringify(errors));
const checks = {
  '未接收时提示先开启': out.toastBeforeRecv?.includes('开启接收'),
  '复制后有引导提示': out.toastAfterRecv?.includes('手动输入地址'),
  '剪贴板首行是 IP:端口': /^\d+\.\d+\.\d+\.\d+:\d{1,5}$/.test(out.clipboard.split(/\r?\n/)[0]),
  '剪贴板含设备名说明': out.clipboard?.includes('设备名'),
  '无页面异常': errors.length === 0,
};
let failed = 0;
for (const [k, v] of Object.entries(checks)) { console.log((v ? 'PASS ' : 'FAIL ') + k); if (!v) failed++; }
await browser.close();
process.exit(failed ? 1 : 0);
