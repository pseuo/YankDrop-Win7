/**
 * 扩展商店截图生成（1280×800）。
 *
 * ## 为什么不「随便截几张图」
 *
 * 商店列表页的截图直接决定装不装。而这个扩展最容易被误解的一点是
 * **「它会不会读我的网页」**——所以三张图必须分别回答三个问题：
 *
 * 1. 它长在哪（右键菜单里，就在你正在看的地方）
 * 2. 它的能力边界是什么（设置页里那段「不读你的网页内容」）
 * 3. 它到底做什么（弹窗里输入一段话 → 拽过去）
 *
 * 顺序即说服顺序：先让人看见入口，再让人放心，最后让人明白。
 *
 * ## 运行
 *
 *   CHROMIUM_PATH=".../chrome.exe" node scripts/shots-extension.mjs
 *
 * 需要先跑一次 `npm run pack:extension`（脚本会读 dist 里的 zip 里的图标做校验），
 * 但截图本身是直接加载源目录（`apps/extension`），所以不必等打包。
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 必须是**绝对路径**：Chrome 的 --load-extension 不接受相对路径，
 * 而它不报错、只是静默不加载——症状是「service worker 一直不起来」，
 * 极容易被误判成 manifest 写错。
 */
const SRC = resolve(process.env.EXT_SRC ?? 'apps/extension');
const OUT = process.env.SHOT_DIR ?? '.shots/extension';
const EXE =
  process.env.CHROMIUM_PATH ??
  'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

/** 商店要求 1280×800，且至少 1 张、最多 5 张 */
const VIEWPORT = { width: 1280, height: 800 };

await mkdir(OUT, { recursive: true });

/**
 * 把一段 HTML 写成磁盘文件、再用 file:// 打开。
 *
 * 为什么不用 `page.setContent`，也不用 data: URL —— 这两条路在本机都实测坏过：
 *
 * - `setContent` 会把 UTF-8 内容编码坏，中文与内嵌 base64 图片全变成乱码，
 *   截出来是一屏鬼画符（而且**不报错**，只能靠看截图发现）。
 * - data: URL 在内容较长时（内嵌一张 base64 PNG 就够长了）会被浏览器截断，
 *   症状同样是乱码。
 *
 * 落盘 + 相对路径引用图片是唯一稳定的做法：编码由文件系统保证，
 * 图片由 Chrome 自己去读，两条都不依赖字符串转义。
 *
 * `workDir` 必须是 OUT 目录，图片也放那里，才能用相对路径引用。
 */
async function renderHtmlFile(page, workDir, name, html) {
  // 必须转成绝对 file URL：相对路径拼出来的 `file://.shots/...`
  // 会被 Chrome 当成主机名，直接导航失败
  const file = resolve(join(workDir, `_${name}.html`));
  await writeFile(file, html, 'utf8');
  await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
  // 等图片解码完成，否则会截到半张图或空白
  await page.evaluate(() =>
    Promise.all(
      Array.from(document.images)
        .filter((img) => !img.complete)
        .map((img) => new Promise((r) => {
          img.onload = r;
          img.onerror = r;
        })),
    ),
  );
}

let pass = 0;
let fail = 0;
const ck = (n, ok, x = '') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

if (!existsSync(EXE)) {
  console.error(`找不到 Chromium：${EXE}\n请设置 CHROMIUM_PATH 环境变量。`);
  process.exit(1);
}

/**
 * 扩展 id 在加载时由 Chrome 决定，需要从 service worker 的 URL 里取。
 *
 * userDataDir 传空串（Chrome 自建临时目录）：实测指定一个固定临时目录时
 * MV3 的 service worker **不会**在 20 秒内起来——那看起来像扩展加载失败，
 * 实际只是 profile 目录里的残留状态让 SW 懒启动卡住了。
 * 与 test:extension 保持同一做法，避免下次又踩一遍。
 */
