/** Send 页投放区卡片内的「收件人与留言」面板（A1 定向链接 / A2 留言 / A5 常用收件人）。 */

import { MessageSquare, UserRound } from 'lucide-react';
import { NOTE_MAX_LENGTH, type RecentRecipient } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { Input, Textarea } from '@/components/ui/input';

/* ── 收件人与留言（A1 / A2 / A5）── */
/**
 * 三件事放在同一块，因为它们回答同一个问题：**这条链接是给谁看的**。
 *
 * 三个刻意的取舍：
 * 1. **留言在上、收件人在下**。留言是几乎人人会用的一句话（「这是第三版」），
 *    而「只给指定的人」是少数场景的增强项，不该抢第一眼。
 * 2. **定向开关默认关**。它一旦打开，对方就必须登录才能取——这条代价必须在
 *    勾选的那一刻就说清楚，而不是等对方打开链接才发现要先注册。
 * 3. **常用收件人只回填不代填**。点一下只是把邮箱塞进输入框，
 *    发不发、发什么仍然由用户决定（自动发是另一个产品）。
 */
export function RecipientPanel({
  note,
  onNoteChange,
  recipientEmail,
  onRecipientEmailChange,
  recipientOnly,
  onRecipientOnlyChange,
  recent,
  canUseRecipient,
}: {
  note: string;
  onNoteChange: (v: string) => void;
  recipientEmail: string;
  onRecipientEmailChange: (v: string) => void;
  recipientOnly: boolean;
  onRecipientOnlyChange: (v: boolean) => void;
  recent: RecentRecipient[];
  canUseRecipient: boolean;
}) {
  const { t } = useI18n();
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail.trim());
  /**
   * 勾了定向却没填邮箱：这是**必然失败**的组合（服务端会 400）。
   * 与其让他点了发送才被拒，不如在这里就把状态说清楚。
   */
  const missingEmail = recipientOnly && !emailValid;

  return (
    <div className="mt-4 space-y-3 rounded-lg border border-line bg-canvas-raised/40 px-4 py-3">
      {/* ── A2 留言 ── */}
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
            <MessageSquare className="h-3 w-3" />
            {t('send.noteLabel')}
            <span className="text-[11px] text-ink-faint">{t('send.optional')}</span>
          </span>
          <span className="tabular text-[10.5px] text-ink-faint">
            {note.length}/{NOTE_MAX_LENGTH}
          </span>
        </div>
        <Textarea
          value={note}
          maxLength={NOTE_MAX_LENGTH}
          onChange={(e) => onNoteChange(e.target.value)}
          placeholder={t('send.notePlaceholder')}
          className="min-h-[56px] text-[12.5px]"
        />
        <p className="text-[11px] leading-relaxed text-ink-faint">
          {t('send.noteHint')}
        </p>
      </div>

      {/* ── A1 / A5 收件人 ── */}
      <div className="space-y-1.5 border-t border-line/60 pt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
            <UserRound className="h-3 w-3" />
            {t('send.recipientLabel')}
            <span className="text-[11px] text-ink-faint">{t('send.optional')}</span>
          </span>
          {/* 常用收件人：本人历史去重，一键回填。不做成通讯录，所以只给最近几个 */}
          {canUseRecipient && recent.length > 0 && (
            <span className="text-[10.5px] text-ink-faint">{t('send.recipientFillHint')}</span>
          )}
        </div>

        <Input
          type="email"
          value={recipientEmail}
          maxLength={160}
          placeholder={t('send.recipientPlaceholder')}
          onChange={(e) => onRecipientEmailChange(e.target.value)}
          className="text-[12.5px]"
        />

        {canUseRecipient && recent.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {recent.map((r) => (
              <button
                key={r.email}
                type="button"
                onClick={() => onRecipientEmailChange(r.email)}
                title={t('send.recipientRecentTitle', { count: r.sendCount })}
                className={cn(
                  'max-w-full truncate rounded-sm border px-2 py-1 text-[10.5px] transition-colors',
                  recipientEmail.trim().toLowerCase() === r.email.toLowerCase()
                    ? 'border-yank-400/50 bg-yank-400/12 text-yank-300'
                    : 'border-line text-ink-muted hover:border-line-strong hover:text-ink-soft',
                )}
              >
                {r.email}
              </button>
            ))}
          </div>
        )}

        {/**
         * 定向开关（A1）：默认关，且必须由用户显式勾选。
         *
         * 关掉的位置是**默认值**，不是隐藏——把入口藏起来会让这个功能等于不存在；
         * 而默认打开则会毁掉规格里「零安装接收：打开链接就能收」那条硬承诺。
         */}
        <label
          className={cn(
            'mt-1 flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 transition-colors',
            recipientOnly
              ? 'border-pah-500/40 bg-pah-500/[0.07]'
              : 'border-line bg-wash hover:border-line-strong',
          )}
        >
          <input
            type="checkbox"
            checked={recipientOnly}
            disabled={!canUseRecipient}
            onChange={(e) => onRecipientOnlyChange(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-pah-500"
          />
          <span className="min-w-0">
            <span className="block text-[12px] text-ink-soft">
              {t('send.recipientOnlyLabel')}
              {!canUseRecipient && (
                <span className="ml-1 text-[10.5px] text-ink-faint">
                  {t('send.recipientOnlyNeedsLogin')}
                </span>
              )}
            </span>
            <span className="mt-0.5 block text-[10.5px] leading-relaxed text-ink-faint">
              {recipientOnly
                ? t('send.recipientOnlyOnHint')
                : t('send.recipientOnlyOffHint')}
            </span>
          </span>
        </label>

        {missingEmail && (
          <p className="rounded-sm border border-warn/25 bg-warn/[0.07] px-2 py-1.5 text-[10.5px] leading-relaxed text-warn">
            {t('send.recipientEmailRequired')}
          </p>
        )}
      </div>
    </div>
  );
}
