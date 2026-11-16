/**
 * 流式 ZIP 打包。
 *
 * 需求背景：中转模式下多文件只能让浏览器依次弹下载，体验很差。打包成一个 zip
 * 是最直接的解法，但有两个硬约束：
 *
 * 1. **不能把文件读进内存再打包**。单文件上限 5 GB，几个文件就能把进程撑爆。
 *    所以这里用「store 模式」（不压缩）流式写出：读一段写一段，内存占用是常数。
 * 2. **不能先算出总长度**。HTTP 响应一旦开始就定不下 Content-Length 了，
 *    因此只能走 chunked 编码，本地文件头里的 CRC 与大小得先填 0，
 *    真正的值放进数据描述符（data descriptor，紧跟数据之后）。
 *
 * 为什么不用 zlib 压缩：局域网/内网带宽本来就不是瓶颈，而压缩会让
 * CPU 成为瓶颈（单核 zlib 约 50 MB/s，远慢于磁盘与网络）。
 * 对已经压缩过的格式（jpg/mp4/zip）压缩率几乎为零，纯属浪费。
 * 真要压缩，用户自己下完再压更划算。
 *
 * ZIP64：单文件或整包超过 4 GiB 时，经典字段会溢出。这里对超限的项
 * 自动补 ZIP64 扩展字段与对应的数据描述符，避免产出「能下载但打不开」的坏包。
 */
import type { Readable } from 'node:stream';

/* ─────────────── 常量 ─────────────── */

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;

/** 版本需求：45 = 4.5（支持 ZIP64），20 = 2.0 */
const VERSION_ZIP64 = 45;
const VERSION_DEFAULT = 20;

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

/** DOS 时间戳的固定值：1980-01-01 00:00（不写真实时间，避免同内容不同字节） */
const DOS_TIME = 0;
const DOS_DATE = 0x0021; // 1980-01-01

export interface ZipEntrySource {
  /** 压缩包内路径。斜杠分隔；重名由调用方去重 */
  path: string;
  /** 字节流。必须与 size 一致，不一致会抛错（宁可失败也不产出坏包） */
  stream: () => Readable;
  size: number;
}

interface CentralRecord {
  pathBytes: Buffer;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  /** 本地头相对 zip 起点的偏移 */
  localOffset: number;
  flags: number;
}

/* ─────────────── CRC32 ─────────────── */

/** 标准 CRC-32（IEEE 802.3）查表 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ─────────────── 字节写入辅助 ─────────────── */

function u16(v: number): Buffer {
  const b = Buffer.allocUnsafe(2);
  b.writeUInt16LE(v & 0xffff, 0);
  return b;
}
function u32(v: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}
function u64(v: number): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(BigInt(v), 0);
  return b;
}

/* ─────────────── 写 zip ─────────────── */

export interface ZipWriteOptions {
  entries: ZipEntrySource[];
  /** 每次写出的数据块；返回 false 表示背压，调用方应等待 drain */
  write: (chunk: Buffer) => boolean | void;
  /** 等下游可以继续写 */
  drain?: () => Promise<void>;
  /** 进度回调，参数是已写出字节数（用于前端进度条） */
  onProgress?: (bytesWritten: number) => void;
}

export interface ZipWriteResult {
  totalBytes: number;
  entryCount: number;
}

/**
 * 依次写入所有条目，最后写中央目录与 EOCD。
 * 全程流式：任何时刻内存里只有一个数据块。
 */
