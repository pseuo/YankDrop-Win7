/**
 * 跨网拒绝页的引导验证。
 *
 * 需求变更后，/lan 被拒的出口不再是「改用中转收件」，而是**回首页**：
 * 首页那条路才会自动走服务器中转，且受配额约束。
 * 这里同时确认拒绝页仍然不泄露任何文件名。
 *
 * 运行：node scripts/lan-reject-v2-test.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:5199';
const API = process.env.API_BASE ?? 'http://127.0.0.1:8799';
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

async function api(path, { method = 'GET', body, token, xff } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (xff) headers['X-Forwarded-For'] = xff;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

const HOST = '203.0.113.7';
const GUEST = '198.51.100.42';

const reg = await api('/api/auth/register', {
  method: 'POST',
  body: {
    email: `rejectv2-${Date.now()}@example.com`,
    password: 'reject-v2-pass',
    displayName: '房主',
  },
});
const token = reg.data?.accessToken;

const created = await api('/api/lan/rooms', {
  method: 'POST',
  token,
  xff: HOST,
  body: {
    files: [{ name: '绝密-薪酬表.xlsx', size: 64 * 1024, mime: 'application/vnd.ms-excel' }],
    label: '房主',
    fingerprint: { localIps: ['192.168.1.10'], publicIp: HOST },
  },
});
const code = created.data?.room?.code;
check('建房成功', typeof code === 'string', String(code));

console.log('\n▸ 接口层：跨网被拒且零泄露');
{
  const r = await api(`/api/lan/rooms/${code}/join`, {
    method: 'POST',
    xff: GUEST,
    body: { fingerprint: { localIps: ['10.0.0.9'], publicIp: GUEST } },
  });
  check('allowed=false', r.data?.allowed === false, JSON.stringify(r.data?.detail));
  check('不含文件名', !JSON.stringify(r.data).includes('绝密'), '');
  check('不签发通行证', !r.data?.pass, String(r.data?.pass));
}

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

  // 把 join 响应替换成跨网拒绝，复现部署后的真实界面
  await page.route('**/api/lan/rooms/*/join', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        allowed: false,
        basis: 'none',
        detail: '服务端看到的地址不在同一网段（203.0.113.7 / 198.51.100.42），不是同一个局域网',
        pass: '',
        passExpiresAt: null,
        room: {
          code,
          status: 'pending',
          hostLabel: '房主',
          fileCount: 1,
          totalBytes: 64 * 1024,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7200_000).toISOString(),
          guestVerified: false,
          lanOnly: true,
        },
        files: [],
      }),
    });
  });

  await page.goto(`${WEB}/lan/${code}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${SHOTS}/quota-04-reject.png`, fullPage: true });

  const text = await page.locator('body').innerText();

  check('标题说明只在同网可用', text.includes('只在同一个网里能用'), text.slice(0, 120).replace(/\n/g, ' | '));
  check('解释了为什么（直连不经过服务器）', text.includes('不经过服务器'), '');
  check('不泄露文件名', !text.includes('绝密'), text.slice(0, 200).replace(/\n/g, ' | '));
  check('提供「回首页传文件」出口', text.includes('回首页传文件'), '');
  check('提供「再检测一次」', text.includes('再检测一次'), '');
  check('提示不在同网也能用中转', text.includes('自动走服务器中转'), '');
  check('给出排查建议（Wi-Fi / VPN / 访客网络）', text.includes('Wi-Fi') && text.includes('VPN'), '');

  await ctx.close();
} finally {
  await browser.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`跨网拒绝引导：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
