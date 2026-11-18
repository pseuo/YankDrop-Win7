/**
 * 提取码输入页（U6）。
 *
 * 刻意只显示 fileCount 与 totalBytes：让接收方判断「值不值得去问提取码」，
 * 又不泄露任何内容信息。这也是把 files 置空后仍然保留 fileCount 的原因。
 */
import { useState } from 'react';
import { Clock, Lock } from 'lucide-react';
import { formatBytes, formatRemaining, type Transfer } from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useUnlockTransfer } from '@/hooks/use-transfers';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { toast } from 'sonner';

export function LockedGate({
  transfer,
  onUnlock,
}: {
  transfer: Transfer;
  /**
   * 解锁成功后把提取码交回给页面。
   *
   * 为什么需要回传：端到端加密的链接，提取码**同时是解密口令**——
   * 解密必须发生在浏览器里（服务器没有明文），所以页面得留着这串字。
   * 它只在页面内存里，不落盘、不进 URL。
   */
  onUnlock?: (pin: string) => void;
}) {
  const { t } = useI18n();
  const [pin, setPin] = useState('');
  const unlock = useUnlockTransfer(transfer.code);

  return (
    <div className="mx-auto max-w-md py-12">
      <div className="card-surface animate-yank-in rounded-xl p-7 text-center">
        <span className="mx-auto grid h-11 w-11 place-items-center rounded-lg bg-warn/12 text-warn">
          <Lock className="h-5 w-5" />
        </span>
        <h1 className="display mt-4 text-2xl text-ink">{t('receive.lockedTitle')}</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
          {t('receive.lockedDesc')}
        </p>

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-[12px] text-ink-faint">
          <span className="tabular">{t('receive.fileCount', { count: transfer.fileCount })}</span>
          <span>·</span>
          <span className="tabular">{formatBytes(transfer.totalBytes)}</span>
          {transfer.expiresAt && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1 text-pah-300/80">
                <Clock className="h-2.5 w-2.5" />
                {formatRemaining(transfer.expiresAt)}
              </span>
            </>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const clean = pin.trim();
            if (!clean) {
              toast.error(t('receive.pinRequired'));
              return;
            }
            unlock.mutate(clean);
            onUnlock?.(clean);
          }}
          className="mt-5 space-y-3"
        >
          <input
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder={t('receive.extractPlaceholder')}
            autoFocus
            maxLength={12}
            className={cn(
              'h-14 w-full rounded-lg border border-line bg-canvas px-4 text-center',
              'text-xl tracking-[0.2em] text-ink placeholder:tracking-normal placeholder:text-ink-faint',
              'transition-colors hover:border-line-strong',
              'focus:border-pah-500/50 focus:outline-none focus:ring-2 focus:ring-pah-500/15',
            )}
          />
          <Button type="submit" variant="pah" size="lg" block loading={unlock.isPending}>
            {t('receive.unlock')}
          </Button>
        </form>

        <p className="mt-4 text-[11.5px] leading-relaxed text-ink-faint">
          {t('receive.pinHint')}
        </p>
      </div>
    </div>
  );
}
