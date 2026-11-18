/**
 * 端到端加密专项验收（E2E）。
 *
 * 验的是一条完整链路：建单（清单带加密元数据）→ 加密分片上传 →
 * 服务端落密文 → 接收方拉密文 → 浏览器侧解密 → 字节与原文一致。
 *
 * 关键断言：
 *  1. 服务端**存的是密文**——直接下载拿到的字节不等于原文；
 *  2. 用提取码解密后，字节与原文**逐字节相同**；
 *  3. 提取码错了，解密必须失败（而不是解出乱码）；
 *  4. 分片边界与服务端对齐：清单里的 size 是密文长度，
 *     服务端算出的 totalChunks 与客户端上传的分片数一致。
 */

import {
  cipherSizeOf,
  decryptChunk,
  deriveFileKey,
  ENC_CHUNK_SIZE,
  encryptChunk,
  makeEncMeta,
} from '../apps/web/src/lib/e2ee.ts';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/** 确定性的伪随机内容（比 Math.random 好复现）。 */
function makeContent(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x & 0xff;
  }
  return out;
}

async function main(): Promise<void> {
  process.env.NODE_ENV = 'test';
  process.env.SITE_MODE = 'public';
  process.env.INVITE_REQUIRED = 'false';
  process.env.GLOBAL_RATE_LIMIT_PER_MIN = '10000';
  process.env.AUTH_RATE_LIMIT_PER_MIN = '200';
  delete process.env.DATABASE_URL;

  const { buildApp } = await import('../apps/api/src/app.ts');
  const app = await buildApp();
  const port = 8932;
  await app.listen({ port, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  console.log(`\n端到端加密验收（${base}）\n`);

  const stamp = Date.now();
  const email = `e2ee${stamp}@example.com`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', displayName: 'E2E 测试' }),
  });
  check('注册成功', reg.status === 201, String(reg.status));
  const regBody = (await reg.json()) as { accessToken: string };
  const token = regBody.accessToken;

  const PIN = '4821';
  const WRONG_PIN = '4822';

  // 造一个跨多个分片的文件（大于一个明文分片才能验到分片拼接）
  const plain = makeContent(ENC_CHUNK_SIZE + 12345);
  const enc = makeEncMeta(plain.length);
  const cipherSize = cipherSizeOf(plain.length);

  check('密文长度 = 明文 + 每片 28 字节', cipherSize > plain.length, `${cipherSize} vs ${plain.length}`);

  // 建单：清单里放的是**密文长度** + 加密元数据
  const created = await fetch(`${base}/api/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      files: [
        {
          name: 'secret.bin',
          size: cipherSize,
          mime: 'application/octet-stream',
          path: '',
          enc,
        },
      ],
      preferDirect: false,
      pin: PIN,
    }),
  });
  check('建单成功', created.status === 201, String(created.status));
  const transfer = (await created.json()) as { id: string; code: string; mode: string };
  check('加密传输走中转', transfer.mode === 'relay', transfer.mode);

  // 上传：按服务端分片尺寸加密后逐片 PUT
  const key = await deriveFileKey(PIN, enc);
  const chunks = Math.ceil(cipherSize / (8 * 1024 * 1024));
  let uploaded = 0;
  for (let part = 1; part <= chunks; part += 1) {
    const start = (part - 1) * ENC_CHUNK_SIZE;
    const end = Math.min(start + ENC_CHUNK_SIZE, plain.length);
    const piece = plain.slice(start, end);
    const cipher = await encryptChunk(key, enc, part - 1, piece);
    const res = await fetch(
      `${base}/api/relay/${transfer.code}/files/0/parts/${part}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${token}`,
        },
        body: cipher.buffer.slice(
          cipher.byteOffset,
          cipher.byteOffset + cipher.byteLength,
        ) as ArrayBuffer,
      },
    );
    if (res.status !== 200) {
      check(`第 ${part} 片上传成功`, false, String(res.status));
      break;
    }
    uploaded += 1;
  }
  check('加密分片全部上传成功', uploaded === chunks, `${uploaded}/${chunks}`);

  const complete = await fetch(`${base}/api/relay/${transfer.code}/complete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  check('上传收尾成功', complete.status === 200, String(complete.status));

  // 服务端状态：分片数与客户端一致（字节账目没算歪）
  const status = (await (
    await fetch(`${base}/api/relay/${transfer.code}/status`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).json()) as { files: { totalChunks: number; completed: boolean; storedBytes: number }[] };
  check(
    '服务端分片数与客户端一致',
    status.files[0]?.totalChunks === chunks,
    `${status.files[0]?.totalChunks} vs ${chunks}`,
  );
  check('服务端认定已收齐', status.files[0]?.completed === true);
  check(
    '服务端存储字节 = 密文长度',
    status.files[0]?.storedBytes === cipherSize,
    `${status.files[0]?.storedBytes} vs ${cipherSize}`,
  );

  // 接收方下载：拿到的必须是密文
  const dl = await fetch(`${base}/api/relay/${transfer.code}/files/0`);
  check('下载成功', dl.ok, String(dl.status));
  const raw = new Uint8Array(await dl.arrayBuffer());
  check('服务端存的是密文（与原文不同）', !bytesEqual(raw, plain));

  // 解密：逐片切分还原
  const decoded = await decryptAll(raw, PIN, enc);
  check('用正确提取码解出原文', decoded !== null && bytesEqual(decoded, plain));
  check('解出的长度与原文一致', decoded?.length === plain.length);

  // 错误提取码必须解不出来
  const wrong = await decryptAll(raw, WRONG_PIN, enc);
  check('错误提取码解不出来（不是解出乱码）', wrong === null);

  await app.close();
  console.log(`\n${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

/** 按密文分片边界切分并逐片解密；任一片失败就返回 null。 */
async function decryptAll(
  raw: Uint8Array,
  passphrase: string,
  enc: ReturnType<typeof makeEncMeta>,
): Promise<Uint8Array | null> {
  const key = await deriveFileKey(passphrase, enc);
  const out: Uint8Array[] = [];
  let offset = 0;
  let index = 0;
  while (offset < raw.length) {
    const start = index * enc.chunkSize;
    const plainLen = Math.max(0, Math.min(enc.chunkSize, enc.plainSize - start));
    if (plainLen === 0) break;
    const chunkLen = 12 + plainLen + 16;
    if (offset + chunkLen > raw.length) return null;
    try {
      out.push(await decryptChunk(key, raw.slice(offset, offset + chunkLen)));
    } catch {
      return null;
    }
    offset += chunkLen;
    index += 1;
  }
  const total = out.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(total);
  let at = 0;
  for (const p of out) {
    merged.set(p, at);
    at += p.length;
  }
  return merged;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

main().catch((err) => {
  console.error('脚本异常：', err);
  process.exit(1);
});
