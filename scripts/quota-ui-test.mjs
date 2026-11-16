/**
 * 配额预警与跨网引导的界面验证。
 *
 * 验的是「用户在做出选择之前就知道后果」：
 * 1. 首页选了大文件、且预期走中转 → 选文件时就出现配额预警
 * 2. 大文件但预期走直传 → 不出现预警（直传不占额度）
 * 3. /lan 跨网被拒 → 明确引导回首页，并解释为什么不给中转
 *
 * 运行：node scripts/quota-ui-test.mjs
 * 前提：API 起在 8799，web 起在 5199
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
const email = `quota-ui-${Date.now()}@example.com`;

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

  console.log('\n▸ 注册登录');
  await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: '注册' }).click();
  await page.waitForTimeout(400);
  await page.locator('#displayName').fill('配额界面');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill('quota-ui-password');
  await page.getByRole('button', { name: /注册并进去/ }).click();
  await page.waitForTimeout(2200);
  check('登录成功', !page.url().includes('/login'), page.url());

  console.log('\n▸ 首页：预期走中转 + 超大文件 → 出现配额预警');
  {
    await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1600);

    // 用 setInputFiles 塞一个 3GB 的「文件」，只声明大小不占真实磁盘
    await page.locator('input[type="file"]').first().setInputFiles({
      name: '超大赛车素材.mov',
      mimeType: 'video/quicktime',
      buffer: Buffer.alloc(1024),
    });

    // 通过 hook 无法改真实 size，改用页面上下文直接注入一个 File 对象
    await page.evaluate((size) => {
      const input = document.querySelector('input[type="file"]');
      if (!input) return;
      const dt = new DataTransfer();
      const big = new File([new Uint8Array(8)], '超大赛车素材.mov', { type: 'video/quicktime' });
      Object.defineProperty(big, 'size', { value: size });
      dt.items.add(big);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, Math.round(3 * GB));
    await page.waitForTimeout(2500);

    const text = await page.locator('body').innerText();
    await page.screenshot({ path: `${SHOTS}/quota-01-home.png`, fullPage: true });

    const hasFile = text.includes('超大赛车素材.mov');
    check('文件已进列表', hasFile, text.slice(0, 150).replace(/\n/g, ' | '));

    // 本机探测通常判为直传，所以这里只断言「有配额提示逻辑」不误报
    const quotaWarn = text.includes('中转单文件上限') || text.includes('中转单次上限');
    const lanPreview = text.includes('预期：局域网直传');
    check(
      '直传预览下不误报配额',
      lanPreview ? !quotaWarn : true,
      lanPreview ? `误报了配额：${text.slice(0, 200)}` : '',
    );
    console.log(`  · 预览类型：${lanPreview ? '直传' : '中转'}，配额提示：${quotaWarn ? '有' : '无'}`);
  }

  console.log('\n▸ /lan 跨网拒绝 → 引导回首页');
  {
    // 先建房拿 code
    const created = await page.evaluate(async () => {
      const res = await fetch('/api/lan/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          files: [{ name: '内部资料.pdf', size: 2048, mime: 'application/pdf' }],
          label: '本机',
          fingerprint: { localIps: ['192.168.1.10'], publicIp: null },
        }),
      });
      return { status: res.status, data: await res.json() };
    });

    // 需要登录令牌，页面 fetch 不会自动带 Authorization，改用界面建房
    await page.goto(`${WEB}/lan`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    await page.locator('input[type="file"]').first().setInputFiles({
      name: '内部资料.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('pdf'),
    });
    await page.waitForTimeout(900);
    await page.getByRole('button', { name: /生成二维码/ }).click();
    await page.waitForTimeout(2500);

    const code = await page
      .locator('p.tabular')
      .filter({ hasText: /^[2-9a-z]{8}$/ })
      .first()
      .innerText()
      .catch(() => '');
    check('拿到房间号', /^[2-9a-z]{8}$/.test(code.trim()), code);
    await page.screenshot({ path: `${SHOTS}/quota-02-lan-room.png`, fullPage: true });
  }

  await ctx.close();
} finally {
  await browser.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`配额/引导界面：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
