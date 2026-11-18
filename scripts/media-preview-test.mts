/**
 * 动态照片 / HEIC 识别与预览区间解析的测试。
 *
 * 为什么这些逻辑值得单独测：它们全都是「算出来的」而不是「查出来的」——
 * 配错一对实况照片，用户拿到的是两张不相干的文件；偏移量算错几 MB，
 * 拿到的是从照片中间开始的垃圾字节，表现是「点了播放一直黑屏，也不报错」。
 * 这类问题在浏览器里几乎无法调试，只能在纯函数这一层钉死。
 *
 * 覆盖的机型写法（都是实际在用的，不是编的）：
 * - Pixel / 三星 / 小米 HyperOS 3：Container Directory + Item:Length
 * - OPPO O Live Photo：三个条目（Primary / GainMap / MotionPhoto），长度在第 3 条
 * - 小米 MIUI、老 Pixel：GCamera:MicroVideoOffset
 * - OPPO 私有：VideoLength
 * - 华为 / 荣耀：不写 XMP，只在文件末尾追加 60 字节 ASCII 尾标（v6_f0 / LIVE_）
 * - vivo：图片与视频是两个同名文件（配对逻辑）
 *
 * 运行：npm run test:media
 */
import {
  alignMp4Start,
  asciiTrailerStart,
  baseNameOf,
  detectHeifSequence,
  findLivePhotoMotion,
  inferMediaMime,
  isHeifMedia,
  isJpegMedia,
  locateMotionVideo,
  mediaKindOf,
  parseMotionHead,
} from '../apps/web/src/lib/media.ts';
import { parseByteRange } from '../apps/api/src/lib/http-format.ts';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/** 造一个「以 JPEG SOI 开头 + 一段 XMP」的头部字节 */
function jpegHeadWith(xmp: string, lead = 32): Uint8Array {
  const body = new TextEncoder().encode(xmp);
  const out = new Uint8Array(2 + lead + body.length);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(body, 2 + lead);
  return out;
}

/** 一个合法的 ftyp box（24 字节，major brand = mp42） */
function ftypBox(): Uint8Array {
  const b = new Uint8Array(24);
  b.set([0, 0, 0, 24], 0);
  b.set(new TextEncoder().encode('ftypmp42'), 4);
  b.set(new TextEncoder().encode('mp42isom'), 12);
  return b;
}

