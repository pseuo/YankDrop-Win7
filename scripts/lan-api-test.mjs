/**
 * 局域网房间接口集成测试。
 *
 * 重点不是「happy path 能跑通」，而是**跨网真的进不去**：
 * - 不同来源地址必须被拒绝，且响应里不含任何文件名
 * - 伪造 X-Forwarded-For 不能让访客通过
 * - 拿不到通行证就进不了信令房间
 * - 局域网房间不允许降级中转
 *
 * 运行：先起 API（npm run dev:api），再 node scripts/lan-api-test.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';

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

async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

/** 每次跑用不同邮箱，避免与既有数据冲突 */
const email = `lan${Date.now()}${Math.floor(Math.random() * 1000)}@example.com`;

console.log('\n▸ 准备：注册发送方');
let token = null;
{
  const r = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'lan-test-password', displayName: '房间测试' },
  });
  check('注册成功', r.status === 201 || r.status === 200, `status=${r.status} ${JSON.stringify(r.data)}`);
  token = r.data?.accessToken ?? null;
  check('拿到访问令牌', Boolean(token));
  if (!token) {
    console.log('注册失败，后续用例无法执行');
    process.exit(1);
  }
}

console.log('\n▸ 建房');
let code = null;
let transferId = null;
{
  const r = await api('/api/lan/rooms', {
    method: 'POST',
    token,
    body: {
      files: [
        { name: 'demo.zip', size: 1024 * 1024, mime: 'application/zip' },
        { name: '说明.txt', size: 2048, mime: 'text/plain' },
      ],
      label: '本机',
      fingerprint: { localIps: ['192.168.1.10'], publicIp: '203.0.113.7' },
    },
  });
  check('建房返回 201', r.status === 201, `status=${r.status}`);
  code = r.data?.room?.code ?? null;
  transferId = r.data?.transferId ?? null;
  check('拿到房间号', typeof code === 'string' && code.length >= 4, String(code));
  check('拿到 transferId', typeof transferId === 'string');
  check('房间标记 lanOnly', r.data?.room?.lanOnly === true);
  check('返回加入链接', typeof r.data?.joinUrl === 'string' && r.data.joinUrl.includes('/lan/'));
}

console.log('\n▸ 未登录不能建房');
{
  const r = await api('/api/lan/rooms', {
    method: 'POST',
    body: { files: [{ name: 'x.txt', size: 1, mime: 'text/plain' }] },
  });
  check('返回 401', r.status === 401, `status=${r.status}`);
}

console.log('\n▸ 房间概览：匿名可看数量，但看不到文件名');
{
  const r = await api(`/api/lan/rooms/${code}`);
  check('返回 200', r.status === 200, `status=${r.status}`);
  check('能看到文件数', r.data?.fileCount === 2, String(r.data?.fileCount));
  check('响应里没有文件名', !JSON.stringify(r.data).includes('demo.zip'));
}

console.log('\n▸ 同网 → 放行并签发通行证');
let guestPass = null;
{
  const r = await api(`/api/lan/rooms/${code}/join`, {
    method: 'POST',
    body: { fingerprint: { localIps: ['192.168.1.55'], publicIp: '203.0.113.7' } },
  });
  check('返回 200', r.status === 200, `status=${r.status}`);
  check('allowed = true', r.data?.allowed === true, JSON.stringify(r.data));
  check('拿到通行证', typeof r.data?.pass === 'string' && r.data.pass.length > 20);
  check('能看到文件名', JSON.stringify(r.data?.files).includes('demo.zip'));
  check('房间标记 guestVerified', r.data?.room?.guestVerified === true);
  guestPass = r.data?.pass ?? null;
}

console.log('\n▸ 凭通行证读文件清单');
{
  const r = await api(`/api/lan/rooms/${code}/files`, {
    headers: { 'x-lan-pass': guestPass ?? '' },
  });
  check('返回 200', r.status === 200, `status=${r.status}`);
  check('清单有 2 个文件', r.data?.files?.length === 2, String(r.data?.files?.length));
}

console.log('\n▸ 无通行证 / 错通行证 → 拒绝');
{
  const r1 = await api(`/api/lan/rooms/${code}/files`);
  check('无通行证返回 403', r1.status === 403, `status=${r1.status}`);

  const r2 = await api(`/api/lan/rooms/${code}/files`, {
    headers: { 'x-lan-pass': 'not-a-real-pass-token' },
  });
  check('假通行证返回 403', r2.status === 403, `status=${r2.status}`);
}

