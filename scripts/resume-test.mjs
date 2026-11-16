/**
 * 断点续传验证：模拟「传到一半断网」，再重新进来只补缺的分片。
 *
 * 用真实 HTTP 打中转接口，不依赖浏览器：
 *   1. 传前 N 片后直接放弃（相当于关掉页面）
 *   2. 重新拉 status，确认服务端记住了已传分片
 *   3. 只补剩余分片 + complete，下载比对 sha256
 *
 * 运行：node scripts/resume-test.mjs
 */
import { createHash } from 'node:crypto';

const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const CHUNK = 8 * 1024 * 1024;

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

let token = '';
async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') ?? '';
  return {
    status: res.status,
    data: type.includes('json') ? await res.json().catch(() => null) : null,
  };
}

function makePayload(size) {
  const buf = Buffer.alloc(size);
  let x = 0x2545f491;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1664525 + 1013904223) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function main() {
  console.log('\n▸ 建单（25MB，4 片）');
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      email: `resume-${Date.now()}@yankdrop.dev`,
      password: 'yankdrop2026',
      displayName: '续传验证',
    },
  });
  check('注册成功', reg.status === 201, `实际 ${reg.status}`);
  token = reg.data?.accessToken ?? '';

  const payload = makePayload(25 * 1024 * 1024);
  const created = await api('/api/transfers', {
    method: 'POST',
    body: {
      files: [{ name: '断点续传.bin', size: payload.length, mime: 'application/octet-stream' }],
      preferDirect: false,
      probe: { mode: 'relay', rttMs: null, reason: '强制中转', basis: 'none', publicIp: null },
    },
  });
  check('建单成功', created.status === 201);
  const code = created.data?.code;
  const totalChunks = Math.ceil(payload.length / CHUNK);
  console.log(`    接收码=${code} 分片数=${totalChunks}`);

  while (token) {
    break;
  }

  console.log('\n▸ 第一次上传：只传 2 片就「断线」');
  for (let p = 1; p <= 2; p += 1) {
    const slice = payload.subarray((p - 1) * CHUNK, Math.min(p * CHUNK, payload.length));
    const r = await api(`/api/relay/${code}/files/0/parts/${p}`, {
      method: 'PUT',
      body: new Uint8Array(slice),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check(`分片 ${p} 上传`, r.status === 200, `实际 ${r.status}`);
  }

  console.log('\n▸ 断线后重新进来：服务端应记得已传片');
  const st1 = await api(`/api/relay/${code}/status`);
  const received = st1.data?.files?.[0]?.receivedParts ?? [];
  check('服务端记住 2 片', received.length === 2 && received.includes(1) && received.includes(2), JSON.stringify(received));
  check('未完成', st1.data?.ready === false);

  const storedBytes = st1.data?.files?.[0]?.storedBytes ?? 0;
  check(
    '已存字节数正确',
    storedBytes === 2 * CHUNK,
    `${storedBytes} vs ${2 * CHUNK}`,
  );

  // 未传完不能 complete
  const early = await api(`/api/relay/${code}/complete`, { method: 'POST' });
  check('未传完 complete 被拒', early.status === 409, `实际 ${early.status}`);

  console.log('\n▸ 只补缺失分片');
  const done = new Set(received);
  let skipped = 0;
  let uploaded = 0;
  for (let p = 1; p <= totalChunks; p += 1) {
    if (done.has(p)) {
      skipped += 1;
      continue;
    }
    const slice = payload.subarray((p - 1) * CHUNK, Math.min(p * CHUNK, payload.length));
    const r = await api(`/api/relay/${code}/files/0/parts/${p}`, {
      method: 'PUT',
      body: new Uint8Array(slice),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (r.status !== 200) check(`补传分片 ${p}`, false, `实际 ${r.status}`);
    uploaded += 1;
  }
  check(`跳过已传的 ${skipped} 片，只补 ${uploaded} 片`, skipped === 2, `skipped=${skipped}`);

  console.log('\n▸ 收尾并校验完整性');
  const st2 = await api(`/api/relay/${code}/status`);
  check('全部就绪', st2.data?.ready === true);
  check(
    'storedBytes = 文件大小',
    st2.data?.files?.[0]?.storedBytes === payload.length,
    `${st2.data?.files?.[0]?.storedBytes} vs ${payload.length}`,
  );

  const complete = await api(`/api/relay/${code}/complete`, { method: 'POST' });
  check('complete 成功', complete.status === 200, `实际 ${complete.status}`);

  const dl = await fetch(`${BASE}/api/relay/${code}/files/0`);
  check('下载 200', dl.status === 200);
  const got = Buffer.from(await dl.arrayBuffer());
  check('字节数一致', got.length === payload.length, `${got.length} vs ${payload.length}`);
  check('sha256 一致（跨断点的字节完全正确）', sha(got) === sha(payload));

  console.log('\n' + '─'.repeat(46));
  console.log(`断点续传：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