/** 一个最小的 moov box（8 字节头 + 8 字节占位） */
function moovBox(): Uint8Array {
  const b = new Uint8Array(16);
  b.set([0, 0, 0, 16], 0);
  b.set(new TextEncoder().encode('moov'), 4);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 华为 / 荣耀的 60 字节尾标（空格补齐，含版本串与 LIVE_ 字段） */
function huaweiTrailer(videoLen: number): Uint8Array {
  const text = `v6_f0 0:30 LIVE_${videoLen + 20}`;
  const bytes = new Uint8Array(60).fill(0x20);
  bytes.set(new TextEncoder().encode(text), 0);
  return bytes;
}

/** 拼一个完整的动态照片文件：静态 JPEG + 视频 + 可选尾标 */
function buildMotionFile(opts: {
  head: Uint8Array;
  videoLen: number;
  trailer?: Uint8Array;
  padBeforeVideo?: number;
}): Uint8Array {
  const parts = [opts.head];
  // head 之后紧跟 EOI，结构性定位靠它认出「JPEG 到哪里结束」
  parts.push(new Uint8Array([0xff, 0xd9]));
  if (opts.padBeforeVideo) parts.push(new Uint8Array(opts.padBeforeVideo));
  const ft = ftypBox();
  const mo = moovBox();
  parts.push(ft, mo);
  // 视频剩余部分用 0xAA 填充（不可打印，不会被误认成尾标）
  parts.push(new Uint8Array(Math.max(0, opts.videoLen - ft.length - mo.length)).fill(0xaa));
  if (opts.trailer) parts.push(opts.trailer);
  return concat(parts);
}

/** 造一个 ftyp box：major brand + 若干 compatible brands */
function ftypBoxOf(major: string, compat: string[]): Uint8Array {
  const brands = [major, ...compat];
  const size = 8 + brands.length * 4;
  const b = new Uint8Array(size);
  b.set([0, 0, 0, size], 0);
  b.set(new TextEncoder().encode('ftyp'), 4);
  brands.forEach((brand, i) => b.set(new TextEncoder().encode(brand), 8 + i * 4));
  return b;
}

console.log('\n动态照片识别测试\n');

// ---------- 类型判定 ----------
check('HEIC 是图片', mediaKindOf('IMG_0001.HEIC') === 'image');
check('大写扩展名也认', mediaKindOf('CLIP.MOV') === 'video');
check('无扩展名但有 mime → 图片', mediaKindOf('blob', 'image/png') === 'image');
check('PDF 不可预览', mediaKindOf('合同.pdf', 'application/pdf') === null);
check('SVG 不可预览（内联即 XSS 面）', mediaKindOf('logo.svg', 'image/svg+xml') === null);
check('zip 不可预览', mediaKindOf('素材.zip') === null);

check('HEIC 落库 mime 为空也能推断', inferMediaMime('IMG_0002.heic', '') === 'image/heic');
check('APNG 显式识别为 image/png（动画由浏览器原生播放）', inferMediaMime('sticker.apng', '') === 'image/png');
check('APNG 判为可预览图片', mediaKindOf('sticker.apng') === 'image');
check('APNG 不触发内嵌视频探测（只有 JPEG 才有尾部 MP4）', isJpegMedia('sticker.apng') === false);
check('MOV 推断为 quicktime', inferMediaMime('IMG_0002.MOV') === 'video/quicktime');
check('完全不认识时退回 octet-stream', inferMediaMime('x.bin') === 'application/octet-stream');
check('HEIF 判定', isHeifMedia('a.heif') && isHeifMedia('a.HEIC'));
check('JPEG 判定', isJpegMedia('a.jpeg') && !isJpegMedia('a.heic') && !isJpegMedia('a.png'));
check('主名去目录去扩展名', baseNameOf('dir/sub/IMG_0003.JPG') === 'img_0003');

// ---------- 配对（iPhone / vivo）----------
const liveFiles = [
  { name: 'IMG_1234.HEIC' },
  { name: 'IMG_1234.MOV' },
  { name: 'IMG_1235.HEIC' },
  { name: 'IMG_1235.MOV' },
];
check('HEIC 找到同名 MOV', findLivePhotoMotion(liveFiles, 0) === 1);
check('第二对也各自配对', findLivePhotoMotion(liveFiles, 2) === 3);
check(
  'vivo 式同名 MP4 也认',
  findLivePhotoMotion([{ name: 'IMG_LP_001.jpg' }, { name: 'IMG_LP_001.mp4' }], 0) === 1,
);
check('m4v 也认', findLivePhotoMotion([{ name: 'IMG_2.jpg' }, { name: 'IMG_2.m4v' }], 0) === 1);
check(
  '没有同名视频时不配对',
  findLivePhotoMotion([{ name: 'IMG_9.HEIC' }, { name: 'IMG_8.MOV' }], 0) === null,
);
check('视频不会反向找同名视频', findLivePhotoMotion([{ name: 'A.MOV' }, { name: 'A.MOV' }], 0) === null);
check(
  '同名 webm 不当作伴侣（避免误配）',
  findLivePhotoMotion([{ name: 'A.jpg' }, { name: 'A.webm' }], 0) === null,
);
check(
  '大小写不影响配对',
  findLivePhotoMotion([{ name: 'Img_7.heic' }, { name: 'IMG_7.mov' }], 0) === 1,
);

// ---------- ① 容器目录：Pixel / 三星 / 小米新系统 ----------
const pixelXmp =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<Container:Directory xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/">' +
  '<rdf:Seq><rdf:li rdf:parseType="Resource">' +
  '<Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0"/>' +
  '</rdf:li><rdf:li rdf:parseType="Resource">' +
  '<Container:Item Item:Mime="video/mp4" Item:Length="870399" Item:Semantic="MotionPhoto" Item:Padding="0"/>' +
  '</rdf:li></rdf:Seq></Container:Directory></rdf:RDF></x:xmpmeta>';

const pixel = parseMotionHead(jpegHeadWith(pixelXmp), 4_200_000);
check('Pixel/三星：解出区间', pixel?.kind === 'range' && pixel.start === 4_200_000 - 870_399);
check('Pixel/三星：长度正确', pixel?.kind === 'range' && pixel.length === 870_399);
check('Pixel/三星：MIME 取自条目', pixel?.kind === 'range' && pixel.mime === 'video/mp4');

// OPPO：三个条目，GainMap 的长度绝不能被当成视频长度
const oppoXmp =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<Container:Directory xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/">' +
  '<rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0"/></rdf:li>' +
  '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="GainMap" Item:Length="474937"/></rdf:li>' +
  '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="3334834"/></rdf:li>' +
  '</rdf:Seq></Container:Directory></rdf:RDF></x:xmpmeta>';

const oppo = parseMotionHead(jpegHeadWith(oppoXmp), 7_000_000);
check('OPPO 三条目：取 MotionPhoto 的长度', oppo?.kind === 'range' && oppo.length === 3_334_834);
check('OPPO 三条目：没被 GainMap 长度带偏', oppo?.kind === 'range' && oppo.length !== 474_937);

// Google 文档里写的 GContainer:ItemLength 变体
const gcontainerXmp =
  '<x:xmpmeta><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" GContainer:ItemLength="600000"/></x:xmpmeta>';
const gcontainer = parseMotionHead(jpegHeadWith(gcontainerXmp), 3_000_000);
check('GContainer:ItemLength 变体也认', gcontainer?.kind === 'range' && gcontainer.length === 600_000);

// ---------- ② 旧版偏移量 / OPPO 私有字段 ----------
const legacyXmp =
  '<x:xmpmeta><rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="150000"/></x:xmpmeta>';
const legacy = parseMotionHead(jpegHeadWith(legacyXmp), 600_000);
check('小米旧版 MicroVideoOffset', legacy?.kind === 'range' && legacy.length === 150_000);

const oplusXmp =
  '<x:xmpmeta><rdf:Description OLivePhotoVersion="2" VideoLength="3334498" MotionPhotoOwner="oplus"/></x:xmpmeta>';
const oplus = parseMotionHead(jpegHeadWith(oplusXmp), 7_000_000);
check('OPPO 私有 VideoLength', oplus?.kind === 'range' && oplus.length === 3_334_498);

// ---------- ③ 华为 / 荣耀：只有尾部 ASCII 尾标 ----------
const huaweiFile = buildMotionFile({
  head: jpegHeadWith('<x:xmpmeta>no motion metadata at all</x:xmpmeta>'),
  videoLen: 1_000_000,
  trailer: huaweiTrailer(1_000_000),
});
check('华为：头部没有 XMP 证据', parseMotionHead(huaweiFile.subarray(0, 1024), huaweiFile.length) === null);

const huaweiPeek = huaweiFile.subarray(huaweiFile.length - 512);
const huaweiTrailerAt = asciiTrailerStart(huaweiPeek);
check('华为：识别出 60 字节尾标', huaweiTrailerAt !== null);
const huaweiVideoEnd = huaweiFile.length - 512 + (huaweiTrailerAt ?? 0);
check('华为：视频结束于尾标起点', huaweiVideoEnd === huaweiFile.length - 60);

const huaweiRange = locateMotionVideo(huaweiFile.subarray(0, huaweiVideoEnd), 0, huaweiVideoEnd);
check('华为：结构定位到视频起点', huaweiRange !== null);
check('华为：区间长度 = 1 MB', huaweiRange?.length === 1_000_000, `实际 ${huaweiRange?.length}`);
check(
  '华为：起点紧跟在 JPEG 的 EOI 之后',
  huaweiRange !== null &&
    huaweiFile[huaweiRange.start - 2] === 0xff &&
    huaweiFile[huaweiRange.start - 1] === 0xd9,
);

check(
  '视频以可打印串结尾但没有 LIVE_ → 不当尾标',
  asciiTrailerStart(new TextEncoder().encode('....just some ascii tail here')) === null,
);
check('普通 JPEG 结尾（FF D9）→ 没有尾标', asciiTrailerStart(new Uint8Array([0xff, 0xd9])) === null);

// ---------- ④ 结构兜底 ----------
const noMeta = buildMotionFile({ head: jpegHeadWith('<x:xmpmeta/>'), videoLen: 500_000 });
check('无元数据时头部判不出', parseMotionHead(noMeta.subarray(0, 1024), noMeta.length) === null);
const noMetaRange = locateMotionVideo(noMeta, 0, noMeta.length);
check('结构扫描能找到视频', noMetaRange !== null && noMetaRange.length === 500_000);

check(
  '只有 ftyp 没有 moov → 拒绝',
  locateMotionVideo(concat([new Uint8Array([0xff, 0xd9]), ftypBox()]), 0, 2 + 24) === null,
);
check('没有 EOI → 拒绝', locateMotionVideo(concat([new Uint8Array(64), ftypBox(), moovBox()]), 0, 64 + 40) === null);

// JPEG 主体里恰好出现 "moov" 四个字母是完全可能的（二进制误撞），
// 不能让它把后面真正的 moov 挡掉——否则整张照片被判成静态
const accidental = concat([
  new TextEncoder().encode('xmoovx'), // EOI 之前的假 moov
  new Uint8Array([0xff, 0xd9]),
  ftypBox(),
  moovBox(),
  new Uint8Array(4096).fill(0xaa),
]);
const accidentalRange = locateMotionVideo(accidental, 0, accidental.length);
check(
  'JPEG 里误撞的 moov 不影响定位',
  accidentalRange !== null && accidentalRange.start === 6 + 2,
  `实际 ${JSON.stringify(accidentalRange)}`,
);

check('空字节不崩', locateMotionVideo(new Uint8Array(0), 0, 0) === null);
check(
  '尾部被截断时不返回负数长度',
  (() => {
    const r = locateMotionVideo(noMeta.subarray(0, 2048), 0, noMeta.length);
    return r === null || r.length > 0;
  })(),
);

// ---------- 标记有了但没长度 → 交给结构扫描 ----------
const markedOnly = parseMotionHead(
  jpegHeadWith('<x:xmpmeta><rdf:Description Camera:MotionPhoto="1"/></x:xmpmeta>'),
  1_000_000,
);
check('只标记 MotionPhoto=1 → 需要结构扫描', markedOnly?.kind === 'scan');

const samsungMarker = parseMotionHead(
  jpegHeadWith('<x:xmpmeta><rdf:Description><MotionPhoto>1</MotionPhoto></rdf:Description></x:xmpmeta>'),
  1_000_000,
);
check('三星 <MotionPhoto>1</MotionPhoto> 标记也认', samsungMarker?.kind === 'scan');

// ---------- 长度合理性 ----------
check('普通 JPEG 没有动态部分', parseMotionHead(jpegHeadWith('<x:xmpmeta>nothing</x:xmpmeta>'), 500_000) === null);
// 长度不可信时不直接判死，而是降级到结构扫描——元数据常被编辑器改坏，但视频还在文件里
check(
  '长度大于文件本身 → 降级为结构扫描',
  parseMotionHead(jpegHeadWith(pixelXmp), 100_000)?.kind === 'scan',
);
check(
  '长度小到不像视频 → 降级为结构扫描',
  parseMotionHead(jpegHeadWith(pixelXmp.replace('870399', '10')), 4_200_000)?.kind === 'scan',
);
check('不是 JPEG 的文件不解析', parseMotionHead(new TextEncoder().encode('PK\u0003\u0004zip'), 100_000) === null);
check('空字节不崩', parseMotionHead(new Uint8Array(0), 0) === null);

// ---------- MP4 起点对齐 ----------
check('已经对齐时返回 0', alignMp4Start(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])) === 0);
const padded = new Uint8Array(16);
padded.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70], 8);
check('前置填充被跳过', alignMp4Start(padded) === 8);
check('找不到 ftyp 返回 -1', alignMp4Start(new Uint8Array(64)) === -1);
check('空字节不崩', alignMp4Start(new Uint8Array(0)) === -1);

