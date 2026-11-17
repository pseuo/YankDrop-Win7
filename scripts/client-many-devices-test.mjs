/**
 * 大网设备列表回归测试：把预览 mock 换成 230 台设备，验证
 * 首屏只画 24 行 + 「显示更多」分批 + 搜索过滤 + 无控制台报错。
 * 前置：在 5199 端口起客户端前端开发服务（cd apps/client/frontend && npx vite --port 5199）。
 * 运行：node scripts/client-many-devices-test.mjs
 * 截图：.shots/client-230-devices.png / client-230-search.png
 */
import { chromium } from 'playwright';

const browser = (() => {
  return (async () => {
    for (const o of [{ channel: 'chrome' }, {}, { channel: 'msedge' }]) {
      try { return await chromium.launch(o); } catch {}
    }
  })();
})();
const b = await browser;
const page = await b.newPage({ viewport: { width: 1280, height: 860 } });
const errs = [];
page.on('pageerror', e => errs.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

// 只在测试里替换预览 mock 的设备清单：造一个 230 台的公共 Wi-Fi
await page.route('**/src/wails.js', async route => {
  const res = await route.fetch();
  let body = await res.text();
  const peers = Array.from({ length: 230 }, (_, i) => {
    const n = String(i + 1).padStart(3, '0');
    const bad = i % 37 === 0;
    return `  { id: '10.0.${Math.floor(i / 254) + 1}.${i % 254 + 1}:45888', name: '办公室设备-${n}', addr: '10.0.${Math.floor(i / 254) + 1}.${i % 254 + 1}:45888', version: '${bad ? '0.2.0' : '0.3.0'}', compatible: ${!bad} }`;
  }).join(',\n');
  body = body.replace(/const mockPeers = \[[\s\S]*?\n\];/, `const mockPeers = [\n${peers},\n];`);
  await route.fulfill({ response: res, body });
});

await page.goto('http://localhost:5199/', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => localStorage.setItem('yankdrop.preview.settings', JSON.stringify({ onboardingDone: true })));
await page.goto('http://localhost:5199/', { waitUntil: 'networkidle' });
await page.waitForSelector('.device', { timeout: 15000 });
await page.waitForTimeout(600);

const initial = {
  count: await page.textContent('#deviceCount'),
  rows: await page.$$eval('.device', els => els.length),
  moreHidden: await page.$eval('#deviceMore', el => el.hidden),
  moreMeta: await page.textContent('#devMoreMeta'),
};
await page.screenshot({ path: '.shots/client-230-devices.png' });

// 搜索：只留下一个名字里带 187 的
await page.fill('#devSearch', '187');
await page.waitForTimeout(300);
const searched = {
  count: await page.textContent('#deviceCount'),
  rows: await page.$$eval('.device', els => els.length),
  first: await page.textContent('.device .dev-name'),
  moreHidden: await page.$eval('#deviceMore', el => el.hidden),
};
await page.screenshot({ path: '.shots/client-230-search.png' });

// 清空搜索 → 点显示更多 → 应追加 48 行
await page.fill('#devSearch', '');
await page.waitForTimeout(300);
await page.click('#devMoreBtn');
await page.waitForTimeout(300);
const afterMore = {
  rows: await page.$$eval('.device', els => els.length),
  moreMeta: await page.textContent('#devMoreMeta'),
};

console.log(JSON.stringify({ initial, searched, afterMore, errors: errs }, null, 2));
await b.close();
