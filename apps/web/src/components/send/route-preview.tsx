/** Send 页投放区卡片内的「选路预览」（直传 / 中转预期、出口与内网 IP、中转配额预警）。 */

import { Gauge, Globe2, Radio, ShieldCheck } from 'lucide-react';
import { formatBytes, RELAY_QUOTA_DEFAULTS } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import type { CollectedFile } from '@/lib/folder-drop';
import type { RouteCapability } from '@/lib/route-probe';
import { Badge } from '@/components/ui/badge';

/* ── 选路预览：让「它替你判断」这件事可见 ── */
/**
 * 这一块现在讲的是**后台会怎么传**，而不是「这条链接走哪条路」。
 *
 * 两阶段下链接与字节是分开的两件事：链接一律立刻生效（就是个接收码），
 * 而字节走直传还是中转由后台决定、且会随时降级。所以这里描述的是前者对后者的
 * 预期，并且必须写明「没等到人会自动改走中转」——否则用户会以为选了直传
 * 就一定不经过服务器。
 */
export function RoutePreview({
  capability,
  probing,
  files,
}: {
  capability: RouteCapability | null;
  probing: boolean;
  files: CollectedFile[];
}) {
  const { t } = useI18n();
  if (probing) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-line bg-canvas-raised px-4 py-3">
        <span className="relative flex h-2 w-2">
          <span className="absolute inset-0 animate-ping rounded-full bg-warn opacity-70" />
          <span className="h-2 w-2 rounded-full bg-warn" />
        </span>
        <p className="text-[12.5px] text-ink-muted">{t('send.probing')}</p>
      </div>
    );
  }

  if (!capability) return null;

  /**
   * 「你这边具备直传条件」= 有内网地址或拿到了公网出口。
   * 注意它只说明**你这端**没问题，对方是否同网要等他真的进来才知道。
   */
  const canDirect = capability.webrtc && (capability.localIps.length > 0 || Boolean(capability.publicIp));

  /**
   * 中转配额预警。
   *
   * 直传预期成立时不必提示：真直传成功的字节不上服务器，配额与它无关。
   * 但降级是可能的，所以文案里仍要给「真被拒了怎么办」的出路。
   */
  const totalBytes = files.reduce((s, f) => s + f.file.size, 0);
  const oversizeFile = files.find((f) => f.file.size > RELAY_QUOTA_DEFAULTS.maxFileSize);
  const oversizeRoom = totalBytes > RELAY_QUOTA_DEFAULTS.maxRoomBytes;
  const showQuota = !canDirect && (Boolean(oversizeFile) || oversizeRoom);

  return (
    <div
      className={cn(
        'rounded-lg border px-4 py-3',
        canDirect ? 'border-yank-400/25 bg-yank-400/[0.05]' : 'border-pah-500/25 bg-pah-500/[0.05]',
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-sm',
            canDirect ? 'bg-yank-400/15 text-yank-300' : 'bg-pah-500/15 text-pah-300',
          )}
        >
          {canDirect ? <Radio className="h-3.5 w-3.5" /> : <Globe2 className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[13px] font-semibold text-ink">
              {canDirect ? t('send.routeDirectTitle') : t('send.routeRelayTitle')}
            </p>
            <Badge tone={canDirect ? 'yank' : 'pah'}>
              {canDirect ? t('send.routeDirectBadge') : t('send.routeRelayBadge')}
            </Badge>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
            {canDirect ? t('send.routeDirectDesc') : t('send.routeRelayDesc')}
          </p>

          {showQuota && (
            <p className="mt-2 flex items-start gap-1.5 rounded-sm border border-warn/25 bg-warn/[0.07] px-2 py-1.5 text-[11.5px] leading-relaxed text-warn">
              <ShieldCheck className="mt-px h-3 w-3 shrink-0" />
              <span>
                {oversizeFile
                  ? t('send.quotaFileDesc', {
                      name: oversizeFile.file.name,
                      size: formatBytes(RELAY_QUOTA_DEFAULTS.maxFileSize),
                    })
                  : t('send.quotaRoomDesc', {
                      size: formatBytes(totalBytes),
                      limit: formatBytes(RELAY_QUOTA_DEFAULTS.maxRoomBytes),
                    })}
                {t('send.quotaAdvice')}
              </span>
            </p>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Gauge className="h-3 w-3 text-ink-faint" />
            {capability.publicIp && (
              <code className="tabular rounded-xs bg-yank-400/10 px-1.5 py-0.5 text-[10.5px] text-yank-300">
                {t('send.egressIp', { ip: capability.publicIp })}
              </code>
            )}
            {capability.localIps.slice(0, 3).map((ip) => (
              <code
                key={ip}
                className="tabular rounded-xs bg-wash-strong px-1.5 py-0.5 text-[10.5px] text-ink-soft"
              >
                {ip}
              </code>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
