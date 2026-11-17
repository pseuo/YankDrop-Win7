/**
 * 举报 / 反馈 / 申诉 三合一弹窗（O4 + 票据三分类）。
 *
 * 分类选项由 shared 的 `categoriesForKind(kind)` 给出，与服务端校验用的是
 * 同一张表，因此不会出现「前端能选、后端拒收」这种最难排查的组合。
 */
import { useState } from 'react';
import { Flag } from 'lucide-react';
import {
  categoriesForKind,
  REPORT_CATEGORY_LABEL,
  type ReportKind,
  type ReportTransferInput,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useReportTransfer } from '@/hooks/use-transfers';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';

export function TicketDialog({
  code,
  kind,
  open,
  onClose,
}: {
  code: string;
  kind: ReportKind;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const categories = categoriesForKind(kind);
  const [category, setCategory] = useState<ReportTransferInput['category']>(categories[0] ?? 'other');
  const [detail, setDetail] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const report = useReportTransfer(code, kind);

  const close = () => {
    setDetail('');
    setContactEmail('');
    setCategory(categories[0] ?? 'other');
    onClose();
  };

  const submit = async () => {
    try {
      await report.mutateAsync({
        kind,
        category,
        detail: detail.trim() || undefined,
        contactEmail: contactEmail.trim() || undefined,
      });
      close();
    } catch {
      /* 错误提示已在 mutation 层处理 */
    }
  };

  const copy =
    kind === 'report'
      ? {
          title: t('receive.ticketReportFull'),
          desc: t('receive.reportDesc'),
          action: t('receive.reportSubmit'),
        }
      : kind === 'feedback'
        ? {
            title: t('receive.feedbackTitle'),
            desc: t('receive.feedbackDesc'),
            action: t('receive.feedbackSubmit'),
          }
        : {
            title: t('receive.ticketAppealFull'),
            desc: t('receive.appealDesc'),
            action: t('receive.appealSubmit'),
          };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.desc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{kind === 'feedback' ? t('receive.ticketSituation') : t('receive.ticketCategory')}</Label>
            <div className="flex flex-wrap gap-1.5">
              {categories.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setCategory(key)}
                  className={cn(
                    'rounded-md border px-2.5 py-1.5 text-[11.5px] transition-colors',
                    category === key
                      ? 'border-danger/50 bg-danger/12 text-danger'
                      : 'border-line text-ink-muted hover:border-line-strong hover:text-ink-soft',
                  )}
                >
                  {REPORT_CATEGORY_LABEL[key]}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-detail">{t('receive.detailOptional')}</Label>
            <Textarea
              id="report-detail"
              placeholder={
                kind === 'feedback'
                  ? t('receive.detailPlaceholderFeedback')
                  : t('receive.detailPlaceholderReport')
              }
              value={detail}
              maxLength={500}
              onChange={(e) => setDetail(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-email">{t('receive.emailOptional')}</Label>
            <Input
              id="report-email"
              type="email"
              placeholder={t('receive.emailPlaceholder')}
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
            />
          </div>

          <Button
            variant={kind === 'feedback' ? 'primary' : 'danger'}
            block
            loading={report.isPending}
            onClick={() => void submit()}
          >
            <Flag className="h-3.5 w-3.5" />
            {copy.action}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