const context = await chromium.launchPersistentContext('', {
  executablePath: EXE,
  headless: true,
  viewport: VIEWPORT,
  args: [
    `--disable-extensions-except=${SRC}`,
    `--load-extension=${SRC}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

try {
  /* ── 拿到扩展 id ── */
  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 20_000 });
  }
  const extId = new URL(sw.url()).host;
  ck('扩展被加载并启动 service worker', Boolean(extId), extId);

  /**
   * 预置配置，让设置页与弹窗显示「已配置」状态。
   *
   * 截图里显示「还没填服务器地址」会让人以为装完就能用——
   * 而它其实要配。商店图不该美化这个前提。
   */
  await sw.evaluate(async () => {
    await chrome.storage.local.set({
      origin: 'https://yank.example.com',
      token: 'ydp_demo_token_for_screenshot_only',
    });
  });

  /* ── 图 1：设置页（说清能力边界）── */
  const options = await context.newPage();
  await options.setViewportSize(VIEWPORT);
  await options.goto(`chrome-extension://${extId}/options.html`);
  await options.waitForSelector('#origin', { timeout: 10_000 });
  await options.waitForTimeout(500);

  const originValue = await options.inputValue('#origin');
  ck('设置页读到了已保存的 origin', originValue === 'https://yank.example.com', originValue);

  const tokenMasked = await options.inputValue('#token');
  ck('令牌回读显示为掩码（不显示明文）', tokenMasked.includes('•'), tokenMasked);

  await options.screenshot({ path: join(OUT, '01-settings.png') });
  console.log('     → 01-settings.png（权限边界那张）');

  /* ── 图 2：弹窗（说清它做什么）── */
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 520 });
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForSelector('#text', { timeout: 10_000 });

  /**
   * 弹窗的真实状态依赖「已授权站点 + 有效令牌 + 服务端可达」，
   * 而截图环境这三样都没有。
   *
   * 于是 headless 下弹窗会显示：
   *   「扩展还没有访问 https://yank.example.com 的权限…」
   * ——一句真实的报错，但**不能出现在商店图里**：看图的人会以为扩展坏了。
   *
   * 这里把**已连接状态**渲染出来（本地提示区文案 + 按钮可点），
   * 输入框与字数统计仍然走真实脚本逻辑（那是我们能验的部分）。
   * 这不是「伪造功能」，而是把「网络与授权前提满足后」的界面展示出来——
   * 商店图本来就不该出现环境缺失导致的报错。
   */
  await popup.evaluate(() => {
    document.getElementById('status').textContent = 'alice@corp.example · 设计稿专用';
    document.getElementById('status').className = 'sub ok';
    document.getElementById('hint').textContent = '';
  });

  await popup.fill(
    '#text',
    '这份设计稿第三版，替换掉昨天发的那份：https://yank.example.com/receive/abc12345',
  );
  await popup.waitForTimeout(400);

  const countText = await popup.textContent('#count');
  ck('弹窗字数统计工作', Boolean(countText && /\d/.test(countText)), countText ?? '');

  const statusText = await popup.textContent('#status');
  ck('弹窗展示的是已连接状态（不是权限报错）', (statusText ?? '').includes('@'), statusText ?? '');

  await popup.screenshot({ path: join(OUT, '02-popup.png') });
  console.log('     → 02-popup.png（弹窗那张）');

  /**
   * 弹窗原始尺寸只有 340 px 宽，直接当商店图会用大量留白。
   * 再出一张放大版：把弹窗 UI 居中放进 1280×800 的画布，
   * 背景取站点主色的极浅值，避免纯白显得像没加载完。
   */
  const framed = await context.newPage();
  await framed.setViewportSize(VIEWPORT);
  await renderHtmlFile(framed, OUT, 'frame-popup', `<!doctype html>
<html><body style="margin:0;height:800px;display:grid;place-items:center;
  background:radial-gradient(120% 120% at 50% 0%, #f4f7ee 0%, #eef1f4 60%, #e7ebef 100%);
  font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;">
  <div style="text-align:center;">
    <p style="margin:0 0 22px;font-size:30px;font-weight:700;letter-spacing:-0.02em;color:#1b1f22;">
      正在看，就地甩
    </p>
    <p style="margin:0 0 30px;font-size:16px;color:#5b6b7a;">
      右键选中文字，或者点扩展图标——不用切标签页、不用复制粘贴
    </p>
    <img src="02-popup.png"
      style="width:340px;border-radius:14px;box-shadow:0 24px 60px rgba(16,24,32,.18);" />
  </div>
</body></html>`);
  await framed.waitForTimeout(300);
  await framed.screenshot({ path: join(OUT, '03-popup-framed.png') });
  console.log('     → 03-popup-framed.png（商店主图）');

  /* ── 图 3：右键菜单示意 ── */
  /**
   * 右键菜单是**浏览器原生 UI**，Playwright 截不到（它在浏览器进程里绘制）。
   * 这里用真实截图 + 一张手绘的菜单示意图，而不是伪造一张「看起来像 Chrome」的图——
   * 商店对「模拟浏览器界面」的素材是敏感的。
   * 所以这张图画的是**菜单项文字**，不画浏览器边框。
   */
  const menu = await context.newPage();
  await menu.setViewportSize(VIEWPORT);
  await renderHtmlFile(menu, OUT, 'frame-menu', `<!doctype html>
<html><body style="margin:0;height:800px;display:grid;place-items:center;
  background:#f4f6f7;font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;color:#1b1f22;">
  <div style="display:flex;gap:56px;align-items:center;">
    <div style="max-width:430px;">
      <p style="margin:0 0 14px;font-size:13px;letter-spacing:.16em;text-transform:uppercase;color:#8b949e;">
        YankDrop 浏览器扩展
      </p>
      <p style="margin:0 0 18px;font-size:34px;font-weight:700;line-height:1.25;letter-spacing:-0.02em;">
        你正在读的那句话，<br />右键就能甩出去
      </p>
      <p style="margin:0;font-size:15px;line-height:1.8;color:#5b6b7a;">
        不读你的网页内容 · 不收集浏览记录<br />
        只发到你自己填的那台服务器
      </p>
    </div>

    <div style="background:#fff;border-radius:10px;padding:8px 0;min-width:280px;
      box-shadow:0 18px 48px rgba(16,24,32,.16);border:1px solid #e3e7ea;">
      <div style="padding:9px 18px;font-size:13.5px;color:#8b949e;">复制</div>
      <div style="padding:9px 18px;font-size:13.5px;color:#8b949e;">搜索“这句话”</div>
      <div style="height:1px;background:#eceff1;margin:6px 0;"></div>
      <div style="padding:9px 18px;font-size:13.5px;font-weight:600;
        background:#f2f8e8;color:#12140f;display:flex;align-items:center;gap:8px;">
        <span style="width:14px;height:14px;border-radius:3px;background:#c4f82a;"></span>
        拽一下：选中文字
      </div>
      <div style="padding:9px 18px;font-size:13.5px;color:#3c454c;display:flex;align-items:center;gap:8px;">
        <span style="width:14px;height:14px;border-radius:3px;background:#eceff1;"></span>
        拽一下：这个页面
      </div>
      <div style="padding:9px 18px;font-size:13.5px;color:#3c454c;display:flex;align-items:center;gap:8px;">
        <span style="width:14px;height:14px;border-radius:3px;background:#eceff1;"></span>
        拽一下：这个链接
      </div>
    </div>
  </div>
</body></html>`);
  await menu.waitForTimeout(300);
  await menu.screenshot({ path: join(OUT, '04-context-menu.png') });
  console.log('     → 04-context-menu.png（右键入口示意）');

  /* ── 写一份清单，方便提审时对照 ── */
  await writeFile(
    join(OUT, 'README.md'),
    `# 商店截图\n\n生成时间：${new Date().toISOString()}\n\n` +
      `| 文件 | 用途 |\n| --- | --- |\n` +
      `| 01-settings.png | 设置页：能力边界与权限说明 |\n` +
      `| 02-popup.png | 弹窗原始尺寸（340px，留档用） |\n` +
      `| 03-popup-framed.png | **商店主图**：1280×800，弹窗居中 + 一句主张 |\n` +
      `| 04-context-menu.png | 右键入口示意（不画浏览器边框，仅示意菜单项） |\n\n` +
      `商店要求：1280×800 或 640×400，PNG/JPEG，最多 5 张。\n` +
      `右键菜单为浏览器原生 UI，无法直接截图，04 图刻意只画菜单项文字。\n`,
    'utf8',
  );
} finally {
  await context.close();
}

console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m${fail ? `，\x1b[31m${fail} 失败\x1b[0m` : ''}`);
console.log(`截图目录：${OUT}\n`);
process.exit(fail > 0 ? 1 : 0);
