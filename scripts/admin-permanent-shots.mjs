/**
 * 后台「永久上传权限」界面验收。
 *
 * 要验的不是「接口能改」，而是三件只有界面才暴露的事：
 * 1. 列表里**一眼能看出谁被授权**（不用逐行点开抽屉）
 * 2. 授予/收回都有二次确认，且文案说明「不影响已有文件」
 * 3. 详情抽屉里给的是**可操作的开关**，不是只读复述
 *
 * 运行（API 在 8787、admin dev 在 5174）：
 *   node scripts/admin-permanent-shots.mjs
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const WEB = process.env.ADMIN_BASE_URL ?? 'http://localhost:5174';
const API = process.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
const EMAIL = process.env.ADMIN_EMAIL ?? 'admin@example.com';
const PASSWORD = process.env.ADMIN_PASSWORD ?? 'admin-password-123';
const OUT = process.env.SHOT_DIR ?? '.shots/admin';
const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

const TARGET = `perm-ui-${Date.now()}@example.com`;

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

/** 先造一个干净的普通账号，界面上才有「未授予」的行可操作 */
const reg = await fetch(`${API}/api/auth/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify({ email: TARGET, password: 'perm-ui-hktw-aumz', displayName: '永久UI测试' }),
}).then((r) => r.json().catch(() => null));
if (!reg?.accessToken) {
  console.log(`  \x1b[31m✗ 准备账号失败\x1b[0m ${JSON.stringify(reg?.error)}`);
  process.exit(1);
}

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch(existsSync(EXE) ? { executablePath: EXE } : {});
const page = await browser.newPage({ viewport: { width: 1560, height: 940 } });

async function shot(name) {
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log(`  ✓ ${name}.png`);
}

try {
  console.log('\n▸ 后台登录');
  await page.goto(WEB, { waitUntil: 'networkidle' });
  // 后台登录页的输入框用 ADMIN_EMAIL / ADMIN_PASSWORD 作 placeholder，
  // 而不是「邮箱 / 密码」这种自然语言——按 placeholder 定位最稳
  await page.fill('input[placeholder="ADMIN_EMAIL"]', EMAIL);
  await page.fill('input[placeholder="ADMIN_PASSWORD"]', PASSWORD);
  await page.getByRole('button', { name: '进入后台' }).click();
  await page.waitForTimeout(2500);
  check('进入后台', !page.url().includes('/login'), page.url());

  console.log('\n▸ 用户列表：永久上传列');
  await page.goto(`${WEB}/users`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);

  check('有「永久上传」列', (await page.getByRole('columnheader', { name: '永久上传' }).count()) > 0);

  // 搜到刚建的账号
  await page.fill('input[placeholder*="邮箱"]', TARGET);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);

  const row = page.locator('tr').filter({ hasText: TARGET });
  check('搜索命中该账号', (await row.count()) > 0);
  check('未授权时显示「—」', (await row.getByText('—').count()) > 0);
  check('提供「授予永久」按钮', (await row.getByRole('button', { name: /授予永久/ }).count()) > 0);

  await shot('admin-permanent-01-list');

  console.log('\n▸ 授予：二次确认说明占用后果');
  await row.getByRole('button', { name: /授予永久/ }).click();
  await page.waitForTimeout(700);
  check('弹出确认框', (await page.getByText('授予永久上传权限？').count()) > 0);
  check(
    '文案说明会一直占用磁盘',
    (await page.getByText(/一直占用服务器磁盘/).count()) > 0,
  );
  await shot('admin-permanent-02-confirm');

  await page.getByRole('button', { name: /^授\s*予$/ }).click();
  await page.waitForTimeout(2000);

  const rowAfter = page.locator('tr').filter({ hasText: TARGET });
  check('列表显示「已授予」', (await rowAfter.getByText('已授予').count()) > 0);
  check('按钮变成「收回永久」', (await rowAfter.getByRole('button', { name: /收回永久/ }).count()) > 0);
  await shot('admin-permanent-03-granted');

  console.log('\n▸ 详情抽屉：可操作的开关');
  await rowAfter.getByRole('link', { name: '永久UI测试' }).click().catch(async () => {
    await rowAfter.getByRole('button', { name: '详情' }).click();
  });
  await page.waitForTimeout(1800);
  check('抽屉里出现「永久上传」一项', (await page.getByText('永久上传').count()) > 0);
  const switchOn = await page.locator('.ant-switch-checked').count();
  check('开关处于开启态', switchOn > 0, `checked=${switchOn}`);
  check(
    '说明了开启后的含义',
    (await page.getByText(/文件不会自动过期/).count()) > 0,
  );
  await shot('admin-permanent-04-drawer');

  console.log('\n▸ 收回：文案明确「已有文件不受影响」');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const rowNow = page.locator('tr').filter({ hasText: TARGET });
  await rowNow.getByRole('button', { name: /收回永久/ }).click();
  await page.waitForTimeout(700);
  check('弹出收回确认', (await page.getByText('收回永久上传权限？').count()) > 0);
  check(
    '文案说明已有文件不受影响',
    (await page.getByText(/已上传的永久文件不受影响/).count()) > 0,
  );
  await shot('admin-permanent-05-revoke-confirm');

  await page.getByRole('button', { name: /^收\s*回$/ }).click();
  await page.waitForTimeout(2000);
  const rowEnd = page.locator('tr').filter({ hasText: TARGET });
  check('列表回到「未授予」', (await rowEnd.getByRole('button', { name: /授予永久/ }).count()) > 0);
  await shot('admin-permanent-06-revoked');
} catch (err) {
  console.log(`  \x1b[31m✗ 脚本异常\x1b[0m ${err instanceof Error ? err.message : String(err)}`);
  fail += 1;
  await shot('admin-permanent-error').catch(() => {});
} finally {
  await browser.close();
}

console.log('\n──────────────────────────────────────────────');
console.log(`后台永久权限 UI：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
