// 验证桌面客户端「装机率 / 版本治理 / 更新通道」三项新 UI（浏览器预览 + mock）。
//  1) 侧栏「邀请同事」入口 → 纯局域网（未配服务地址）弹层引导「直传安装包」
//  2) 不兼容设备卡的「发他新版」→ 弹层显示双方版本 + 三种动作
//  3) 设置页填服务地址 → 弹层出现二维码 + 复制/打开链接；检查更新提示新版本
import { chromium } from 'playwright';

const URL = process.env.CLIENT_URL || 'http://127.0.0.1:4188/';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || chromium.executablePath(),
});
const ctx = await browser.newContext();
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2200); // 等 waitForRuntime 超时降级 + 首屏

const out = {};

// ── 1) 默认纯局域网：邀请弹层引导直传 ──
await page.locator('#inviteBtn').click();
await page.waitForTimeout(150);
out.inviteTitle = await page.locator('#imTitle').textContent();
out.inviteQrHidden = await page.locator('#imQr').evaluate((el) => el.hidden);
out.inviteSendHidden = await page.locator('#imSend').evaluate((el) => el.hidden);
out.inviteFoot = await page.locator('#imFoot').textContent();
await page.locator('#imClose').click();

// ── 2) 不兼容设备的「发他新版」 ──
const upgradeBtn = page.locator('.dev-upgrade').first();
out.upgradeBtnCount = await page.locator('.dev-upgrade').count();
await upgradeBtn.click();
await page.waitForTimeout(150);
out.upgradeTitle = await page.locator('#imTitle').textContent();
out.versionsShown = !(await page.locator('#imVersions').evaluate((el) => el.hidden));
out.peerVer = await page.locator('#imPeerVer').textContent();
out.selfVer = await page.locator('#imSelfVer').textContent();
out.sendShown = !(await page.locator('#imSend').evaluate((el) => el.hidden));
await page.locator('#imClose').click();

// ── 3) 配服务地址后：二维码 + 检查更新 ──
await page.locator('.nav-item[data-view="settings"]').click();
await page.locator('#setServerUrl').fill('http://192.168.1.9:8787');
await page.locator('#setServerUrl').press('Tab');
await page.waitForTimeout(200);
await page.locator('#btnCheckUpdate').click();
await page.waitForTimeout(250);
out.checkToast = await page.locator('#toastMsg').textContent();
out.updateBannerHidden = await page.locator('#updateBanner').evaluate((el) => el.hidden);
out.bannerTitle = await page.locator('#ubTitle').textContent();

await page.locator('#inviteBtn').click(); // 返回任意页都能点侧栏
await page.waitForTimeout(250);
out.inviteQrShownWithServer = !(await page.locator('#imQr').evaluate((el) => el.hidden));
out.qrHasSvg = await page.locator('#imQr svg').count();
out.inviteLink = await page.locator('#imLink').textContent();
out.openShown = !(await page.locator('#imOpen').evaluate((el) => el.hidden));

console.log(JSON.stringify(out, null, 2));
console.log('PAGE_ERRORS=' + JSON.stringify(errors));

const checks = {
  '默认邀请入口存在': out.inviteTitle?.includes('邀请同事'),
  '纯局域网隐藏二维码': out.inviteQrHidden === true,
  '纯局域网显示直传安装包': out.inviteSendHidden === false,
  '纯局域网给出离线说明': out.inviteFoot?.includes('纯局域网'),
  '不兼容设备有发他新版按钮': out.upgradeBtnCount >= 1,
  '发他新版标题正确': out.upgradeTitle?.includes('发他新版'),
  '显示双方版本对照': out.versionsShown === true && out.selfVer?.includes('0.4.0'),
  '发他新版可直传': out.sendShown === true,
  '检查更新提示新版本': out.checkToast?.includes('新版本'),
  '更新提示条出现': out.updateBannerHidden === false && out.bannerTitle?.includes('0.5.0'),
  '配地址后二维码出现': out.inviteQrShownWithServer === true && out.qrHasSvg === 1,
  '配地址后下载链接正确': out.inviteLink?.includes('/download'),
  '配地址后可打开下载页': out.openShown === true,
  '无页面脚本错误': errors.length === 0,
};
let pass = 0;
for (const [k, v] of Object.entries(checks)) {
  console.log((v ? 'PASS' : 'FAIL') + '  ' + k);
  if (v) pass++;
}
console.log(`RESULT ${pass}/${Object.keys(checks).length}`);
await browser.close();
process.exit(pass === Object.keys(checks).length ? 0 : 1);
