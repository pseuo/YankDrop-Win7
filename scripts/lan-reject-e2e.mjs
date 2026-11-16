/**
 * 跨网拒绝界面验证：用不同出口地址访问房间，确认「进不去」在界面上的表现。
 *
 * 这是本功能的核心承诺——不是同一个局域网就不能传。
 * 所以这里验的是**拒绝之后的界面**，而不是 happy path。
 *
 * 运行：node scripts/lan-reject-e2e.mjs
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

const HOST_EGRESS = '203.0.113.7';
const GUEST_EGRESS = '198.51.100.42';

console.log('\n▸ 用「发送方出口」建一个房间');
const email = `lan-reject-${Date.now()}@example.com`;
const reg = await api('/api/auth/register', {
  method: 'POST',
  body: { email, password: 'reject-test-pass', displayName: '房主' },
});
const token = reg.data?.accessToken;
check('发送方已登录', Boolean(token), `status=${reg.status}`);

const created = await api('/api/lan/rooms', {
  method: 'POST',
  token,
  xff: HOST_EGRESS,
  body: {
    files: [{ name: '机密-报表.xlsx', size: 128 * 1024, mime: 'application/vnd.ms-excel' }],
    label: '房主',
    fingerprint: { localIps: ['192.168.1.10'], publicIp: HOST_EGRESS },
  },
});
const code = created.data?.room?.code;
check('房间已创建', typeof code === 'string', String(code));

console.log('\n▸ 接口层：跨网申请被拒且不泄露内容');
{
  const r = await api(`/api/lan/rooms/${code}/join`, {
    method: 'POST',
    xff: GUEST_EGRESS,
    body: { fingerprint: { localIps: ['10.0.0.9'], publicIp: GUEST_EGRESS } },
  });
  check('allowed = false', r.data?.allowed === false, JSON.stringify(r.data?.detail));
  check('不返回文件名', !JSON.stringify(r.data).includes('机密'), JSON.stringify(r.data?.files));
  check('basis = none', r.data?.basis === 'none', r.data?.basis);
}

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ??
    'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe',
  args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
});

try {
  console.log('\n▸ 浏览器层：访客页面显示拒绝界面');
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  [page error]', e.message));

  // 用路由拦截把 /join 的响应替换成「跨网拒绝」，真实复现部署后的界面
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
          totalBytes: 128 * 1024,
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
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${SHOTS}/lan-07-rejected.png`, fullPage: true });

  const text = await page.locator('body').innerText();
  check(
    '解释这个房间只在同网可用',
    text.includes('只在同一个网里能用'),
    text.slice(0, 120).replace(/\n/g, ' | '),
  );
  check('解释为什么不走服务器', text.includes('不经过服务器'), '');
  check('不展示文件名', !text.includes('机密'), text.slice(0, 200).replace(/\n/g, ' | '));
  // 跨网后的正解是回首页走通用中转，而不是留在这个房间里
  check('提供「回首页传文件」出口', text.includes('回首页传文件'), '');
  check('提供「再检测一次」', text.includes('再检测一次'), '');
  check('给出排查建议', text.includes('同一个 Wi-Fi') || text.includes('Wi-Fi'), '');

  await ctx.close();
} finally {
  await browser.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`跨网拒绝：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
