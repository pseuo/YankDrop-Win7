/**
 * 升级后 UI 回归检查：截图 + 字体/图标/控制台错误自检。
 * 运行：node scripts/verify-ui.mjs
 */
import { chromium } from 'playwright';

const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const OUT = '.shots';
const BASE = process.env.UI_BASE ?? 'http://localhost:5174';

const browser = await chromium.launch({ executablePath: EXE });
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 980 },
  deviceScaleFactor: 2,
});
const page = await ctx.newPage();

const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/up-login.png`, fullPage: true });

await page.getByRole('tab', { name: '注册' }).click();
await page.getByLabel('昵称').fill('升级验证');
await page.getByLabel('邮箱').fill(`up-${Date.now()}@yankdrop.dev`);
await page.getByLabel('密码').fill('yankdrop2026');
await page.getByRole('button', { name: /注册并进去/ }).click();
await page.waitForTimeout(2200);
await page.screenshot({ path: `${OUT}/up-home.png`, fullPage: true });

await page.goto(`${BASE}/transfers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/up-transfers.png`, fullPage: true });

await page.goto(`${BASE}/receive`, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/up-receive.png`, fullPage: true });

// 字体与图标自检：升级后应仍然生效
const probe = await page.evaluate(() => ({
  grotesk: document.fonts.check('700 16px "Space Grotesk"'),
  mono: document.fonts.check('500 16px "JetBrains Mono"'),
  svgCount: document.querySelectorAll('svg').length,
  bodyBg: getComputedStyle(document.body).backgroundColor,
}));

console.log('FONTS/ICONS:', JSON.stringify(probe));
console.log('CONSOLE ERRORS:', errors.length);
for (const e of errors.slice(0, 6)) console.log('  -', e);

await browser.close();
process.exit(errors.length === 0 ? 0 : 1);
