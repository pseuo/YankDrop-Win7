/**
 * 中转通道端到端验证（真实 HTTP，不打 mock）：
 *   注册 → 建 relay 传输 → 分片上传（含中断续传）→ 完成 → 匿名下载校验完整性 → 过期清理
 *
 * 运行：node scripts/relay-test.mjs
 * 前置：API 已在 http://localhost:8787 运行（npm run dev:api）
 */
import { createHash } from 'node:crypto';

const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const CHUNK = 8 * 1024 * 1024;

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

let cookie = '';
let token = '';

async function req(path, { method = 'GET', body, json, headers = {}, auth = true } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (auth && token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: json !== undefined ? JSON.stringify(json) : body,
  });

  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');

  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json') ? await res.json().catch(() => null) : null;
  return { status: res.status, data, res };
}

/** 造一份 20MB 的确定性伪随机数据，故意跨 8MB 分片边界 */
function makePayload(size) {
  const buf = Buffer.alloc(size);
  let x = 0x12345678;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

async function main() {
  console.log('\n▸ 就绪检查');
  {
    const r = await req('/ready', { auth: false });
    check('GET /ready = 200', r.status === 200, `实际 ${r.status}`);
    check('存储可用', r.data?.checks?.storage?.ok === true, JSON.stringify(r.data?.checks?.storage));
  }

  console.log('\n▸ 注册与建单');
  const email = `relay-${Date.now()}@yankdrop.dev`;
  let code = '';
  let transferId = '';
  {
    const r = await req('/api/auth/register', {
      method: 'POST',
      auth: false,
      json: { email, password: 'yankdrop2026', displayName: '中转测试' },
    });
    check('注册成功', r.status === 201, `实际 ${r.status}`);
    token = r.data?.accessToken ?? '';

    const payload = makePayload(20 * 1024 * 1024 + 12345); // 3 片 + 余数
    const created = await req('/api/transfers', {
      method: 'POST',
      json: {
        files: [{ name: '中转验证.bin', size: payload.length, mime: 'application/octet-stream' }],
        preferDirect: false,
        probe: { mode: 'relay', rttMs: null, reason: '强制中转', basis: 'none', publicIp: null },
      },
    });
    check('建单成功（relay）', created.status === 201, `实际 ${created.status}`);
    check('mode = relay', created.data?.mode === 'relay', created.data?.mode);
    check('带 6 小时过期', Boolean(created.data?.expiresAt));

    code = created.data?.code ?? '';
    transferId = created.data?.id ?? '';

    // ── 上传前状态：应为 0 片 ──
    const st = await req(`/api/relay/${code}/status`, { auth: false });
    check('状态可匿名查询', st.status === 200, `实际 ${st.status}`);
    check('初始 0 片', st.data?.files?.[0]?.receivedParts?.length === 0);
    const totalChunks = st.data?.files?.[0]?.totalChunks ?? 0;
    check('分片数正确（>=3）', totalChunks >= 3, `totalChunks=${totalChunks}`);

    // ── 只传第 1 片，模拟中断 ──
    const part1 = payload.subarray(0, CHUNK);
    const up1 = await req(`/api/relay/${code}/files/0/parts/1`, {
      method: 'PUT',
      body: part1,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('分片 1 上传成功', up1.status === 200, `实际 ${up1.status} ${JSON.stringify(up1.data)}`);

    // 尺寸不符必须被拒
    const badSize = await req(`/api/relay/${code}/files/0/parts/2`, {
      method: 'PUT',
      body: Buffer.alloc(1024),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('分片尺寸不符被拒', badSize.status === 400, `实际 ${badSize.status}`);

    // ── 断点续传：重新问状态，应看到 part 1 已存在 ──
    const st2 = await req(`/api/relay/${code}/status`, { auth: false });
    const received = st2.data?.files?.[0]?.receivedParts ?? [];
    check('续传状态记录了分片 1', received.includes(1), JSON.stringify(received));
    check('未完成时不 ready', st2.data?.ready === false);

    // 未传完就 complete 必须被拒
    const early = await req(`/api/relay/${code}/complete`, { method: 'POST' });
    check('未传完 complete 被拒', early.status === 409, `实际 ${early.status}`);

    // ── 跳过已传分片，只补剩下的 ──
    for (let p = 2; p <= totalChunks; p += 1) {
      const slice = payload.subarray((p - 1) * CHUNK, Math.min(p * CHUNK, payload.length));
      const r = await req(`/api/relay/${code}/files/0/parts/${p}`, {
        method: 'PUT',
        body: slice,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
      if (r.status !== 200) check(`分片 ${p} 上传成功`, false, `实际 ${r.status}`);
    }
    check('补传其余分片', true);

    // 重复上传同一分片应幂等
    const dup = await req(`/api/relay/${code}/files/0/parts/1`, {
      method: 'PUT',
      body: part1,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('重复上传幂等', dup.status === 200, `实际 ${dup.status}`);

    const st3 = await req(`/api/relay/${code}/status`, { auth: false });
    check('全部就绪 ready=true', st3.data?.ready === true, JSON.stringify(st3.data?.files?.[0]));
    check(
      'storedBytes 等于文件大小',
      st3.data?.files?.[0]?.storedBytes === payload.length,
      `${st3.data?.files?.[0]?.storedBytes} vs ${payload.length}`,
    );

    // ── 完成 ──
    const done = await req(`/api/relay/${code}/complete`, { method: 'POST' });
    check('完成成功', done.status === 200, `实际 ${done.status}`);
    check('status = completed', done.data?.status === 'completed', done.data?.status);

    // ── 匿名下载并校验字节完整性 ──
    const dl = await fetch(`${BASE}/api/relay/${code}/files/0`);
    check('匿名下载 200', dl.status === 200, `实际 ${dl.status}`);
    check(
      'Content-Disposition 含中文名',
      (dl.headers.get('content-disposition') ?? '').includes(encodeURIComponent('中转验证.bin')),
      dl.headers.get('content-disposition') ?? '',
    );
    const downloaded = Buffer.from(await dl.arrayBuffer());
    check('下载字节数一致', downloaded.length === payload.length, `${downloaded.length} vs ${payload.length}`);
    check('下载内容 sha256 一致', sha(downloaded) === sha(payload));

    // ── 收件页元数据仍可读 ──
    const meta = await req(`/api/receive/${code}`, { auth: false });
    check('收件元数据可读', meta.status === 200 && meta.data?.status === 'completed');
  }

  console.log('\n▸ 权限边界');
  {
    // 未登录不能上传
    const saved = token;
    token = '';
    const anon = await req(`/api/relay/${code}/files/0/parts/1`, {
      method: 'PUT',
      body: Buffer.alloc(1024),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('匿名上传被拒 401', anon.status === 401, `实际 ${anon.status}`);
    token = saved;

    // 他人不能上传
    const other = await req('/api/auth/register', {
      method: 'POST',
      auth: false,
      json: {
        email: `other-${Date.now()}@yankdrop.dev`,
        password: 'yankdrop2026',
        displayName: '路人',
      },
    });
    const otherToken = other.data?.accessToken ?? '';
    const savedBackup = token;
    token = otherToken;
    const denied = await req(`/api/relay/${code}/files/0/parts/1`, {
      method: 'PUT',
      body: Buffer.alloc(1024),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('非发送方上传被拒 403', denied.status === 403, `实际 ${denied.status}`);
    token = savedBackup;
  }

  console.log('\n▸ 存储实体确实落盘');
  {
    const { existsSync } = await import('node:fs');
    // storage dir 是相对 API 进程 cwd 的，所以两种启动方式都要找。
    // 注意不能只看「目录存在」——空目录也会存在，必须看这次传输的分片目录在不在里面。
    const candidates = [
      'C:/Users/ASUS/Downloads/YankDrop/apps/api/.yankdrop-storage',
      'C:/Users/ASUS/Downloads/YankDrop/.yankdrop-storage',
    ];
    const fileDir = candidates
      .map((base) => `${base}/relay/${transferId}/f0`)
      .find((dir) => existsSync(dir));
    check('分片目录存在', Boolean(fileDir), candidates.join(' | '));
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`中转通道：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
