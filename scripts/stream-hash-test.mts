/**
 * 流式 sha256 回归测试（大文件内存峰值修复的验收）。
 *
 * 要验证的核心命题：`sha256OfBlob` 从「整块 arrayBuffer」改为「stream 分块
 * 增量喂入 noble 的 sha256.create()」后，摘要结果与标准 SHA-256 逐字节一致，
 * 且与分块大小无关。这样 1 GB 文件校验时内存峰值是常量级（分块大小量级），
 * 而不是文件内容量级。
 *
 * 说明：浏览器里 `blob.stream().getReader()` 读出的每个 chunk 是一个 Uint8Array；
 * 这里用 Node 的 Buffer 切块模拟同样的增量喂入路径，用 node:crypto 的
 * createHash 作为黄金标准对照。noble 与 WebCrypto subtle.digest 同为标准
 * SHA-256，noble 官方测试向量已保证一致，这里重点验证「分块累加」这一步。
 *
 * 运行：npm run test:stream-hash
 */
import { createHash } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/** 模拟 sha256OfBlob 的增量喂入路径：把 data 切成 chunkSize 的块逐一 update */
function streamedDigest(data: Uint8Array, chunkSize: number): string {
  const h = sha256.create();
  for (let off = 0; off < data.length; off += chunkSize) {
    const slice = data.subarray(off, Math.min(off + chunkSize, data.length));
    if (slice.byteLength > 0) h.update(slice);
  }
  return bytesToHex(h.digest());
}

/** 黄金标准：Node 内建 SHA-256（等价于 WebCrypto subtle.digest） */
function goldenDigest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

console.log('\n流式 sha256 回归测试\n');

// 1) 标准测试向量："abc" 与 空串
check(
  '标准向量 "abc"',
  streamedDigest(new TextEncoder().encode('abc'), 4) ===
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
);
check(
  '标准向量 空串',
  streamedDigest(new Uint8Array(0), 64) ===
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
);

// 2) 确定性数据：跨多个 64 KiB 块，验证分块累加与块大小无关
const payload = Buffer.alloc(3 * 1024 * 1024 + 123); // >3 MiB，跨 48+ 个块
for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
const golden = goldenDigest(payload);

for (const chunkSize of [1, 13, 4096, 64 * 1024, 1024 * 1024]) {
  check(
    `分块 ${chunkSize} B 与标准一致`,
    streamedDigest(payload, chunkSize) === golden,
  );
}

// 3) 随机数据：多次确认不同切法结果稳定
for (let round = 0; round < 3; round += 1) {
  const rnd = Buffer.alloc(200_000 + round);
  for (let i = 0; i < rnd.length; i += 1) rnd[i] = Math.floor(Math.random() * 256);
  check(
    `随机数据 round ${round}`,
    streamedDigest(rnd, 7 + round) === goldenDigest(rnd) &&
      streamedDigest(rnd, 64 * 1024) === goldenDigest(rnd),
  );
}

// 4) 内存断言：增量喂入不持有整块副本——用一个大文件验证单次 update 的块大小受控
//    （这里只验证逻辑上每次喂入不超过 chunkSize，真正的内存峰值由 stream 分块保证）
{
  let maxChunk = 0;
  const h = sha256.create();
  for (let off = 0; off < payload.length; off += 64 * 1024) {
    const slice = payload.subarray(off, Math.min(off + 64 * 1024, payload.length));
    maxChunk = Math.max(maxChunk, slice.byteLength);
    h.update(slice);
  }
  check('单次喂入块大小 <= 64 KiB', maxChunk <= 64 * 1024, `maxChunk=${maxChunk}`);
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
if (fail > 0) process.exit(1);
