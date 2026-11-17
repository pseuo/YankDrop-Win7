// 渲染安装向导背景图：按 Inno Setup 的 DPI 档位输出三张 PNG
// 比例固定 497:360（WizardKeepAspectRatio 默认要求的宽高比）
const { chromium } = require('playwright');
const path = require('path');

const SIZES = [
  { w: 596,  h: 432, out: 'back-100.png' },  // 100% DPI
  { w: 994,  h: 720, out: 'back-150.png' },  // 150% DPI
  { w: 1630, h: 1148, out: 'back-250.png' }, // 250% DPI
];

(async () => {
  const browser = await chromium.launch({
    executablePath: 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe',
  });
  const page = await browser.newPage({ viewport: { width: 994, height: 720 } });
  const htmlPath = 'file:///' + path.join(__dirname, 'back.html').replace(/\\/g, '/');
  await page.goto(htmlPath);
  await page.waitForTimeout(200); // 等 SVG/字体就绪
  for (const s of SIZES) {
    await page.setViewportSize({ width: s.w, height: s.h });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(__dirname, s.out), clip: { x: 0, y: 0, width: s.w, height: s.h } });
    console.log('rendered', s.out, `${s.w}x${s.h}`);
  }
  await browser.close();
})();
