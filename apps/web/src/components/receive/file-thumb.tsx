/**
 * 收件页文件列表里的缩略图。
 *
 * 只给「浏览器能自己画出来」的位图开缩略图：JPEG / PNG / GIF / WebP / APNG / AVIF / BMP。
 * 这有一个顺带的收益——GIF / 动态 WebP / APNG 在列表里就会自己动，
 * 不用像动态照片那样点进灯箱、悬停才播（那是容器格式，浏览器无从下手）。
 *
 * HEIC / 视频刻意不开：HEIC 要拉 2 MB 的 WASM 才能解一张，列表里几十张图会把
 * 主线程和流量一起吃光；视频首帧也得把文件拖下来。这两类保留文件类型图标，
 * 点一下进灯箱看——那里按需解码、还带缓存。
 *
 * 通行证由外部传一个「带缓存的 resolver」进来：定向链接下换一次 pass 就够了，
 * 不能每张缩略图都换一次（列表里几十张就是几十次请求）。
 */
import { useEffect, useState } from 'react';
import { FileGlyph } from '@/components/dropzone';
import { useI18n } from '@/lib/i18n';
import { relayPreviewUrl } from '@/lib/media';
import { cn } from '@/lib/cn';

interface FileThumbProps {
  code: string;
  index: number;
  name: string;
  mime?: string;
  /** 是否允许出缩略图；false 时退回文件类型图标 */
  enabled: boolean;
  /** 换通行证的回调，调用方保证它内部缓存（多次调用只换一次） */
  getPass: () => Promise<string | undefined>;
  /** 点击缩略图打开灯箱 */
  onOpen: () => void;
}

export function FileThumb({
  code,
  index,
  name,
  mime,
  enabled,
  getPass,
  onOpen,
}: FileThumbProps) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setSrc(null);
    setFailed(false);
    void getPass()
      .then((pass) => {
        if (alive) setSrc(relayPreviewUrl(code, index, pass));
      })
      .catch(() => {
        // 换不到 pass 也别让列表崩掉：静默退回图标，点开预览时那条路径会明确报错
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [enabled, code, index, getPass]);

  const label = t('receive.previewFile', { name });

  if (!enabled || failed || !src) {
    return <FileGlyph name={name} mime={mime} />;
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      className={cn(
        'relative block h-10 w-10 shrink-0 overflow-hidden rounded-sm',
        'bg-wash-strong ring-1 ring-line/60 transition-opacity hover:opacity-80',
      )}
    >
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(true)}
        className="h-full w-full object-cover"
      />
    </button>
  );
}