export async function writeZip(opts: ZipWriteOptions): Promise<ZipWriteResult> {
  const central: CentralRecord[] = [];
  let offset = 0;
  let lastReport = 0;

  const emit = async (chunk: Buffer) => {
    const ok = opts.write(chunk);
    offset += chunk.length;
    if (offset - lastReport >= 1 << 20) {
      lastReport = offset;
      opts.onProgress?.(offset);
    }
    // 下游返回 false 表示缓冲区已满，必须等 drain 再继续
    if (ok === false && opts.drain) await opts.drain();
  };

  for (const entry of opts.entries) {
    const pathBytes = Buffer.from(entry.path, 'utf8');
    const needZip64 = entry.size >= U32_MAX;

    // 是否需要 UTF-8 标志：纯 ASCII 路径不必置位，兼容更老的解压器
    const flags =
      FLAG_DATA_DESCRIPTOR | (/^[\x20-\x7e]*$/.test(entry.path) ? 0 : FLAG_UTF8);

    const localOffset = offset;
    const version = needZip64 ? VERSION_ZIP64 : VERSION_DEFAULT;

    /* 本地文件头 */
    const headerParts = [
      u32(SIG_LOCAL),
      u16(version),
      u16(flags),
      u16(METHOD_STORE),
      u16(DOS_TIME),
      u16(DOS_DATE),
      // CRC 与大小写 0：真实值在数据描述符里（因为流式写出前根本不知道）
      u32(0),
      u32(0),
      u32(0),
      u16(pathBytes.length),
    ];

    let extra = Buffer.alloc(0);
    if (needZip64) {
      // ZIP64 扩展：原始大小与压缩大小各 8 字节
      const zip64Extra = Buffer.concat([
        u16(0x0001),
        u16(16),
        u64(0), // 未压缩大小占位（数据描述符里给真值）
        u64(0), // 压缩大小占位
      ]);
      headerParts.push(u16(zip64Extra.length));
      extra = zip64Extra;
      // 本地头里的 32 位大小也置为 U32_MAX，表示「看 ZIP64 扩展」
      headerParts[7] = u32(U32_MAX);
      headerParts[8] = u32(U32_MAX);
    } else {
      headerParts.push(u16(0));
    }

    await emit(Buffer.concat([...headerParts, pathBytes, extra]));

    /* 数据本体：边读边写，边算 CRC */
    let crc = 0;
    let written = 0;
    const stream = entry.stream();
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      crc = crc32(buf, crc);
      written += buf.length;
      await emit(buf);
    }

    // 声明大小与实际不符 → 直接失败。产出能下载但打不开的包是最糟的结果
    if (written !== entry.size) {
      throw new Error(
        `「${entry.path}」字节数不符：声明 ${entry.size}，实际读出 ${written}`,
      );
    }

    /* 数据描述符：真值的落点 */
    const descParts = [u32(SIG_DESCRIPTOR), u32(crc)];
    if (needZip64) {
      descParts.push(u64(written), u64(written));
    } else {
      descParts.push(u32(written), u32(written));
    }
    await emit(Buffer.concat(descParts));

    central.push({
      pathBytes,
      crc32: crc,
      compressedSize: written,
      uncompressedSize: written,
      localOffset,
      flags,
    });
  }

  /* 中央目录 */
  const centralStart = offset;
  for (const rec of central) {
    const sizeOverflow = rec.uncompressedSize >= U32_MAX || rec.compressedSize >= U32_MAX;
    const offsetOverflow = rec.localOffset >= U32_MAX;
    const needZip64 = sizeOverflow || offsetOverflow;

    /**
     * ZIP64 扩展字段的顺序与内容由「哪些字段溢出」决定，
     * 且**只放溢出的那些**，按固定顺序：未压缩大小 → 压缩大小 → 本地头偏移。
     * 多塞字段会让解析器按顺序读错位，产出的包能下载但打不开。
     */
    const zip64Values: Buffer[] = [];
    if (rec.uncompressedSize >= U32_MAX) zip64Values.push(u64(rec.uncompressedSize));
    if (rec.compressedSize >= U32_MAX) zip64Values.push(u64(rec.compressedSize));
    if (offsetOverflow) zip64Values.push(u64(rec.localOffset));

    let extra = Buffer.alloc(0);
    if (needZip64) {
      const body = Buffer.concat(zip64Values);
      extra = Buffer.concat([u16(0x0001), u16(body.length), body]);
    }

    const parts = [
      u32(SIG_CENTRAL),
      u16(VERSION_ZIP64), // 生成方版本
      u16(needZip64 ? VERSION_ZIP64 : VERSION_DEFAULT), // 解压所需版本
      u16(rec.flags),
      u16(METHOD_STORE),
      u16(DOS_TIME),
      u16(DOS_DATE),
      u32(rec.crc32),
      // 溢出的字段在主记录里填 0xFFFFFFFF，真值在扩展字段中
      u32(rec.compressedSize >= U32_MAX ? U32_MAX : rec.compressedSize),
      u32(rec.uncompressedSize >= U32_MAX ? U32_MAX : rec.uncompressedSize),
      u16(rec.pathBytes.length),
      u16(extra.length),
      u16(0), // 注释长度
      u16(0), // 起始磁盘号
      u16(0), // 内部属性
      u32(0), // 外部属性
      u32(offsetOverflow ? U32_MAX : rec.localOffset),
      rec.pathBytes,
      extra,
    ];
    await emit(Buffer.concat(parts));
  }

  const centralSize = offset - centralStart;
  const entryCount = central.length;
  const needZip64Eocd =
    entryCount >= U16_MAX || centralSize >= U32_MAX || centralStart >= U32_MAX;

  if (needZip64Eocd) {
    const eocd64Offset = offset;
    await emit(
      Buffer.concat([
        u32(SIG_EOCD64),
        u64(44), // 本记录剩余长度
        u16(VERSION_ZIP64),
        u16(VERSION_ZIP64),
        u32(0), // 当前磁盘号
        u32(0), // 中央目录起始磁盘号
        u64(entryCount),
        u64(entryCount),
        u64(centralSize),
        u64(centralStart),
      ]),
    );
    await emit(
      Buffer.concat([
        u32(SIG_EOCD64_LOCATOR),
        u32(0), // 磁盘号
        u64(eocd64Offset),
        u32(1), // 总磁盘数
      ]),
    );
    await emit(
      Buffer.concat([
        u32(SIG_EOCD),
        u16(0),
        u16(0),
        u16(Math.min(entryCount, U16_MAX)),
        u16(Math.min(entryCount, U16_MAX)),
        u32(Math.min(centralSize, U32_MAX)),
        u32(Math.min(centralStart, U32_MAX)),
        u16(0),
      ]),
    );
  } else {
    await emit(
      Buffer.concat([
        u32(SIG_EOCD),
        u16(0), // 当前磁盘号
        u16(0), // 中央目录起始磁盘号
        u16(entryCount),
        u16(entryCount),
        u32(centralSize),
        u32(centralStart),
        u16(0), // 注释长度
      ]),
    );
  }

  opts.onProgress?.(offset);
  return { totalBytes: offset, entryCount };
}

/**
 * 重名处理：a.txt / a.txt → a.txt / a (1).txt
 * 保留扩展名，符合用户对「重名文件自动改名」的直觉。
 */
export function dedupeNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    /**
     * 重名时把序号插在**扩展名前**，但要保住目录前缀。
     * `src/lib/a.ts` 与 `test/a.ts` 重名时，正确的改名是 `test/a (1).ts`，
     * 而不是 `src/lib/a.ts (1)` —— 后者会让解压出来的目录结构整个错位。
     */
    const slash = name.lastIndexOf('/');
    const dir = slash >= 0 ? name.slice(0, slash + 1) : '';
    const leaf = slash >= 0 ? name.slice(slash + 1) : name;
    const dot = leaf.lastIndexOf('.');
    const base = dot > 0 ? leaf.slice(0, dot) : leaf;
    const ext = dot > 0 ? leaf.slice(dot) : '';
    for (let i = 1; i < 10_000; i += 1) {
      const candidate = `${dir}${base} (${i})${ext}`;
      if (!used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
    const fallback = `${dir}${base} (${Date.now()})${ext}`;
    used.add(fallback);
    return fallback;
  });
}