// ---------- 服务端 Range 解析 ----------
const SIZE = 1000;
check('无 Range 头 → null（走 200）', parseByteRange(undefined, SIZE) === null);
check(
  'bytes=0-99 → 闭区间',
  JSON.stringify(parseByteRange('bytes=0-99', SIZE)) === JSON.stringify({ start: 0, end: 99 }),
);
check('bytes=500- → 到文件末尾', parseByteRange('bytes=500-', SIZE)?.end === 999);
check('bytes=-100 → 最后 100 字节', parseByteRange('bytes=-100', SIZE)?.start === 900);
check('结尾超出 → 截断到最后', parseByteRange('bytes=900-99999', SIZE)?.end === 999);
check('起止颠倒 → null（路由回 416）', parseByteRange('bytes=800-100', SIZE) === null);
check('起点越界 → null（路由回 416）', parseByteRange('bytes=1000-', SIZE) === null);
check('多区间不受支持 → null', parseByteRange('bytes=0-10,20-30', SIZE) === null);
check('语法错 → null', parseByteRange('items=0-10', SIZE) === null);

// ---------- HEIC 图像序列检测（只提示不播放） ----------
check('普通 HEIC 静态图不报序列', detectHeifSequence(ftypBoxOf('heic', ['mif1', 'heic'])) === false);
check('iPhone HEIC 静态图不误报', detectHeifSequence(ftypBoxOf('mif1', ['mif1', 'heic', 'heix'])) === false);
check('AVIF 静态图不误报', detectHeifSequence(ftypBoxOf('avif', ['avif', 'mif1'])) === false);
check('HEIC 序列 msf1（主品牌）检出', detectHeifSequence(ftypBoxOf('msf1', ['msf1', 'mif1'])) === true);
check('HEIC 序列 hevc（主品牌）检出', detectHeifSequence(ftypBoxOf('hevc', ['hevc', 'mif1'])) === true);
check('序列品牌藏在兼容列表里也检出', detectHeifSequence(ftypBoxOf('mif1', ['mif1', 'heic', 'msf1'])) === true);
check('AVIF 序列 avis 检出', detectHeifSequence(ftypBoxOf('avis', ['avis', 'avif'])) === true);
check('短字节不崩', detectHeifSequence(new Uint8Array(8)) === false);
check('非 ftyp 开头不误判', detectHeifSequence(new TextEncoder().encode('PK\x03\x04zip data')) === false);
check('空字节不崩', detectHeifSequence(new Uint8Array(0)) === false);

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
if (fail > 0) process.exit(1);
