// 渲染安装向导背景图：按 Inno Setup 的 DPI 档位输出三张 PNG
// 比例固定 497:360（WizardKeepAspectRatio 默认要求的宽高比）
//
// 版本号必须从外面传：背景图上印着「SETUP vX.Y.Z」，写死过一次 v0.3.0，
// 结果安装包标题栏是 0.6.2、徽标还挂着 0.3.0。
//
// 用法：node render.js --version=0.6.2
//       （或环境变量 YANKDROP_VERSION，都没有就用 0.0.0 占位）
const { chromium } = require('playwright');
const path = require('path');

const SIZES = [
  { w: 596,  h: 432, out: 'back-100.png' },  // 100% DPI
  { w: 994,  h: 720, out: 'back-150.png' },  // 150% DPI
  { w: 1630, h: 1148, out: 'back-250.png' }, // 250% DPI
];

const CHROME = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe';

function argVersion() {
  const hit = process.argv.find((a) => a.startsWith('--version='));
  if (hit) return hit.split('=')[1];
  return process.env.YANKDROP_VERSION || '0.0.0';
}

(async () => {
  const version = argVersion().replace(/^v/, '');
  const browser = await chromium.launch({ executablePath: CHROME });
  const page = await browser.newPage({ viewport: { width: 994, height: 720 } });
  const htmlPath = 'file:///' + path.join(__dirname, 'back.html').replace(/\\/g, '/');
  await page.goto(htmlPath + '?v=' + encodeURIComponent(version));
  // 徽标文本改完再截图，否则可能截到占位值
  await page.waitForFunction(
    (v) => {
      const el = document.getElementById('ver');
      return el && el.textContent === 'v' + v;
    },
    version,
    { timeout: 3000 },
  );
  await page.waitForTimeout(200); // 等 SVG/字体就绪
  for (const s of SIZES) {
    await page.setViewportSize({ width: s.w, height: s.h });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(__dirname, s.out), clip: { x: 0, y: 0, width: s.w, height: s.h } });
    console.log('rendered', s.out, `${s.w}x${s.h}`, 'v' + version);
  }
  await browser.close();
})();
