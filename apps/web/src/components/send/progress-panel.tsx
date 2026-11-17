/** Send 页投放区卡片内的「传输进度面板」（真实字节进度 / 速度 / 降级与续传标记 / 取消）。 */

import { X } from 'lucide-react';
import { formatBytes } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import type { TransferProgressView } from '@/hooks/use-transfer-flow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';

/* ── 传输进度面板：字节在动，用户才知道没卡死 ── */
export function TransferProgressPanel({
  view,
  onCancel,
}: {
  view: TransferProgressView;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const percent = Math.round(view.ratio * 100);
  const settling = view.stage === 'signaling' || view.stage === 'connecting' || view.stage === 'creating';

  return (
    <div className="mt-4 rounded-lg border border-line bg-canvas-raised px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[13px] font-semibold text-ink">
              {view.currentFileName || t('send.preparing')}
            </p>
            {view.degraded && <Badge tone="pah">{t('send.degradedRelay')}</Badge>}
            {view.resumedBytes > 0 && (
              <Badge tone="neutral">
                {t('send.resumedBadge', { size: formatBytes(view.resumedBytes) })}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">{view.message}</p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
          className="shrink-0 text-ink-faint hover:text-danger"
        >
          <X className="h-3.5 w-3.5" />
          {t('action.cancel')}
        </Button>
      </div>

      <div className="mt-3 space-y-1.5">
        <Progress
          value={percent}
          tone={view.degraded ? 'pah' : 'yank'}
          className="h-1.5"
          striped={settling}
        />
        <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
          <span className="tabular">
            {formatBytes(view.bytesDone)} / {formatBytes(view.totalBytes)}
          </span>
          <span className="tabular text-ink-muted">
            {view.bytesPerSecond > 0 ? `${formatBytes(view.bytesPerSecond)}/s` : '—'}
            {!settling && ` · ${percent}%`}
          </span>
        </div>
      </div>
    </div>
  );
}