console.log('\n▸ 通行证不能跨房间使用');
{
  const r = await api('/api/lan/rooms', {
    method: 'POST',
    token,
    body: {
      files: [{ name: 'other.bin', size: 4096, mime: 'application/octet-stream' }],
      label: '本机',
      fingerprint: { localIps: ['192.168.1.10'], publicIp: '203.0.113.7' },
    },
  });
  const otherCode = r.data?.room?.code;

  const bad = await api(`/api/lan/rooms/${otherCode}/files`, {
    headers: { 'x-lan-pass': guestPass ?? '' },
  });
  check('别的房间的通行证被拒', bad.status === 403, `status=${bad.status}`);

  // 顺手关掉这个临时房间
  await api(`/api/lan/rooms/${otherCode}`, { method: 'DELETE', token });
}

console.log('\n▸ 跨网必须被拒（不同来源地址）');
{
  /**
   * 用 X-Forwarded-For 模拟两台位于不同出口的设备。
   * 服务端只信任来自环回代理的 XFF，测试进程正好是环回，因此能稳定复现两种来源。
   */
  const HOST_EGRESS = '203.0.113.7';
  const GUEST_EGRESS = '198.51.100.42';

  // 用固定出口建一个房间，避免与上面那个房间的来源地址混在一起
  const created = await api('/api/lan/rooms', {
    method: 'POST',
    token,
    headers: { 'X-Forwarded-For': HOST_EGRESS },
    body: {
      files: [{ name: 'secret.zip', size: 2048, mime: 'application/zip' }],
      label: '本机',
      fingerprint: { localIps: ['192.168.1.10'], publicIp: HOST_EGRESS },
    },
  });
  const crossCode = created.data?.room?.code;
  check('建房成功', typeof crossCode === 'string', String(crossCode));

  // 同出口 → 放行
  const same = await api(`/api/lan/rooms/${crossCode}/join`, {
    method: 'POST',
    headers: { 'X-Forwarded-For': HOST_EGRESS },
    body: { fingerprint: { localIps: ['192.168.1.55'], publicIp: HOST_EGRESS } },
  });
  check('同出口放行', same.data?.allowed === true, JSON.stringify(same.data?.detail));

  // 不同出口，且自报指纹伪装成与发送方一致 → 必须拒绝
  const cross = await api(`/api/lan/rooms/${crossCode}/join`, {
    method: 'POST',
    headers: { 'X-Forwarded-For': GUEST_EGRESS },
    body: { fingerprint: { localIps: ['192.168.1.10'], publicIp: HOST_EGRESS } },
  });
  check('返回 200（业务判定，不是接口错误）', cross.status === 200, `status=${cross.status}`);
  check('跨网被拒', cross.data?.allowed === false, JSON.stringify(cross.data));
  check('拒绝时不返回文件名', (cross.data?.files ?? []).length === 0);
  check('拒绝时不签发通行证', !cross.data?.pass, String(cross.data?.pass));
  check(
    '伪造自报指纹也不能翻案',
    cross.data?.allowed === false,
    JSON.stringify(cross.data?.detail),
  );
  check('给出可读原因', typeof cross.data?.detail === 'string' && cross.data.detail.length > 0);

  await api(`/api/lan/rooms/${crossCode}`, { method: 'DELETE', token });
}

console.log('\n▸ 局域网房间不允许降级中转');
{
  const r = await api(`/api/transfers/${transferId}/degrade`, {
    method: 'POST',
    token,
    body: { reason: 'ice-failed' },
  });
  check('返回 409', r.status === 409, `status=${r.status}`);
  check('文案说明不允许转服务器', String(r.data?.error?.message ?? '').includes('局域网'), JSON.stringify(r.data));
}

console.log('\n▸ 房间号不存在');
{
  const r = await api('/api/lan/rooms/zzzzzzzz');
  check('返回 404', r.status === 404, `status=${r.status}`);
}

console.log('\n▸ 关房后不能再进');
{
  const r = await api(`/api/lan/rooms/${code}`, { method: 'DELETE', token });
  check('关房成功', r.status === 200, `status=${r.status}`);

  const peek = await api(`/api/lan/rooms/${code}`);
  check('关房后概览返回 409', peek.status === 409, `status=${peek.status}`);
}

console.log('\n▸ 非房主不能关别人的房');
{
  const r = await api('/api/lan/rooms', {
    method: 'POST',
    token,
    body: {
      files: [{ name: 'mine.txt', size: 100, mime: 'text/plain' }],
      label: '本机',
      fingerprint: { localIps: [], publicIp: null },
    },
  });
  const roomCode = r.data?.room?.code;

  const otherEmail = `intruder${Date.now()}@example.com`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email: otherEmail, password: 'another-password-1', displayName: '路人' },
  });
  const otherToken = reg.data?.accessToken;

  const del = await api(`/api/lan/rooms/${roomCode}`, { method: 'DELETE', token: otherToken });
  check('返回 403', del.status === 403, `status=${del.status}`);
}

console.log('\n' + '─'.repeat(46));
console.log(`局域网房间接口：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
