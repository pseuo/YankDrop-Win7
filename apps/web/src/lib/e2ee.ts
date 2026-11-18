/**
 * 端到端加密（E2E）：中转路径的字节在**离开浏览器之前**就加密。
 *
 * 为什么只管中转路径：局域网直传的字节走 WebRTC DataChannel，
 * 从来不落在服务器上——它天生就是端到端的。真正「服务器看得到字节」的
 * 只有中转（relay）这一条，而它恰好是最需要保密的那条：
 * 运维能打开存储桶、能看到文件名、能看到文件内容。
 *
 * 密钥从哪来：**提取码**。
 * 提取码本来就是「只有收件人知道的那串字」，把它升级成密钥材料，
 * 用户不用记第二个秘密；而「提取码 = 门禁 + 密钥」这个双重身份
 * 也让它的语义更完整——有提取码的链接，服务器连内容都看不到。
 *
 * 为什么按分片加密而不是整文件加密：
 * 整文件加密必须先把整个文件读进内存（一个 2 GB 的文件就是 2 GB 内存），
 * 而中转上传本来就是分片流式的——按分片加密才能保持「边读边传边加密」，
 * 内存占用只跟单片大小有关（8 MB）。
 *
 *  nonce 的构成：8 字节随机前缀 + 4 字节分片序号 = 12 字节。
 * 同一文件内前缀固定、序号递增，所以 nonce 不会重复——
 * AES-GCM 下 nonce 重复是致命的（密钥流重用）。
 */

import { RELAY_CHUNK_SIZE, type FileEncMeta } from '@yankdrop/shared';

/** 密文分片的固定开销：12 字节 nonce + 16 字节 GCM 认证标签。 */
export const ENC_OVERHEAD = 28;

/**
 * 明文分片大小。
 *
 * 必须比服务端的中转分片上限小 28 字节：服务端拒收超过
 * RELAY_CHUNK_SIZE 的分片（relay.routes.ts），而密文分片比明文大 28 字节。
 */
export const ENC_CHUNK_SIZE = RELAY_CHUNK_SIZE - ENC_OVERHEAD;

/**
 * PBKDF2 迭代次数。
 *
 * OWASP 对 PBKDF2-HMAC-SHA256 的建议是 600,000 次；这里取 210,000——
 * 一台现代笔记本上约 100 毫秒，对「用户点一下发送」的延迟可以接受，
 * 而对离线爆破 4 位提取码来说仍然很贵。
 * 提取码本身强度低（这是产品的既有取舍），这里的迭代次数是**叠加**成本，
 * 不是唯一防线。
 */
const PBKDF2_ITERATIONS = 210_000;

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 随机字节；优先用 WebCrypto（浏览器里都有）。 */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

/**
 * 为一个文件生成加密元数据（盐 + nonce 前缀）。
 *
 * 在**建单之前**生成：清单是建单时写进数据库的，盐必须那时就定下来，
 * 否则降级中转（记录换 mode、清单保留）会对不上。
 */
export function makeEncMeta(plainSize: number): FileEncMeta {
  return {
    alg: 'aes-gcm',
    salt: toBase64(randomBytes(16)),
    noncePrefix: toBase64(randomBytes(8)),
    chunkSize: ENC_CHUNK_SIZE,
    plainSize,
  };
}

/**
 * 从提取码派生某个文件的 AES-GCM 密钥。
 *
 * 密钥不可导出（extractable = false）：它只在内存里待着，
 * 用完随页面一起消失——没有「密钥落在某处」这种事。
 */
export async function deriveFileKey(
  passphrase: string,
  enc: FileEncMeta,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: fromBase64(enc.salt) as unknown as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** 12 字节 nonce = 8 字节前缀 + 4 字节分片序号（大端）。 */
function buildNonce(enc: FileEncMeta, index: number): Uint8Array {
  const prefix = fromBase64(enc.noncePrefix);
  const nonce = new Uint8Array(12);
  nonce.set(prefix, 0);
  new DataView(nonce.buffer).setUint32(8, index, false);
  return nonce;
}

/**
 * 加密一个明文分片。
 *
 * 返回值就是**可以直接上传的字节**：nonce ‖ 密文 ‖ 认证标签。
 * 服务端不解析它，只当不透明字节存起来——这正是端到端该有的样子。
 */
export async function encryptChunk(
  key: CryptoKey,
  enc: FileEncMeta,
  index: number,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const nonce = buildNonce(enc, index);
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce as unknown as BufferSource },
    key,
    plain as unknown as BufferSource,
  ));
  const out = new Uint8Array(nonce.length + sealed.length);
  out.set(nonce, 0);
  out.set(sealed, nonce.length);
  return out;
}

/**
 * 解密一个密文分片。
 *
 * 认证标签对不上就抛错——提取码错了、或内容被改过，都会走到这里。
 * 绝不能「解密失败就当明文用」：那等于把一段乱码当成用户的文件保存下去。
 */
export async function decryptChunk(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  if (data.length < 12 + 16) throw new Error('密文分片长度不对');
  const nonce = data.slice(0, 12);
  const body = data.slice(12);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce as unknown as BufferSource },
    key,
    body as unknown as BufferSource,
  ));
}

/**
 * 密文分片的总长度：nonce + 密文 + 标签。
 *
 * 接收端下载到的是「所有密文分片拼起来的一条流」，
 * 要按这个长度切回去才知道哪一段属于哪个分片。
 */
export function cipherChunkLength(plainSize: number): number {
  return 12 + plainSize + 16;
}

/**
 * 某个明文分片的大小（最后一个分片通常是短的）。
 */
export function plainChunkSize(plainSize: number, chunkSize: number, index: number): number {
  const start = index * chunkSize;
  if (start >= plainSize) return 0;
  return Math.min(chunkSize, plainSize - start);
}

/**
 * 密文总长度。
 *
 * 前 n-1 个密文分片**正好**是 RELAY_CHUNK_SIZE 字节（因为明文分片小 28 字节），
 * 最后一个是「剩余明文 + 28」。所以密文总长正好让服务端按
 * RELAY_CHUNK_SIZE 切出 n 片——分片边界与服务端完全对齐，
 * 服务端的字节账目（totalChunks / expectedPartSize）才是准的。
 */
export function cipherSizeOf(plainSize: number): number {
  if (plainSize <= 0) return 0;
  const n = Math.ceil(plainSize / ENC_CHUNK_SIZE);
  const lastPlain = plainSize - (n - 1) * ENC_CHUNK_SIZE;
  return (n - 1) * RELAY_CHUNK_SIZE + lastPlain + ENC_OVERHEAD;
}

/** 解密口令错误时的统一文案（不区分「码错了」与「内容坏了」）。 */
export const DECRYPT_FAILED_MESSAGE = '提取码不对，或文件已损坏';
