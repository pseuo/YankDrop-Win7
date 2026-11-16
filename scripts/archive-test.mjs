/**
 * 打包下载（zip）真实链路验证。
 *
 * 单测能验证 zip 字节正确，但验证不了「服务端真的能边读分片边写出一个
 * 外部工具打得开的包」。这里走完整链路：
 *   建单 → 分片上传 → complete → GET /archive → python zipfile 解回来比对 sha256
 *
 * 覆盖两个真实场景里的坑：
 *   - 重名文件（同名不同内容）在 zip 里必须自动改名，否则互相覆盖
 *   - 中文名与含空格名必须原样保留
 *
 * 运行：先起 API，再 SMOKE_BASE=http://localhost:8787 node scripts/archive-test.mjs
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 确定性伪随机数据：可重复、且不像全零那样容易被实现细节蒙混过去 */
function makePayload(size, seed) {
  const buf = Buffer.alloc(size);
  let x = seed * 2654435761;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

async function main() {
  console.log('\n▸ 准备账号与传输单');
  const email = `arc${Date.now()}@example.com`;
  const reg = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', displayName: '打包测试' }),
  });
  check('注册成功', reg.status === 201, String(reg.status));
  const { accessToken } = await reg.json();
  const auth = { Authorization: `Bearer ${accessToken}` };
  const jsonHeaders = { 'Content-Type': 'application/json', ...auth };

  // 三个文件：重名、中文、含空格。这三种都是真实用户会遇到的
  const specs = [
    { name: '报告.txt', size: 5000, seed: 1 },
    { name: '报告.txt', size: 3000, seed: 2 }, // 重名 → 必须自动改名
    { name: 'bin data.bin', size: 200_000, seed: 3 },
  ];
  const payloads = specs.map((s) => makePayload(s.size, s.seed));

  const create = await fetch(`${BASE}/api/transfers`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      files: specs.map((s) => ({
        name: s.name,
        size: s.size,
        mime: 'application/octet-stream',
      })),
      preferDirect: false,
    }),
  });
  check('建单返回 201', create.status === 201, String(create.status));
  const transfer = await create.json();
  check('建单是 relay 模式', transfer.mode === 'relay', transfer.mode);

  console.log('\n▸ 分片上传并收尾');
  const CHUNK = 8 * 1024 * 1024;
  let uploaded = 0;
  for (let fi = 0; fi < payloads.length; fi += 1) {
    const buf = payloads[fi];
    const total = Math.max(1, Math.ceil(buf.length / CHUNK));
    for (let p = 1; p <= total; p += 1) {
      const slice = buf.subarray((p - 1) * CHUNK, Math.min(p * CHUNK, buf.length));
      const r = await fetch(`${BASE}/api/relay/${transfer.code}/files/${fi}/parts/${p}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', ...auth },
        body: slice,
      });
      if (r.status !== 200) {
        check(`分片 ${fi}/${p} 上传成功`, false, `${r.status} ${await r.text()}`);
      } else {
        uploaded += 1;
      }
    }
  }
  check('全部分片上传成功', uploaded >= 3, String(uploaded));

  const done = await fetch(`${BASE}/api/relay/${transfer.code}/complete`, {
    method: 'POST',
    headers: jsonHeaders,
    body: '{}',
  });
  check('complete 返回 200', done.status === 200, String(done.status));

  console.log('\n▸ 打包下载');
  const arc = await fetch(`${BASE}/api/relay/${transfer.code}/archive`);
  check('archive 返回 200', arc.status === 200, String(arc.status));
  check(
    'Content-Type 是 zip',
    (arc.headers.get('content-type') ?? '').includes('zip'),
    arc.headers.get('content-type'),
  );
  // 流式产出，事前算不出总字节，所以不能有 Content-Length
  check(
    '没有 Content-Length（chunked 流式）',
    arc.headers.get('content-length') === null,
    arc.headers.get('content-length'),
  );
  const disp = arc.headers.get('content-disposition') ?? '';
  check('Content-Disposition 带 filename*', disp.includes("filename*=UTF-8''"), disp);

  const zipBuf = Buffer.from(await arc.arrayBuffer());
  check('响应体非空', zipBuf.length > 0, String(zipBuf.length));
  check('zip 本地头魔数正确', zipBuf.readUInt32LE(0) === 0x04034b50, zipBuf.subarray(0, 4).toString('hex'));

  console.log('\n▸ 用外部工具解回来验证');
  const dir = mkdtempSync(join(tmpdir(), 'ydarc-'));
  const zipPath = join(dir, 'out.zip');
  writeFileSync(zipPath, zipBuf);

  const script = [
    'import zipfile, hashlib, json',
    `z = zipfile.ZipFile(r"${zipPath}")`,
    'print("BAD" if z.testzip() else "OK")',
    'print(json.dumps(z.namelist(), ensure_ascii=False))',
    'print(json.dumps({n: hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist()}))',
  ].join('\n');

  let lines;
  try {
    // split 后逐行剥 \r：Windows 上 python 输出是 CRLF，不剥会把 'OK\r' 当值
    lines = execFileSync('python', ['-c', script], { encoding: 'utf8', timeout: 30_000 })
      .trim()
      .split('\n')
      .map((l) => l.replace(/\r$/, ''));
  } catch (err) {
    check('调用 python zipfile', false, err instanceof Error ? err.message.slice(0, 120) : String(err));
    console.log('\n' + '─'.repeat(46));
    console.log(`打包下载：通过 ${pass} / ${pass + fail}`);
    process.exit(1);
  }

  check('zipfile 校验无损坏（testzip）', lines[0] === 'OK', lines[0]);

  const names = JSON.parse(lines[1]);
  const digests = JSON.parse(lines[2]);

  check('解出 3 个条目', names.length === 3, JSON.stringify(names));
  check(
    '重名已自动改名（报告.txt / 报告 (1).txt）',
    names.includes('报告.txt') && names.includes('报告 (1).txt'),
    JSON.stringify(names),
  );
  check('含空格的文件名完整保留', names.includes('bin data.bin'), JSON.stringify(names));

  const expected = {
    '报告.txt': sha(payloads[0]),
    '报告 (1).txt': sha(payloads[1]),
    'bin data.bin': sha(payloads[2]),
  };
  let allMatch = true;
  for (const [n, d] of Object.entries(expected)) {
    if (digests[n] !== d) {
      allMatch = false;
      console.log(`    ${n} 内容不一致：${digests[n]} vs ${d}`);
    }
  }
  check('三个文件内容 sha256 全部一致', allMatch);

  console.log('\n▸ 未传完时拒绝打包');
  {
    // 新建一个只传了一半的单
    const create2 = await fetch(`${BASE}/api/transfers`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        files: [{ name: 'half.bin', size: 16 * 1024 * 1024, mime: 'x' }],
        preferDirect: false,
      }),
    });
    const t2 = await create2.json();
    // 只传第一个分片
    const slice = makePayload(8 * 1024 * 1024, 9);
    await fetch(`${BASE}/api/relay/${t2.code}/files/0/parts/1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', ...auth },
      body: slice,
    });
    const res = await fetch(`${BASE}/api/relay/${t2.code}/archive`);
    check('半成品拒绝打包（409）', res.status === 409, String(res.status));
    const body = await res.json();
    check(
      '提示说明还差多少片',
      JSON.stringify(body).includes('还没传完'),
      JSON.stringify(body).slice(0, 120),
    );
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`打包下载：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
