/**
 * 收件后的「存到哪、怎么存」引导。
 *
 * 为什么需要它：
 * 接收方是零安装的普通用户，`.download` 触发的是浏览器原生下载，文件落到哪
 * 由操作系统决定——iOS 落到「文件 App 的下载项」、Android 落到「下载」文件夹，
 * 图片还要手动才能进相册。用户点了「下载」之后最常问的就是「文件去哪了」，
 * 而这一步恰好是我们唯一能当场说清楚的机会。
 *
 * 三条约束：
 * 1. 桌面端整块不渲染：那边下载去向是常识，弹这个只是噪音。
 * 2. 按文件类型分流文案：有图片/视频才提相册，纯文档只说文件 App / 下载文件夹。
 * 3. 只说动作，不承诺「已存好」——下载是浏览器发起的，我们不能假装知道结果。
 */
import { FolderOpen, Image as ImageIcon, Info } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import {
  detectSavePlatform,
  hasMediaFiles,
  saveHintKeys,
  type SavePlatform,
} from '@/lib/save-hint';

export interface SaveToDeviceHintProps {
  files: Array<{ name: string; mime?: string }>;
}

export function SaveToDeviceHint({ files }: SaveToDeviceHintProps) {
  const { t } = useI18n();
  const platform =
    typeof navigator === 'undefined'
      ? ('desktop' as SavePlatform)
      : detectSavePlatform(navigator.userAgent, navigator.maxTouchPoints);
  if (platform === 'desktop' || files.length === 0) return null;

  const hasMedia = hasMediaFiles(files);
  const keys = saveHintKeys(platform, hasMedia);

  return (
    <div className="rounded-lg border border-line bg-canvas-raised/60 px-4 py-3">
      <div className="flex items-center gap-2 text-ink">
        {hasMedia ? (
          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-yank-400" />
        ) : (
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-yank-400" />
        )}
        <p className="text-[12.5px] font-medium">
          {t(hasMedia ? 'receive.saveHint.title' : 'receive.saveHint.titleFile')}
        </p>
      </div>
      <ul className="mt-2 space-y-1.5">
        {keys.map((key) => (
          <li key={key} className="flex items-start gap-2 text-[11.5px] leading-relaxed text-ink-muted">
            <Info className="mt-0.5 h-3 w-3 shrink-0 text-ink-faint" />
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
