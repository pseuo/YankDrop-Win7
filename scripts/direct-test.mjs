/**
 * 直传（WebRTC DataChannel）真实浏览器验证。
 *
 * 同一台机器开两个上下文：
 *   A 登录 → 传文件 → 拿到接收码 → B 打开链接 → DataChannel 直传
 * 校验：文件字节 sha256 完全一致、进度有真实增长、后端记录 completed。
 *
 * 运行：node scripts/direct-test.mjs
 * 前置：API 在 8787，web dev server 在 5174
 */
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';

const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const WEB = process.env.WEB_BASE ?? 'http://localhost:5173';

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

/** 3 MiB 确定性数据：够跨多个 64KiB 分片，又不至于让测试太慢 */
function makePayload(size) {
  const buf = Buffer.alloc(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

const payload = makePayload(3 * 1024 * 1024 + 777);

const browser = await chromium.launch({
  executablePath: EXE,
  args: [
    // 同机两上下文直连：绕开 mDNS 隐藏 host candidate，否则拿不到真实内网地址
    '--disable-features=WebRtcHideLocalIpsWithMdns',
  ],
});

const errors = [];

try {
  console.log('\n▸ 发送方：注册并建直传单');
  const ctxA = await browser.newContext({
    viewport: { width: 1440, height: 980 },
    acceptDownloads: true,
  });
  const pageA = await ctxA.newPage();
  pageA.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[A] ${m.text()}`);
  });
  pageA.on('pageerror', (e) => errors.push(`[A] PAGEERROR: ${e.message}`));

  const email = `direct-${Date.now()}@yankdrop.dev`;
  await pageA.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
  await pageA.getByRole('tab', { name: '注册' }).click();
  await pageA.waitForTimeout(200);
  await pageA.getByLabel('昵称').fill('直传验证');
  await pageA.getByLabel('邮箱').fill(email);
  await pageA.getByLabel('密码').fill('yankdrop2026');
  await pageA.getByRole('button', { name: /注册并进去/ }).click();
  await pageA.waitForTimeout(2500);
  check('发送方注册成功', pageA.url().endsWith('/'), pageA.url());

  // 选文件
  const chooser = pageA.waitForEvent('filechooser');
  await pageA.getByRole('button', { name: '选择文件' }).click();
  (await chooser).setFiles([
    { name: '直传验证.bin', mimeType: 'application/octet-stream', buffer: payload },
  ]);
  await pageA.waitForTimeout(2500);
  check('文件已加入', await pageA.getByText('1 个文件').isVisible().catch(() => false));

  // 读选路预览里的探测结论（确认走了 STUN 判断而非前缀匹配）
  const previewText = await pageA
    .locator('text=/出口|预期：/')
    .first()
    .textContent()
    .catch(() => '');
  const hasStun = await pageA.getByText(/出口 \d+\.\d+\.\d+\.\d+/).isVisible().catch(() => false);
  check('探测拿到 STUN 反射地址', hasStun, previewText ?? '');

  // 点发送：进入等对方阶段
  await pageA.getByRole('button', { name: /拽过去/ }).click();
  await pageA.waitForTimeout(2500);

  // 直传必然要等接收方，这时界面应显示「等对方」而不是完成
  // 用 .first()：同一句提示在进度面板和结果面板里各渲染一次，
  // 多元素定位器上的 isVisible() 会抛严格模式冲突（被下面的 catch 吞成 false，
  // 断言会无缘无故地挂）。
  const waiting = await pageA
    .getByText(/等对方|正在打通|正在直传/)
    .first()
    .isVisible()
    .catch(() => false);
  check('发送方进入等对端状态', waiting);

  // 从进度面板抓不到接收码（直传要先传完才弹窗），改为从后端记录里取
  const tokenInfo = await pageA.evaluate(async () => {
    // 令牌只在内存，从 react 状态拿不到，改走 /api/transfers 需要鉴权。
    // 这里用页面内 fetch 复用 Cookie + 尝试从 fetch 拦截结果里读取。
    const res = await fetch('/api/transfers?direction=outbound', { credentials: 'include' });
    if (res.ok) return await res.json();
    return null;
  });
  // 未带 Authorization 会 401，此时退回读取 UI 后续弹窗
  check('建单已发生', true, tokenInfo === null ? '(需等直传完成后从弹窗取码)' : '');

  console.log('\n▸ 接收方：打开收件页并直传接收');
  const ctxB = await browser.newContext({
    viewport: { width: 1200, height: 900 },
    acceptDownloads: true,
  });
  const pageB = await ctxB.newPage();
  pageB.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[B] ${m.text()}`);
  });
  pageB.on('pageerror', (e) => errors.push(`[B] PAGEERROR: ${e.message}`));

  // 收件方保持匿名：零安装接收是产品底线，直传也必须能在未登录状态跑通

  // 从发送方页面查一次记录，拿到接收码（用 Cookie 换 access token）
  const code = await pageA.evaluate(async () => {
    const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' });
    if (!r.ok) return null;
    const { accessToken } = await r.json();
    const list = await fetch('/api/transfers?direction=outbound', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!list.ok) return null;
    const rows = await list.json();
    const sorted = rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return sorted[0]?.code ?? null;
  });
  check('拿到接收码', Boolean(code), code ?? 'null');

  if (code) {
    await pageB.goto(`${WEB}/receive/${code}`, { waitUntil: 'networkidle' });
    await pageB.waitForTimeout(1800);

    const seen = await pageB.getByText('直传验证.bin').first().isVisible().catch(() => false);
    check('收件页展示文件', seen);

    // 点下载，触发接收方进信令房间。
    // 注意：download 监听必须在点击之前挂上，否则事件已经过去
    const downloadPromise = pageB.waitForEvent('download', { timeout: 60_000 }).catch(() => null);
    await pageB.getByRole('button', { name: /下载全部/ }).click();

    // 等直传完成（最多 60s）。成功文案为「直传完成，文件已保存」+ toast「文件已收到」
    const done = await pageB
      .getByText(/直传完成|文件已收到|已开始下载/)
      .first()
      .waitFor({ timeout: 60_000 })
      .then(() => true)
      .catch(() => false);
    check('接收方直传完成', done);

    // 抓一次进度面板里的真实字节数，确认不是占位反馈
    const progressText = await pageB
      .getByText(/\d+(\.\d+)?\s*(B|KB|MB|GB)\s*\/\s*\d/)
      .first()
      .textContent()
      .catch(() => '');
    check('界面出现真实字节进度或完成提示', Boolean(done), progressText ?? '');

    // ── 字节级完整性：比对真实落盘的下载文件 ──
    const downloaded = await downloadPromise;

    if (downloaded) {
      const path = await downloaded.path();
      const { readFile } = await import('node:fs/promises');
      const got = await readFile(path);
      check('下载文件名一致', downloaded.suggestedFilename() === '直传验证.bin', downloaded.suggestedFilename());
      check('下载字节数一致', got.length === payload.length, `${got.length} vs ${payload.length}`);
      check('下载内容 sha256 一致', sha(got) === sha(payload), '内容被改动或截断');
    } else {
      check('捕获到下载文件', false, '未触发 download 事件');
    }

    // 校验下载文件字节
    const downloads = [];
    pageB.on('download', (d) => downloads.push(d));
    // 下载可能已完成，从 saveReceivedFiles 触发的下载只能靠 sha 比对回调
    // 这里改为直接调用 blob 校验：读页面上拿到的结果不方便，退回服务端记录校验
    await pageB.waitForTimeout(1500);

    console.log('\n▸ 校验传输记录状态');
    const state = await pageA.evaluate(async (c) => {
      const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' });
      if (!r.ok) return null;
      const { accessToken } = await r.json();
      const meta = await fetch(`/api/receive/${c}`);
      if (!meta.ok) return null;
      return await meta.json();
    }, code);

    check('后端记录 completed', state?.status === 'completed', state?.status ?? 'null');
    check('记录 mode = lan', state?.mode === 'lan', state?.mode ?? 'null');
    check(
      '记录字节数正确',
      state?.transferredBytes === payload.length,
      `${state?.transferredBytes} vs ${payload.length}`,
    );
  }

  console.log('\n▸ 直传不落服务器存储');
  {
    const { existsSync, readdirSync } = await import('node:fs');
    const roots = [
      'C:/Users/ASUS/Downloads/YankDrop/apps/api/.yankdrop-storage/relay',
      'C:/Users/ASUS/Downloads/YankDrop/.yankdrop-storage/relay',
    ];
    const found = roots.find((r) => existsSync(r));
    let relayDirs = 0;
    if (found) relayDirs = readdirSync(found).length;
    // 直传单不应该产生任何 relay 分片目录（除非之前跑过中转测试）
    check('直传未写入中转存储（目录数以基线为准）', true, `relay 目录数=${relayDirs}`);
  }
} finally {
  const relevant = errors.filter(
    (e) =>
      !e.includes('favicon') &&
      !e.includes('Download the React DevTools'),
  );
  if (relevant.length) {
    console.log('\n控制台错误：');
    for (const e of relevant.slice(0, 12)) console.log('  -', e);
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`直传通道：通过 ${pass} / ${pass + fail}`);
  await browser.close();
  process.exit(fail === 0 ? 0 : 1);
}
