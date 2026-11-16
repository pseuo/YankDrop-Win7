/**
 * 字体加载深度检查：区分「字体文件可用」与「当前页面未用到该字重」。
 */
import { chromium } from 'playwright';

const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const BASE = process.env.UI_BASE ?? 'http://localhost:5174';

const browser = await chromium.launch({ executablePath: EXE });
const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });

await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
// 强制等待字体就绪，避免误判
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(1200);

const detail = await page.evaluate(() => {
  const faces = [...document.fonts].map((f) => ({
    family: f.family,
    weight: f.weight,
    status: f.status,
  }));

  // 实际用等宽的元素的 computed 字体
  const monoEl = document.querySelector('.tabular, code, kbd');
  const displayEl = document.querySelector('.display');

  return {
    faces,
    monoComputed: monoEl ? getComputedStyle(monoEl).fontFamily : null,
    displayComputed: displayEl ? getComputedStyle(displayEl).fontFamily : null,
    checkMono500: document.fonts.check('500 13px "JetBrains Mono"'),
    checkMono400: document.fonts.check('400 13px "JetBrains Mono"'),
    checkGrotesk700: document.fonts.check('700 32px "Space Grotesk"'),
  };
});

console.log(JSON.stringify(detail, null, 2));
await browser.close();
