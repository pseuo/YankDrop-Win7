/**
 * 保留期 UI 验收截图（发送页档位 + 记录页剩余时间/续约/删除）。
 *
 * 为什么单独截这两页：保留期是「选一个数」这种最容易被做成假实现的交互——
 * 后端有档位、前端却把 6 小时写死在文案里，是最典型的错位。
 * 截图能一眼看出「档位有没有真的出现在界面上」。
 *
 * 运行（需要 API 在 8787、web dev 在 5173）：
 *   node scripts/retention-shots.mjs
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const WEB = process.env.WEB_BASE_URL ?? 'http://localhost:5173';
/** API 直连（不走 vite 代理）：造测试数据时用，登录态与浏览器无关 */
const API = process.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
const OUT = process.env.SHOT_DIR ?? '.shots/retention';
const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

const EMAIL = `shot-${Date.now()}@example.com`;
const PASSWORD = 'shots-hktw-aumz';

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

await mkdir(OUT, { recursive: true });

const browser = await chromium.launch(existsSync(EXE) ? { executablePath: EXE } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

async function shot(name) {
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  console.log(`  ✓ ${name}.png`);
}

try {
  console.log('\n▸ 注册并进入发送页');
  await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });

  /*
   * 注册走的是登录页里的「注册」标签页，不是另开一个入口。
   * 这里必须显式点那个 tab：只填表单不切 tab，提交的仍是登录请求，
   * 账号不存在就会静默失败——这正是第一版脚本踩到的坑
   * （截图里右上角还挂着「登录 / 注册」，说明根本没登进去）。
   */
  await page.getByRole('tab', { name: '注册' }).click();
  await page.waitForTimeout(400);

  await page.fill('input[placeholder="对方看到的名字"]', '截图用户');
  await page.fill('input[type="email"]', EMAIL);
  await page.fill('input[type="password"]', PASSWORD);
  await page.getByRole('button', { name: /注册并进去/ }).click();
  await page.waitForTimeout(2500);

  const loggedIn = await page.getByRole('button', { name: /退出登录/ }).count();
  check('注册并登录成功', loggedIn > 0, `退出按钮 count=${loggedIn}`);

  await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  check('进入发送页', page.url().includes('/'), page.url());

  console.log('\n▸ 选一个文件，检查保留档位是否渲染');
  await page.setInputFiles('input[type="file"]', {
    name: 'retention-demo.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello retention'),
  });
  await page.waitForTimeout(1200);

  const picker = await page.getByText('保存多久').count();
  check('出现「保存多久」档位区', picker > 0);

  /*
   * 档位标签在 24 小时以上统一换成「天」，不是整天的写成「X 天 Y 小时」
   * （1 天 / 1 天 12 小时 / 2 天 / 7 天）。
   * 这里按界面真实文案断言，而不是按小时数——
   * 用小时数写断言的话，「单位统一」这个改动就测不出来。
   */
  for (const label of ['1 小时', '3 小时', '6 小时', '12 小时', '1 天', '1 天 12 小时', '2 天', '7 天']) {
    const n = await page.getByRole('button', { name: new RegExp(`^${label}`) }).count();
    check(`档位「${label}」可见`, n > 0);
  }
  // 小数写法（如「1.5 天」）不该出现在档位上：要心算的都不是好文案
  check(
    '档位上不出现小数写法',
    (await page.getByRole('button', { name: /\d+\.\d+\s*天/ }).count()) === 0,
  );
  // 24 小时以上不该再出现「24 小时 / 36 小时 / 48 小时」这种混口径写法
  for (const stale of ['24 小时', '36 小时', '48 小时']) {
    const n = await page.getByRole('button', { name: new RegExp(`^${stale}`) }).count();
    check(`不再出现「${stale}」（单位已统一为天）`, n === 0, `count=${n}`);
  }

  const permanent = await page.getByRole('button', { name: '永久保存' }).count();
  check('普通账号看不到「永久保存」（无权限不渲染入口）', permanent === 0, `count=${permanent}`);

  check('默认档标了「默认」', (await page.getByText('默认').count()) > 0);

  await shot('retention-01-send-picker');

  console.log('\n▸ 选 2 天档，确认选中态');
  await page.getByRole('button', { name: /^2 天/ }).click();
  await page.waitForTimeout(400);
  const summary = await page.getByText(/2 天后自动销毁/).count();
  check('选中后摘要显示「2 天后自动销毁」', summary > 0);
  await shot('retention-02-picked-48h');

  console.log('\n▸ 记录页：剩余时间 / 续约 / 提前删除');
  /**
   * 这里不用点「拽过去」建单，而是从 Node 侧直接调一次建单接口。
   *
   * 原因：界面上建单的选路结果由本机网络决定——这台机器和 dev server 同网，
   * 探测会判成 lan（直传不落盘、没有保留期），于是记录页本来就不该有那一行。
   * 要验证的是**中转**记录的展示，就必须显式造一条 relay 记录；
   * 点按钮等网络抖动只会让这条断言随机通过或随机失败。
   *
   * 为什么从 Node 侧调而不是 page.evaluate：访问令牌只存在前端内存里
   * （绝不放 localStorage），页面内拿不到它。这里用同一组账号密码再登一次，
   * 拿到的是**同一个用户**的另一张令牌——记录归属相同，浏览器里的列表就能看到。
   */
  const login = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  }).then((r) => r.json().catch(() => null));
  const apiToken = login?.accessToken;
  check('Node 侧登录同一账号', Boolean(apiToken), JSON.stringify(login?.error));

  const relayRes = await fetch(`${API}/api/transfers`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      files: [{ name: 'relay-demo.bin', size: 2048, mime: 'application/octet-stream', path: '' }],
      // 强制走中转，并选 48 小时（界面上的「2 天」档）—— 剩余时间不会显示成「几分钟后」
      preferDirect: false,
      lanOnly: false,
      retentionHours: 48,
      probe: { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null },
    }),
  });
  const relayBody = await relayRes.json().catch(() => null);
  check('造出一条中转记录', relayRes.status === 201, `status=${relayRes.status} ${JSON.stringify(relayBody?.error)}`);

  await page.goto(`${WEB}/transfers`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);

  check('记录页显示「保留档 2 天」', (await page.getByText(/保留档 2 天/).count()) > 0);
  /*
   * 剩余时间按 formatRemaining 的格式断言，注意它中间可能带分钟：
   * 「47 小时 59 分后销毁」。这里刻意用宽松一点的模式，
   * 否则一到整点前后就会因为多了一段分钟数而误报失败。
   */
  const remaining = await page.getByText(/\d+(\.\d+)?\s*(小时|天)(\s*\d+\s*分)?后销毁/).count();
  check('显示剩余时间', remaining > 0);
  check('有「删除」入口', (await page.getByRole('button', { name: /^删除$/ }).count()) > 0);
  check('有「续约 3 小时」入口', (await page.getByRole('button', { name: /续约 3 小时/ }).count()) > 0);

  await shot('retention-03-transfers');

  console.log('\n▸ 删除确认弹窗');
  /*
   * 删除按钮要限定在**中转那条记录**里点。
   * 列表里还有一条直传记录，用 .first() 会点到它上面——
   * 那样测的就是「直传能不能删」，而这条用例要验的是中转的删除与会话文案。
   */
  const relayRow = page.locator('article').filter({ hasText: 'relay-demo.bin' });
  await relayRow.getByRole('button', { name: /^删除$/ }).click();
  await page.waitForTimeout(600);
  check('弹出二次确认', (await page.getByText('提前删除这条传输？').count()) > 0);
  await shot('retention-04-delete-confirm');

  await page.getByRole('button', { name: /确认删除/ }).click();
  await page.waitForTimeout(2500);
  const afterRow = page.locator('article').filter({ hasText: 'relay-demo.bin' });
  check('删除后该条显示「已结束」', (await afterRow.getByText('已结束').count()) > 0);
  await shot('retention-05-after-delete');
} catch (err) {
  console.log(`  \x1b[31m✗ 脚本异常\x1b[0m ${err instanceof Error ? err.message : String(err)}`);
  fail += 1;
  await shot('retention-error').catch(() => {});
} finally {
  await browser.close();
}

console.log('\n──────────────────────────────────────────────');
console.log(`保留期 UI：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
