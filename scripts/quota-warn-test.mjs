/**
 * 配额预警的定向验证：强制「预期走中转」，确认超限提示真的会出现。
 *
 * 为什么要单独写：本机跑测试时 WebRTC 探测总判为直传，
 * 顺带把配额提示那块 UI 遮住了。但公司/访客场景大量是跨网，
 * 这条提示恰恰是最需要看到的那一条。
 *
 * 做法：拦截 /api/transfers 之外不干预，只把「探测结果」这条路绕开——
 * 直接注入一个大文件，并在页面上把 preferDirect 关掉（模拟跨网）。
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:5199';
const SHOTS = '.shots';
mkdirSync(SHOTS, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

const GB = 1024 * 1024 * 1024;
const email = `quota-warn-${Date.now()}@example.com`;

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ??
    'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe',
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});

try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  [page error]', e.message));

  await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: '注册' }).click();
  await page.waitForTimeout(400);
  await page.locator('#displayName').fill('配额预警');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill('quota-warn-pass');
  await page.getByRole('button', { name: /注册并进去/ }).click();
  await page.waitForTimeout(2200);
  check('登录成功', !page.url().includes('/login'), page.url());

  console.log('\n▸ 强制跨网 + 3GB 文件 → 配额预警必须出现');
  {
    await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);

    // 让 WebRTC 探测失败：断掉 STUN，探测会退回「走中转」
    await page.addInitScript(() => {
      // 覆盖 RTCPeerConnection，让 probeRouteCapability 走 catch 分支
      // @ts-ignore
      window.RTCPeerConnection = function () {
        throw new Error('blocked for test');
      };
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);

    // 注入一个 3GB 的文件（超 2GB 中转单文件上限）
    await page.evaluate((size) => {
      const input = document.querySelector('input[type="file"]');
      if (!input) return;
      const dt = new DataTransfer();
      const big = new File([new Uint8Array(8)], '跨网大文件.mov', { type: 'video/quicktime' });
      Object.defineProperty(big, 'size', { value: size });
      dt.items.add(big);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, Math.round(3 * GB));

    await page.waitForTimeout(6000);
    await page.screenshot({ path: `${SHOTS}/quota-03-warn.png`, fullPage: true });

    const text = await page.locator('body').innerText();
    const isRelay = text.includes('预期：服务器中转');
    check('探测失败 → 预览为服务器中转', isRelay, text.slice(0, 200).replace(/\n/g, ' | '));

    if (isRelay) {
      check('出现单文件超限提示', text.includes('中转单文件上限'), text.slice(0, 300).replace(/\n/g, ' | '));
      check('点名了超限文件', text.includes('跨网大文件.mov'), '');
      check('给出局域网替代路径', text.includes('局域网'), '');
    }
  }

  await ctx.close();
} finally {
  await browser.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`配额预警：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
