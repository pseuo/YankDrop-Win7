/**
 * 动态照片（Live Photo / Motion Photo）解析 —— 纯逻辑，不碰 React / DOM。
 *
 * 类型判定与 MIME 表在 `@yankdrop/shared`（API 要用同一张表做准入），
 * 这里只放**前端独有**的两件事：
 * 1. 静态帧与动态部分的配对（iPhone 的 MOV、vivo 的 MP4）
 * 2. 内嵌型动态照片的定位（Pixel / 三星 / 小米 / OPPO / 华为 / 荣耀）
 *
 * 第 2 件事没有统一标准，各家写法差异很大，所以做了**四层降级**（按代价从低到高）：
 * ① 容器目录里的 MotionPhoto 条目长度（Pixel、三星、小米 HyperOS 3、OPPO）
 * ② 旧版 MicroVideoOffset（小米 MIUI 及更早的 Google Camera）、OPPO 私有 VideoLength
 * ③ 华为/荣耀的 60 字节 ASCII 尾标（含 LIVE_）：先剥掉尾标，再定位视频起点
 * ④ 结构扫描：从 JPEG 的 EOI 之后找 ftyp box，再用 moov box 交叉验证
 *
 * 为什么不直接「全靠扫 ftyp」了事：普通 JPEG 尾部偶然出现 ftyp 字节并非不可能，
 * 而一个误判的后果是「一张普通照片被标成动态、长按播放出来是黑屏」。
 * 所以第 ④ 层只在**有元数据证据**（第 ①②③ 层任意一层给了线索）时才用，
 * 它负责的是「元数据给了证据但长度不可信」这一种情况，不是兜住一切。
 */
import {
  MEDIA_MIME_BY_EXT,
  inferMediaMime,
  isHeifMedia,
  isJpegMedia,
  isPreviewableMedia,
  mediaExtOf,
  mediaKindOf,
  type MediaKind,
} from '@yankdrop/shared';

// 单一导入点：组件只从 '@/lib/media' 拿，不必记得哪个函数在 shared、哪个在本文件
export {
  MEDIA_MIME_BY_EXT,
  inferMediaMime,
  isHeifMedia,
  isJpegMedia,
  isPreviewableMedia,
  mediaExtOf,
  mediaKindOf,
};
export type { MediaKind };

/**
 * 中转预览的 URL。灯箱与列表缩略图共用，避免两处各写一遍而漂移——
 * 尤其是 pass 的编码：漏了 encodeURIComponent 会让带特殊字符的通行证 404。
 */
export function relayPreviewUrl(code: string, index: number, pass?: string): string {
  const base = `/api/relay/${encodeURIComponent(code)}/files/${index}/preview`;
  return pass ? `${base}?pass=${encodeURIComponent(pass)}` : base;
}

/**
 * 可以充当「动态部分」的扩展名。
 *
 * mov = iPhone 实况照片；mp4/m4v = vivo / 部分华为机型把视频存成同名独立文件。
 * 只认这三个：再多就会开始误配（同名的 .webm 更可能是另一个作品，不是同一张照片的伴侣）。
 */
const MOTION_VIDEO_EXT = new Set(['mov', 'mp4', 'm4v']);

/** 去掉目录与扩展名后的主名（小写），用于「同名配对」 */
export function baseNameOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

/**
 * 静态帧与动态部分的配对：找同名视频。
 *
 * 覆盖两类真实存在的情况：
 * - **iPhone 实况照片**：`IMG_1234.HEIC` + `IMG_1234.MOV`（苹果自己的命名约定，导出必定同名）
 * - **vivo / 部分华为**：`IMG_1234.jpg` + `IMG_1234.mp4`，删掉 mp4 照片就不动了
 *
 * 为什么按同名找、不解析配对 ID：
 * vivo 也在两份文件里写了同一个 28 位 hex 配对 ID，但要读它得解 JPEG 尾部的私有 JSON
 * 与 MP4 尾部的 vivoMediaExtInfo box——为了一个「点开才用」的功能扛两个容器解析器，
 * 不划算。代价写在明处：对方改了视频文件名，这一对就不认了（退化成各自预览，不会出错）。
 */
