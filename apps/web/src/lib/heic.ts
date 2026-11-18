/**
 * HEIC / HEIF 解码 —— 只在真的需要时才把 2 MB 的解码器拉下来。
 *
 * 为什么要自己解：HEIC 里的静态图是 HEVC 编码的，除 Safari 之外的浏览器
 * 一律不会解（Chrome 到现在也只支持 AVIF）。iPhone 默认就是拍 HEIC，
 * 于是「收照片」这个最主流的场景在安卓与 Windows 上是全黑的。
 *
 * 三条策略，按代价从低到高排：
 * 1. **先让浏览器自己试**（Safari / macOS 原生支持）。这条不花钱，走 `<img>` 的 onerror 判定；
 * 2. 失败才动态 `import()` libheif 的 wasm 包 —— 用动态 import 而不是顶层 import，
 *    是为了让不用 iPhone 的用户永远不下这 2 MB；打包产物会把它切成独立 chunk；
 * 3. 解码到 canvas 再导成 JPEG，而不是把 RGBA 塞给 `createImageBitmap`：
 *    canvas 的编码路径到处都有、且导出的是**互操作格式**，浏览器不再需要懂 HEIF。
 *
 * 用 wasm-bundle 这条子路径（wasm 以 base64 内联在 js 里）：
 * 独立的 .wasm 需要一个能被正确 MIME 返回的静态路径，开发环境、Caddy、
 * 子路径部署三处都得配一遍；内联版本只有一个 js chunk，部署零配置。
 */
import type { HeifDisplayTarget, HeifModule } from 'libheif-js/libheif-wasm/libheif-bundle.mjs';

let pending: Promise<HeifModule> | null = null;

/**
 * 解码器加载一次就够，失败不缓存（下次可能网络好了）。
 *
 * 注意 `mod.default` 是个**工厂函数**（Emscripten MODULARIZE），调用它才拿到模块：
 * 直接 `mod.default.HeifDecoder` 会在运行时抛 “is not a constructor”。
 * 工厂返回 Promise——wasm 实例化是异步的，这里把「初始化 + 实例化」一起缓存，
 * 否则每解一张图都要重新编译一遍 wasm。
 */
async function loadHeif(): Promise<HeifModule> {
  if (!pending) {
    pending = import('libheif-js/libheif-wasm/libheif-bundle.mjs')
      .then((mod) => mod.default())
      .catch((err: unknown) => {
        pending = null;
        throw err;
      });
  }
  return pending;
}

/**
 * 解码结果缓存：同一个相册里来回点同一张照片是常态，
 * 每点一次重解一次 12 MP 的 HEVC 要几百毫秒，肉眼可见地卡。
 *
 * 上限 8 张：一张 12 MP 的 JPEG 约 2~4 MB，8 张仍在可控范围内；
 * 超出按**插入顺序**淘汰（Map 迭代就是插入序），被淘汰时 revoke 掉 blob URL——
 * 不 revoke 就是纯内存泄漏，而这类泄漏只有开着一堆照片来回翻的人才会撞到。
 */
const CACHE_LIMIT = 8;
const cache = new Map<string, string>();

function remember(key: string, url: string): string {
  cache.set(key, url);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    const victim = cache.get(oldest.value);
    cache.delete(oldest.value);
    if (victim) URL.revokeObjectURL(victim);
  }
  return url;
}

/** 已经在缓存里就直接拿，不重复下载 */
export function cachedHeif(key: string): string | null {
  return cache.get(key) ?? null;
}

/**
 * 把 HEIC 字节解成一张可以直接放进 `<img>` 的 JPEG blob URL。
 *
 * @param key 缓存键（用 `code#index`，同一份文件只解一次）
 * @param bytes 完整文件字节——HEIF 不能局部解码，容器里有元数据与图块索引
 */
export async function decodeHeifToUrl(key: string, bytes: Uint8Array): Promise<string> {
  const hit = cache.get(key);
  if (hit) return hit;

  const mod = await loadHeif();
  const libheif = mod;

  // decode 是同步的、会阻塞主线程几百毫秒；对一张照片来说可以接受，
  // 换来的是不用把 wasm 塞进 Worker 里再搬一次像素（那反而更慢）
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(bytes);
  const image = images[0];
  if (!image) throw new Error('HEIF 里没有可解码的图像');

  const width = image.get_width();
  const height = image.get_height();
  if (!width || !height) throw new Error('HEIF 图像尺寸异常');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布');

  // 显式用 ArrayBuffer 开内存：ImageData 只接受 ArrayBuffer 支撑的视图
  // （SharedArrayBuffer 在类型上不给过，而 canvas 也确实不能直接吃它）
  const pixels = new Uint8ClampedArray(new ArrayBuffer(width * height * 4));
  const target: HeifDisplayTarget = {
    data: pixels,
    width,
    height,
  };
  await new Promise<void>((resolve, reject) => {
    image.display(target, (result) => {
      // 上游约定：解码失败时回调 null（不是抛异常），必须显式判
      if (!result) reject(new Error('HEIF 解码失败'));
      else resolve();
    });
  });

  ctx.putImageData(new ImageData(pixels, width, height), 0, 0);

  const blob = await new Promise<Blob | null>((resolve) => {
    // 0.92：HEIC 大多是照片，肉眼与 1.0 无差，体积小一半
    canvas.toBlob(resolve, 'image/jpeg', 0.92);
  });
  if (!blob) throw new Error('图像导出失败');

  // 画布用完立刻收缩：一张 12 MP 的 canvas 常驻会白白占掉几十 MB
  canvas.width = 0;
  canvas.height = 0;

  return remember(key, URL.createObjectURL(blob));
}
