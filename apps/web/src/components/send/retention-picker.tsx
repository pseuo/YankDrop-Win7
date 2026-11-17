/** Send 页投放区卡片内的「保留时长」档位选择器（含特权账号的永久保存开关）。 */

import { Clock } from 'lucide-react';
import { retentionLabel } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/* ── 保留时长：档位化，默认 6 小时 ── */
/**
 * 为什么是「一排档位」而不是一个数字输入框：
 * 保留时长直接等于服务器要占用多久的磁盘，是成本决策而不是偏好设置。
 * 让用户随便填一个数，等于把配额闸门交给使用者自己定；
 * 档位化之后，「谁占了多久」在后台是一组可比较的桶。
 *
 * 「永久」单独成一个开关而不是一个档位，因为它需要账号权限：
 * 摆进正常档位里会让所有人以为「点一下就能永久存」，点了才被 403。
 */
export function RetentionPicker({
  options,
  defaultHours,
  value,
  onChange,
  permanent,
  onPermanentChange,
  canPermanent,
}: {
  options: number[];
  defaultHours: number;
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  permanent: boolean;
  onPermanentChange: (v: boolean) => void;
  canPermanent: boolean;
}) {
  const { t } = useI18n();
  // 服务端还没回来时先不渲染：亮一个空白的档位区比不显示更让人困惑
  if (options.length === 0) return null;

  /** 实际生效的档位：未选择时就是服务端默认档（界面要把这一档标出来） */
  const effective = permanent ? null : (value ?? defaultHours);

  return (
    <div className="mt-4 rounded-lg border border-line bg-canvas-raised/40 px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
          <Clock className="h-3 w-3" />
          {t('send.retentionTitle')}
        </span>
        <span className="text-[11px] text-ink-faint">
          {permanent
            ? t('send.retentionPermanent')
            : t('send.retentionAutoDestroy', { duration: retentionLabel(effective) })}
        </span>
      </div>

      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {options.map((hours) => {
          const active = !permanent && effective === hours;
          return (
            <button
              key={hours}
              type="button"
              onClick={() => {
                onChange(hours);
                // 选具体档位即意味着「不要永久」，两个状态互斥
                if (permanent) onPermanentChange(false);
              }}
              className={cn(
                'h-7 rounded-sm border px-2.5 text-[11.5px] transition-colors',
                active
                  ? 'border-yank-400/50 bg-yank-400/12 text-yank-300'
                  : 'border-line bg-wash text-ink-muted hover:border-line-strong hover:text-ink-soft',
              )}
              aria-pressed={active}
            >
              {retentionLabel(hours)}
              {hours === defaultHours && (
                <span className="ml-1 text-[10px] text-ink-faint">
                  {t('send.retentionDefault')}
                </span>
              )}
            </button>
          );
        })}

        {/**
         * 永久选项只对特权账号渲染。
         *
         * 没有权限的人看不到它，而不是看到之后点了报错——
         * 「入口在那」是一种承诺，做不到就别摆出来。
         */}
        {canPermanent && (
          <button
            type="button"
            onClick={() => onPermanentChange(!permanent)}
            className={cn(
              'h-7 rounded-sm border px-2.5 text-[11.5px] transition-colors',
              permanent
                ? 'border-pah-500/50 bg-pah-500/12 text-pah-300'
                : 'border-line bg-wash text-ink-muted hover:border-line-strong hover:text-ink-soft',
            )}
            aria-pressed={permanent}
          >
            {t('send.retentionPermanentOption')}
          </button>
        )}
      </div>

      {/*
        续约这件事必须**提前说**，不能等对方没取到才在记录页发现。
        写清「只能续一次 3 小时」是为了让人在建单时就选对档位，
        而不是靠续约去补——续约是一次例外，不是常规通道。
      */}
      <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
        {permanent ? t('send.retentionPermanentHint') : t('send.retentionHint')}
      </p>
    </div>
  );
}
