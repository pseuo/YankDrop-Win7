/**
 * 冒烟测试：验证完整业务链路。仅本地开发使用。
 * 运行：node scripts/smoke.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

let cookieJar = '';

async function req(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookieJar) headers.Cookie = cookieJar;

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length) {
    cookieJar = setCookie.map((c) => c.split(';')[0]).join('; ');
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  return { status: res.status, data };
}

async function main() {
  console.log('\n▸ 健康检查');
  {
    const h = await req('/health');
    check('GET /health = 200', h.status === 200, `实际 ${h.status}`);
    check('返回 status=ok', h.data?.status === 'ok');

    const r = await req('/ready');
    check('GET /ready = 200', r.status === 200, `实际 ${r.status}`);
    check('仓储可用', r.data?.checks?.repository?.ok === true);
  }

  console.log('\n▸ 认证');
  const email = `smoke-${Date.now()}@yankdrop.dev`;
  let token = '';

  {
    const res = await req('/api/auth/register', {
      method: 'POST',
      body: { email, password: 'yankdrop2026', displayName: '冒烟测试' },
    });
    check('注册返回 201', res.status === 201, `实际 ${res.status}`);
    check('返回 accessToken', typeof res.data?.accessToken === 'string');
    check('返回规范化的 user 结构', typeof res.data?.user?.id === 'string');
    check('未返回 passwordHash（不泄露）', !JSON.stringify(res.data).includes('scrypt$'));
    token = res.data?.accessToken ?? '';
  }

  {
    const res = await req('/api/auth/register', {
      method: 'POST',
      body: { email, password: 'yankdrop2026', displayName: '重复' },
    });
    check('重复邮箱返回 409', res.status === 409, `实际 ${res.status}`);
    check('错误结构规范化', res.data?.error?.code === 'CONFLICT');
  }

  {
    const res = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'not-an-email', password: '123', displayName: '' },
    });
    check('非法输入返回 400', res.status === 400, `实际 ${res.status}`);
    check('错误码 = VALIDATION_FAILED', res.data?.error?.code === 'VALIDATION_FAILED');
    check('带 requestId 便于追踪', typeof res.data?.error?.requestId === 'string');
    check('校验错误带 details 数组', Array.isArray(res.data?.error?.details));
  }

  {
    const res = await req('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'wrong-password' },
    });
    check('错误密码返回 401', res.status === 401, `实际 ${res.status}`);
    check(
      '不暴露账号是否存在',
      res.data?.error?.message?.includes('邮箱或密码'),
      res.data?.error?.message,
    );
  }

  console.log('\n▸ 鉴权边界');
  {
    const res = await req('/api/transfers');
    check('无令牌访问返回 401', res.status === 401, `实际 ${res.status}`);
  }
  {
    const res = await req('/api/transfers', { token: 'garbage.token.here' });
    check('伪造令牌返回 401', res.status === 401, `实际 ${res.status}`);
  }

  console.log('\n▸ 创建传输：同网 → 直传');
  let lanId = '';
  {
    const res = await req('/api/transfers', {
      method: 'POST',
      token,
      body: {
        files: [{ name: 'raw-0042.mov', size: 2684354560, mime: 'video/quicktime' }],
        preferDirect: true,
        probe: { mode: 'lan', rttMs: 3, reason: '检测到内网地址' },
      },
    });
    check('创建返回 201', res.status === 201, `实际 ${res.status}`);
    check('选路为 lan 直传', res.data?.mode === 'lan', `实际 ${res.data?.mode}`);
    check('直传无过期时间', res.data?.expiresAt === null);
    check('生成 8 位接收码', /^[a-z0-9]{8}$/.test(res.data?.code ?? ''), res.data?.code);
    check('总字节数正确', res.data?.totalBytes === 2684354560);
    lanId = res.data?.id ?? '';
  }

  console.log('\n▸ 创建传输：跨网 → 中转 + 6 小时');
  let relayId = '';
  let relayCode = '';
  {
    const res = await req('/api/transfers', {
      method: 'POST',
      token,
      body: {
        files: [
          { name: 'design.fig', size: 48234112, mime: 'application/octet-stream' },
          { name: 'tokens.json', size: 12480, mime: 'application/json' },
        ],
        preferDirect: false,
        probe: null,
      },
    });
    check('创建返回 201', res.status === 201, `实际 ${res.status}`);
    check('选路为 relay 中转', res.data?.mode === 'relay', `实际 ${res.data?.mode}`);
    check('中转有过期时间', typeof res.data?.expiresAt === 'string');
    check('多文件总大小累加', res.data?.totalBytes === 48234112 + 12480);

    const hours =
      (new Date(res.data?.expiresAt).getTime() - Date.now()) / 3600000;
    check('过期时间约为 6 小时', hours > 5.9 && hours <= 6.01, `实际 ${hours.toFixed(2)}h`);
    relayId = res.data?.id ?? '';
    relayCode = res.data?.code ?? '';
  }

  console.log('\n▸ 超限校验');
  {
    const res = await req('/api/transfers', {
      method: 'POST',
      token,
      body: { files: [{ name: 'huge.bin', size: 6 * 1024 ** 3, mime: 'application/octet-stream' }] },
    });
    check('超过单文件上限返回 413', res.status === 413, `实际 ${res.status}`);
  }
  {
    const res = await req('/api/transfers', { method: 'POST', token, body: { files: [] } });
    check('空文件列表返回 400', res.status === 400, `实际 ${res.status}`);
  }

  console.log('\n▸ 状态机');
  {
    const res = await req(`/api/transfers/${lanId}`, {
      method: 'PATCH',
      token,
      body: { status: 'transferring', transferredBytes: 1342177280 },
    });
    check('pending → transferring 允许', res.status === 200, `实际 ${res.status}`);
    check('进度已记录', res.data?.transferredBytes === 1342177280);
  }
  {
    const res = await req(`/api/transfers/${lanId}`, {
      method: 'PATCH',
      token,
      body: { status: 'completed', transferredBytes: 2684354560 },
    });
    check('transferring → completed 允许', res.status === 200, `实际 ${res.status}`);
    check('完成态写入 completedAt', typeof res.data?.completedAt === 'string');
  }
  {
    const res = await req(`/api/transfers/${lanId}`, {
      method: 'PATCH',
      token,
      body: { status: 'transferring' },
    });
    check('completed 不可回退（409）', res.status === 409, `实际 ${res.status}`);
  }

  console.log('\n▸ 打洞失败静默降级');
  {
    const res = await req(`/api/transfers/${relayId}/degrade`, {
      method: 'POST',
      token,
      body: { reason: 'ice-failed' },
    });
    check('已是 relay 时降级幂等返回 200', res.status === 200, `实际 ${res.status}`);
    check('仍为 relay', res.data?.mode === 'relay');
  }

  console.log('\n▸ 零安装收件');
  {
    const res = await req(`/api/receive/${relayCode}`);
    check('凭接收码免登录取元数据', res.status === 200, `实际 ${res.status}`);
    check('返回文件清单', Array.isArray(res.data?.files) && res.data.files.length === 2);
  }
  {
    const res = await req('/api/receive/zzzzzzzz');
    check('无效接收码返回 404', res.status === 404, `实际 ${res.status}`);
  }

  console.log('\n▸ 记录与审计');
  {
    const res = await req('/api/transfers?direction=outbound', { token });
    check('列表返回 200', res.status === 200, `实际 ${res.status}`);
    check('至少 2 条记录', Array.isArray(res.data) && res.data.length >= 2, `实际 ${res.data?.length}`);
    const modes = new Set((res.data ?? []).map((t) => t.mode));
    check('记录含 lan 与 relay 两种路径', modes.has('lan') && modes.has('relay'));
  }

  console.log('\n▸ 会话管理');
  {
    const res = await req('/api/auth/sessions', { token });
    check('设备会话列表返回 200', res.status === 200, `实际 ${res.status}`);
    check('不返回令牌本体', !JSON.stringify(res.data).includes('token'));
  }

  console.log('\n▸ 令牌刷新轮转');
  {
    const before = cookieJar;
    const res = await req('/api/auth/refresh', { method: 'POST' });
    check('刷新返回 200', res.status === 200, `实际 ${res.status}`);
    check('签发新 accessToken', typeof res.data?.accessToken === 'string');
    check('刷新令牌已轮转', cookieJar !== before);
  }

  console.log('\n▸ 404 处理');
  {
    const res = await req('/api/nonexistent');
    check('未知路由返回 404', res.status === 404, `实际 ${res.status}`);
    check('404 结构规范化', res.data?.error?.code === 'NOT_FOUND');
  }

  console.log(`\n${'─'.repeat(48)}`);
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('冒烟测试异常：', err);
  process.exit(1);
});
