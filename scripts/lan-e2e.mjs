/**
 * 局域网房间端到端验证（真实浏览器）。
 *
 * 覆盖三件必须在真浏览器里才能验的事：
 * 1. /lan 页能生成二维码（SVG 里有实际模块，不是空图）
 * 2. 访客打开 /lan/:code 会自动做同网校验并通过
 * 3. 发送方与访客能在两个标签页里真的把字节传完
 *
 * 运行：node scripts/lan-e2e.mjs
 * 前提：API 起在 8799，web 起在 5199（vite.lan-check.config.ts）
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

const email = `lan-e2e-${Date.now()}@example.com`;

const browser = await chromium.launch({
  // 本机已安装的 chromium 版本与 playwright 默认期望的版本号不同，显式指定路径
  executablePath:
    process.env.CHROME_PATH ??
    'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe',
  // mDNS 混淆会让同机两个上下文的 host candidate 变成随机名，直连打不通
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});

try {
  const ctxA = await browser.newContext({ permissions: [] });
  const pageA = await ctxA.newPage();
  pageA.on('pageerror', (e) => console.log('  [pageA error]', e.message));

  console.log('\n▸ 注册并进入局域网页');
  await pageA.goto(`${WEB}/login`, { waitUntil: 'networkidle' });

  // 登录页用 Tabs 切换「登录 / 注册」
  await pageA.getByRole('tab', { name: '注册' }).click();
  await pageA.waitForTimeout(400);

  await pageA.locator('#displayName').fill('局域网测试');
  await pageA.locator('#email').fill(email);
  await pageA.locator('#password').fill('lan-e2e-password-1');
  await pageA.getByRole('button', { name: /注册并进去/ }).click();
  await pageA.waitForTimeout(2500);
  await pageA.screenshot({ path: `${SHOTS}/lan-00-login.png` });

  const registered = !pageA.url().includes('/login');
  if (!registered) {
    const errText = await pageA.locator('[role="alert"]').first().innerText().catch(() => '');
    console.log('  · 注册失败提示：', errText.replace(/\n/g, ' | '));
  }
  check('注册并登录成功', registered, `url=${pageA.url()}`);

  await pageA.goto(`${WEB}/lan`, { waitUntil: 'networkidle' });
  await pageA.waitForTimeout(1500);

  const lanHeading = await pageA.getByText(/同一个网/).first().isVisible().catch(() => false);
  check('局域网页渲染出标题', lanHeading, await pageA.locator('h1').first().innerText().catch(() => ''));
  await pageA.screenshot({ path: `${SHOTS}/lan-01-empty.png` });

  console.log('\n▸ 选择文件并生成二维码');
  // 用 setInputFiles 直接喂文件，绕开系统文件选择器
  const fileInput = pageA.locator('input[type="file"]').first();
  await fileInput.setInputFiles({
    name: 'lan-demo.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('yankdrop lan room payload '.repeat(2000)),
  });
  await pageA.waitForTimeout(900);
  await pageA.screenshot({ path: `${SHOTS}/lan-02-selected.png` });

  await pageA.getByRole('button', { name: /生成二维码/ }).click();
  await pageA.waitForTimeout(2500);
  await pageA.screenshot({ path: `${SHOTS}/lan-03-room.png` });

  const roomCode = await pageA
    .locator('p.tabular')
    .filter({ hasText: /^[2-9a-z]{8}$/ })
    .first()
    .innerText()
    .catch(() => '');
  check('拿到 8 位房间号', /^[2-9a-z]{8}$/.test(roomCode.trim()), roomCode);

  const qrSvg = pageA.locator('svg').filter({ has: pageA.locator('path') }).first();
  const qrInner = await pageA.locator('div.bg-white svg').first().innerHTML().catch(() => '');
  check('二维码已渲染（SVG 有内容）', qrInner.length > 200, `len=${qrInner.length}`);

  console.log('\n▸ 访客打开链接：自动同网校验');
  const ctxB = await browser.newContext({ permissions: [] });
  const pageB = await ctxB.newPage();
  pageB.on('pageerror', (e) => console.log('  [pageB error]', e.message));

  await pageB.goto(`${WEB}/lan/${roomCode.trim()}`, { waitUntil: 'networkidle' });
  await pageB.waitForTimeout(3000);
  await pageB.screenshot({ path: `${SHOTS}/lan-04-guest.png` });

  const bodyText = await pageB.locator('body').innerText();
  const verified = bodyText.includes('同网已校验');
  check('访客通过同网校验', verified, bodyText.slice(0, 160).replace(/\n/g, ' | '));
  check('访客能看到文件名', bodyText.includes('lan-demo.txt'), bodyText.slice(0, 200).replace(/\n/g, ' | '));

  console.log('\n▸ 真实传输');
  if (verified) {
    await pageB.getByRole('button', { name: /接收全部/ }).click();

    // 等发送方与访客都进入 transferring/completed
    let senderDone = false;
    let guestDone = false;
    for (let i = 0; i < 40; i += 1) {
      await pageB.waitForTimeout(500);
      const bText = await pageB.locator('body').innerText();
      const aText = await pageA.locator('body').innerText();
      if (bText.includes('收完了') || bText.includes('已保存')) guestDone = true;
      if (aText.includes('传完了') || aText.includes('已完成')) senderDone = true;
      if (senderDone && guestDone) break;
    }

    check('访客收到文件', guestDone, (await pageB.locator('body').innerText()).slice(0, 200).replace(/\n/g, ' | '));
    check('发送方显示完成', senderDone, (await pageA.locator('body').innerText()).slice(0, 200).replace(/\n/g, ' | '));

    await pageB.screenshot({ path: `${SHOTS}/lan-05-guest-done.png` });
    await pageA.screenshot({ path: `${SHOTS}/lan-06-sender-done.png` });
  }

  await ctxB.close();
  await ctxA.close();
} finally {
  await browser.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`局域网房间 E2E：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
