/**
 * 收件页的媒体预览（灯箱）。
 *
 * 它要同时对付三种「照片」，而三者的动态部分来源完全不同：
 * - **普通照片 / 视频**：直接给 URL，`<img>` / `<video>` 自己处理；
 * - **iPhone 实况照片**：静态帧是 HEIC/JPG，动态部分是**同名的 .MOV 文件**；
 * - **Pixel / 三星动态照片**：静态帧是 JPEG，动态部分是**贴在同一个文件尾部**的 MP4，
 *   要按 XMP 里写的长度用 Range 只切那一段（见 lib/media.ts 的 parseMotionPhoto）。
 *
 * 交互按设备能力分岔（Apple 相册的心智模型）：
 * - 桌面：悬停即播，移开即停；
 * - 触屏：长按即播，松手即停；
 * - 键盘 / 读屏：角落那个「播放动态」按钮，不依赖指针悬停这种视障用户用不了的手势。
 * 三条路径都收敛到同一个 play/stop，避免出现「某个入口能播、另一个播不了」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Pause,
  Play,
  Radio,
  Sparkles,
} from 'lucide-react';
import { formatBytes } from '@yankdrop/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import {
  alignMp4Start,
  asciiTrailerStart,
  detectHeifSequence,
  findLivePhotoMotion,
  isHeifMedia,
  isJpegMedia,
  locateMotionVideo,
  mediaKindOf,
  parseMotionHead,
  relayPreviewUrl,
  type MotionRange,
} from '@/lib/media';
import { decodeHeifToUrl } from '@/lib/heic';

export interface PreviewFile {
  name: string;
  size: number;
  mime?: string;
}

interface MediaPreviewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  code: string;
  files: ReadonlyArray<PreviewFile>;
  /** 当前预览的文件下标 */
  index: number;
  onIndexChange: (index: number) => void;
  /** 定向链接的取件通行证；预览与下载走同一套准入 */
  pass?: string;
  /** 交给外部走既有的下载链路（含通行证与回执口径） */
  onDownload: (index: number, name: string) => void;
}

/** 静态画面（或整段视频）的状态机 */
type StillState =
  | { status: 'loading' }
  | { status: 'image'; src: string; native: boolean }
  | { status: 'video'; src: string }
  | { status: 'failed'; reason: 'decode' | 'network' };

/** 动态部分：没有 / 同目录的 MOV / 同一文件尾部的 MP4 */
type MotionState =
  | { kind: 'none' }
  | { kind: 'live'; url: string }
  | { kind: 'embedded'; range: MotionRange };

function previewUrl(code: string, index: number, pass?: string): string {
  return relayPreviewUrl(code, index, pass);
}

/** 探测动态照片时抓的头部字节数：XMP 紧跟 SOI/APP0，128 KiB 足够覆盖到它 */
const HEAD_PROBE_BYTES = 128 * 1024;
/** 只为了看有没有华为/荣耀的 60 字节 ASCII 尾标：512 B 足够 */
const TAIL_PEEK_BYTES = 512;
/**
 * 结构定位时最多往回收多少字节。
 *
 * 6 MiB 覆盖了手机动态照片里视频的常见长度（1~3 秒，通常 1~4 MB）。
 * 取不到就判不出，只是不显示「动态」角标——不会给出一个点了黑屏的按钮。
 */
const SCAN_TAIL_BYTES = 6 * 1024 * 1024;

/**
 * 按字节区间取文件的一段。
 *
 * 服务端实现了 Range（206），但中间代理、旧部署可能忽略它而直接回全量 200。
 * 那时候如果不自己切，头部探测会拿到整份文件、尾标探测会拿到从 0 开始的数据，
 * 于是「明明有尾标却判不出」——这类问题只在特定部署下复现，最难查。
 */
async function fetchRangeBytes(
  url: string,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.status === 206) return buf;
  const want = end - start + 1;
  return buf.subarray(start, Math.min(start + want, buf.length));
}