export function findLivePhotoMotion(
  files: ReadonlyArray<{ name: string }>,
  index: number,
): number | null {
  const still = files[index];
  if (!still) return null;
  // 静态帧必须是照片：拿一个 .mp4 反向找同名视频没有意义
  if (mediaKindOf(still.name) !== 'image') return null;

  const base = baseNameOf(still.name);
  if (base === '') return null;

  for (let i = 0; i < files.length; i += 1) {
    if (i === index) continue;
    const other = files[i];
    if (!other) continue;
    if (!MOTION_VIDEO_EXT.has(mediaExtOf(other.name))) continue;
    if (baseNameOf(other.name) === base) return i;
  }
  return null;
}

/** 解析出来的动态部分：视频在文件里的绝对区间（end 为开区间） */
export interface MotionRange {
  start: number;
  length: number;
  mime: string;
}

/**
 * 头部探测的结论。
 *
 * - `range`：元数据直接给了长度，取尾部那一段即可（最常见，只需一次 Range 请求）
 * - `scan`：元数据只说明了「这是动态照片」，但没给可信长度（或给了也算不准），
 *   需要调用方再取一段尾部字节做结构定位
 */
export type MotionHint =
  | ({ kind: 'range' } & MotionRange)
  | { kind: 'scan'; evidence: string };

/** 华为 / 荣耀尾标：60 字节 ASCII，空格补齐，含版本串与 LIVE_ 长度 */
const HUAWEI_TRAILER_RE = /v\d+_f\d+/;
const LIVE_MARK = 'LIVE_';

/** 把 XMP 里的 `<Container:Item …>` 逐个拆成属性表（同一元素内的属性才可信） */
function parseContainerItems(text: string): Array<Record<string, string>> {
  const items: Array<Record<string, string>> = [];
  /**
   * 只认带 Item 字样的元素：`<Container:Item …>` / `<Item …>` / `<rdf:li Container:Item …>` 都落到这里。
   *
   * 为什么必须逐元素解析：OPPO 的 O Live Photo 在一个 Directory 里塞了三个条目
   * （Primary / GainMap / MotionPhoto），长度分别是 0、47 万、333 万。
   * 早先按「Semantic 附近 ±800 字符」抓第一个 Length，会抓到 GainMap 那一段的长度——
   * 偏移量差出几 MB，播放器拿到的是一段从图片中间开始的垃圾。
   */
  const tagRe = /<(?:[A-Za-z_][\w.-]*:)?Item\b([^>]*)>/g;
  for (const m of text.matchAll(tagRe)) {
    const attrs: Record<string, string> = {};
    for (const a of (m[1] ?? '').matchAll(
      /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*"([^"]*)"/g,
    )) {
      const key = a[1]?.toLowerCase();
      const value = a[2];
      if (key && value !== undefined) attrs[key] = value;
    }
    if (Object.keys(attrs).length > 0) items.push(attrs);
  }
  return items;
}

