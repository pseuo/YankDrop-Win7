import { useCallback, useRef, useState } from 'react';
import { UploadCloud, FolderOpen, FolderTree, Link2, Zap } from 'lucide-react';
import { cn } from '@/lib/cn';
import { formatBytes } from '@yankdrop/shared';
import { Button } from '@/components/ui/button';
import { collectDroppedFiles, filesWithoutPaths, type CollectedFile } from '@/lib/folder-drop';

export interface DropzoneProps {
  /**
   * 选中的文件。带 path 的条目来自目录递归（U5），
   * 不带 path 的是普通选择/粘贴——调用方靠 path 是否为空决定要不要保留结构。
   */
  onFiles: (files: CollectedFile[]) => void;
  /** 触到条目上限时回调，用于提示「只收了前 N 个」 */
  onTruncated?: () => void;
  disabled?: boolean;
  compact?: boolean;
}

/**
 * 投放区：整页最大的可交互面。
 * 支持拖拽、点击、粘贴（Ctrl+V 直接拖文件进来）。
 */
export function Dropzone({ onFiles, onTruncated, disabled, compact }: DropzoneProps) {
  const [over, setOver] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);

  const handleFiles = useCallback(
    (list: FileList | null) => {
      if (!list || list.length === 0) return;
      onFiles(filesWithoutPaths(Array.from(list)));
    },
    [onFiles],
  );

  const onDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current += 1;
    if (!disabled) setOver(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current -= 1;
    if (dragDepth.current <= 0) {
      dragDepth.current = 0;
      setOver(false);
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setOver(false);
    if (disabled) return;
    /**
     * 拖放走 collectDroppedFiles：它才认得目录。
     * `e.dataTransfer.files` 对文件夹只会给出一个 0 字节的空壳条目，
     * 用它会静默丢掉整个目录——用户以为传了，对方什么也收不到。
     */
    void collectDroppedFiles(e.dataTransfer).then(({ files, truncated }) => {
      if (truncated) onTruncated?.();
      if (files.length > 0) onFiles(files);
    });
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length > 0) {
      e.preventDefault();
      onFiles(filesWithoutPaths(files));
    }
  };

  return (
    <div
      data-active={!disabled}
      data-over={over}
      onDragEnter={onDragEnter}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPaste={onPaste}
      onClick={() => !disabled && inputRef.current?.click()}
      onMouseEnter={() => setHint('松手就传，不落地')}
      onMouseLeave={() => setHint(null)}
      role="button"
      tabIndex={0}
      aria-label="拖入文件或点击选择"
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
      className={cn(
        'drop-zone group relative cursor-pointer overflow-hidden rounded-2xl',
        'bg-canvas-raised/40 text-center',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yank-400/40',
        compact ? 'px-6 py-8' : 'px-6 py-16 sm:py-24',
        disabled && 'cursor-not-allowed opacity-55',
      )}
    >
      {/* 拖拽时的光晕 */}
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300',
          over && 'opacity-100',
        )}
        style={{
          background:
            'radial-gradient(ellipse 70% 60% at 50% 40%, var(--color-yank-wash-strong), transparent 70%)',
        }}
      />

      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = '';
        }}
        tabIndex={-1}
      />
      {/**
       * 目录选择器：webkitdirectory 是这套能力唯一的声明式入口。
       * 它选出来的 File 带 webkitRelativePath（形如 `myproj/src/a.ts`），
       * 这里用 filesWithoutPaths 之外的处理，把相对路径带出来。
       */}
      <input
        ref={dirRef}
        type="file"
        multiple
        className="hidden"
        // React 的类型定义里没有 webkitdirectory，用 spread 传自定义属性
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          if (picked.length > 0) {
            onFiles(
              picked.map((file) => ({
                file,
                path: (
                  (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? ''
                ).replace(/^\/+/, ''),
              })),
            );
          }
          e.target.value = '';
        }}
        tabIndex={-1}
      />

      <div className="relative flex flex-col items-center gap-5">
        {/* 图标：静止时轻浮，拖入时放大 */}
        <div
          className={cn(
            'relative grid h-16 w-16 place-items-center rounded-xl',
            'border border-line-strong bg-surface',
            'transition-all duration-300',
            over && 'scale-110 border-yank-400/50 bg-yank-400/10 shadow-[var(--shadow-yank)]',
          )}
        >
          <UploadCloud
            className={cn(
              'h-7 w-7 transition-colors duration-300',
              over ? 'text-yank-300' : 'text-ink-muted group-hover:text-ink-soft',
            )}
            strokeWidth={1.6}
          />
        </div>

        <div className="space-y-2">
          <h2 className="display text-2xl sm:text-[28px] text-ink">
            {over ? '松手，拽过来' : '把文件拽进来'}
          </h2>
          <p className="mx-auto max-w-md text-[13.5px] leading-relaxed text-ink-muted">
            同网直传不经过服务器 · 跨网自动中转 · 中转文件到点自动销毁
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button
            variant="secondary"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              inputRef.current?.click();
            }}
            disabled={disabled}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            选择文件
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              dirRef.current?.click();
            }}
            disabled={disabled}
          >
            <FolderTree className="h-3.5 w-3.5" />
            选文件夹
          </Button>
          <span className="hidden text-ink-faint sm:inline">·</span>
          <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-faint">
            <kbd className="rounded-xs border border-line-strong bg-surface px-1.5 py-0.5 font-mono text-[10.5px]">
              Ctrl
            </kbd>
            <span>+</span>
            <kbd className="rounded-xs border border-line-strong bg-surface px-1.5 py-0.5 font-mono text-[10.5px]">
              V
            </kbd>
            也可以
          </span>
        </div>

        {/* 底部小提示：随 hover 变化，制造一点活泼感 */}
        <div className="h-4">
          <p
            className={cn(
              'flex items-center gap-1.5 font-mono text-[11px] tracking-wide text-ink-faint transition-opacity duration-300',
              hint ? 'opacity-100' : 'opacity-0',
            )}
          >
            <Zap className="h-3 w-3 text-yank-500" />
            {hint}
          </p>
        </div>
      </div>
    </div>
  );
}

