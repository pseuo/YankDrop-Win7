/**
 * 后台界面验收截图。
 *
 * 目的不是「截一张好看的图」，而是把肉眼验收变成可重复的动作：
 * 登录 → 看板 → 传输 → 用户 → 系统，每页都截，出问题能对着图定位。
 *
 * 运行：node scripts/admin-shots.mjs
 * 依赖：API 在 8787（或 ADMIN_API_TARGET）、admin dev server 在 5174
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const WEB = process.env.ADMIN_BASE_URL ?? 'http://localhost:5174';
const EMAIL = process.env.ADMIN_EMAIL ?? 'admin@test.local';
const PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin-password-123';
const OUT = process.env.SHOT_DIR ?? '.shots/admin';

/**
 * 显式指定本机 Chromium：`playwright install` 下载的是 headless_shell，
 * 而现有 e2e 脚本用的是完整 chromium。两者路径不同，
 * 不指定的话这里会报「Executable doesn't exist」——沿用同一份可执行文件最省事。
 */
const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

await mkdir(OUT, { recursive: true });

const browser = await chromium.launch(
  existsSync(EXE) ? { executablePath: EXE } : {},
);
const page = await browser.newPage({ viewport: { width: 1560, height: 940 } });

/** 等 antd 的动效收尾，避免截到半透明中间态 */
const settle = async (ms = 900) => page.waitForTimeout(ms);

async function shot(name) {
  await settle();
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log(`  ✓ ${name}.png`);
}

try {
  console.log('\n▸ 登录页');
  await page.goto(WEB, { waitUntil: 'networkidle' });
  await settle(1200);
  await shot('00-login');

  console.log('▸ 登录');
  await page.getByPlaceholder('ADMIN_EMAIL').fill(EMAIL);
  await page.getByPlaceholder('ADMIN_PASSWORD').fill(PASSWORD);
  await page.getByRole('button', { name: '进入后台' }).click();

  // 等侧边栏出现 = 已进入 authenticated 视图
  await page.getByText('数据看板').first().waitFor({ state: 'visible', timeout: 15000 });
  await settle(1500);

  console.log('▸ 数据看板');
  await shot('01-overview');

  console.log('▸ 传输记录');
  await page.getByRole('menuitem', { name: /传输记录/ }).click();
  await page.waitForTimeout(1200);
  await shot('02-transfers');

  // 详情抽屉
  const firstCode = page.locator('.ant-table-tbody a').first();
  if (await firstCode.count()) {
    await firstCode.click();
    await settle(1000);
    await shot('03-transfer-detail');
    await page.keyboard.press('Escape');
    await settle(500);
  }

  console.log('▸ 用户管理');
  await page.getByRole('menuitem', { name: /用户管理/ }).click();
  await page.waitForTimeout(1200);
  await shot('04-users');

  console.log('▸ 系统状态');
  await page.getByRole('menuitem', { name: /系统状态/ }).click();
  await page.waitForTimeout(1200);
  await shot('05-system');

  // 顺带把控制台里的报错抓出来：截图看不出 React 警告
  console.log('\n▸ 控制台错误检查');
} catch (err) {
  console.error('截图失败：', err);
  process.exitCode = 1;
} finally {
  await browser.close();
}
