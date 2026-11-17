import { Link } from 'react-router-dom';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Fingerprint,
  Inbox,
  RotateCw,
  Search,
  Sheet,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  formatBytes,
  formatRelativeTime,
  formatRemaining,
  retentionLabel,
  type Transfer,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { getAccessToken } from '@/lib/api';
import { toast } from 'sonner';
import { useDeleteTransfer, useExtendTransfer, useTransfers } from '@/hooks/use-transfers';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/separator';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ModeChip, StatusDot } from '@/components/ui/status';
import { EmptyState } from '@/components/app-shell';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type Filter = 'all' | 'transferring' | 'completed' | 'expired';

const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'transferring', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'expired', label: '已过期' },
];

export function TransfersPage() {
  const { data, isLoading } = useTransfers('all');
  const [filter, setFilter] = useState<Filter>('all');
  const [keyword, setKeyword] = useState('');
  const [exporting, setExporting] = useState(false);

  /**
   * 导出走 fetch + Authorization 头，而不是 `<a download>`：
   * 访问令牌只存内存（不写 cookie、不进 URL），原生 `<a>` 带不上它——
   * 点击后拿到的只会是一份 401 JSON 存成的「假 csv」。fetch 拿 Blob 再触发下载，
   * 令牌从头到尾只出现在这次请求头里。
   */
  const exportCsv = async () => {
    setExporting(true);
    try {
      const base = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');
      const res = await fetch(`${base}/api/transfers/export`, {
        headers: { Authorization: `Bearer ${getAccessToken() ?? ''}` },
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `yankdrop-transfers-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error('导出失败', { description: err instanceof Error ? err.message : '请稍后再试' });
    } finally {
      setExporting(false);
    }
  };

  const rows = useMemo(() => {
    let list = data ?? [];
    if (filter === 'transferring') {
      list = list.filter((t) =>
        ['pending', 'connecting', 'transferring'].includes(t.status),
      );
    } else if (filter === 'completed') {
      list = list.filter((t) => t.status === 'completed');
    } else if (filter === 'expired') {
      list = list.filter((t) => t.status === 'expired' || t.status === 'failed');
    }
    if (keyword.trim()) {
      const k = keyword.trim().toLowerCase();
      list = list.filter(
        (t) =>
          t.files.some((f) => f.name.toLowerCase().includes(k)) ||
          t.code.toLowerCase().includes(k),
      );
    }
    return list;
  }, [data, filter, keyword]);

  const stats = useMemo(() => {
    const all = data ?? [];
    return {
      total: all.length,
      active: all.filter((t) => ['pending', 'connecting', 'transferring'].includes(t.status)).length,
      direct: all.filter((t) => t.mode === 'lan').length,
      bytes: all
        .filter((t) => t.status === 'completed')
        .reduce((s, t) => s + t.totalBytes, 0),
    };
  }, [data]);

  return (
    <div className="space-y-6">
      <header className="animate-yank-in flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="eyebrow">传输记录</p>
          <h1 className="display mt-1.5 text-3xl text-ink sm:text-4xl">谁投给了谁，走了哪条路</h1>
          <p className="mt-2 text-[13px] text-ink-muted">
            直传与中转都留痕。中转记录过期后只保留审计信息，文件不可下载。
          </p>
        </div>
        <Button asChild variant="primary" size="md">
          <Link to="/">
            <ArrowUpRight className="h-4 w-4" />
            发新的
          </Link>
        </Button>
      </header>

      {/* ── 概览 ── */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: '总记录', value: String(stats.total), suffix: '条' },
          { label: '进行中', value: String(stats.active), suffix: '条', tone: 'yank' },
          {
            label: '直传占比',
            value: stats.total ? `${Math.round((stats.direct / stats.total) * 100)}` : '0',
            suffix: '%',
          },
          {
            label: '已送达',
            // 拆成数值与单位：与前三张保持「大数字 + 小单位」的层次一致
            value: formatBytes(stats.bytes).split(' ')[0] ?? '0',
            suffix: formatBytes(stats.bytes).split(' ')[1] ?? '',
          },
        ].map((s) => (
          <div key={s.label} className="card-surface rounded-lg px-4 py-3">
            <p className="text-[11.5px] text-ink-muted">{s.label}</p>
            <p className="mt-1 flex items-baseline gap-1">
              <span
                className={cn(
                  'tabular text-xl font-semibold',
                  s.tone === 'yank' ? 'text-yank-300' : 'text-ink',
                )}
              >
                {s.value}
              </span>
              {/* 无单位时不渲染，避免与相邻数值连读成歧义数字 */}
              {s.suffix && <span className="text-[11.5px] text-ink-faint">{s.suffix}</span>}
            </p>
          </div>
        ))}
      </div>

      {/* ── 筛选 ── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <TabsList>
            {FILTERS.map((f) => (
              <TabsTrigger key={f.value} value={f.value}>
                {f.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="flex items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜文件名或接收码"
              className={cn(
                'h-9 w-full rounded-md border border-line bg-canvas-raised pl-9 pr-3 text-[13px] text-ink',
                'placeholder:text-ink-faint transition-colors',
                'hover:border-line-strong focus:border-yank-400/50 focus:outline-none focus:ring-2 focus:ring-yank-400/12',
              )}
            />
          </div>
          {/*
            导出全部记录（不受当前搜索/筛选影响）：
            这份表是拿去核对和对账用的，只导出「屏幕上看到的几条」会让人误判总量。
            没有记录时不渲染：一个点了什么都不会发生的按钮比没有按钮更糟。
          */}
          {rows.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="h-9 shrink-0"
              loading={exporting}
              onClick={() => void exportCsv()}
            >
              <Sheet className="h-3.5 w-3.5" />
              导出
            </Button>
          )}
        </div>
      </div>

      {/* ── 列表 ── */}
      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[86px] rounded-lg" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={keyword ? '没找到匹配的记录' : '还没有传输记录'}
          description={
            keyword
              ? '换个关键词试试，或者清空搜索框。'
              : '拖一个文件过去，第一条记录就出现了。'
          }
          action={
            !keyword ? (
              <Button asChild variant="secondary" size="sm">
                <Link to="/">去发第一个</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="stagger space-y-2">
          {rows.map((t) => (
            <TransferCard key={t.id} transfer={t} />
          ))}
        </div>
      )}
    </div>
  );
}

function TransferCard({ transfer }: { transfer: Transfer }) {
  const isActive = ['connecting', 'transferring'].includes(transfer.status);
  const progress = transfer.totalBytes > 0
    ? Math.round((transfer.transferredBytes / transfer.totalBytes) * 100)
    : 0;
  const isExpired = transfer.status === 'expired' || transfer.status === 'failed';
  const first = transfer.files[0];

  return (
    <article
      className={cn(
        'group relative overflow-hidden rounded-lg border transition-all duration-200',
        isActive
          ? 'border-yank-400/22 bg-yank-400/[0.035]'
          : 'border-line bg-surface/45 hover:border-line-strong hover:bg-surface/70',
        isExpired && 'opacity-70',
      )}
    >
      <div className="flex items-stretch">
        {/* 左：方向标识 */}
        <div
          className={cn(
            'grid w-11 shrink-0 place-items-center border-r',
            isActive ? 'border-yank-400/15' : 'border-line',
          )}
        >
          {transfer.direction === 'outbound' ? (
            <ArrowUpRight
              className={cn('h-4 w-4', isActive ? 'text-yank-300' : 'text-ink-faint')}
              strokeWidth={1.8}
            />
          ) : (
            <ArrowDownLeft className="h-4 w-4 text-info" strokeWidth={1.8} />
          )}
        </div>

        {/* 中：内容 */}
        <div className="min-w-0 flex-1 px-3.5 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="truncate text-[13.5px] font-medium text-ink">
                  {first?.name ?? '未知文件'}
                  {transfer.files.length > 1 && (
                    <span className="ml-1.5 text-[11.5px] font-normal text-ink-muted">
                      等 {transfer.files.length} 个
                    </span>
                  )}
                </p>
                <ModeChip mode={transfer.mode} />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-ink-faint">
                <span className="tabular">{formatBytes(transfer.totalBytes)}</span>
                <span className="text-ink-faint/50">·</span>
                <span>{transfer.counterpartLabel}</span>
                <span className="text-ink-faint/50">·</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-2.5 w-2.5" />
                  {formatRelativeTime(transfer.createdAt)}
                </span>
              </div>
            </div>

            <div className="shrink-0 text-right">
              <StatusDot status={transfer.status} />
              {transfer.expiresAt && transfer.status !== 'expired' && (
                <p className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-pah-300/80">
                  <Clock className="h-2.5 w-2.5" />
                  {formatRemaining(transfer.expiresAt)}
                </p>
              )}
            </div>
          </div>

          {/* 进度条：仅进行中显示 */}
          {isActive && (
            <div className="mt-3 space-y-1.5 pb-0.5">
              <Progress
                value={progress}
                tone={transfer.mode === 'relay' ? 'pah' : 'yank'}
                className="h-1.5"
              />
              <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
                <span className="tabular">
                  {formatBytes(transfer.transferredBytes)} / {formatBytes(transfer.totalBytes)}
                </span>
                <span className="tabular text-ink-muted">{progress}%</span>
              </div>
            </div>
          )}

          {/* 发件备注（A2）：这是发送方自己写的那句话，记录页要能回看 */}
          {transfer.note && (
            <p className="mt-1.5 line-clamp-2 rounded-sm bg-wash px-2 py-1.5 text-[11px] leading-relaxed text-ink-soft">
              “{transfer.note}”
            </p>
          )}

          {/* 过期说明 */}
          {transfer.status === 'expired' && (
            <p className="mt-2 rounded-sm bg-wash px-2 py-1.5 text-[11px] text-ink-faint">
              {transfer.errorMessage ?? '已超过保留期，文件实体已销毁'}
            </p>
          )}

          {transfer.status === 'canceled' && (
            <p className="mt-2 rounded-sm bg-wash px-2 py-1.5 text-[11px] text-ink-faint">
              {transfer.errorMessage ?? '这条传输已取消，文件实体已销毁'}
            </p>
          )}

          {/**
           * 取件回执（U2）。
           *
           * 这是「传完了」和「对方拿到了」之间唯一的可见区别。
           * 只显示 completed 会让发送方误以为对方已经收到，
           * 而真相往往是「字节传完了、人都没点开」，等到过期才发现。
           */}
          {transfer.status === 'completed' && (
            <PickupLine transfer={transfer} />
          )}

          {/* 保留期与操作：剩多久、能不能续、要不要提前删 */}
          <RetentionLine transfer={transfer} />

          {/* 端到端校验（A4）：摘要该被看见，「可核验」才不是一句内部自述 */}
          <VerifyLine transfer={transfer} />
        </div>

        {/* 右：接收码 */}
        <div className="hidden shrink-0 flex-col items-end justify-center gap-1 border-l border-line px-3.5 sm:flex">
          <span className="text-[10px] uppercase tracking-wider text-ink-faint">接收码</span>
          <code className="tabular text-[12.5px] text-ink-soft">{transfer.code}</code>
        </div>
      </div>
    </article>
  );
}

/**
 * 端到端校验一行（A4）。
 *
 * 为什么必须把它显示出来：摘要其实一直在两端算、一直在比，
 * 但用户完全看不见，于是「可核验」只是系统内部的一句自述——
 * 出了问题时他没有任何东西可以拿出来对质。
 *
 * 三种状态必须说得完全不一样，这是「skipped 不等于成功」那条规则的落地处：
 * - verified：明确说双方一致（但要说清是谁算的）
 * - failed：给出不一致的文件，并建议重传
 * - skipped / 无记录：**明说本次未做校验**，绝不把它画成绿色的「已完成」
 *
 * 中转不显示这一行：字节经过服务器，完整性由分片与大小保证，
 * 摆一个「未校验」的灰条只会让人以为服务器传坏了。
 */
function VerifyLine({ transfer }: { transfer: Transfer }) {
  const [open, setOpen] = useState(false);
  if (transfer.mode !== 'relay' && !transfer.verify) {
    // 直传且没有任何校验记录 = 这次确实没做（对端没参与 / 校验被关）
    // 这种情况仍然要说一句，否则「什么都没显示」会被读成「校验通过了」
    if (transfer.status !== 'completed') return null;
  }
  if (transfer.mode === 'relay') return null;

  const v = transfer.verify;
  const senderOutcome = v?.sender?.outcome ?? null;
  const receiverOutcome = v?.receiver?.outcome ?? null;
  /**
   * 汇总口径：任一侧 failed 就是 failed（有一边不一致就是不一致），
   * 否则两侧都 verified 才算 verified，其余一律“未完成校验”。
   */
  const outcome: 'verified' | 'failed' | 'skipped' =
    senderOutcome === 'failed' || receiverOutcome === 'failed'
      ? 'failed'
      : senderOutcome === 'verified' && receiverOutcome === 'verified'
        ? 'verified'
        : 'skipped';

  const senderFiles = v?.sender?.files ?? [];
  const receiverFiles = v?.receiver?.files ?? [];
  const anyFiles = senderFiles.length > 0 ? senderFiles : receiverFiles;

  return (
    <div
      className={cn(
        'mt-1.5 rounded-sm px-2 py-1.5 text-[11px]',
        outcome === 'verified' && 'bg-ok/[0.06] text-ok',
        outcome === 'failed' && 'bg-danger/[0.08] text-danger',
        outcome === 'skipped' && 'bg-wash text-ink-faint',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1">
          {outcome === 'verified' && <Fingerprint className="h-3 w-3" />}
          {outcome === 'failed' && <ShieldAlert className="h-3 w-3" />}
          {outcome === 'skipped' && <Fingerprint className="h-3 w-3 opacity-50" />}
          {outcome === 'verified'
            ? '端到端 sha256 已核对一致'
            : outcome === 'failed'
              ? '端到端 sha256 不一致，文件可能在途中损坏'
              : '本次未做校验（字节数对得上，但内容未被核对）'}
        </span>

        {anyFiles.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((x) => !x)}
            className="shrink-0 underline-offset-2 hover:underline"
            aria-expanded={open}
          >
            {open ? '收起摘要' : `看摘要（${anyFiles.length}）`}
          </button>
        )}
      </div>

      {open && anyFiles.length > 0 && (
        <ul className="mt-1.5 space-y-1 border-t border-current/15 pt-1.5">
          {anyFiles.map((f) => (
            <li key={f.index} className="min-w-0">
              <p className="truncate text-ink-soft">{f.name}</p>
              {/**
               * 摘要必须标明来源：它是**客户端算的**，不是服务端盖章的。
               * 直传字节不过服务器，服务端没有核验能力——说成「服务器已校验」
               * 就是在这条链路上撒一个查不出来的谎。
               */}
              <code className="tabular block break-all text-[10px] text-ink-faint">
                {f.sha256}
              </code>
            </li>
          ))}
          <li className="pt-1 text-[10px] leading-relaxed text-ink-faint">
            摘要在发送方与接收方各自的浏览器里算出来，服务端只做记录、不参与计算。
          </li>
        </ul>
      )}
    </div>
  );
}

/**
 * 保留期一行：还剩多久 / 续约 / 提前删除。
 *
 * 为什么把这三件事放在同一行：它们是同一个决策的三个选项——
 * 「还来得及吗」「再多给三小时」「算了不要了」。
 * 分散到不同位置，用户要在页面上来回找，最后往往什么都不做（等它过期）。
 *
 * 三个刻意的约束：
 * 1. **续约按钮只出现一次机会**：canRenew 由服务端算好，用过就消失，
 *    而不是显示一个点了会 409 的按钮。
 * 2. **续约时长不提供选择**：固定 3 小时，写死在文案里（读 renewalHours）。
 *    能选时长的话，它就不是「再给一次机会」而是「重新选保留期」了。
 * 3. **删除要二次确认**：它立刻删字节且不可恢复，
 *    手滑一次就毁掉正在等对方的文件——这不是能靠「再传一次」挽回的。
 */
function RetentionLine({ transfer }: { transfer: Transfer }) {
  const extend = useExtendTransfer();
  const del = useDeleteTransfer();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const dead = ['expired', 'canceled', 'failed'].includes(transfer.status);
  // 直传没有保留期概念：它不落盘，说「永久」或「还剩多久」都是错的信息
  if (transfer.mode !== 'relay') return null;

  /*
   * 用服务端下发的 permanent 判断，而不是 `expiresAt === null`。
   * 后者对直传也成立（直传没有到期时刻），只是上面已经先挡掉了直传——
   * 但依赖「先挡掉」这种隐式顺序很容易在后续改动中失效，
   * 显式读标记更稳，也让「永久」这件事只有一个来源。
   */
  const permanent = transfer.permanent;

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line/60 bg-wash px-2 py-1.5">
      <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
        <Clock className="h-3 w-3 shrink-0" />
        {dead ? (
          <span className="text-ink-faint">已结束</span>
        ) : permanent ? (
          <>
            <span className="text-pah-300">永久保存</span>
            <span className="text-ink-faint">· 不会自动删除</span>
          </>
        ) : (
          <>
            <span className="tabular">{formatRemaining(transfer.expiresAt)}</span>
            <span className="text-ink-faint">
              · 保留档 {retentionLabel(transfer.retentionHours)}
            </span>
            {transfer.extendedCount > 0 && (
              <span className="text-ink-faint">· 已续约</span>
            )}
          </>
        )}
      </span>

      <div className="flex items-center gap-1">
        {/*
          续约：只有服务端说「还能续」时才出现。
          loading 期间禁用，避免连点两次把唯一的机会用掉一半（服务端会拒，
          但用户看到的是「点了两次都失败」，理解成本很高）。
        */}
        {transfer.canRenew && !dead && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-[11px]"
            loading={extend.isPending}
            onClick={() => extend.mutate(transfer.id)}
          >
            <RotateCw className="h-3 w-3" />
            续约 {transfer.renewalHours} 小时
          </Button>
        )}

        {/*
          提前删除：只要还在（含永久）就能删，已过期的不再给按钮——
          实物已经没了，再显示一个「删除」只会让人以为它还在。
        */}
        {!dead && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-[11px] text-ink-faint hover:text-danger"
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2 className="h-3 w-3" />
            删除
          </Button>
        )}
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>提前删除这条传输？</DialogTitle>
            <DialogDescription>
              文件实体会立刻从服务器删除，接收链接当场失效，无法恢复。
              对方如果还没取，就再也取不到了。
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <Button
              variant="danger"
              block
              loading={del.isPending}
              onClick={() => {
                del.mutate(transfer.id, { onSettled: () => setConfirmOpen(false) });
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              确认删除
            </Button>
            <Button variant="ghost" block onClick={() => setConfirmOpen(false)}>
              留着
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * 取件状态行（U2）。
 *
 * 三种状态要说得完全不一样，因为发送方要采取的动作完全不同：
 * - 已取件：什么都不用做，给一个时间和次数
 * - 未取件 + 还没到期：把剩余时间摆明（续约入口在 RetentionLine 里，只此一处）
 * - 未取件 + 即将到期：这是唯一需要催促的时刻，文案要更急
 */
function PickupLine({ transfer }: { transfer: Transfer }) {
  const picked = transfer.firstDownloadedAt;

  if (picked) {
    return (
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm bg-ok/[0.06] px-2 py-1.5">
        <span className="inline-flex items-center gap-1 text-[11px] text-ok">
          <CheckCircle2 className="h-3 w-3" />
          对方已取件 · {formatRelativeTime(picked)}
        </span>
        <span className="tabular text-[10.5px] text-ink-faint">共 {transfer.downloadCount} 次</span>
      </div>
    );
  }

  // 直传没有过期时间：对方没取就是「等对方进房间」，不该催
  if (!transfer.expiresAt) {
    return (
      <div className="mt-2 flex items-center justify-between rounded-sm bg-wash px-2 py-1.5">
        <span className="inline-flex items-center gap-1 text-[11px] text-ink-faint">
          <Clock className="h-3 w-3" />
          还没取件，等对方进房间
        </span>
      </div>
    );
  }

  const leftMs = new Date(transfer.expiresAt).getTime() - Date.now();
  const urgent = leftMs > 0 && leftMs < 2 * 3600_000;

  return (
    <div
      className={cn(
        'mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm px-2 py-1.5',
        urgent ? 'bg-warn/[0.08]' : 'bg-wash',
      )}
    >
      <span
        className={cn(
          'inline-flex items-center gap-1 text-[11px]',
          urgent ? 'text-warn' : 'text-ink-faint',
        )}
      >
        <Clock className="h-3 w-3" />
        对方还没取件 · {formatRemaining(transfer.expiresAt)}
        {urgent && '，到期就没了'}
      </span>

      {/*
        续约入口只在 RetentionLine 出现一处。
        这里曾经也有一个「再给 6 小时」按钮，而同一条记录因此有两个续期按钮——
        其中一个还会带上自己的 hours 参数。续约改成「只能一次、固定 3 小时」之后，
        两个入口就是两个 bug 来源，所以这里只保留提示。
      */}
      {leftMs > 0 && transfer.canRenew && (
        <span className="text-[10.5px] text-ink-faint">可续约一次</span>
      )}
    </div>
  );
}

