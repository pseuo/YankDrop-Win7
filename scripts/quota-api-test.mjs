/**
 * 中转配额的 HTTP 层验证。
 *
 * 单测已经覆盖了服务层逻辑，这里验的是「用户在浏览器里真的会看到什么」：
 * - 状态码是不是 413（前端据此区分「太大」与「参数错误」）
 * - 错误结构是否规范（前端只认 { error: { code, message } }）
 * - 文案是否带可执行建议，而不是干巴巴的「请求失败」
 *
 * 运行：先起 API，再 node scripts/quota-api-test.mjs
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

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const file = (name, size) => ({ name, size, mime: 'application/octet-stream' });

/** 强制走中转：preferDirect=false 且探测结论为 relay */
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };

console.log('\n▸ 准备账号');
const email = `quota${Date.now()}@example.com`;
const reg = await api('/api/auth/register', {
  method: 'POST',
  body: { email, password: 'quota-test-pass', displayName: '配额测试' },
});
const token = reg.data?.accessToken;
check('注册成功', Boolean(token), `status=${reg.status}`);

console.log('\n▸ 单文件超中转上限 → 413 + 可执行文案');
{
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('超大.psd', 3 * GB)], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('状态码 413', r.status === 413, `status=${r.status}`);
  check('错误码是 PAYLOAD_TOO_LARGE', r.data?.error?.code === 'PAYLOAD_TOO_LARGE', String(r.data?.error?.code));
  check('点名了超限文件', String(r.data?.error?.message ?? '').includes('超大.psd'), String(r.data?.error?.message));
  check('给了替代方案', String(r.data?.error?.message ?? '').includes('局域网'), String(r.data?.error?.message));
  check('带 requestId 便于排查', Boolean(r.data?.error?.requestId));
}

console.log('\n▸ 单房间总量超限 → 413');
{
  const files = Array.from({ length: 6 }, (_, i) => file(`part-${i}.bin`, Math.round(1.9 * GB)));
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files, preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('状态码 413', r.status === 413, `status=${r.status}`);
  check('提到单次中转上限', String(r.data?.error?.message ?? '').includes('单次中转上限'), String(r.data?.error?.message));
}

console.log('\n▸ 账号额度耗尽 → 413，且提示同网不占额度');
{
  const bulk = (prefix) =>
    Array.from({ length: 5 }, (_, i) => file(`${prefix}-${i}.bin`, Math.round(1.9 * GB)));

  const first = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: bulk('a'), preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('第一单成功', first.status === 201, `status=${first.status}`);

  const second = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: bulk('b'), preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('第二单成功（额度内）', second.status === 201, `status=${second.status}`);

  const third = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: bulk('c'), preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('第三单被拒', third.status === 413, `status=${third.status}`);
  check('说明了剩余额度', String(third.data?.error?.message ?? '').includes('剩余额度'), String(third.data?.error?.message));
  check('提示同网不占额度', String(third.data?.error?.message ?? '').includes('同网'), String(third.data?.error?.message));
}

console.log('\n▸ 同网直传完全不受配额影响');
{
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('大素材.mov', 3 * GB)],
      preferDirect: true,
      lanOnly: false,
      probe: { mode: 'lan', rttMs: null, reason: '同网', basis: 'stun', publicIp: '203.0.113.7' },
    },
  });
  check('直传 3GB 建房成功', r.status === 201, `status=${r.status} ${JSON.stringify(r.data?.error)}`);
  check('模式为 lan', r.data?.mode === 'lan', String(r.data?.mode));
}

console.log('\n▸ 小文件正常走中转');
{
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('合同.pdf', 5 * MB), file('报价单.xlsx', 1 * MB)],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
    },
  });
  check('建房成功', r.status === 201, `status=${r.status}`);
  check('模式为 relay', r.data?.mode === 'relay', String(r.data?.mode));
}

console.log('\n' + '─'.repeat(46));
console.log(`中转配额 HTTP 层：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
