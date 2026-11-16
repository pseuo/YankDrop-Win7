/**
 * 后台授予「永久保存」权限 → 前台立刻可用 —— HTTP 层验证。
 *
 * 为什么这条必须做端到端而不是只测服务层：
 * 权限的读取点在**路由层**（每次建单现查一次用户记录，不塞进 JWT）。
 * 服务层单测里 canUploadPermanent 是手工传进去的布尔，
 * 它证明不了「后台点了开关之后，下一个请求真的带上了 true」。
 *
 * 运行：先起 API（需要配 ADMIN_EMAIL / ADMIN_PASSWORD），再
 *   SMOKE_BASE=http://127.0.0.1:8787 node scripts/retention-admin-test.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'admin-password-123';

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

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

const file = (name, size = 2048) => ({ name, size, mime: 'application/octet-stream', path: '' });
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };

async function main() {
  console.log('\n▸ 后台登录');
  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  const adminToken = login.data?.token;
  check('后台登录成功', Boolean(adminToken), `status=${login.status} ${JSON.stringify(login.data)}`);
  if (!adminToken) return;

  console.log('\n▸ 准备一个普通账号');
  const email = `perm${Date.now()}@example.com`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'perm-hktw-aumz', displayName: '永久测试' },
  });
  const token = reg.data?.accessToken;
  check('注册成功', Boolean(token), `status=${reg.status}`);
  check(
    '新账号默认没有永久权限',
    reg.data?.user?.canUploadPermanent === false,
    String(reg.data?.user?.canUploadPermanent),
  );

  const before = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('a.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE, permanent: true },
  });
  check('授予前要求永久 → 403', before.status === 403, `status=${before.status}`);

  console.log('\n▸ 后台授予权限');
  // 先找到这个用户（按邮箱搜索，走的是和界面同一条路径）
  const list = await api(`/api/admin/users?search=${encodeURIComponent(email)}`, { token: adminToken });
  const row = list.data?.items?.[0];
  check('能在后台用户列表里找到该账号', Boolean(row), JSON.stringify(list.data?.items?.length));
  check('列表里 hasPermanent 为 false', row?.canUploadPermanent === false, String(row?.canUploadPermanent));

  const grant = await api(`/api/admin/users/${row?.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { canUploadPermanent: true },
  });
  check('授予成功', grant.status === 200, `status=${grant.status} ${JSON.stringify(grant.data)}`);
  check('返回体里权限为 true', grant.data?.canUploadPermanent === true, String(grant.data?.canUploadPermanent));
  /*
   * 关键：这次 PATCH 只传了 canUploadPermanent，
   * 不能顺手把 disabledAt 改掉（那是另一个字段的语义）。
   */
  check('没有顺手改动封禁状态', grant.data?.disabledAt === null, String(grant.data?.disabledAt));

  console.log('\n▸ 前台立刻生效（不依赖重新登录）');
  const me = await api('/api/auth/me', { token });
  check('账号信息里带上了永久权限', me.data?.canUploadPermanent === true, String(me.data?.canUploadPermanent));

  const after = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('forever.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE, permanent: true },
  });
  check('授予后可以建永久记录', after.status === 201, `status=${after.status} ${JSON.stringify(after.data?.error)}`);
  check('永久记录没有到期时刻', after.data?.expiresAt === null, String(after.data?.expiresAt));
  check('永久记录 retentionHours 为 null', after.data?.retentionHours === null, String(after.data?.retentionHours));
  // permanent 标记必须显式下发：直传的 null 也长这样，界面不能靠 null 推断
  check('永久意图被显式下发', after.data?.permanent === true, String(after.data?.permanent));
  const permanentId = after.data?.id;

  console.log('\n▸ 永久文件计入中转占用（不能被永久权限绕过配额）');
  const detail = await api(`/api/admin/users/${row?.id}`, { token: adminToken });
  check(
    '后台能看到这笔占用',
    Number(detail.data?.user?.relayBytesInUse) >= 2048,
    String(detail.data?.user?.relayBytesInUse),
  );

  console.log('\n▸ 收回权限：新上传受限，已有文件不受影响');
  const revoke = await api(`/api/admin/users/${row?.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { canUploadPermanent: false },
  });
  check('收回成功', revoke.status === 200, `status=${revoke.status}`);
  check('返回体里权限为 false', revoke.data?.canUploadPermanent === false, String(revoke.data?.canUploadPermanent));

  const blocked = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('b.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE, permanent: true },
  });
  check('收回后要求永久 → 403', blocked.status === 403, `status=${blocked.status}`);

  const stillThere = await api(`/api/transfers/${permanentId}`, { token });
  check(
    '已有永久记录仍在（收回权限不删文件）',
    stillThere.status === 200 && stillThere.data?.expiresAt === null,
    `status=${stillThere.status} ${String(stillThere.data?.expiresAt)}`,
  );

  console.log('\n▸ 两个字段都不传 → 400（不能当空操作）');
  const empty = await api(`/api/admin/users/${row?.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: {},
  });
  check('空 body 被拒（400）', empty.status === 400, `status=${empty.status}`);

  console.log('\n▸ 无令牌不能改权限');
  const anon = await api(`/api/admin/users/${row?.id}`, {
    method: 'PATCH',
    body: { canUploadPermanent: true },
  });
  check('无令牌被拒（401）', anon.status === 401, `status=${anon.status}`);

  console.log('\n──────────────────────────────────────────────');
  console.log(`永久权限（后台 → 前台）：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