/** 在一条 item 的属性里取长度：Item:Length / GContainer:ItemLength / ItemLength 都认 */
function lengthOfItem(attrs: Record<string, string>): number | null {
  for (const [key, value] of Object.entries(attrs)) {
    if (key.endsWith(':length') || key.endsWith('itemlength')) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * 从 JPEG 头部字节里读元数据，判断有没有动态部分、以及能不能直接算出区间。
 *
 * @param head 文件开头的一段字节（建议 ≥ 128 KiB：XMP 一般紧跟 SOI/APP0 之后）
 * @param fileSize 文件总字节数
 */
export function parseMotionHead(head: Uint8Array, fileSize: number): MotionHint | null {
  if (fileSize <= 0 || head.length === 0) return null;

  // latin1 是「字节 1:1 映射到码位」，查 ASCII 标签不会因多字节编码而错位
  const text = new TextDecoder('latin1').decode(head);
  // 连 JPEG 的 SOI 都不是，剩下的正则全是白跑
  if (!text.startsWith('\xFF\xD8')) return null;

  /** 统一的收尾判定：长度必须说得通，否则不认 */
  const asRange = (length: number | null, mime = 'video/mp4'): MotionHint | null => {
    // 比整张图还大、或小到不可能是一段视频，都不认
    if (length === null || !Number.isFinite(length) || length < 1024 || length >= fileSize) {
      return null;
    }
    return { kind: 'range', start: fileSize - length, length, mime };
  };

  const items = parseContainerItems(text);

  // ① 容器目录里声明为 MotionPhoto 的那一条（Pixel / 三星 / 小米新系统 / OPPO）
  const motionItem = items.find((attrs) =>
    Object.entries(attrs).some(
      ([k, v]) => k.endsWith('semantic') && v.toLowerCase() === 'motionphoto',
    ),
  );
  if (motionItem) {
    const mime =
      Object.entries(motionItem).find(([k]) => k.endsWith('mime'))?.[1] ?? 'video/mp4';
    const range = asRange(lengthOfItem(motionItem), mime);
    if (range) return range;
    // 有 MotionPhoto 条目却没长度：说明它没按「尾部追加」写，交给结构扫描判
    return { kind: 'scan', evidence: 'container-item-without-length' };
  }

  // ①的变体：省略 Semantic、但 Mime 明确是视频
  const videoItem = items.find((attrs) =>
    Object.entries(attrs).some(([k, v]) => k.endsWith('mime') && v.startsWith('video/')),
  );
  if (videoItem) {
    const range = asRange(lengthOfItem(videoItem), 'video/mp4');
    if (range) return range;
  }

  // ② 旧版 MicroVideoOffset（小米 MIUI、老 Pixel）：从文件末尾倒数
  const legacy = /MicroVideoOffset="(\d{1,12})"/.exec(text);
  if (legacy?.[1]) {
    const range = asRange(Number(legacy[1]));
    if (range) return range;
  }

  // ②的变体：OPPO 私有字段 VideoLength（O Live Photo）
  const oplus = /(?:[\w.-]+:)?VideoLength="(\d{1,12})"/.exec(text);
  if (oplus?.[1]) {
    const range = asRange(Number(oplus[1]));
    if (range) return range;
  }

  // ③ 只有「这是动态照片」的标记、没有任何长度字段 → 需要尾部结构定位
  const marked =
    /MicroVideo="1"/.test(text) ||
    /MotionPhoto="1"/.test(text) ||
    /<MotionPhoto>\s*1\s*<\/MotionPhoto>/.test(text) ||
    /MotionPhotoOwner=/i.test(text) ||
    /OLivePhoto/i.test(text);
  if (marked) return { kind: 'scan', evidence: 'marked-without-length' };

  return null;
}

/**
 * 华为 / 荣耀尾标的位置：从文件末尾往前吃掉那 60 字节 ASCII。
 *
 * 为什么这层非做不可：华为/HarmonyOS 与荣耀 MagicOS 的动态照片**不写 XMP**，
 * 只在视频后面追加一段 ASCII 标记（版本串 `v6_f0`、`0:帧数`、`LIVE_视频长度`，空格补齐）。
 * 于是「视频一直贴到文件末尾」这个全行业默认前提在这两家不成立——
 * 直接按文件末尾算，切出来的 MP4 尾巴上会多 60 字节文本，播放器可能直接判容器损坏。
 *
 * @param tail 文件末尾的一段字节（≥ 512 字节即可）
 * @returns 尾标在 tail 里的起始下标；没有尾标返回 null
 */
export function asciiTrailerStart(tail: Uint8Array): number | null {
  if (tail.length < 8) return null;
  let i = tail.length - 1;
  // 纯 ASCII 且可打印（含空格补齐）；JPEG/MP4 的正常结尾不会是这种连续可打印串
  while (i >= 0) {
    const b = tail[i];
    if (b === undefined || b < 0x20 || b > 0x7e) break;
    i -= 1;
  }
  const start = i + 1;
  const len = tail.length - start;
  // 8~256 字节：太短可能是巧合，太长说明根本不是尾标
  if (len < 8 || len > 256) return null;

  const ascii = new TextDecoder('latin1').decode(tail.subarray(start));
  // 必须命中华为的私有标记，避免把「MP4 恰好以字符串结尾」当成尾标剥掉
  if (!ascii.includes(LIVE_MARK) && !HUAWEI_TRAILER_RE.test(ascii)) return null;
  return start;
}

/** 读大端 u32（越界返回 -1，调用方只管「不合法」这一件事） */
function readU32(bytes: Uint8Array, at: number): number {
  if (at < 0 || at + 4 > bytes.length) return -1;
  const b0 = bytes[at];
  const b1 = bytes[at + 1];
  const b2 = bytes[at + 2];
  const b3 = bytes[at + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return -1;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function isPrintableAscii(bytes: Uint8Array, at: number, len: number): boolean {
  for (let i = at; i < at + len; i += 1) {
    const b = bytes[i];
    if (b === undefined || b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

/**
 * 结构定位：在「JPEG 的 EOI 之后」找 MP4 的 ftyp box，据此定出视频起点。
 *
 * 判定链条（缺一不可，宁可判不出也不误判）：
 * 1. 某处出现 `FF D9`（JPEG 结束），其后的 padding 窗口内出现 `ftyp`；
 * 2. `ftyp` 前面 4 字节是合理的 box size（MP4 规范要求 8~4096 之间）；
 * 3. major brand 是可打印 ASCII；
 * 4. 这段之后还能找到 `moov` box——只有 ftyp 没有 moov，是碎数据不是视频。
 *
 * @param tail 文件尾部一段字节（建议 ≥ 2 MiB，覆盖短视频的完整长度）
 * @param tailStart tail[0] 对应的文件绝对偏移
 * @param videoEnd 视频结束的绝对偏移（不含）；默认应传「剥掉华为尾标之后」的位置
 */
export function locateMotionVideo(
  tail: Uint8Array,
  tailStart: number,
  videoEnd: number,
): MotionRange | null {
  const localEnd = Math.min(videoEnd - tailStart, tail.length);
  if (localEnd <= 0) return null;

  /** moov 必须在**这个候选**之后：JPEG 主体里出现 "moov" 四个字母完全可能 */
  const hasMoovAfter = (from: number): boolean => {
    for (let i = from; i + 4 <= localEnd; i += 1) {
      if (tail[i] === 0x6d && tail[i + 1] === 0x6f && tail[i + 2] === 0x6f && tail[i + 3] === 0x76) {
        return true;
      }
    }
    return false;
  };

  // 找 EOI（FF D9），每个 EOI 之后最多容忍 64 字节 padding 再出现 ftyp
  for (let e = 1; e < localEnd; e += 1) {
    if (tail[e - 1] !== 0xff || tail[e] !== 0xd9) continue;
    const windowEnd = Math.min(e + 2 + 64, localEnd - 8);
    for (let p = e + 2; p <= windowEnd; p += 1) {
      if (!(tail[p] === 0x66 && tail[p + 1] === 0x74 && tail[p + 2] === 0x79 && tail[p + 3] === 0x70)) {
        continue;
      }
      const boxStart = p - 4;
      if (boxStart < 0) continue;
      const boxSize = readU32(tail, boxStart);
      // ftyp box 通常 16~40 字节；上限放宽到 4096 是为了容忍厂商塞私有字段
      if (boxSize < 8 || boxSize > 4096) continue;
      if (!isPrintableAscii(tail, p + 4, 4)) continue;
      if (!hasMoovAfter(p + 4)) continue;

      const start = tailStart + boxStart;
      return { start, length: videoEnd - start, mime: 'video/mp4' };
    }
  }
  return null;
}

/**
 * HEIF 文件头部里「信号量为序列」的品牌。
 *
 * 依据 ISO/IEC 23008-12：静态图品牌是 mif1 / heic / heix / avif，
 * 图像序列（image sequence，即 HEIC 容器里那一段会动的画面）品牌是
 * msf1（通用序列）/ hevc / hevx（HEVC 序列），AVIF 序列是 avis / avio。
 * 这是 ISOBMFF 的 ftyp box 里明写的 4CC，不是从字节流里猜出来的偏移。
 *
 * 为什么只做「提示」不做「播放」：这些品牌只说明容器里**有**序列 item，
 * 视频数据在哪一段要到 iloc box 里按 item ID 查、还要拼 iprp 的属性，
 * 那正是项目文档明令禁止的「凭猜测解容器」——切错一个字节就是黑屏。
 * 而且 libheif-js 的 embind 层没暴露 sequence/track 的 JS API（底层 C 函数有，
 * 但没绑出来），没有可靠的解码路径。所以识别出来后如实告诉用户
 * 「用系统相册看动态」，不假装能播。
 *
 * 误判代价评估：最坏是一个普通 HEIC 多显示一句提示，静态预览照常，
 * 不会出现点了播放黑屏那种「看起来像 bug 的正确性问题」。
 */
const HEIF_SEQUENCE_BRANDS = new Set(['msf1', 'hevc', 'hevx', 'avis', 'avio']);

/**
 * 从 HEIF 文件头部判断是否是图像序列（含动态画面）。
 *
 * @param head 文件开头的一段字节（≥ 512 字节即可覆盖 ftyp box）
 */
export function detectHeifSequence(head: Uint8Array): boolean {
  // ftyp 是 ISOBMFF 第一个 box：size(4) + 'ftyp'(4) + major(4) + minor(4)，至少 16 字节
  if (head.length < 16) return false;
  if (!(head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70)) {
    return false;
  }
  const boxSize = readU32(head, 0);
  // ftyp 通常 16~40 字节；上限 4096 容忍厂商塞兼容 brand，超过就是异常文件
  if (boxSize < 16 || boxSize > 4096 || boxSize > head.length) return false;

  const brandAt = (at: number): string | null => {
    if (at + 4 > boxSize) return null;
    return String.fromCharCode(head[at] ?? 0, head[at + 1] ?? 0, head[at + 2] ?? 0, head[at + 3] ?? 0);
  };
  // major brand 与 compatible brands 都要看：有的文件主品牌是 mif1，
  // 序列品牌藏在兼容列表里（比如 mif1 + msf1）
  const major = brandAt(8);
  if (major !== null && HEIF_SEQUENCE_BRANDS.has(major)) return true;
  for (let at = 16; at + 4 <= boxSize; at += 4) {
    const brand = brandAt(at);
    if (brand !== null && HEIF_SEQUENCE_BRANDS.has(brand)) return true;
  }
  return false;
}

/**
 * 把切下来的尾部字节对齐到 MP4 的真正起点。
 *
 * 为什么还需要它：即便 offset 是元数据给的，个别机型写入的长度也含几字节对齐填充；
 * 加上华为尾标那种「视频后面还有东西」的情况，起点容易偏几十字节。
 * 找到 `ftyp` 就丢掉前置填充；找不到返回 -1，让调用方如实降级——不猜、不硬修。
 *
 * @returns 对齐后的相对起点；无法对齐返回 -1
 */
export function alignMp4Start(bytes: Uint8Array, scanLimit = 4096): number {
  // i 要读到 i+3，所以上界是 length-4；空/过短时循环自然不执行
  const limit = Math.min(bytes.length - 4, scanLimit);
  for (let i = 4; i <= limit; i += 1) {
    if (
      bytes[i] === 0x66 && // f
      bytes[i + 1] === 0x74 && // t
      bytes[i + 2] === 0x79 && // y
      bytes[i + 3] === 0x70 // p
    ) {
      return i - 4;
    }
  }
  return -1;
}
