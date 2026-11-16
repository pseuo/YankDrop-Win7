/**
 * 公网模式「主动提醒 + 带锁重发」UI 验收。
 *
 * 验三种状态，因为这三条覆盖了这段代码的全部分支：
 * 1. internal 模式：**不出现**任何提醒（内部互传不该被噪音打扰）
 * 2. public + 无提取码：出现提醒，且有「带锁重发」入口
 * 3. public + 有提取码：不出现提醒（已经有锁了，再提醒是重复）
 *
 * 另外验一次重发的关键副作用：点了之后文件回到待发列表、
 * 加锁面板展开、**提取码没被自动填**（自动发等于替用户决定钥匙）。
 *
 * 运行：node scripts/public-lock-prompt-ui.mjs
 */
import { chromium } from 'playwright';

const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:5199';
const API = process.env.API_BASE ?? 'http://127.0.0.1:8896';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@test.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin-password-123';

const EXE = process.env.CHROMIUM_PATH ?? undefined;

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

async function setMode(mode) {
  const login = await fetch(`${API}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  }).then((r) => r.json());

  const res = await fetch(`${API}/api/admin/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ mode, inviteRequired: false }),
  });
  if (!res.ok) throw new Error(`切模式失败: ${res.status}`);
  return res.json();
}

/**
 * 在页面上登录一个全新账号（每次都用新账号，避免撞限流与历史数据）。
 *
 * ⚠️ 会话令牌只存在内存里，**任何整页跳转都会丢登录态**。
 * 所以登录之后全程不能再 `page.goto`，否则会出现
 * 「按钮全部 disabled、点发送没反应」这种看起来像功能坏了的现象。
 */