/** 紧凑版投放条：用于「已有文件列表」下方继续追加 */
export function DropBar({
  onFiles,
  onTruncated,
  disabled,
}: {
  onFiles: (f: CollectedFile[]) => void;
  onTruncated?: () => void;
  disabled?: boolean;
}) {
  const [over, setOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div
      data-over={over}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        // 与 Dropzone 同理：文件夹只能通过 entry 读，直接读 files 会静默丢整个目录
        void collectDroppedFiles(e.dataTransfer).then(({ files, truncated }) => {
          if (truncated) onTruncated?.();
          if (files.length > 0) onFiles(files);
        });
      }}
      onClick={() => !disabled && inputRef.current?.click()}
      className={cn(
        'flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-3',
        'text-[13px] text-ink-muted transition-all duration-200',
        over
          ? 'border-yank-400 bg-yank-400/8 text-yank-300'
          : 'border-line-strong hover:border-line-strong hover:bg-white/[0.03]',
        disabled && 'pointer-events-none opacity-50',
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) onFiles(filesWithoutPaths(Array.from(e.target.files)));
          e.target.value = '';
        }}
      />
      <Link2 className="h-3.5 w-3.5" />
      继续添加文件（文件夹也可以直接拖进来）
    </div>
  );
}

/** 文件行：等宽大小 + 去除按钮；带 path 时显示所在目录，避免同名文件看起来是重复 */
export function FileRow({
  name,
  size,
  mime,
  path,
  onRemove,
}: {
  name: string;
  size: number;
  mime?: string;
  /** 目录相对路径（U5）。为空表示没有目录结构 */
  path?: string;
  onRemove?: () => void;
}) {
  const dir = path && path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  return (
    <div className="group flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-white/[0.035]">
      <FileGlyph name={name} mime={mime} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium text-ink">{name}</p>
        <p className="tabular truncate text-[11.5px] text-ink-faint">
          {dir && <span className="text-ink-faint/70">{dir}</span>}
          {formatBytes(size)}
        </p>
      </div>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`移除 ${name}`}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-xs text-ink-faint opacity-0 transition-all hover:bg-danger/15 hover:text-danger group-hover:opacity-100"
        >
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6 6 18M6 6l12 12" strokeLinecap="round" />
          </svg>
        </button>
      )}
    </div>
  );
}

const EXT_TONE: Record<string, string> = {
  video: 'text-pah-400 bg-pah-500/12',
  image: 'text-info bg-info/12',
  audio: 'text-yank-300 bg-yank-400/12',
  pdf: 'text-danger bg-danger/12',
  archive: 'text-warn bg-warn/12',
  code: 'text-ok bg-ok/12',
};

export function FileGlyph({ name, mime }: { name: string; mime?: string }) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const kind =
    mime?.startsWith('video') ? 'video'
    : mime?.startsWith('image') ? 'image'
    : mime?.startsWith('audio') ? 'audio'
    : ext === 'pdf' ? 'pdf'
    : ['zip', 'rar', '7z', 'tar', 'gz'].includes(ext) ? 'archive'
    : ['ts', 'tsx', 'js', 'json', 'py', 'go', 'rs', 'md'].includes(ext) ? 'code'
    : 'file';

  const tone = EXT_TONE[kind] ?? 'text-ink-muted bg-white/[0.06]';
  const label = (ext || 'file').slice(0, 4).toUpperCase();

  return (
    <span
      className={cn(
        'tabular grid h-8 w-8 shrink-0 place-items-center rounded-sm',
        'text-[9px] font-semibold tracking-tight',
        tone,
      )}
      aria-hidden
    >
      {label}
    </span>
  );
}
