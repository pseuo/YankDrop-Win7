/** Send 页的「发送结果」弹窗（接收码 / 二维码 / 上传进度 / 公网模式的带锁重发提示）。 */

import { useState } from 'react';
import { Check, Copy, KeyRound, Lock, RotateCw, Share2, ShieldCheck, X } from 'lucide-react';
import { formatBytes, formatRemaining, type Transfer } from '@yankdrop/shared';
import { useI18n } from '@/lib/i18n';
import type { TransferProgressView } from '@/hooks/use-transfer-flow';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { QrCode } from '@/components/qr-code';

/* ── 成功弹窗：把接收码做成可分享的主视觉 ── */
/**
 * 发送结果弹窗。
 *
 * `showPublicLockPrompt` 是**唯一**按运行模式分叉的地方（公网 vs 内部）：
 * 内部工具里同事互传，信任由组织保证，「谁拿到都能取」是正常状态，提醒是噪音；
 * 公网模式下这句话是真信息——链接会被转发、会被贴进群，而收件人是陌生人。
 */
export function SendResultDialog({
  result,
  progress,
  pickedUp,
  onCancel,
  onClose,
  showPublicLockPrompt = false,
  canLockedResend = false,
  onLockedResend,
  onDirectRetry,
}: {
  result: Transfer | null;
  /** 后台传输的真实进展：链接先给出去，字节还在路上 */
  progress?: TransferProgressView;
  /**
   * 对方已取件（SSE 实时推来）。
   *
   * 为什么单独传：它是**对端**的动作，不是本端的进展。
   * 「发出去了」和「对方收到了」是两件事，混进同一张徽标里说，
   * 会让用户以为文件已经躺在对方桌面上——那正是「你倒是快点啊」的由来。
   */
  pickedUp?: { recipientLabel: string; at: string } | null;
  onCancel?: () => void;
  onClose: () => void;
  /** 公网模式：主动提示「谁拿到都能取」并给出加锁入口 */
  showPublicLockPrompt?: boolean;
  /** 是否还能重发（只在公网 + 未设提取码 + 文件还在手上时为 true） */
  canLockedResend?: boolean;
  onLockedResend?: () => void;
  onDirectRetry?: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const shareUrl = result ? `${window.location.origin}/receive/${result.code}` : '';

  /**
   * 后台还在传时的状态。
   *
   * 为什么弹窗要关心它：链接是在**字节还没传完**的时候交出去的，
   * 用户此刻就停在这个弹窗上。如果这里只说「已就绪」，
   * 对方扫码进来会看到「文件还没传完」，而发送方却以为早就好了。
   *
   * `settled` 为真才表示这条链接真的可以取件了。
   */
  const stage = progress?.stage ?? 'done';
  const inFlight = !['idle', 'done', 'error'].includes(stage);
  const failed = stage === 'error';
  const settling = stage === 'signaling' || stage === 'connecting' || stage === 'creating';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      toast.success(t('send.linkCopiedToast'));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('send.copyFailedToast'));
    }
  };

  const share = async () => {
    if (!result) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: t('send.shareTitle'),
          text: t('send.shareText', { count: result.files.length }),
          url: shareUrl,
        });
      } catch {
        /* 用户取消 */
      }
    } else {
      void copy();
    }
  };

  return (
    <Dialog open={Boolean(result)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        {result && (
          <>
            <DialogHeader>
              <div className="mb-2 flex items-center gap-2">
                {/**
                 * 图标与徽章都跟着**真实进展**走，而不是「建单成功」就画个勾。
                 *
                 * 两阶段之后，弹窗出现的时刻字节通常还在路上。这时候画对勾
                 * 会让发送方以为已经好了、转头就走——而对方扫码会看到「还没传完」。
                 */}
                {failed ? (
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-danger/15 text-danger">
                    <X className="h-4 w-4" strokeWidth={3} />
                  </span>
                ) : inFlight ? (
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-warn/15 text-warn">
                    <span className="relative flex h-2 w-2">
                      <span className="absolute inset-0 animate-ping rounded-full bg-warn opacity-70" />
                      <span className="h-2 w-2 rounded-full bg-warn" />
                    </span>
                  </span>
                ) : (
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-ok/15 text-ok">
                    <Check className="h-4 w-4" strokeWidth={3} />
                  </span>
                )}
                <Badge tone={failed ? 'danger' : result.mode === 'lan' ? 'yank' : 'pah'}>
                  {failed
                    ? t('send.statusFailed')
                    : inFlight
                      ? t('send.statusUploading')
                      : result.mode === 'lan'
                        ? t('send.statusLanDone')
                        : t('send.statusRelayDone')}
                </Badge>
              </div>
              <DialogTitle>{t('send.resultTitle')}</DialogTitle>
              <DialogDescription>
                {t('send.resultFiles', {
                  count: result.files.length,
                  size: formatBytes(result.totalBytes),
                })}
                {/*
                  到期文案按实际结果渲染，不写死 6 小时：
                  用户选了 7 天却看到「6 小时后自动销毁」，会以为自己选错了档。
                  永久档（expiresAt 为 null）单独说清，否则这里会显示成空。
                */}
                {result.mode === 'relay' &&
                  (result.permanent
                    ? t('send.resultPermanent')
                    : result.expiresAt
                      ? ` · ${formatRemaining(result.expiresAt)}`
                      : '')}
              </DialogDescription>

              {/*
                对方已取件：与上面那张「发送完成」徽标分开。
                发送完成只说明字节到了服务器（或对方设备），不说明对方拿到了；
                这一行才是「对方真的取走了」的确证（SSE 实时推来的）。
              */}
              {pickedUp && (
                <p className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-ok">
                  <Check className="h-3.5 w-3.5" strokeWidth={3} />
                  {pickedUp.recipientLabel
                    ? t('send.pickedUpBy', { name: pickedUp.recipientLabel })
                    : t('send.pickedUp')}
                </p>
              )}
            </DialogHeader>

            {/* 接收码：等宽大字，一眼能念出来 */}
            <div className="rounded-lg border border-line-strong bg-canvas p-4 text-center">
              <p className="eyebrow mb-2">{t('receive.codeLabel')}</p>
              <p className="tabular text-3xl font-semibold tracking-[0.18em] text-yank-300">
                {result.code}
              </p>
            </div>

            {/**
             * 上传进度条（两阶段的关键补充）。
             *
             * 链接已经能扫了，但字节可能还在路上。这里给一条**真实**的进度，
             * 并明确写清「现在扫会看到什么」——发送方最常见的疑问是
             * 「我发完了吗？对方现在能取吗？」，答案必须在这一屏里。
             */}
            {progress && (inFlight || failed) && (
              <div className="mt-3 rounded-lg border border-line bg-canvas-raised px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 flex-1 truncate text-[11.5px] text-ink-soft">
                    {failed
                      ? t('send.uploadInterrupted')
                      : progress.message || t('send.uploading')}
                  </p>
                  {inFlight && onCancel && (
                    <button
                      type="button"
                      onClick={onCancel}
                      className="shrink-0 text-[11px] text-ink-faint underline-offset-2 transition-colors hover:text-danger hover:underline"
                    >
                      {t('action.cancel')}
                    </button>
                  )}
                </div>
                {inFlight && settling && (
                  /**
                   * 还没开始搬字节（在等对方 / 打洞中）时不画 0% 的进度条：
                   * 一条空槽看起来像「卡在 0 不动」，比不画更容易让人以为坏了。
                   * 这里用一句明确的状态代替，进度条等到真有字节流动再出现。
                   */
                  <p className="text-[10.5px] leading-relaxed text-ink-faint">
                    {t('send.settleHint')}
                  </p>
                )}
                {inFlight && !settling && (
                  <div className="mt-2 space-y-1">
                    <Progress
                      value={Math.round(progress.ratio * 100)}
                      tone={progress.degraded ? 'pah' : 'yank'}
                      className="h-1.5"
                    />
                    <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
                      <span className="tabular">
                        {formatBytes(progress.bytesDone)} / {formatBytes(progress.totalBytes)}
                      </span>
                      <span className="tabular">
                        {progress.bytesPerSecond > 0
                          ? `${formatBytes(progress.bytesPerSecond)}/s`
                          : '—'}
                      </span>
                    </div>
                  </div>
                )}
                {failed && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <p className="text-[10.5px] leading-relaxed text-ink-faint">
                      {result.mode === 'lan'
                        ? t('send.directRetryHint')
                        : t('send.failedRetryHint')}
                    </p>
                    {result.mode === 'lan' && onDirectRetry && (
                      <Button variant="secondary" size="sm" onClick={onDirectRetry}>
                        <RotateCw className="h-3 w-3" />
                        {t('send.directRetry')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/**
             * 「对方现在能取吗」——这句话必须在弹窗里说清。
             *
             * 在两阶段之前，弹窗只在传完之后才出现，所以答案是恒定的「能」。
             * 现在链接先给出去了，答案取决于字节走到哪一步：
             * 还没传完时对方会看到「发送方还在上传」，这是真实状态，不该藏。
             */}
            {inFlight && (
              <p className="mt-2 rounded-md border border-warn/25 bg-warn/[0.06] px-3 py-2 text-[11px] leading-relaxed text-warn">
                {t('send.inFlightNotice')}
              </p>
            )}

            {/**
             * 二维码（U4）。
             *
             * 手机收文件时最痛的一步是「把链接发给自己」或手打 8 位码。
             * 这里直接给码：对方用相机扫一下就进收件页。
             * 组件本来就是现成的（LAN 房间在用），普通中转没有理由不给。
             */}
            <div className="mt-3 flex flex-col items-center gap-2 rounded-lg border border-line bg-canvas-raised/50 px-3 py-4">
              <QrCode value={shareUrl} size={156} />
              <p className="text-[11.5px] text-ink-faint">{t('send.qrHint')}</p>
            </div>

            <div className="mt-3 flex items-center gap-2 rounded-md border border-line bg-canvas-raised px-3 py-2">
              <p className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-muted">
                {shareUrl}
              </p>
              <Button
                variant={copied ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => void copy()}
                className="shrink-0"
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? t('action.copied') : t('action.copy')}
              </Button>
            </div>

            {/**
             * 公网模式的主动提示（本次新增）。
             *
             * 三条设计约束，决定它长这样而不是一个开关：
             *
             * 1. **不改默认值**。提取码默认关闭是刻意的：它防的是「转发」而不是
             *    「破解」（能拿到链接的人通常也在同一个群里），为此让所有人多一道门
             *    是拿 90% 的场景去补 10% 的风险。默认值服务于常态，这条提示服务于例外。
             * 2. **给场景，不给开关**。说清「什么情况下该加锁」（发给外部的人），
             *    比摆一个「是否加锁」的默认勾选有用得多——后者会被无脑跳过。
             * 3. **不能假装能补锁**。提取码只能建单时定死（见规格「已知边界」），
             *    所以这里的动作叫「带锁重发」，并且必须同时告知旧链接仍然敞开。
             *    只写一个「加个密码吧」的按钮，是在暗示一件做不到的事。
             */}
            {showPublicLockPrompt && !result.hasPin && (
              <div className="mt-3 rounded-md border border-line bg-wash px-3 py-2.5">
                <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-ink-muted">
                  <ShieldCheck className="mt-px h-3 w-3 shrink-0 text-ink-faint" />
                  <span>
                    {t('send.publicPromptLead')}
                    <span className="text-ink-soft">{t('send.publicPromptEm')}</span>
                    {t('send.publicPromptTail')}
                  </span>
                </p>

                {canLockedResend && onLockedResend ? (
                  <button
                    type="button"
                    onClick={onLockedResend}
                    className="mt-1.5 inline-flex items-center gap-1 text-[11.5px] text-yank-300 underline-offset-2 transition-colors hover:underline"
                  >
                    <KeyRound className="h-3 w-3" />
                    {t('send.lockedResend')}
                  </button>
                ) : (
                  <p className="mt-1.5 text-[10.5px] leading-relaxed text-ink-faint">
                    {t('send.lockHint')}
                  </p>
                )}
              </div>
            )}

            {/* 设了提取码就把码也一起交代清楚，别让对方拿到链接才发现要密码 */}
            {result.hasPin && (
              <p className="mt-3 flex items-start gap-1.5 rounded-md border border-warn/25 bg-warn/[0.07] px-3 py-2 text-[11.5px] leading-relaxed text-warn">
                <KeyRound className="mt-px h-3 w-3 shrink-0" />
                <span>
                  {t('send.pinNotice')}
                  {result.maxDownloads !== null &&
                    t('send.pinMaxDownloads', { count: result.maxDownloads })}
                </span>
              </p>
            )}

            {result.maxDownloads !== null && !result.hasPin && (
              <p className="mt-3 flex items-start gap-1.5 rounded-md border border-line bg-wash px-3 py-2 text-[11.5px] leading-relaxed text-ink-muted">
                <Lock className="mt-px h-3 w-3 shrink-0" />
                {t('send.maxDownloadsOnly', { count: result.maxDownloads })}
              </p>
            )}

            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" block onClick={() => void share()}>
                <Share2 className="h-3.5 w-3.5" />
                {t('send.share')}
              </Button>
              <Button variant="ghost" block onClick={onClose}>
                {t('send.sendMore')}
              </Button>
            </div>

            <p className="mt-4 text-center text-[11.5px] leading-relaxed text-ink-faint">
              {inFlight ? t('send.footerInFlight') : t('send.footerReady')}
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
