import { cn } from '@/lib/cn';
import type { TransferStatus } from '@yankdrop/shared';

const TONE: Record<TransferStatus, { dot: string; text: string; label: string }> = {
  pending: { dot: 'bg-info', text: 'text-info', label: '待接收' },
  connecting: { dot: 'bg-warn', text: 'text-warn', label: '正在打通' },
  transferring: { dot: 'bg-yank-400', text: 'text-yank-300', label: '传输中' },
  completed: { dot: 'bg-ok', text: 'text-ok', label: '已完成' },
  expired: { dot: 'bg-ink-faint', text: 'text-ink-muted', label: '已过期' },
  failed: { dot: 'bg-danger', text: 'text-danger', label: '失败' },
  canceled: { dot: 'bg-ink-faint', text: 'text-ink-muted', label: '已取消' },
};

export function StatusDot({
  status,
  showLabel = true,
  className,
}: {
  status: TransferStatus;
  showLabel?: boolean;
  className?: string;
}) {
  const tone = TONE[status];
  const animated = status === 'connecting' || status === 'transferring';

  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <span className="relative grid h-2 w-2 place-items-center">
        {animated && (
          <span
            className={cn('absolute inset-0 animate-ping rounded-full opacity-60', tone.dot)}
          />
        )}
        <span className={cn('h-1.5 w-1.5 rounded-full', tone.dot)} />
      </span>
      {showLabel && (
        <span className={cn('text-[12.5px] font-medium', tone.text)}>{tone.label}</span>
      )}
    </span>
  );
}

/** 选路标识：直传=拽青，中转=啪橙 */
export function ModeChip({ mode, className }: { mode: 'lan' | 'relay'; className?: string }) {
  const isLan = mode === 'lan';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-sm border px-1.5 py-0.5',
        'font-mono text-[10.5px] uppercase tracking-wider',
        isLan
          ? 'border-yank-400/25 bg-yank-400/10 text-yank-300'
          : 'border-pah-500/25 bg-pah-500/10 text-pah-300',
        className,
      )}
    >
      {isLan ? (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" aria-hidden>
          <path d="M1 6h10M7 2l4 4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" aria-hidden>
          <path d="M6 1v10M2 5l4-4 4 4M2 7l4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      {isLan ? '直传' : '中转'}
    </span>
  );
}
