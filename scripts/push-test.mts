/**
 * Web Push 端点冒烟测试。
 *
 * 验证三件事：
 * 1. 通道启用时 /api/push/config 下发公钥（公钥不是秘密，公开可取）
 * 2. 订阅/退订端点的鉴权边界（未登录 401，登录后能订阅与退订）
 * 3. 未配置 VAPID 时 config 返回 enabled=false，且订阅端点 503
 *
 * 用内存仓储、真实 HTTP 端口，不依赖 Postgres / 真实推送服务。
 * 运行：npm run test:push
 */
let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

const PUB = 'BAgiQefxy3tnC27viRCUKMUnnuldWJcQEA5FumRiY53oCCXwwTFYUNf2zFoMqY0TToPmDalssQKOIntx4eT8w7s';
const PRIV = '_xpw6naPibvXvLhGHZWhe6SUbtAfD4O68qNXzRlIwYY';

function setEnv(enabled: boolean) {
  process.env.GLOBAL_RATE_LIMIT_PER_MIN = '10000';
  process.env.AUTH_RATE_LIMIT_PER_MIN = '200';
  process.env.INVITE_REQUIRED = 'false';
  process.env.SITE_MODE = 'public';
  delete process.env.DATABASE_URL;
  if (enabled) {
    process.env.VAPID_PUBLIC_KEY = PUB;
    process.env.VAPID_PRIVATE_KEY = PRIV;
    process.env.VAPID_SUBJECT = 'mailto:test@example.com';
  } else {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  }
}

async function start(port: number) {
  const { buildApp } = await import('../apps/api/src/app.ts');
  const app = await buildApp();
  await app.listen({ port, host: '127.0.0.1' });
  return { app, base: `http://127.0.0.1:${port}` };
}

/** env.ts 在模块首次 import 时冻结配置，所以两种配置各用独立子进程跑 */
async function main() {
  const enabled = process.argv.includes('--enabled');
  setEnv(enabled);
  const port = enabled ? 8911 : 8912;
  const { app, base } = await start(port);
  const label = enabled ? '通道启用' : '通道关闭';

  console.log(`\nWeb Push 端点测试（${label}）\n`);

  const cfgRes = await fetch(`${base}/api/push/config`);
  const cfg = (await cfgRes.json()) as { enabled: boolean; publicKey: string | null };
  check(`${label}: config 200`, cfgRes.status === 200, String(cfgRes.status));
  check(`${label}: enabled=${enabled}`, cfg.enabled === enabled, String(cfg.enabled));
  if (enabled) {
    check('下发的公钥与配置一致', cfg.publicKey === PUB, String(cfg.publicKey));
  } else {
    check('未配置时公钥为 null', cfg.publicKey === null, String(cfg.publicKey));
  }

  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-123',
    keys: { p256dh: 'BPdL7-test-public-key', auth: 'auth-secret-123' },
    deviceLabel: '测试设备',
  };

  // 鉴权边界：未登录不能订阅
  const anonRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub),
  });
  check(`${label}: 未登录订阅被拒（401）`, anonRes.status === 401, String(anonRes.status));

  // 注册一个登录用户
  const email = `push${enabled ? 'on' : 'off'}${Date.now()}@example.com`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', displayName: '推送测试' }),
  });
  const regBody = (await reg.json()) as { accessToken?: string };
  const token = regBody.accessToken;
  check(`${label}: 注册成功拿到令牌`, typeof token === 'string' && token.length > 0);

  if (token) {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
    const subRes = await fetch(`${base}/api/push/subscribe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(sub),
    });
    if (enabled) {
      check('登录后订阅成功（200）', subRes.status === 200, String(subRes.status));
      const unsubRes = await fetch(`${base}/api/push/unsubscribe`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
      const unsubBody = (await unsubRes.json()) as { removed?: boolean };
      check('退订成功（removed=true）', unsubRes.status === 200 && unsubBody.removed === true,
        `${unsubRes.status} ${JSON.stringify(unsubBody)}`);
    } else {
      check('通道关闭时订阅返回 503', subRes.status === 503, String(subRes.status));
    }
  }

  await app.close();
  console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
