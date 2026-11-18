/** Send 页投放区卡片内的「链接保护」面板（U6：提取码 / 下载次数上限，默认收起）。 */

import { Lock, ShieldCheck } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { Input, Label } from '@/components/ui/input';

/* ── 链接保护（U6）：默认收起，展开才出现输入框 ── */
export function ShareGuard({
  open,
  onToggle,
  pin,
  onPinChange,
  e2ee,
  onE2eeChange,
  maxDownloads,
  onMaxDownloadsChange,
}: {
  open: boolean;
  onToggle: () => void;
  pin: string;
  onPinChange: (v: string) => void;
  /** 端到端加密：提取码同时就是解密口令 */
  e2ee: boolean;
  onE2eeChange: (v: boolean) => void;
  maxDownloads: string;
  onMaxDownloadsChange: (v: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mt-4 rounded-lg border border-line bg-canvas-raised/40 px-4 py-3">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
          <Lock className="h-3 w-3" />
          {t('send.lockTitle')}
          <span className="text-[11px] text-ink-faint">{t('send.optional')}</span>
        </span>
        <span className="shrink-0 text-[11.5px] text-ink-faint">
          {open ? t('send.collapse') : t('send.expand')}
        </span>
      </button>

      {open && (
        <div className="animate-pop-in mt-3 space-y-3 border-t border-line/60 pt-3">
          {/*
            为什么提示「单独告诉对方」：
            提取码和链接写进同一条消息，等于把钥匙和锁放在一个信封里——
            这条通道的保护就白设了。这是产品文案必须说清的事，不是用户自己该想到的。
          */}
          <div className="space-y-1.5">
            <Label htmlFor="share-pin">{t('send.pinLabel')}</Label>
            <Input
              id="share-pin"
              value={pin}
              maxLength={12}
              placeholder={t('send.pinPlaceholder')}
              onChange={(e) => onPinChange(e.target.value)}
            />
            <p className="text-[11px] leading-relaxed text-ink-faint">
              {t('send.pinHint')}
            </p>
          </div>

          {/*
            端到端加密开关。

            为什么它要挂在「链接保护」里而不是单独一栏：
            开启它就意味着**必须**有提取码（没有口令就没法加密），
            两者是同一件事的两面，分开放会让用户配出「加密但没口令」的矛盾状态。
          */}
          <div className="space-y-1.5">
            <button
              type="button"
              role="switch"
              aria-checked={e2ee}
              onClick={() => onE2eeChange(!e2ee)}
              className="flex w-full items-center justify-between gap-3 rounded-md border border-line bg-canvas-raised/40 px-3 py-2 text-left transition-colors hover:border-line-strong"
            >
              <span className="flex items-center gap-1.5 text-[12.5px] text-ink">
                <ShieldCheck className="h-3 w-3" />
                {t('send.e2eeLabel')}
              </span>
              <span
                className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                  e2ee ? 'bg-pah-500' : 'bg-line-strong'
                }`}
              >
                <span
                  className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-transform ${
                    e2ee ? 'translate-x-3.5' : 'translate-x-0.5'
                  }`}
                />
              </span>
            </button>
            <p className="text-[11px] leading-relaxed text-ink-faint">{t('send.e2eeHint')}</p>
            {e2ee && !pin.trim() && (
              <p className="text-[11px] leading-relaxed text-warn">{t('send.e2eeNeedPin')}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="share-max">{t('send.maxDownloadsLabel')}</Label>
            <Input
              id="share-max"
              type="number"
              min={1}
              max={1000}
              value={maxDownloads}
              placeholder={t('send.maxDownloadsPlaceholder')}
              onChange={(e) => onMaxDownloadsChange(e.target.value)}
            />
            <p className="text-[11px] leading-relaxed text-ink-faint">
              {t('send.maxDownloadsHint')}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
