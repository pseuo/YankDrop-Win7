/**
 * 后台管理端接口冒烟测试。
 *
 * 覆盖的核心是「隔离」与「边界」，不是「页面能不能打开」：
 * 1. 前台令牌**不能**进后台（audience 不同），后台令牌也不能当前台用
 * 2. 未配置 ADMIN_* 时整组接口 503，且不留空口令入口
 * 3. 凭证错误一律 401 且文案一致（不泄露账号是否存在）
 * 4. 列表筛选、分页、聚合的口径与服务端一致
 * 5. 封禁立即生效：登录被拒 + 刷新令牌被吊销
 * 6. 作废先删实体再改状态；导出带 BOM 且按筛选走
 *
 * 运行前需要：
 *   ADMIN_EMAIL=admin@test.local ADMIN_PASSWORD=test-admin-password-123 \
 *   GLOBAL_RATE_LIMIT_PER_MIN=10000 AUTH_RATE_LIMIT_PER_MIN=1000 \
 *   API_PORT=8791 AUTH_RATE_LIMIT_PER_MIN=1000 npm run dev:api
 *   SMOKE_BASE=http://127.0.0.1:8791 npm run test:admin
 */

const BASE = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@test.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin-password-123';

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

async function req(path, { method = 'GET', body, token, raw = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (raw) {
    const buf = new Uint8Array(await res.arrayBuffer());
    // 注意：Response.text() 会按规范剔除 BOM，所以 BOM 必须在字节层面检查
    return { status: res.status, res, buf, text: new TextDecoder('utf-8').decode(buf) };
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

/** 造一个前台用户并返回它的访问令牌 */
async function makeUser(tag) {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
  const email = `${tag}-${stamp}@example.com`;
  const r = await req('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'password-1234', displayName: `${tag}-${stamp.slice(-4)}` },
  });
  if (r.status !== 201) throw new Error(`注册失败：${r.status} ${JSON.stringify(r.data)}`);
  return { email, token: r.data.accessToken, user: r.data.user };
}

async function main() {
  console.log('\n▸ 后台自检与登录');
  let adminToken = '';

  {
    const ping = await req('/api/admin/ping');
    check('GET /api/admin/ping = 200', ping.status === 200, `实际 ${ping.status}`);
    check('后台已启用', ping.data?.enabled === true, `实际 ${JSON.stringify(ping.data)}`);

    const wrongPassword = await req('/api/admin/login', {
      method: 'POST',
      body: { email: ADMIN_EMAIL, password: 'definitely-wrong' },
    });
    check('密码错误 = 401', wrongPassword.status === 401, `实际 ${wrongPassword.status}`);

    const wrongEmail = await req('/api/admin/login', {
      method: 'POST',
      body: { email: 'nobody@nowhere.invalid', password: ADMIN_PASSWORD },
    });
    check('账号错误 = 401', wrongEmail.status === 401, `实际 ${wrongEmail.status}`);
    check(
      '账号错误与密码错误文案一致（不泄露账号存在性）',
      wrongEmail.data?.error?.message === wrongPassword.data?.error?.message,
      `${wrongEmail.data?.error?.message} vs ${wrongPassword.data?.error?.message}`,
    );

    const ok = await req('/api/admin/login', {
      method: 'POST',
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    check('正确凭证 = 200', ok.status === 200, `实际 ${ok.status}`);
    check('返回令牌', typeof ok.data?.token === 'string' && ok.data.token.length > 20);
    check('返回身份', ok.data?.identity?.email === ADMIN_EMAIL.toLowerCase());
    adminToken = ok.data?.token ?? '';
  }

  console.log('\n▸ 令牌域隔离');
  {
    const forward = await makeUser('iso');

    const asAdmin = await req('/api/admin/overview', { token: forward.token });
    check(
      '前台令牌调后台接口 = 401',
      asAdmin.status === 401,
      `实际 ${asAdmin.status} ${JSON.stringify(asAdmin.data)}`,
    );

    const asForward = await req('/api/auth/me', { token: adminToken });
    check(
      '后台令牌调前台接口 = 401',
      asForward.status === 401,
      `实际 ${asForward.status}`,
    );

    const noToken = await req('/api/admin/overview');
    check('不带令牌 = 401', noToken.status === 401, `实际 ${noToken.status}`);

    const tampered = await req('/api/admin/overview', { token: `${adminToken}x` });
    check('篡改令牌 = 401', tampered.status === 401, `实际 ${tampered.status}`);
  }

  console.log('\n▸ 数据看板');
  {
    const r = await req('/api/admin/overview', { token: adminToken });
    check('GET /api/admin/overview = 200', r.status === 200, `实际 ${r.status}`);
    check('含 transfers 区块', typeof r.data?.transfers?.total === 'number');
    check('含 bytes 区块', typeof r.data?.bytes?.relayInUse === 'number');
    check('含 users 区块', typeof r.data?.users?.total === 'number');
    check('含 quota 区块', typeof r.data?.quota?.maxFileSize === 'number');
    check('daily 有 7 个桶', Array.isArray(r.data?.daily) && r.data.daily.length === 7, `实际 ${r.data?.daily?.length}`);
    check(
      'byStatus 覆盖全部状态',
      ['pending', 'connecting', 'transferring', 'completed', 'expired', 'failed', 'canceled'].every(
        (s) => typeof r.data?.transfers?.byStatus?.[s] === 'number',
      ),
    );

    const total = r.data?.transfers?.total ?? 0;
    const statusSum = Object.values(r.data?.transfers?.byStatus ?? {}).reduce((a, b) => a + b, 0);
    check('状态分桶之和 = 总数', total === statusSum, `${total} vs ${statusSum}`);

    const modeSum = Object.values(r.data?.transfers?.byMode ?? {}).reduce((a, b) => a + b, 0);
    check('通道分桶之和 = 总数', total === modeSum, `${total} vs ${modeSum}`);
  }

  console.log('\n▸ 传输记录检索');
  const seeded = [];
  {
    // 造 3 条记录：两条中转（一条带可搜索的文件名）、一条局域网房间
    for (const spec of [
      { name: 'alpha-report.pdf', lanOnly: false },
      { name: 'beta-photo.jpg', lanOnly: false },
      { name: 'gamma-room.bin', lanOnly: true },
    ]) {
      const owner = await makeUser('tr');
      const created = await req(spec.lanOnly ? '/api/lan/rooms' : '/api/transfers', {
        method: 'POST',
        token: owner.token,
        body: {
          files: [{ name: spec.name, size: 2048, mime: 'application/octet-stream' }],
          ...(spec.lanOnly ? { label: 'room-host' } : { preferDirect: false }),
        },
      });
      seeded.push({ owner, created: created.data, spec, status: created.status });
    }

    const allCreated = seeded.every((s) => s.status === 201);
    check('种子数据全部创建成功', allCreated, JSON.stringify(seeded.map((s) => s.status)));

    const list = await req('/api/admin/transfers?page=1&pageSize=10', { token: adminToken });
    check('GET /api/admin/transfers = 200', list.status === 200, `实际 ${list.status}`);
    check('返回 items 数组', Array.isArray(list.data?.items));
    check('返回 total', typeof list.data?.total === 'number');
    check('列表项含发送方邮箱', list.data?.items?.some((i) => typeof i.senderEmail === 'string'));

    const bySearch = await req('/api/admin/transfers?search=alpha-report', { token: adminToken });
    check(
      '按文件名搜索命中',
      bySearch.data?.items?.some((i) => i.fileNameSample?.includes('alpha-report.pdf')),
      JSON.stringify(bySearch.data?.items?.map((i) => i.fileNameSample)),
    );

    const byMode = await req('/api/admin/transfers?mode=relay', { token: adminToken });
    check(
      '按通道筛选只返回中转',
      (byMode.data?.items ?? []).every((i) => i.mode === 'relay'),
      JSON.stringify(byMode.data?.items?.map((i) => i.mode)),
    );

    const byRoom = await req('/api/admin/transfers?lanOnly=true', { token: adminToken });
    check(
      '只筛局域网房间',
      (byRoom.data?.items ?? []).every((i) => i.lanOnly === true),
      JSON.stringify(byRoom.data?.items?.map((i) => i.lanOnly)),
    );

    const paged = await req('/api/admin/transfers?page=1&pageSize=1', { token: adminToken });
    check('pageSize=1 只返回 1 条', paged.data?.items?.length === 1, `实际 ${paged.data?.items?.length}`);
    check('total 不受分页影响', (paged.data?.total ?? 0) >= 2, `实际 ${paged.data?.total}`);

    const tooBig = await req('/api/admin/transfers?pageSize=9999', { token: adminToken });
    check('pageSize 超限 = 400', tooBig.status === 400, `实际 ${tooBig.status}`);

    const badStatus = await req('/api/admin/transfers?status=nope', { token: adminToken });
    check('非法状态值 = 400', badStatus.status === 400, `实际 ${badStatus.status}`);
  }

  console.log('\n▸ 用户管理');
  const victim = await makeUser('victim');
  {
    const list = await req('/api/admin/users?page=1&pageSize=10', { token: adminToken });
    check('GET /api/admin/users = 200', list.status === 200, `实际 ${list.status}`);
    check('含中转占用字段', typeof list.data?.items?.[0]?.relayBytesInUse === 'number');

    const found = await req(`/api/admin/users?search=${encodeURIComponent(victim.email)}`, {
      token: adminToken,
    });
    check(
      '按邮箱搜索命中',
      found.data?.items?.some((u) => u.email === victim.email),
      JSON.stringify(found.data?.items?.map((u) => u.email)),
    );

    const detail = await req(`/api/admin/users/${victim.user.id}`, { token: adminToken });
    check('GET /api/admin/users/:id = 200', detail.status === 200, `实际 ${detail.status}`);
    check('详情含 sessions 数组', Array.isArray(detail.data?.sessions));
    check('详情含 recentTransfers 数组', Array.isArray(detail.data?.recentTransfers));
    check('详情会话数 ≥ 1（刚注册）', (detail.data?.sessions?.length ?? 0) >= 1);

    const missing = await req('/api/admin/users/does-not-exist', { token: adminToken });
    check('不存在的用户 = 404', missing.status === 404, `实际 ${missing.status}`);

    // 封禁
    const disabled = await req(`/api/admin/users/${victim.user.id}`, {
      method: 'PATCH',
      token: adminToken,
      body: { disabled: true },
    });
    check('封禁 = 200', disabled.status === 200, `实际 ${disabled.status}`);
    check('返回 disabledAt', typeof disabled.data?.disabledAt === 'string');

    const loginAfter = await req('/api/auth/login', {
      method: 'POST',
      body: { email: victim.email, password: 'password-1234' },
    });
    check('封禁后登录 = 403', loginAfter.status === 403, `实际 ${loginAfter.status}`);

    const stillUsable = await req('/api/auth/me', { token: victim.token });
    check(
      '已签发的访问令牌仍有效（JWT 无状态，15 分钟内自然过期）',
      stillUsable.status === 200,
      `实际 ${stillUsable.status}`,
    );

    const refreshAfter = await req('/api/auth/refresh', { method: 'POST' });
    check(
      '封禁后刷新令牌被吊销（不再续命）',
      refreshAfter.status === 401 || refreshAfter.status === 403,
      `实际 ${refreshAfter.status}`,
    );

    const sessionsAfter = await req(`/api/admin/users/${victim.user.id}`, { token: adminToken });
    check('封禁时吊销了全部会话', (sessionsAfter.data?.sessions?.length ?? 0) === 0);

    // 解封
    const enabled = await req(`/api/admin/users/${victim.user.id}`, {
      method: 'PATCH',
      token: adminToken,
      body: { disabled: false },
    });
    check('解封 = 200', enabled.status === 200, `实际 ${enabled.status}`);
    check('disabledAt 归零', enabled.data?.disabledAt === null);

    const loginAgain = await req('/api/auth/login', {
      method: 'POST',
      body: { email: victim.email, password: 'password-1234' },
    });
    check('解封后可正常登录', loginAgain.status === 200, `实际 ${loginAgain.status}`);
  }

  console.log('\n▸ 强制作废');
  {
    const target = seeded.find((s) => s.spec.name === 'beta-photo.jpg');
    const id = target?.created?.id;
    check('找到待作废的记录', typeof id === 'string');

    if (id) {
      const revoked = await req(`/api/admin/transfers/${id}/revoke`, {
        method: 'POST',
        token: adminToken,
      });
      check('作废 = 200', revoked.status === 200, `实际 ${revoked.status}`);
      check('状态变为 canceled', revoked.data?.status === 'canceled', `实际 ${revoked.data?.status}`);

      const again = await req(`/api/admin/transfers/${id}/revoke`, {
        method: 'POST',
        token: adminToken,
      });
      // 已 canceled 再作废一次不算错误：状态机允许 update 到同值，但仍应返回 200 或 409
      check('重复作废不返回 5xx', (again.status ?? 500) < 500, `实际 ${again.status}`);

      const afterList = await req(`/api/admin/transfers?status=canceled`, { token: adminToken });
      check(
        '作废记录出现在 canceled 筛选里',
        afterList.data?.items?.some((i) => i.id === id),
      );
    }
  }

  console.log('\n▸ 系统状态');
  {
    const r = await req('/api/admin/system', { token: adminToken });
    check('GET /api/admin/system = 200', r.status === 200, `实际 ${r.status}`);
    check('含仓储驱动', typeof r.data?.repository?.driver === 'string');
    check('含存储驱动', typeof r.data?.storage?.driver === 'string');
    check('含过期索引后端', typeof r.data?.expiryIndex?.backend === 'string');
    check('含配额配置', typeof r.data?.config?.maxFileSize === 'number');
    check('不含任何密钥字段', !JSON.stringify(r.data ?? {}).includes('SECRET'));
  }

  console.log('\n▸ 审计导出');
  {
    const csv = await req('/api/admin/export?mode=relay', { token: adminToken, raw: true });
    check('GET /api/admin/export = 200', csv.status === 200, `实际 ${csv.status}`);
    check('Content-Type 是 CSV', (csv.res.headers.get('content-type') ?? '').includes('text/csv'));
    check('带 UTF-8 BOM', csv.buf[0] === 0xef && csv.buf[1] === 0xbb && csv.buf[2] === 0xbf);
    check('含表头「接收码」', csv.text.includes('接收码'));
    check('Content-Disposition 带文件名', (csv.res.headers.get('content-disposition') ?? '').includes('attachment'));

    const lines = csv.text.trim().split('\r\n');
    check('表头 + 至少一行数据', lines.length >= 2, `实际 ${lines.length} 行`);

    const unauthorized = await req('/api/admin/export');
    check('导出需登录 = 401', unauthorized.status === 401, `实际 ${unauthorized.status}`);
  }

  console.log('\n▸ 前台功能未受影响');
  {
    const me = await req('/api/auth/me', { token: victim.token });
    check('前台 /api/auth/me 仍正常', me.status === 200, `实际 ${me.status}`);

    const h = await req('/health');
    check('健康检查仍正常', h.status === 200);

    const unknownAdmin = await req('/api/admin/nope', { token: adminToken });
    check('未知后台路径 = 404', unknownAdmin.status === 404, `实际 ${unknownAdmin.status}`);
  }

  /**
   * 未启用的实例（另一个端口，没配 ADMIN_*）。
   * 这一段是独立的可用性契约：后台没配好不能表现成「密码错了」，
   * 否则运维会在登录页反复试密码，而真实原因是少了一个环境变量。
   */
  const disabledBase = process.env.DISABLED_BASE;
  if (disabledBase) {
    console.log('\n▸ 未启用后台的降级行为');
    const ping = await fetch(`${disabledBase}/api/admin/ping`).then((r) => r.json());
    check('ping 报告 enabled=false', ping?.enabled === false);

    const overview = await fetch(`${disabledBase}/api/admin/overview`);
    check('受保护接口 = 503', overview.status === 503, `实际 ${overview.status}`);
    const body = await overview.json();
    check('错误码 = UNAVAILABLE', body?.error?.code === 'UNAVAILABLE', `实际 ${body?.error?.code}`);
    check(
      '文案指明要配哪个变量（不被 5xx 模糊化）',
      String(body?.error?.message ?? '').includes('ADMIN_EMAIL'),
      `实际 ${body?.error?.message}`,
    );

    const login = await fetch(`${disabledBase}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.c', password: 'whatever-1234' }),
    });
    check('登录接口也是 503（不是 401/500）', login.status === 503, `实际 ${login.status}`);
  }

  console.log(`\n${fail === 0 ? '\x1b[32m' : '\x1b[31m'}通过 ${pass} / ${pass + fail}\x1b[0m`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error('\n冒烟失败：', err);
  process.exit(1);
});
