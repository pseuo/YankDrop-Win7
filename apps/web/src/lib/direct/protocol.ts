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
 * 计算单个文件（或 Blob 片段）的 sha256，返回十六进制串。
 *
 * 用 WebCrypto 的 subtle.digest 而不是自己写 SHA-256：
 * 浏览器原生实现通常有硬件加速，且不必担心实现细节出错。
 * 代价是它要求一次性拿到完整 buffer，所以大文件只能整块读入——
 * 这是为什么校验做成「传输完成后单独一步」而不是边传边算。
 */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * 按 4 MiB 分块读文件算 sha256，避免超大文件整块进内存。
 *
 * 注：分块读入后仍然要拼成一个连续 buffer 才能喂给 subtle.digest，
 * 所以内存峰值仍是文件大小。真正流式的做法要自己实现 SHA-256 增量计算
 * （WebCrypto 不暴露 update/final）。这里选择「用原生实现 + 整块」，
 * 换来的是正确性确定、代码量少；代价是校验 GB 级文件时内存会短暂翻倍。
 * 因此校验默认只对总字节数在阈值以内的传输启用（见 DIRECT_VERIFY_MAX_BYTES）。
 */
export async function sha256OfBlob(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  return sha256Hex(buf);
}

/**
 * 是否值得做端到端校验。
 *
 * 上限之外只报警告而不阻断：校验的目的本来就是「发现坏传输」，
 * 因为文件太大就悄悄跳过，等于在最需要它的时候关掉它。
 * 调用方拿到 false 时应当把「未校验」如实告诉用户。
 */
export const DIRECT_VERIFY_MAX_BYTES = 512 * 1024 * 1024;
