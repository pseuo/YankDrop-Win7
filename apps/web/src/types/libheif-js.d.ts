/**
 * libheif-js 的最小类型声明。
 *
 * 只看包本身会发现它带了一份 `libheif.d.ts`，但那是给 `libheif.js` 用的，
 * 而我们要的是 `libheif-wasm/libheif-bundle.mjs`（wasm 已 base64 内联进 js，
 * 交给打包器最省事：不用处理 .wasm 的 MIME、也不用额外配静态资源路径）。
 * 这条子路径没有对应类型，于是手写一小份——**只声明我们真正调用的三个方法**，
 * 而不是把上游 54 KB 的声明抄过来。
 *
 * 形态上它是个 Emscripten 工厂：默认导出是**函数**，调用后拿到 Promise<模块>，
 * 模块上才有 HeifDecoder。写成 `export default { HeifDecoder }` 会在运行时
 * 报 “HeifDecoder is not a constructor”——类型声明写错时，编译期一路绿灯。
 */
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  /** 解码目标：结构与 ImageData 兼容（data / width / height） */
  export interface HeifDisplayTarget {
    data: Uint8ClampedArray;
    width: number;
    height: number;
  }

  export interface HeifImage {
    get_width(): number;
    get_height(): number;
    /** 把像素写进 target，完成后回调（失败时回调 null 而不是抛异常） */
    display(target: HeifDisplayTarget, done: (result: HeifDisplayTarget | null) => void): void;
  }

  export interface HeifDecoder {
    decode(bytes: Uint8Array): HeifImage[];
  }

  export interface HeifModule {
    HeifDecoder: new () => HeifDecoder;
  }

  const factory: (options?: Record<string, unknown>) => Promise<HeifModule>;
  export default factory;
}