export function MediaPreview({
  open,
  onOpenChange,
  code,
  files,
  index,
  onIndexChange,
  pass,
  onDownload,
}: MediaPreviewProps) {
  const { t } = useI18n();
  const file = files[index];
  const kind = file ? mediaKindOf(file.name, file.mime) : null;
  const heif = file ? isHeifMedia(file.name, file.mime) : false;

  const [still, setStill] = useState<StillState>({ status: 'loading' });
  const [motion, setMotion] = useState<MotionState>({ kind: 'none' });
  const [motionSrc, setMotionSrc] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [motionError, setMotionError] = useState(false);
  const [busy, setBusy] = useState(false);
  /** HEIC 容器里是否带图像序列（动态画面）——只用于提示，不做播放 */
  const [heifSequence, setHeifSequence] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const holdTimer = useRef<number | null>(null);
  /** 上一段动态片段的 blob URL：换图时必须回收，否则翻十张相片就漏十份内存 */
  const motionUrlRef = useRef<string | null>(null);

  /**
   * 设备能不能「悬停」。判一次就够，不需要监听变化——
   * 混合设备（笔电带触摸屏）以能悬停为主，长按仍然可用。
   */
  const [canHover] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches,
  );

  /** 可预览的邻居：上/下一张只在图片与视频之间跳，别让用户按到一份 zip 上 */
  const siblings = useMemo(
    () => files.map((f, i) => (mediaKindOf(f.name, f.mime) ? i : -1)).filter((i) => i >= 0),
    [files],
  );
  const posInSiblings = siblings.indexOf(index);
  const prevIndex = posInSiblings > 0 ? siblings[posInSiblings - 1] : undefined;
  const nextIndex =
    posInSiblings >= 0 && posInSiblings < siblings.length - 1
      ? siblings[posInSiblings + 1]
      : undefined;

  const resetPlayback = useCallback(() => {
    setPlaying(false);
    setMotionError(false);
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = 0;
    }
  }, []);

  /**
   * 换文件就整体重置。
   *
   * 少重置任何一项都会留下「上一张的残影」：把上一张的 blob URL 当成本张的静态帧，
   * 或者带着上一张的播放状态进入本张——两种都是看起来像 bug 的正确性问题。
   */
  useEffect(() => {
    setStill({ status: 'loading' });
    setMotion({ kind: 'none' });
    setMotionSrc(null);
    setMotionError(false);
    setPlaying(false);
    setBusy(false);
    setHeifSequence(false);
    // 上一张的尾部切片要主动回收：它是 createObjectURL 出来的，不会自己消失
    if (motionUrlRef.current) {
      URL.revokeObjectURL(motionUrlRef.current);
      motionUrlRef.current = null;
    }
  }, [index, open]);

  /* ------------------------------------------------------------------ *
   * 一、静态帧
   * ------------------------------------------------------------------ */
  useEffect(() => {
    if (!open || !file || !kind) return;
    const url = previewUrl(code, index, pass);

    if (kind === 'video') {
      setStill({ status: 'video', src: url });
      return;
    }
    /**
     * HEIC 先给原生一条机会：Safari / macOS 能直接画出来，那就一个字节都不用多解。
     * 失败在 onError 里落到 WASM（见 handleStillError），判定交给浏览器而不是 UA 嗅探——
     * 同一个 Safari 在 iOS 17 与 16 上的 HEIF 支持并不一致，UA 判断一定会有一头是错的。
     */
    setStill({ status: 'image', src: url, native: true });
  }, [open, file, kind, code, index, pass]);

  /**
   * HEIC 图像序列检测：只读 ftyp box 那几百字节，命中就提示「用系统相册看动态」。
   *
   * 为什么不并进静态帧那次请求：HEIC 静态帧走的是原生 <img>（Safari）或 WASM 解码，
   * 两条路都拿不到「容器 brand 列表」这个信息，单独一次 512 B 的 Range 最省事，
   * 也避免解 WASM 时把这件事混进去。失败就当没有——探测是锦上添花。
   */
  useEffect(() => {
    if (!open || !file || !heif) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const head = await fetchRangeBytes(previewUrl(code, index, pass), 0, 511, ctrl.signal);
        if (!ctrl.signal.aborted && detectHeifSequence(head)) setHeifSequence(true);
      } catch {
        /* 读不到头部就当是普通静态 HEIC，不影响预览 */
      }
    })();
    return () => ctrl.abort();
  }, [open, file, heif, code, index, pass]);

  const decodeWithWasm = useCallback(async () => {
    if (!file) return;
    const cacheKey = `${code}#${index}`;
    setBusy(true);
    try {
      const res = await fetch(previewUrl(code, index, pass));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const blobUrl = await decodeHeifToUrl(cacheKey, bytes);
      setStill({ status: 'image', src: blobUrl, native: false });
    } catch {
      setStill({ status: 'failed', reason: 'decode' });
    } finally {
      setBusy(false);
    }
  }, [file, code, index, pass]);

  const handleStillError = useCallback(() => {
    // 原生解码失败且是 HEIF → 换 WASM 再试一次；其它格式没有第二方案
    if (heif && still.status === 'image' && still.native) {
      void decodeWithWasm();
      return;
    }
    setStill({ status: 'failed', reason: 'network' });
  }, [heif, still, decodeWithWasm]);

  /* ------------------------------------------------------------------ *
   * 二、动态部分：先判有没有，再决定要不要取字节
   * ------------------------------------------------------------------ */
  useEffect(() => {
    if (!open || !file || kind !== 'image') return;

    // 静态帧 + 同名视频（iPhone 的 .MOV、vivo 的 .mp4）：视频就在清单里，不需要任何探测
    const movIndex = findLivePhotoMotion(files, index);
    if (movIndex !== null) {
      setMotion({ kind: 'live', url: previewUrl(code, movIndex, pass) });
      return;
    }

    // 内嵌型动态照片只可能是 JPEG；PNG/WebP/HEIC 不必浪费请求
    if (!isJpegMedia(file.name, file.mime)) return;

    const ctrl = new AbortController();
    const size = file.size;
    const url = previewUrl(code, index, pass);

    void (async () => {
      try {
        /**
         * 分三级取字节，代价从低到高，绝大多数文件停在第一级：
         * 1. 头部 128 KiB —— 拿到 XMP，容器目录/旧版偏移量都在这里，直接算出区间；
         * 2. 尾部 512 B —— 只为了看有没有华为/荣耀那 60 字节 ASCII 尾标；
         * 3. 尾部最多 6 MiB —— 结构定位（EOI → ftyp → moov），只在第 1 级给了
         *    「是动态照片但没有可信长度」时才走。
         *
         * 为什么第 2 级不能省：华为/HarmonyOS 与荣耀 MagicOS **不写 XMP**，
         * 只有那 60 字节尾标。少了这一步，这两家的动态照片会一律被当成普通照片。
         */
        const head = await fetchRangeBytes(url, 0, HEAD_PROBE_BYTES - 1, ctrl.signal);
        const hint = parseMotionHead(head, size);
        if (hint?.kind === 'range') {
          setMotion({ kind: 'embedded', range: hint });
          return;
        }

        const peekStart = Math.max(0, size - TAIL_PEEK_BYTES);
        const peek = await fetchRangeBytes(url, peekStart, size - 1, ctrl.signal);
        const trailerAt = asciiTrailerStart(peek);
        // 有尾标 → 视频到「尾标起点」为止；没有 → 按全行业默认，视频贴到文件末尾
        const videoEnd = trailerAt === null ? size : peekStart + trailerAt;

        // 两样证据都没有：这是一张普通照片，安静地当静态图看
        if (!hint && trailerAt === null) return;

        const scanStart = Math.max(0, videoEnd - SCAN_TAIL_BYTES);
        const tail = await fetchRangeBytes(url, scanStart, videoEnd - 1, ctrl.signal);
        const located = locateMotionVideo(tail, scanStart, videoEnd);
        // 结构校验不过就不标「动态」：宁可当静态图，也不要给一个点了黑屏的按钮
        if (located) setMotion({ kind: 'embedded', range: located });
      } catch {
        /* 探测是锦上添花，失败就当没有动态部分 */
      }
    })();

    return () => ctrl.abort();
  }, [open, file, kind, files, index, code, pass]);

  /**
   * 取尾部那段 MP4。
   *
   * 只在**真的要看**的时候取（第一次播放意图），而不是打开预览就取：
   * 用户更多时候只是想确认「这是哪张照片」，为此多下 2 MB 是白花的流量。
   */
  const ensureEmbeddedMotionSrc = useCallback(async (): Promise<string | null> => {
    if (motion.kind !== 'embedded' || !file) return null;
    if (motionSrc) return motionSrc;

    const { start, length } = motion.range;
    const res = await fetch(previewUrl(code, index, pass), {
      headers: { Range: `bytes=${start}-${start + length - 1}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    // 对齐到 ftyp：个别机型写入的长度含几字节填充，不对齐会黑屏
    const shift = alignMp4Start(bytes);
    if (shift > 0) bytes = bytes.subarray(shift);
    const url = URL.createObjectURL(new Blob([bytes], { type: motion.range.mime }));
    motionUrlRef.current = url;
    setMotionSrc(url);
    return url;
  }, [motion, motionSrc, file, code, index, pass]);

  const startPlay = useCallback(async () => {
    if (motion.kind === 'none' || motionError) return;
    try {
      if (motion.kind === 'live') {
        setMotionSrc(motion.url);
        setPlaying(true);
        return;
      }
      setBusy(true);
      const url = await ensureEmbeddedMotionSrc();
      if (!url) throw new Error('没有取到动态片段');
      setPlaying(true);
    } catch {
      setMotionError(true);
    } finally {
      setBusy(false);
    }
  }, [motion, motionError, ensureEmbeddedMotionSrc]);

  const stopPlay = useCallback(() => {
    if (holdTimer.current !== null) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
    resetPlayback();
  }, [resetPlayback]);

  /** 播放状态落到 video 元素上；播不动（HEVC 之类）就如实降级，不假装在播 */
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !motionSrc) return;
    if (!playing) {
      v.pause();
      v.currentTime = 0;
      return;
    }
    void v.play().catch(() => {
      setPlaying(false);
      setMotionError(true);
    });
  }, [playing, motionSrc]);

  // 关窗就停：不关的话音频会在关掉灯箱之后继续响（实况照片带声音）
  useEffect(() => {
    if (!open) resetPlayback();
  }, [open, resetPlayback]);

  /* ------------------------------------------------------------------ *
   * 三、指针手势
   * ------------------------------------------------------------------ */
  const onPointerEnter = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse' || !canHover) return;
      void startPlay();
    },
    [canHover, startPlay],
  );

  const onPointerLeave = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse' || !canHover) return;
      stopPlay();
    },
    [canHover, stopPlay],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse') return;
      // 200 ms：短于这个数就是滑动/点击，长于它才是「我要看动态」
      holdTimer.current = window.setTimeout(() => {
        holdTimer.current = null;
        void startPlay();
      }, 200);
    },
    [startPlay],
  );

  /**
   * 指针抬起 = 松手即停，但**只对触屏生效**。
   * 鼠标单击也会走 pointerup，如果一视同仁，桌面端「悬停开始播 → 点一下」就停了，
   * 而用户点那一下往往只是想聚焦。
   */
  const onPointerUpOrCancel = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse') return;
      stopPlay();
    },
    [stopPlay],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && prevIndex !== undefined) {
        e.preventDefault();
        onIndexChange(prevIndex);
      } else if (e.key === 'ArrowRight' && nextIndex !== undefined) {
        e.preventDefault();
        onIndexChange(nextIndex);
      } else if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        if (playing) stopPlay();
        else void startPlay();
      }
    },
    [prevIndex, nextIndex, onIndexChange, playing, stopPlay, startPlay],
  );

  if (!file) return null;

  const hasMotion = motion.kind !== 'none';
  const motionBadge = motion.kind === 'live' ? t('preview.badgeLive') : t('preview.badgeMotion');
  const hint = hasMotion && !motionError ? (canHover ? t('preview.hoverHint') : t('preview.pressHint')) : '';
  // HEIC 序列只显示静态帧，这句提示要盖过一切手势提示——否则用户会以为能悬停播放
  const infoHint = heifSequence ? t('preview.heicSeqHint') : hint;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/**
       * closeClassName：右上角压着的往往是一张亮照片，
       * 默认那套「浅底深字」的关闭键在这里会直接消失，所以给它一个常驻深色底。
       */}
      <DialogContent
        size="lg"
        className="max-w-[min(94vw,900px)] p-0"
        closeClassName="bg-black/35 text-white/85 backdrop-blur-sm hover:bg-black/60 hover:text-white"
        onKeyDown={onKeyDown}
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">{file.name}</DialogTitle>

        {/* 画面区：静态帧与视频叠在同一格里，切换时不会跳动 */}
        <div
          className="relative grid max-h-[68dvh] min-h-[240px] place-items-center overflow-hidden rounded-t-xl bg-canvas-raised select-none"
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUpOrCancel}
          onPointerCancel={onPointerUpOrCancel}
          onContextMenu={(e) => {
            // 有动态部分时长按已经承担了「播放」语义，再弹系统菜单会打断手势
            if (hasMotion) e.preventDefault();
          }}
        >
          {still.status === 'loading' && (
            <div className="flex flex-col items-center gap-2 py-16 text-ink-muted">
              <Loader2 className="h-5 w-5 animate-spin" />
              <p className="text-[12px]">{t('preview.loading')}</p>
            </div>
          )}

          {still.status === 'image' && (
            <img
              src={still.src}
              alt={file.name}
              onError={handleStillError}
              className="max-h-[68dvh] w-auto max-w-full object-contain"
              // 原生解码成功前不占位动画；解码后 solid 呈现，符合「内容是实心的」原则
              draggable={false}
            />
          )}

          {still.status === 'video' && (
            <video
              src={still.src}
              controls
              playsInline
              preload="metadata"
              className="max-h-[68dvh] w-full bg-black/40"
            />
          )}

          {/* 动态片段：覆盖在静态帧上，松手就卸下来回到静帧 */}
          {motionSrc && playing && (
            <video
              ref={videoRef}
              src={motionSrc}
              playsInline
              autoPlay
              muted={false}
              loop
              onError={() => setMotionError(true)}
              className="absolute inset-0 m-auto max-h-[68dvh] w-full object-contain"
            />
          )}

          {still.status === 'failed' && (
            <div className="flex max-w-sm flex-col items-center gap-2 px-6 py-16 text-center">
              <AlertTriangle className="h-5 w-5 text-warn" />
              <p className="text-[13px] leading-relaxed text-ink-soft">
                {still.reason === 'decode' ? t('preview.heifFail') : t('preview.networkFail')}
              </p>
            </div>
          )}

          {/* 角标：颜色 + 图标 + 文字三合一，色觉缺陷下也能分辨。
              底色走固定的深色半透明，而不是主题令牌——照片本身的明暗不可控，
              浅色主题下「浅底浅字」压在雪山上就是一片看不见的白。 */}
          {/* HEIC 图像序列：浏览器放不了，打个角标引导去系统相册看。
              和下面的动态角标互斥——HEIC 走不到 JPEG 尾部探测那条路。 */}
          {heifSequence && (
            <span
              className={cn(
                'pointer-events-none absolute left-3 top-3 inline-flex items-center gap-1 rounded-full px-2 py-0.5',
                'bg-black/55 text-[10.5px] font-medium tracking-wide text-white ring-1 ring-white/15 backdrop-blur-md',
              )}
            >
              <Sparkles className="h-2.5 w-2.5 text-yank-200" />
              {t('preview.badgeHeicSeq')}
            </span>
          )}
          {hasMotion && (
            <span
              className={cn(
                'pointer-events-none absolute left-3 top-3 inline-flex items-center gap-1 rounded-full px-2 py-0.5',
                'bg-black/55 text-[10.5px] font-medium tracking-wide text-white ring-1 ring-white/15 backdrop-blur-md',
              )}
            >
              {motion.kind === 'live' ? (
                <Radio className="h-2.5 w-2.5 text-yank-200" />
              ) : (
                <Sparkles className="h-2.5 w-2.5 text-yank-200" />
              )}
              {motionBadge}
            </span>
          )}

          {/* 键盘 / 读屏的入口：悬停手势对他们等于不存在 */}
          {hasMotion && (
            <button
              type="button"
              onClick={() => (playing ? stopPlay() : void startPlay())}
              className={cn(
                'absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1',
                'bg-black/50 text-[11px] text-white/90 ring-1 ring-white/10 backdrop-blur-md transition-colors',
                'hover:bg-black/70 hover:text-white',
              )}
              aria-label={playing ? t('preview.stop') : t('preview.play')}
            >
              {busy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : playing ? (
                <Pause className="h-3 w-3" />
              ) : (
                <Play className="h-3 w-3" />
              )}
              {playing ? t('preview.stop') : t('preview.play')}
            </button>
          )}

          {/* 上/下一张：只在确实有邻居时出现，不做「按了没反应」的按钮 */}
          {prevIndex !== undefined && (
            <button
              type="button"
              onClick={() => onIndexChange(prevIndex)}
              aria-label={t('preview.prev')}
              className="absolute left-2 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-full bg-black/40 text-white/85 backdrop-blur-md transition-colors hover:bg-black/65 hover:text-white"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          {nextIndex !== undefined && (
            <button
              type="button"
              onClick={() => onIndexChange(nextIndex)}
              aria-label={t('preview.next')}
              className="absolute right-2 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-full bg-black/40 text-white/85 backdrop-blur-md transition-colors hover:bg-black/65 hover:text-white"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* 信息栏：文件名、大小、手势提示、下载 */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-ink">{file.name}</p>
            <p className="tabular text-[11.5px] text-ink-faint">
              {formatBytes(file.size)}
              {infoHint && <span className="ml-2 text-ink-muted">· {infoHint}</span>}
              {motionError && (
                <span className="ml-2 text-warn">· {t('preview.videoUnsupported')}</span>
              )}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 shrink-0 px-2.5 text-[11.5px]"
            onClick={() => onDownload(index, file.name)}
          >
            <Download className="h-3 w-3" />
            {t('preview.download')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
