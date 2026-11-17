/** Send 页的「文本快传」编辑区（B 组：替代文件投放区出现，甩一段文本 / 链接）。 */

import { ArrowRight, X } from 'lucide-react';
import { formatBytes, TEXT_MAX_LENGTH } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';

/* ── 文本快传（B 组）：甩一段文本 / 链接 ── */

/**
 * 文本编辑区。
 *
 * 三处刻意的不做：
 * 1. **不自动识别 URL 并做预览**：自动把链接变成卡片意味着要抓取目标页面，
 *    那是「服务端替用户访问一个陌生 URL」——与「我们不碰你的内容」相冲突。
 * 2. **不做 Markdown 预览**：这条通道的定位是「甩一段东西过去」，
 *    排版是收件方自己的事。
 * 3. **不给语法高亮**：同上。粘进来的代码片段原样保存、原样展示，
 *    才不会出现「看着对、复制出来错」。
 */
export function TextComposer({
  value,
  onChange,
  onCancel,
  onSend,
  busy,
}: {
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSend: () => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const bytes = new TextEncoder().encode(value).byteLength;
  const tooLong = value.length > TEXT_MAX_LENGTH;
  const empty = value.trim().length === 0;

  return (
    <div className="card-surface rounded-2xl p-5">
      <div className="mb-3 flex items-end justify-between">
        <div>
          <p className="eyebrow">{t('send.textTitle')}</p>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            {t('send.textDesc')}
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={onCancel} className="text-ink-faint hover:text-ink-soft">
          <X className="h-3.5 w-3.5" />
          {t('action.cancel')}
        </Button>
      </div>

      <Textarea
        autoFocus
        placeholder={t('send.textPlaceholder')}
        value={value}
        rows={8}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-[12.5px] leading-relaxed"
      />

      <div className="mt-2 flex items-center justify-between gap-3">
        <p
          className={cn(
            'text-[11px] tabular',
            tooLong ? 'text-danger' : 'text-ink-faint',
          )}
        >
          {t('send.textCounter', {
            count: value.length,
            max: TEXT_MAX_LENGTH,
            size: formatBytes(bytes),
          })}
          {tooLong && t('send.textOverLimit')}
        </p>
        <Button
          variant="primary"
          size="sm"
          disabled={empty || tooLong || busy}
          loading={busy}
          onClick={onSend}
        >
          {t('send.send')}
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
        {t('send.textRelayNote')}
      </p>
    </div>
  );
}
