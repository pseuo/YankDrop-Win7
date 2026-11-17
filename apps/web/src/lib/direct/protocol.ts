/**
 * 直传通道协议（WebRTC DataChannel 上的二进制帧）。
 *
 * 为什么用单条 reliable+ordered DataChannel：
 * - 分片必须按序重组，无序通道反而要在应用层做重排缓冲，得不偿失
 * - 可靠性由 SCTP 保证，应用层只负责「别把发送端打爆」（背压）
 *
 * 帧格式（小端）：
 *   0..1   magic  'Y' 'D'
 *   2      version
 *   3      type
 *   4..5   fileIndex   uint16
 *   6..9   chunkIndex  uint32（控制帧里复用为其他含义）
 *   10..13 payloadLen  uint32
 *   14..   payload
 *
 * 14 字节头 + 64KiB 载荷，单帧开销可忽略。
 */

import { sha256 } from '@noble/hashes/sha2.js';

export const MAGIC_0 = 0x59; // 'Y'
export const MAGIC_1 = 0x44; // 'D'
export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 14;

export enum FrameType {
  /** 发送方 → 接收方：整单清单（JSON {files,totalBytes}） */
  Manifest = 1,
  /** 发送方 → 接收方：单个文件开始（JSON {name,size,mime}） */
  FileBegin = 2,
  /** 发送方 → 接收方：文件字节分片 */
  Chunk = 3,
  /** 发送方 → 接收方：单个文件结束（chunkIndex = 已发分片数） */
  FileEnd = 4,
  /** 发送方 → 接收方：整单结束 */
  TransferEnd = 5,
  /** 接收方 → 发送方：确认（chunkIndex = 已连续收到的最高分片号） */
  Ack = 6,
  /** 双向：中止（JSON {reason}） */
  Abort = 7,
  /**
   * 接收方 → 发送方：本地算出的逐文件 sha256（JSON {digests, durationMs}）。
   * 发送端拿它跟自己算的比对，一致才算真的送达。
   */
  Digest = 8,
  /**
   * 发送方 → 接收方：校验结论（JSON {ok, mismatches}）。
   * 接收方据此决定是提示「已完整校验」还是「内容不一致，请重传」。
   */
  VerifyResult = 9,
}

export interface Frame {
  type: FrameType;
  fileIndex: number;
  chunkIndex: number;
  payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(frame: Frame): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER_SIZE + frame.payload.byteLength);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes[0] = MAGIC_0;
  bytes[1] = MAGIC_1;
  bytes[2] = PROTOCOL_VERSION;
  bytes[3] = frame.type;
  view.setUint16(4, frame.fileIndex, true);
  view.setUint32(6, frame.chunkIndex, true);
  view.setUint32(10, frame.payload.byteLength, true);
  bytes.set(frame.payload, HEADER_SIZE);

  return buf;
}

export function decodeFrame(data: ArrayBuffer): Frame | null {
  if (data.byteLength < HEADER_SIZE) return null;
  const view = new DataView(data);
  const bytes = new Uint8Array(data);

  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) return null;
  if (bytes[2] !== PROTOCOL_VERSION) return null;

  const type = bytes[3] as FrameType;
  const fileIndex = view.getUint16(4, true);
  const chunkIndex = view.getUint32(6, true);
  const payloadLen = view.getUint32(10, true);

  if (data.byteLength < HEADER_SIZE + payloadLen) return null;

  return {
    type,
    fileIndex,
    chunkIndex,
    payload: bytes.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen),
  };
}

/** 控制帧用小 JSON，省去自造序列化格式 */
export function encodeControl(
  type: FrameType,
  fileIndex: number,
  chunkIndex: number,
  body: unknown,
): ArrayBuffer {
  return encodeFrame({
    type,
    fileIndex,
    chunkIndex,
    payload: encoder.encode(JSON.stringify(body ?? {})),
  });
}

export function decodeJson<T>(payload: Uint8Array): T | null {
  try {
    return JSON.parse(decoder.decode(payload)) as T;
  } catch {
    return null;
  }
}

export interface ManifestBody {
  files: Array<{ name: string; size: number; mime: string }>;
  totalBytes: number;
}

export interface AbortBody {
  reason: string;
}

/** 接收端在校验通过后回的确认，发送端收到才允许关闭连接 */
export interface AckBody {
  done: boolean;
  bytes?: number;
}

/**
 * 逐文件摘要。key 是文件在清单里的序号，value 是 sha256 十六进制。
 * 用序号而不是文件名：重名文件（同名不同目录）不会互相覆盖。
 */
export interface DigestBody {
  digests: Record<number, string>;
  /** 接收方算摘要耗时，用于判断是不是慢到该提示用户 */
  durationMs: number;
}

export interface VerifyResultBody {
  ok: boolean;
  /** 不一致的文件序号与双方摘要，便于定位是「传坏了」还是「发错了」 */
  mismatches: Array<{
    index: number;
    name: string;
    senderDigest: string;
    receiverDigest: string;
  }>;
}

export const CHUNK_SIZE = 64 * 1024;
/** 通道内待发字节超过它就暂停灌数据（背压上限） */
export const HIGH_WATER_MARK = 8 * 1024 * 1024;
/** 回落到这个水位再继续 */
export const LOW_WATER_MARK = 2 * 1024 * 1024;

/**
 * 计算一段字节的 sha256，返回十六进制串（WebCrypto 原生实现）。
 * 仅用于小片段；大文件请用 sha256OfBlob，它走增量计算，内存恒定。
 */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * 流式计算 Blob 的 sha256：按流分块喂给增量哈希实例，内存峰值是常量级，
 * 与文件大小无关。
 *
 * 历史背景：旧实现用 `blob.arrayBuffer()` 整块读入再喂给 WebCrypto 的
 * `subtle.digest`（它不暴露 update/final），5 GB 文件直传完成后两端会各
 * 整块入内存、峰值≈文件大小，标签页必崩。当时还留了一个 512 MiB 阈值常量
 * 想做「超限跳过」，但它从未被任何调用点使用，等于没有保护。
 *
 * 现在改用 @noble/hashes 的 sha256.create()，支持 update() 增量喂入，
 * 输出与 subtle.digest 逐字节一致（有回归测试对齐标准向量）。因此不再需要
 * 按大小跳过——所有文件都能安全校验，也符合「校验不静默跳过」的规格要求。
 */
export async function sha256OfBlob(blob: Blob): Promise<string> {
  const hash = sha256.create();
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return bytesToHex(hash.digest());
}