async function loginFresh(page) {
  const email = `lockprompt${Date.now()}${Math.floor(Math.random() * 1e4)}@example.com`;
  const password = 'lock-prompt-pw-123';

  const reg = await fetch(`${API}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName: '测试发送方' }),
  });
  if (!reg.ok) throw new Error(`注册失败: ${reg.status} ${await reg.text()}`);

  await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded' });
  // 等表单真正就绪再填：SPA 首次渲染有一小段空窗
  await page.waitForSelector('input[type="email"]', { state: 'visible', timeout: 10_000 });
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);

  /**
   * 回读一次输入框的实际值。
   *
   * 不 print 只靠猜的话，这类失败只表现为服务端一句「邮箱或密码不正确」，
   * 而真实原因往往是「填进去的东西不是我以为的那个」（自动填充、
   * 输入被清空、或者页面用了受控组件吞掉了 fill 的值）。
   */
  const filledEmail = await page.inputValue('input[type="email"]');
  const filledPassword = await page.inputValue('input[type="password"]');
  if (filledEmail !== email || filledPassword !== password) {
    throw new Error(
      `表单回读不一致：期望 ${email} / ${password.length}位，` +
        `实际 ${filledEmail} / ${filledPassword.length}位`,
    );
  }
  /**
   * 提交按钮的文案是**「进去」**，唯一一个。
   *
   * 三个坑，每个都踩过：
   * 1. 顶部导航的「登录」是 `<a>`，不是 button；
   * 2. tab 里的「登录」「注册」也是 `<button>`，按 `/登录|注册/` 会点错 tab；
   * 3. tab 的「注册」同样满足 `type === 'submit'` 这类宽条件（Radix/Base UI 的
   *    tab trigger 在表单内会被当成可提交元素），命中它就会**在注册模式**下
   *    提交一个已存在的邮箱，服务端报「邮箱或密码不正确」——症状极像密码错了。
   *
   * 所以只认「进去」两个字，别用宽条件。
   */
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === '进去',
    );
    if (!btn) throw new Error('找不到「进去」按钮');
    btn.click();
  });
  // 等真的进了主界面：首页投放区出现即算登录完成
  try {
    await page.waitForFunction(
      () =>
        document.body.innerText.includes('把文件拽进来') ||
        document.body.innerText.includes('猛拽过来'),
      { timeout: 15_000 },
    );
  } catch {
    // 把页面上的错误文案带出来，否则只剩一个 TimeoutError，看不出是密码错还是限流
    const body = await page.locator('body').innerText().catch(() => '(读不到)');
    throw new Error(`登录后未进入主界面。页面内容：${body.slice(0, 300)}`);
  }
  await page.waitForTimeout(400);
  return email;
}

/**
 * 发一次文件。
 *
 * **不重新 goto**：登录态在内存里，整页跳转就等于把自己登出。
 * 发送完成后页面会自己清空待发区，直接可以发下一次。
 */
async function sendOnce(page, { pin } = {}) {
  // 先回到首页（用客户端路由：点导航里的「发送」链接，不触发整页加载）
  const onHome = await page.evaluate(() => document.body.innerText.includes('把文件拽进来'));
  if (!onHome) {
    await page.evaluate(() => {
      const link = [...document.querySelectorAll('a')].find((a) =>
        /发送/.test(a.textContent ?? ''),
      );
      (link)?.click();
    });
    await page.waitForTimeout(700);
  }

  // 塞两个小文件
  const input = page.locator('input[type="file"]').first();
  await input.setInputFiles([
    { name: 'prompt-a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
    { name: 'prompt-b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
  ]);
  await page.waitForTimeout(1200);

  if (pin) {
    /**
     * 展开加锁面板。
     *
     * 必须**幂等**：面板可能在上一轮已经被展开（比如刚点过「带提取码重发」），
     * 这时再点一次「加一道锁」是收起它，随后 `fill('#share-pin')` 就会等到超时。
     * 所以先看输入框在不在，再决定要不要点。
     */
    const pinVisible = await page.locator('#share-pin').isVisible().catch(() => false);
    if (!pinVisible) {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find((b) =>
          /加一道锁/.test(b.textContent ?? ''),
        );
        btn?.click();
      });
      await page.waitForSelector('#share-pin', { state: 'visible', timeout: 5_000 });
    }
    await page.fill('#share-pin', pin);
  }

  // 点「拽过去」
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      /拽过去/.test(b.textContent ?? ''),
    );
    btn?.click();
  });

  /**
   * 先断言按钮不是「登录后才能发送」——如果登录态丢了，
   * 等 30 秒超时只会得到一个 TimeoutError，看不出真实原因。
   */
  const blocked = await page.evaluate(() =>
    [...document.querySelectorAll('button')].some(
      (b) => (b.textContent ?? '').includes('登录后才能发送') && b.disabled,
    ),
  );
  if (blocked) throw new Error('发送按钮仍处于「登录后才能发送」禁用态：登录态丢了');

  try {
    await page.waitForFunction(() => Boolean(document.querySelector('[role="dialog"]')), {
      timeout: 30_000,
    });
  } catch (err) {
    /**
     * 失败时把页面上的错误文案一起抛出来——
     * 这段流程的失败几乎都表现为「弹窗不出现」，而原因（配额、限流、
     * 上传失败）全都只写在页面上。不看它就只能猜。
     */
    const body = await page.locator('body').innerText().catch(() => '(读不到)');
    const hint = body.match(/[^\n]*(失败|无效|已用完|稍后再试|出错了)[^\n]*/)?.[0] ?? '(无错误文案)';
    throw new Error(`发送后未出现结果弹窗。页面提示：${hint}\n${body.slice(0, 400)}`);
  }
  await page.waitForTimeout(500);
}

const browser = await chromium.launch({
  ...(EXE ? { executablePath: EXE } : {}),
  args: ['--no-sandbox'],
});

try {
  const page = await browser.newPage();
  /**
   * 屏蔽 WebRTC，强制走中转。
   *
   * 不是为了绕开测试：直传必须等接收方进房间（`peerWaitMs` 默认 60 秒），
   * 而这里要验的是**结果弹窗的文案分支**，跟字节走哪条路无关。
   * 让 `RTCPeerConnection` 不可用，走的就是「浏览器不支持直连 → 自动中转」
   * 这条真实的降级路径，比 mock 掉整个 hook 更接近线上行为。
   */
  await page.addInitScript(() => {
    // @ts-ignore 故意删掉，模拟不支持 WebRTC 的浏览器
    delete window.RTCPeerConnection;
  });

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  console.log('\n▸ internal 模式：不该出现任何加锁提醒');
  await setMode('internal');
  await loginFresh(page);
  await sendOnce(page);
  {
    const dialogText = await page.locator('[role="dialog"]').first().innerText();
    check('结果弹窗已打开', dialogText.includes('接收码'), dialogText.slice(0, 80));
    check('不出现「谁拿到都能取」提醒', !dialogText.includes('谁拿到都能取'));
    check('不出现「带提取码重发」入口', !dialogText.includes('带提取码重发'));

    // 关掉弹窗，准备下一个场景
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
        /继续传别的/.test(b.textContent ?? ''),
      );
      btn?.click();
    });
    await page.waitForTimeout(500);
  }

  console.log('\n▸ public 模式 + 未设提取码：必须主动提醒并给入口');
  /**
   * 切模式会改变 capabilities，而它有 5 分钟缓存。
   * 这里换一个**全新的页面**（不是 reload）：既拿到新的 capabilities，
   * 又自然丢掉上一个场景的内存令牌，登录态从干净状态开始。
   *
   * 不要 goto 完再 reload——连着两个导航会让表单元素在 fill 之前被卸载，
   * 表现为 `element was detached from the DOM`。
   */
  await setMode('public');
  const publicPage = await browser.newPage();
  await publicPage.addInitScript(() => {
    // @ts-ignore 同上：强制走中转，避开直传 60 秒的等待
    delete window.RTCPeerConnection;
  });
  const publicErrors = [];
  publicPage.on('pageerror', (e) => publicErrors.push(e.message));

  await loginFresh(publicPage);
  await sendOnce(publicPage);
  let publicText = '';
  {
    publicText = await publicPage.locator('[role="dialog"]').first().innerText();
    check('出现「谁拿到都能取」提醒', publicText.includes('谁拿到都能取'), publicText.slice(0, 200));
    check('提醒指出适用场景（外部/群）', /外部|群/.test(publicText), publicText.slice(0, 200));
    check('给出「带提取码重发」入口', publicText.includes('带提取码重发'), publicText.slice(0, 200));

    // 先留一张截图：这是本次新增提示的真实渲染（内部模式与已加锁都不会有它）
    await publicPage.screenshot({ path: '.shots/public-lock-prompt-remind.png' });

    // 点它 → 文件回到待发列表 + 面板展开 + 提取码为空
    await publicPage.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        /带提取码重发/.test(b.textContent ?? ''),
      );
      btn?.click();
    });
    await publicPage.waitForTimeout(1200);

    const bodyText = await publicPage.locator('body').innerText();
    check('点击后旧结果弹窗关闭', !bodyText.includes('把这条链接丢给对方'));
    check('文件回到待发列表', bodyText.includes('prompt-a.txt'), bodyText.slice(0, 200));
    check('加锁面板已展开（出现提取码输入框）', await publicPage.locator('#share-pin').isVisible());
    const pinValue = await publicPage.inputValue('#share-pin');
    check('提取码没有被自动填（不替用户决定钥匙）', pinValue === '', pinValue);
    check('提示了「旧链接仍然敞开」', /旧链接/.test(bodyText), bodyText.slice(0, 300));

    // 清掉这批文件，准备下一个场景
    await publicPage.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        /清空/.test(b.textContent ?? ''),
      );
      btn?.click();
    });
    await publicPage.waitForTimeout(600);
  }

  console.log('\n▸ public 模式 + 已设提取码：不该再提醒（避免重复）');
  await sendOnce(publicPage, { pin: 'lk42' });
  {
    const dialogText = await publicPage.locator('[role="dialog"]').first().innerText();
    check(
      '结果弹窗显示已设提取码',
      dialogText.includes('设了提取码') || dialogText.includes('提取码'),
      dialogText.slice(0, 200),
    );
    check('不再显示「谁拿到都能取」提醒', !dialogText.includes('谁拿到都能取'), dialogText.slice(0, 200));
    check('不再显示重发入口', !dialogText.includes('带提取码重发'));
  }

  check('internal 场景无未捕获页面错误', errors.length === 0, errors.join(' | '));
  check('public 场景无未捕获页面错误', publicErrors.length === 0, publicErrors.join(' | '));

  await publicPage.screenshot({ path: '.shots/public-lock-prompt.png', fullPage: false });
  await publicPage.close();
} finally {
  await browser.close();
  // 收尾切回 internal，别把公网模式留给下一个跑测试的人
  await setMode('internal').catch(() => {});
}

console.log('\n──────────────────────────────────────────────');
console.log(`公网加锁提示 UI：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
