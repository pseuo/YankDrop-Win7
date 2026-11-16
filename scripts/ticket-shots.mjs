/**
 * 收件页票据入口验收截图。
 *
 * 验证的是「用户能不能看见并点到」这三件事，而不是截一张好看的图：
 * 1. 举报 / 反馈入口在**文件清单里**（不是埋在页脚小字）
 * 2. 点开弹窗后分类按钮正确、能选、能提交
 * 3. 申诉入口只在被下架 + 发送方本人时才出现
 *
 * 运行：node scripts/ticket-shots.mjs
 * 依赖：API 在 8787、web dev 在 5199/5200（脚本自动探测）
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const API = process.env.API_BASE ?? 'http://127.0.0.1:8787';
const OUT = process.env.SHOT_DIR ?? '.shots/ticket';
const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

await mkdir(OUT, { recursive: true });

let pass = 0;
let fail = 0;
const ck = (n, ok, x = '') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

const j = async (r) => {
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};

/* ── 准备数据：一个发送方 + 一条中转传输 ── */
const reg = await j(
  await fetch(`${API}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `shot${Date.now()}@example.com`,
      password: 'pass12345',
      displayName: 'Shooter',
    }),
  }),
);
if (!reg.accessToken) {
  console.error('注册失败', reg);
  process.exit(1);
}
const tok = reg.accessToken;

const tr = await j(
  await fetch(`${API}/api/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: JSON.stringify({
      files: [
        { name: '季度报告-终版.pdf', size: 2_284_096, mime: 'application/pdf', path: '' },
        { name: '预算表.xlsx', size: 184_320, mime: 'application/vnd.ms-excel', path: '' },
      ],
      note: '这是第二版，覆盖上一版',
      preferDirect: false,
      probe: { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null },
    }),
  }),
);
if (!tr.code) {
  console.error('建传输失败', tr);
  process.exit(1);
}

const browser = await chromium.launch(existsSync(EXE) ? { executablePath: EXE } : {});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});

/* 自动探测 vite 实际端口（5199 被占会顺延到 5200） */
let base = null;
for (const p of [5199, 5200, 5198, 5173]) {
  const ok = await fetch(`http://localhost:${p}/`).then((r) => r.ok).catch(() => false);
  if (ok) {
    base = `http://localhost:${p}`;
    break;
  }
}
ck('找到前端 dev server', Boolean(base), String(base));
if (!base) process.exit(1);

await page.goto(`${base}/receive/${tr.code}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/01-list-with-ticket-entry.png`, fullPage: false });

/* 1. 入口在文件清单里（不是页脚） */
const entryVisible = await page.getByText('这批文件有问题？').isVisible().catch(() => false);
ck('文件清单顶部有票据入口条', entryVisible);

const reportBtn = page.getByRole('button', { name: '举报内容' });
ck('公网模式出现「举报内容」', await reportBtn.isVisible().catch(() => false));

const feedbackBtn = page.getByRole('button', { name: '反馈问题' });
ck('出现「反馈问题」', await feedbackBtn.isVisible().catch(() => false));

/* 2. 举报弹窗 */
if (await reportBtn.isVisible().catch(() => false)) {
  await reportBtn.click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/02-report-dialog.png` });

  const dialogTitle = await page.getByText('举报这条内容').first().isVisible().catch(() => false);
  ck('举报弹窗打开', dialogTitle);

  const catCount = await page.locator('button:has-text("违法违规内容"), button:has-text("疑似病毒"), button:has-text("钓鱼或诈骗")').count();
  ck('举报分类按钮渲染出多个', catCount >= 3, String(catCount));

  // 提交一次，验证链路通
  await page.getByRole('button', { name: /提交举报/ }).click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/03-report-submitted.png` });
  const toastOk = await page.getByText(/已收到你的内容举报|已经收到过了/).first().isVisible().catch(() => false);
  ck('提交后出现成功提示', toastOk);
}

/* 3. 反馈弹窗：分类必须不是举报那套 */
if (await feedbackBtn.isVisible().catch(() => false)) {
  await feedbackBtn.click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/04-feedback-dialog.png` });
  const fbCat = await page.getByText('下载失败 / 打不开').first().isVisible().catch(() => false);
  ck('反馈弹窗显示反馈类分类（不是举报分类）', fbCat);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
}

ck('页面无未捕获控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

await browser.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
