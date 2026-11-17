/** Send 页投放区下方的「首访者说明」折叠卡（O6：把不上传 / 到点销毁的 FAQ 写进首屏）。 */

import { useState } from 'react';
import { useI18n } from '@/lib/i18n';

/* ── 首访者说明：把「不上传 / 到点销毁」这两个卖点写进产品首屏 ── */
export function FirstVisitNote() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <div className="card-surface rounded-xl px-4 py-3.5 text-left">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[12.5px] text-ink-soft">
          <span className="font-semibold text-ink">{t('send.firstVisitTitle')}</span>{' '}
          {t('send.firstVisitSummary')}
        </p>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="shrink-0 text-[11.5px] text-ink-faint transition-colors hover:text-ink-soft"
          aria-expanded={open}
        >
          {open ? t('send.collapse') : t('send.howItWorks')}
        </button>
      </div>

      {open && (
        <dl className="animate-pop-in mt-3 space-y-2.5 border-t border-line/60 pt-3">
          <div>
            <dt className="text-[12px] font-medium text-ink">{t('send.faqFilesQ')}</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              {t('send.faqFilesA')}
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">{t('send.faqSignupQ')}</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              {t('send.faqSignupA')}
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">{t('send.faqDestroyQ')}</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              {t('send.faqDestroyA')}
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">{t('send.faqAbuseQ')}</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              {t('send.faqAbuseA')}
            </dd>
          </div>
        </dl>
      )}
    </div>
  );
}
