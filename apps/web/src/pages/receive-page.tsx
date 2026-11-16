import { useCallback, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  Check,
  Clock,
  Copy,
  Download,
  Flag,
  HardDriveDownload,
  Globe2,
  Lock,
  Radio,
  RotateCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  availableTicketKinds,
  blockedExtensionListText,
  categoriesForKind,
  formatBytes,
  formatRelativeTime,
  formatRemaining,
  isBlockedFileName,
  REPORT_CATEGORY_LABEL,
  type ReportKind,
  type ReportTransferInput,
  type Transfer,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useCapabilities, useIssueReceivePass, useReceiveGate, useReceiveInfo, useReportDownload, useReportTransfer, useReportVerify, useUnlockTransfer, transferKeys } from '@/hooks/use-transfers';
import { useAuth } from '@/hooks/use-auth';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/separator';
import { Input, Label, Textarea } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FileGlyph } from '@/components/dropzone';
import { receiveDirect } from '@/lib/direct';
import { saveReceivedFiles, type ReceiveProgress } from '@/lib/direct/receiver';
import { fetchRelayStatus, triggerRelayDownload, triggerRelayArchiveDownload } from '@/lib/relay-uploader';
import { api, endpoints, getAccessToken } from '@/lib/api';
import { toast } from 'sonner';

/**
 * 收件页：零安装。
 * 有 code 就直接展示文件；没有 code 让用户输入 8 位接收码。
 */
export function ReceivePage() {
  const { code } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const { status } = useAuth();
  const [input, setInput] = useState('');

  const { data, isLoading, error } = useReceiveInfo(code);

  /**
   * 定向链接（A1）：只有拿到 404 时才去问「是不是我该先登录」。
   *
   * 为什么不无条件查：普通链接永远用不到这个探针，多打一次就是白花一个请求。
   * 而 404 在这里有两种完全不同的含义——「链接真没了」与「你不是收件人」，
   * 用户看到的必须是两句不同的话，否则定向链接的人会以为文件坏了。
   */
  const gated = Boolean(code) && Boolean(error);
  const gate = useReceiveGate(code, gated);

  if (!code) {
    return (
      <div className="mx-auto max-w-md py-12">
        <div className="card-surface animate-yank-in rounded-xl p-7 text-center">
          <span className="mx-auto grid h-11 w-11 place-items-center rounded-lg bg-pah-500/12 text-pah-300">
            <HardDriveDownload className="h-5 w-5" />
          </span>
          <h1 className="display mt-4 text-2xl text-ink">输入接收码</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
            对方发你的链接里带着 8 位码，也可以直接贴在这里。
          </p>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = input.trim().toLowerCase();
              if (clean.length < 4) {
                toast.error('接收码太短了');
                return;
              }
              navigate(`/receive/${clean}`);
            }}
            className="mt-5 space-y-3"
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="例如 4k2m9xqz"
              autoFocus
              maxLength={32}
              className={cn(
                'tabular h-14 w-full rounded-lg border border-line bg-canvas px-4 text-center',
                'text-xl tracking-[0.25em] text-ink placeholder:tracking-normal placeholder:text-ink-faint',
                'transition-colors hover:border-line-strong',
                'focus:border-pah-500/50 focus:outline-none focus:ring-2 focus:ring-pah-500/15',
              )}
            />
            <Button type="submit" variant="pah" size="lg" block>
              取件
            </Button>
          </form>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-8">
        <Skeleton className="h-8 w-48 rounded-md" />
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-12 rounded-lg" />
      </div>
    );
  }

  if (error || !data) {
    /**
     * 定向链接的两种情况必须分开说（A1）。
     *
     * 同样是 404，背后的意思完全不同：
     * - `login-required`：链接是好的，只是要先登录 → 给登录入口，别让人以为文件没了
     * - `not-recipient`：登录了但不是被邀请的那个人 → 如实说，并给「换个账号」
     * - 探针本身失败 / 不是定向链接：走下面那句通用的「已经没了」
     *
     * 这不是体验优化：说错一句，对方会去催发送方重传，而文件其实一直在。
     */
    if (gate.data?.recipientOnly && !gate.data.allowed) {
      const needLogin = gate.data.reason === 'login-required';
      return (
        <div className="mx-auto max-w-md py-16 text-center">
          <span className="mx-auto grid h-12 w-12 place-items-center rounded-xl border border-warn/25 bg-warn/10">
            <Lock className="h-5 w-5 text-warn" />
          </span>
          <h1 className="display mt-4 text-2xl text-ink">
            {needLogin ? '这条链接要指定的人才能取' : '你不是这条链接的收件人'}
          </h1>
          <p className="mx-auto mt-2 max-w-sm text-[13px] leading-relaxed text-ink-muted">
            {needLogin
              ? '发送方指定了收件人。用他填的那个邮箱登录（或注册一次）就能打开，文件一直都在。'
              : '发送方把这条链接限定给了别人的邮箱。如果你觉得自己被搞错了，直接问他要一个普通链接。'}
          </p>
          <div className="mt-5 flex flex-col items-center gap-2 sm:flex-row sm:justify-center">
            {needLogin && (
              <Button
                asChild
                variant="pah"
                size="md"
                // 登录后回到同一条链接：不用他再点一次聊天记录里的地址
              >
                <Link to={`/login?next=${encodeURIComponent(`/receive/${code}`)}`}>
                  用指定邮箱登录
                </Link>
              </Button>
            )}
            <Button asChild variant="secondary" size="md">
              <a href="/receive">换个接收码</a>
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="mx-auto max-w-md py-16 text-center">
        <span className="mx-auto grid h-12 w-12 place-items-center rounded-xl border border-danger/25 bg-danger/10">
          <AlertTriangle className="h-5 w-5 text-danger" />
        </span>
        <h1 className="display mt-4 text-2xl text-ink">这份已经没了</h1>
        <p className="mx-auto mt-2 max-w-xs text-[13px] leading-relaxed text-ink-muted">
          {error instanceof Error ? error.message : '接收码无效或文件已过期销毁。'}
          中转文件到保留期后自动销毁，连备份一起清掉。
        </p>
        <Button asChild variant="secondary" size="md" className="mt-5">
          <a href="/receive">换个接收码</a>
        </Button>
      </div>
    );
  }

  /**
   * 设了提取码且未解锁：只给「有几个文件、多大」，文件名一个都不露。
   *
   * 这一屏的存在本身就是保护的一部分：如果这里仍然显示文件名，
   * 那提取码只是「晚一步拿到文件」，而不是「看不到内容」。
   */
  if (data.locked) {
    return <LockedGate transfer={data} />;
  }

  return <ReceiveDetail transfer={data} isLoggedIn={status === 'authenticated'} />;
}

/**
 * 提取码输入页（U6）。
 *
 * 刻意只显示 fileCount 与 totalBytes：让接收方判断「值不值得去问提取码」，
 * 又不泄露任何内容信息。这也是把 files 置空后仍然保留 fileCount 的原因。
 */
function LockedGate({ transfer }: { transfer: Transfer }) {
  const [pin, setPin] = useState('');
  const unlock = useUnlockTransfer(transfer.code);

  return (
    <div className="mx-auto max-w-md py-12">
      <div className="card-surface animate-yank-in rounded-xl p-7 text-center">
        <span className="mx-auto grid h-11 w-11 place-items-center rounded-lg bg-warn/12 text-warn">
          <Lock className="h-5 w-5" />
        </span>
        <h1 className="display mt-4 text-2xl text-ink">这条链接带锁</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
          发送方设了提取码。输入正确后才能看到文件名并下载。
        </p>

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-[12px] text-ink-faint">
          <span className="tabular">{transfer.fileCount} 个文件</span>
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
              toast.error('请输入提取码');
              return;
            }
            unlock.mutate(clean);
          }}
          className="mt-5 space-y-3"
        >
          <input
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder="输入提取码"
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
            解锁
          </Button>
        </form>

        <p className="mt-4 text-[11.5px] leading-relaxed text-ink-faint">
          提取码由发送方另外告诉你。如果拿不到，直接问他要。
        </p>
      </div>
    </div>
  );
}

type DownloadStage =
  | 'idle'
  | 'checking'
  | 'signaling'
  | 'connecting'
  | 'transferring'
  | 'done'
  | 'error';

interface DownloadView {
  stage: DownloadStage;
  ratio: number;
  bytesDone: number;
  totalBytes: number;
  bytesPerSecond: number;
  currentFileName: string;
  message: string;
}

const IDLE_VIEW: DownloadView = {
  stage: 'idle',
  ratio: 0,
  bytesDone: 0,
  totalBytes: 0,
  bytesPerSecond: 0,
  currentFileName: '',
  message: '',
};

function ReceiveDetail({ transfer, isLoggedIn }: { transfer: Transfer; isLoggedIn: boolean }) {
  /**
   * 传输模式是**可变的**，不能从 props 一次性算死。
   *
   * 两阶段发送下，接收方可能在发送方还没决定走哪条路时就打开了链接：
   * 页面拿到的是 `lan`，但对方等到超时后会把记录改成 `relay`。
   * 这时如果继续按 `lan` 走，接收方会一直卡在「正在与对方建立直连」——
   * 而文件其实已经躺到服务器上了。
   *
   * 所以直传失败后回查一次记录，模式变了就直接切到中转路径。
   */
  const [mode, setMode] = useState<Transfer['mode']>(transfer.mode);
  const isLan = mode === 'lan';
  const qc = useQueryClient();
  const [view, setView] = useState<DownloadView>(IDLE_VIEW);
  const [reportOpen, setReportOpen] = useState(false);
  const [ticketKind, setTicketKind] = useState<ReportKind>('report');
  /**
   * 选择性下载（A6）：默认「全选」。
   *
   * 默认全选而不是默认空：这个页面最重要的动作是「把东西拿走」，
   * 让用户先勾一遍才给下载，等于把「下载全部」这条主路径变成了次路径。
   */
  const [picked, setPicked] = useState<Set<number>>(
    () => new Set(transfer.files.map((_, i) => i)),
  );
  const abortRef = useRef<AbortController | null>(null);
  const running = !['idle', 'done', 'error'].includes(view.stage);
  const reportDownload = useReportDownload();
  const reportVerify = useReportVerify();
  const issuePass = useIssueReceivePass(transfer.code);
  const capabilities = useCapabilities();
  /**
   * 票据入口（O4 / A3）：举报 / 反馈 / 申诉。
   *
   * 判定逻辑抽在 shared 的 availableTicketKinds 里，服务端用同一份规则决定
   * **收不收**这次提交。前端藏按钮、后端却照收，等于把「内部模式下不该出现举报」
   * 变成一条摆设规则。
   */
  const ticketKinds = availableTicketKinds({
    mode: capabilities.data?.mode ?? 'internal',
    canceled: transfer.status === 'canceled',
    // direction=outbound 说明当前访问者就是发送方（toTransferDto 按「谁在看」算出来的）
    isSender: transfer.direction === 'outbound',
  });

  /**
   * 内容风险提示（O4）。
   *
   * 只提示「这条传输里有可执行文件」，不做阻断：这些文件可能是通过 API
   * 或旧版本客户端传进来的（服务端建新房时会拦，但存量记录还在）。
   * 对接收方来说，「知道要小心」比「打不开」有用得多。
   */
  const riskyFiles = transfer.files.filter((f) => isBlockedFileName(f.name));

  /**
   * 勾选集合的派生量（A6）。
   *
   * `allPicked` 用于按钮文案与「全选/取消全选」，`pickedBytes` 用于显示
   * 「选中这些有多大」——用户勾完最想知道的就是「我要下多少」。
   */
  const allPicked = picked.size === transfer.files.length && transfer.files.length > 0;
  const pickedBytes = useMemo(
    () => transfer.files.reduce((sum, f, i) => (picked.has(i) ? sum + f.size : sum), 0),
    [transfer.files, picked],
  );

  const togglePick = (index: number) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const togglePickAll = () => {
    setPicked((prev) =>
      prev.size === transfer.files.length ? new Set() : new Set(transfer.files.map((_, i) => i)),
    );
  };

  /**
   * 取定向链接的通行证（A1）。
   *
   * 只在**需要把它放进 URL** 时才换：中转下载走浏览器原生下载，
   * 带不上 Authorization 头，服务端只能从 query 里读身份。
   * 直传不经 URL（WebSocket 带令牌），所以这条路径用不到 pass。
   *
   * 换不到就抛错——静默不带 pass 会让下载变成 404，
   * 而用户看到的是一个「点了没反应」的按钮，比明确报错难查得多。
   */
  /**
   * 换通行证。
   *
   * **参数显式传入，不读 isLan 状态**。原因是降级回退：
   * 那一刻组件里的 mode 还是 'lan'（setMode 尚未重渲染），
   * 若这里靠 isLan 推导 needPass，会得到 false → 不带 pass 去打下载 → 404。
   * 定向链接的收件人会在最不该出错的时候拿到一个「打不开」。
   */
  const obtainPass = useCallback(
    async (forRelay: boolean): Promise<string | undefined> => {
      if (!forRelay || !transfer.recipientOnly) return undefined;
      const issued = await issuePass.mutateAsync();
      return issued.pass;
    },
    [transfer.recipientOnly, issuePass],
  );

  const setStage = useCallback((patch: Partial<DownloadView>) => {
    setView((v) => ({ ...v, ...patch }));
  }, []);

  /**
   * 中转下载：确认齐片 → 换通行证 → 交给浏览器原生下载。
   *
   * 抽成独立函数是为了**降级回退**能复用它：发送方在接收方等待期间
   * 把记录从 lan 改成了 relay（两阶段下这很正常），接收方要能立刻
   * 顺着这条路把文件拿走，而不是卡在「对方没连上」。
   */
  const downloadViaRelay = useCallback(async () => {
    const status = await fetchRelayStatus(transfer.code);
    if (!status.ready) {
      const pending = status.files
        .filter((f) => !f.completed)
        .map((f) => `${f.name}（${f.receivedParts.length}/${f.totalChunks}）`);
      throw new Error(`发送方还在上传：${pending.join('、')}`);
    }

    /**
     * 定向链接（A1）：先换通行证再打下载。
     * 换不到就直接抛，不发一个必然 404 的请求——
     * 「点了没反应」比一句明确的报错难查得多。
     */
    const pass = await obtainPass(true);

    setStage({ stage: 'transferring', message: '正在从中转拉取……' });

    /**
     * 选择集（A6）决定打哪个下载口：
     * - 选满 → 整包（沿用既有行为，文件名不带「部分」暗示）
     * - 只选了一部分且多于 1 个 → 带 files= 的整包
     * - 只选了 1 个 → 直接单文件下载，不必为一个文件包一层 zip
     */
    const selected = transfer.files.map((_, i) => i).filter((i) => picked.has(i));

    if (selected.length === 0) {
      throw new Error('先勾上至少一个文件，或者点「全选」');
    }

    if (selected.length === 1 && transfer.files.length > 1) {
      // 单个文件时不必打 zip：多一层解压是纯负担
      const only = selected[0]!;
      triggerRelayDownload(transfer.code, only, transfer.files[only]!.name, pass);
      setView({
        ...IDLE_VIEW,
        stage: 'done',
        ratio: 1,
        bytesDone: transfer.files[only]!.size,
        totalBytes: transfer.files[only]!.size,
        message: '已开始下载选中的 1 个文件',
      });
      return;
    }

    /**
     * 多文件走服务端打包：一次性拿一个 zip。
     * 逐个触发下载会在浏览器里连开 N 个连接、被弹窗拦截一半，
     * 而且用户还得自己找齐散落的文件。
     */
    if (selected.length > 1 || transfer.files.length === 1) {
      const partial = selected.length !== transfer.files.length;
      triggerRelayArchiveDownload(transfer.code, transfer.files.length, undefined, {
        files: partial ? selected : undefined,
        pass,
      });
      setView({
        ...IDLE_VIEW,
        stage: 'done',
        ratio: 1,
        bytesDone: pickedBytes,
        totalBytes: pickedBytes,
        message: partial
          ? `已开始下载选中的 ${selected.length} 个文件（zip）`
          : '已开始下载打包文件（zip）',
      });
      return;
    }
  }, [transfer, obtainPass, picked, pickedBytes, setStage]);

  /**
   * 直传失败后回查记录：发送方是不是已经改走中转了？
   *
   * 返回 true 表示「确实降级了，且中转那边已经可以取」，
   * 调用方据此不再把这次失败当错误报给用户——对接收方来说，
   * 文件拿到了就是拿到了，中间换了条路是发送方那边的事。
   */
  const fallbackToRelayIfDegraded = useCallback(async (): Promise<boolean> => {
    let next: Transfer;
    try {
      next = await qc.fetchQuery({
        queryKey: transferKeys.receive(transfer.code),
        queryFn: () => api.get<Transfer>(endpoints.receive(transfer.code)),
        staleTime: 0,
      });
    } catch {
      // 记录都读不到（过期/被删）：保持原错误，让上层如实报
      return false;
    }

    if (next.mode !== 'relay') return false;

    setMode('relay');
    toast('对方改走服务器了', {
      description: '直连没打通，文件已经在服务器上，这就从中转取。',
    });

    try {
      await downloadViaRelay();
      return true;
    } catch {
      return false;
    }
  }, [qc, transfer.code, downloadViaRelay]);

  /**
   * 直传：接收方必须先进信令房间，发送方才能发 offer。
   * 中转：直接打浏览器原生下载（服务端流式响应，不占前端内存）。
   */
  const startDownload = useCallback(async () => {
    if (running) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setView({
      ...IDLE_VIEW,
      stage: 'checking',
      totalBytes: transfer.totalBytes,
      message: isLan ? '正在与对方建立直连……' : '正在检查文件是否就绪……',
    });

    /**
     * 取件回执：在**真正开始下载**时上报，不是打开页面时。
     *
     * 中转的下载由服务端在流式响应里自己记，这里只需覆盖直传那条路
     * （直传的字节不经过服务器，服务端无从得知）。
     * 对中转再上报一次会让 downloadCount 翻倍——「取件次数」一旦虚高就没意义了。
     * 不 await：回执失败绝不能让下载失败。
     */
    if (isLan) {
      void reportDownload.mutateAsync(transfer.code).catch(() => {
        /* 静默：回执是附属动作 */
      });
    }

    try {
      if (isLan) {
        /**
         * 直传单独包一层 try：失败不代表这次取件失败。
         *
         * 两阶段发送下，发送方可能在我们等待期间才决定改走中转
         * （对方一直没连上 → 服务端把记录改成 relay，接收码不变）。
         * 这时候正确的反应是**顺着新路把文件取走**，而不是把
         * 「对方没连上」当成错误丢给用户——文件其实已经在服务器上了。
         */
        try {
        // 接收方无需登录：接收码本身就是短期凭证
        const result = await receiveDirect({
          code: transfer.code,
          token: getAccessToken() ?? undefined,
          onStage: (stage) => {
            setStage({
              stage,
              message:
                stage === 'signaling'
                  ? '正在等发送方……'
                  : stage === 'connecting'
                    ? '正在打通点对点通道……'
                    : '正在直传接收，不经过服务器',
            });
          },
          onProgress: (p: ReceiveProgress) => {
            setStage({
              stage: 'transferring',
              ratio: p.totalBytes > 0 ? p.receivedBytes / p.totalBytes : 0,
              bytesDone: p.receivedBytes,
              totalBytes: p.totalBytes,
              bytesPerSecond: p.bytesPerSecond,
              currentFileName: p.currentFileName,
              message: p.verifying
                ? '字节已收齐，正在逐文件核对 sha256……'
                : '正在直传接收，不经过服务器',
            });
          },
        });

        saveReceivedFiles(result.files);

        /**
         * 把校验结果落库（A4）。
         *
         * 这里是接收侧：`digests` 是本地算出来的真摘要，`outcome` 是发送方回给
         * 我们的结论。三种情况都要如实上报——
         * 尤其 `skipped`：它不等于成功，落库之后记录页才能明说「本次未做校验」，
         * 而不是让「可核验」永远只是一句系统内部的自述。
         *
         * 不 await（失败静默）：用户此刻要把文件拿走，落库是事后可查的事。
         */
        void reportVerify
          .mutateAsync({
            code: transfer.code,
            outcome: result.verify,
            files: Object.entries(result.digests ?? {}).map(([idx, sha256]) => {
              const i = Number(idx);
              return {
                index: i,
                name: result.files[i]?.name ?? transfer.files[i]?.name ?? '',
                size: result.files[i]?.size ?? 0,
                sha256,
              };
            }),
            ...(result.mismatches ? { mismatches: result.mismatches } : {}),
          })
          .catch(() => {
            /* 静默：结论已经当场告诉用户了 */
          });

        /**
         * 校验失败不能当成成功。文件已经在本地了，但内容与源不一致，
         * 用起来可能出错（图片打不开、压缩包解不了、代码跑不起来），
         * 必须明确告知并给出重传建议。
         */
        if (result.verify === 'failed') {
          const names = (result.mismatches ?? []).map((m) => m.name).join('、');
          const msg = `sha256 与发送方不一致：${names || '部分文件'}。文件已保存但内容可能有损坏，建议让对方重传。`;
          setView({
            ...IDLE_VIEW,
            stage: 'error',
            ratio: 1,
            bytesDone: result.totalBytes,
            totalBytes: result.totalBytes,
            message: msg,
          });
          toast.error('校验没通过', { description: msg });
          return;
        }

        const verified = result.verify === 'verified';
        setView({
          ...IDLE_VIEW,
          stage: 'done',
          ratio: 1,
          bytesDone: result.totalBytes,
          totalBytes: result.totalBytes,
          message: verified
            ? '直传完成，sha256 已与发送方核对一致'
            : '直传完成，文件已保存（本次未做校验）',
        });
        toast.success('文件已收到', {
          description: `${result.files.length} 个文件 · ${formatBytes(result.totalBytes)}${
            verified ? ' · 已校验' : ''
          }`,
        });
        return;
        } catch (directErr) {
          /**
           * 直连失败了。两种可能，必须分开处理：
           * 1. 对方已改走中转 → 回查记录，接着从中转取（用户不该看到报错）
           * 2. 真的没人来 → 如实说「发送方还没连上」，让他知道该去催对方
           */
          if (controller.signal.aborted) throw directErr;
          const recovered = await fallbackToRelayIfDegraded();
          if (recovered) return;
          throw directErr;
        }
      }

      // 一开始就是中转
      await downloadViaRelay();
    } catch (err) {
      if (controller.signal.aborted) {
        setView({ ...IDLE_VIEW, stage: 'idle', message: '已取消' });
        return;
      }
      const message = err instanceof Error ? err.message : '下载失败';
      setView((v) => ({ ...v, stage: 'error', message }));
      toast.error('没收成', { description: message });
    } finally {
      abortRef.current = null;
    }
  }, [isLan, running, setStage, transfer, reportDownload, reportVerify, downloadViaRelay]);

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setView({ ...IDLE_VIEW, stage: 'idle', message: '已取消' });
  };

  const percent = Math.round(view.ratio * 100);

  return (
    <div className="mx-auto max-w-xl space-y-5 py-4">
      {/* 头 */}
      <header className="animate-yank-in">
        <div className="flex items-center gap-2">
          <Badge tone={isLan ? 'yank' : 'pah'} dot>
            {isLan ? '局域网直传' : '服务器中转'}
          </Badge>
          {transfer.expiresAt && (
            <Badge tone="pah">
              <Clock className="h-2.5 w-2.5" />
              {formatRemaining(transfer.expiresAt)}
            </Badge>
          )}
        </div>
        <h1 className="display mt-3 text-3xl text-ink sm:text-4xl">
          {/**
           * 标题必须跟着载荷类型走。
           *
           * 文本快传时写「拽了个文件」是一句假话——下面既没有文件清单也没有下载按钮，
           * 用户会以为页面加载坏了。三种情况分开，才能让标题回答「我现在看到的是什么」。
           */}
          {transfer.kind === 'text'
            ? '有人给你甩了一段文本'
            : transfer.files.length > 1
              ? `${transfer.files.length} 个文件，一起拽过来`
              : '有人给你拽了个文件'}
        </h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-muted">
          {/**
           * 文本传输的字节数极小（几十字节），摆在标题下会让人以为「就这么点东西」。
           * 改用「一段文本」这四个字，把重点还给内容本身。
           */}
          <span className="tabular">
            {transfer.kind === 'text' ? '一段文本' : formatBytes(transfer.totalBytes)}
          </span>
          <span className="text-ink-faint/50">·</span>
          <span>来自 {transfer.counterpartLabel}</span>
          <span className="text-ink-faint/50">·</span>
          <span className="tabular text-ink-soft">接收码 {transfer.code}</span>
        </p>
      </header>

      {/**
       * 发件备注（A2）。
       *
       * 放在标题正下方、文件清单之前：这是发送方最想让对方看到的一句话
       * （「这是第三版，覆盖上一版」），把它压在文件列表下面等于没写。
       *
       * 渲染时不做换行处理也不注入任何 HTML：备注是**纯文本**，
       * 用 whitespace-pre-wrap 保住用户自己的换行，同时 React 天然转义，
       * 不需要额外的 sanitize（一旦引入 HTML 渲染，这条通道就变成 XSS 入口）。
       */}
      {transfer.note && (
        <div className="animate-slide-up relative rounded-xl border border-yank-400/25 bg-yank-400/[0.06] px-4 py-3">
          <p className="eyebrow mb-1.5">对方的留言</p>
          <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-soft">
            {transfer.note}
          </p>
        </div>
      )}

      {/**
       * 定向链接的说明（A1）。
       *
       * 只在**收件人自己看到**时提示一句「这条链接只给指定邮箱」：
       * 让他知道为什么不该随便转发，也解释了为什么别人打不开。
       */}
      {transfer.recipientOnly && (
        <p className="flex items-start gap-1.5 rounded-lg border border-line bg-white/[0.02] px-3 py-2 text-[11.5px] leading-relaxed text-ink-muted">
          <Lock className="mt-px h-3 w-3 shrink-0 text-ink-faint" />
          <span>
            发送方把这条链接限定给了指定收件人，别人打开会看不到内容。转发出去没有用。
          </span>
        </p>
      )}

      {/* 文本载荷（B 组：剪贴板快传）：不是文件，没有「下载」，只有「复制」 */}
      {transfer.kind === 'text' && (
        <TextReceivePanel text={transfer.text} capturedAt={transfer.createdAt} />
      )}

      {/* 文件清单 */}
      {transfer.kind === 'file' && (
      <div className="card-surface animate-slide-up overflow-hidden rounded-xl">
        {/**
         * 票据入口条（举报 / 反馈 / 申诉）。
         *
         * 放在文件清单**顶部**而不是页面底部的一句小字：
         * 这条入口的作用是「我正在看的这批文件有问题，现在就要说」，
         * 而人的判断发生在看文件名的那一刻。压到页脚之后，
         * 得先滚过下载按钮和风险提示才找得到，等于把入口做成了摆设。
         *
         * 三个入口并排而不是收进「更多」菜单：它们各自对应完全不同的处置动作
         * （下架内容 / 修故障 / 复议），折叠起来只会让人选错。
         */}
        {ticketKinds.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line/60 bg-canvas-raised/40 px-4 py-2.5">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted">
              <ShieldAlert className="h-3 w-3 shrink-0 text-ink-faint" />
              这批文件有问题？
            </span>
            {ticketKinds.map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => {
                  setTicketKind(kind);
                  setReportOpen(true);
                }}
                className={cn(
                  'inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] transition-colors',
                  kind === 'report'
                    ? 'text-ink-faint hover:bg-danger/10 hover:text-danger'
                    : 'text-ink-faint hover:bg-white/[0.06] hover:text-ink-soft',
                )}
              >
                <Flag className="h-3 w-3" />
                {kind === 'report'
                  ? '举报内容'
                  : kind === 'feedback'
                    ? '反馈问题'
                    : '对处置申诉'}
              </button>
            ))}
          </div>
        )}

        <div className="max-h-80 divide-y divide-line/60 overflow-y-auto">
          {transfer.files.map((f, i) => (
            <div key={`${f.name}-${i}`} className="flex items-center gap-3 px-4 py-3">
              {/**
               * 选择性下载的勾选框（A6）。
               *
               * 只在中转多文件时给：直传是整条通道一次性推流，没有「只收其中几个」
               * 这回事；单文件勾不勾都一样，摆个框只会让人以为还能少收一个。
               */}
              {!isLan && transfer.files.length > 1 && (
                <input
                  type="checkbox"
                  checked={picked.has(i)}
                  onChange={() => togglePick(i)}
                  aria-label={`选择 ${f.name}`}
                  className="h-3.5 w-3.5 shrink-0 accent-yank-400"
                />
              )}
              <FileGlyph name={f.name} mime={f.mime} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-medium text-ink">{f.name}</p>
                <p className="tabular text-[11.5px] text-ink-faint">
                  {formatBytes(f.size)}
                  {/* 目录传输时把相对路径露出来，否则同名文件看起来像重复项 */}
                  {f.path && f.path !== f.name && (
                    <span className="ml-1.5 text-ink-faint/70">{f.path}</span>
                  )}
                </p>
              </div>
              {!isLan && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-[11px]"
                  onClick={() => {
                    // 单个下载同样要带 pass（A1），否则定向链接会 404
                    void obtainPass(true)
                      .then((pass) => triggerRelayDownload(transfer.code, i, f.name, pass))
                      .catch((err: unknown) =>
                        toast.error('没收成', {
                          description: err instanceof Error ? err.message : '通行证获取失败',
                        }),
                      );
                  }}
                >
                  <Download className="h-3 w-3" />
                  单个
                </Button>
              )}
            </div>
          ))}
        </div>

        <div className="border-t border-line bg-canvas-raised/50 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] leading-relaxed text-ink-muted">
            {isLan ? (
              <>
                <Radio className="h-3 w-3 shrink-0 text-yank-400" />
                <span>直传不经过服务器，字节点对点流过，速度取决于你们之间的网络。</span>
              </>
            ) : (
              <>
                <Globe2 className="h-3 w-3 shrink-0 text-pah-400" />
                <span>经服务器中转，{formatRemaining(transfer.expiresAt)}连备份一起清掉。</span>
              </>
            )}
          </div>
          {/* 多文件时给一个明确的打包入口：省去逐个点、也不怕漏掉某个文件 */}
          {!isLan && transfer.files.length > 1 && (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[11px] text-ink-soft hover:text-ink"
                disabled={picked.size === 0}
                onClick={() => {
                  const partial = picked.size !== transfer.files.length;
                  void (partial ? obtainPass(true) : Promise.resolve(undefined))
                    .then((pass) =>
                      triggerRelayArchiveDownload(transfer.code, transfer.files.length, undefined, {
                        // 选满时不带 files：走整包那条既有路径，行为与以前完全一致
                        files: partial ? [...picked].sort((a, b) => a - b) : undefined,
                        pass,
                      }),
                    )
                    .catch((err: unknown) =>
                      toast.error('打包没成功', {
                        description: err instanceof Error ? err.message : '通行证获取失败',
                      }),
                    );
                }}
              >
                <Archive className="h-3 w-3" />
                {picked.size === transfer.files.length
                  ? '打包成一个 zip 下载'
                  : `只打包选中的 ${picked.size} 个`}
              </Button>

              {/* 全选 / 取消全选：文件多时逐个点太累，而这两件事都是高频 */}
              <button
                type="button"
                onClick={togglePickAll}
                className="text-[11px] text-ink-faint underline-offset-2 transition-colors hover:text-ink-soft hover:underline"
              >
                {allPicked ? '取消全选' : '全选'}
              </button>
            </div>
          )}
        </div>
      </div>
      )}

      {/* 主行动：文本没有「下载」这一步，所以整块隐藏 */}
      {transfer.kind === 'file' && (
      <div className="animate-slide-up space-y-2">
        <Button
          variant={isLan ? 'primary' : 'pah'}
          size="xl"
          block
          loading={running}
          onClick={() => void startDownload()}
          disabled={running || (!isLan && transfer.files.length > 1 && picked.size === 0)}
        >
          {running ? (
            <>
              <RotateCw className="h-4 w-4 animate-spin" />
              {view.stage === 'transferring' ? '正在接收……' : '正在连接……'}
            </>
          ) : (
            <>
              <Download className="h-4 w-4" />
              {/**
               * 按钮文案必须跟着勾选变（A6）。
               * 勾了 3 个却写「下载全部（120 MB）」，用户会以为自己的勾选没用——
               * 而这时候他已经准备点下去了。
               */}
              {isLan
                ? `下载全部（${formatBytes(transfer.totalBytes)}）`
                : allPicked
                  ? `下载全部（${formatBytes(transfer.totalBytes)}）`
                  : picked.size === 0
                    ? '先勾选要下载的文件'
                    : `下载选中的 ${picked.size} 个（${formatBytes(pickedBytes)}）`}
            </>
          )}
        </Button>

        {/* 真实进度：直传时逐字节刷新；中转交给浏览器下载条 */}
        {running && (
          <div className="rounded-lg border border-line bg-canvas-raised px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] font-medium text-ink">
                  {view.currentFileName || '准备中'}
                </p>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">{view.message}</p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={cancel}
                className="shrink-0 text-ink-faint hover:text-danger"
              >
                <X className="h-3.5 w-3.5" />
                取消
              </Button>
            </div>
            <div className="mt-2.5 space-y-1.5">
              <Progress
                value={percent}
                tone={isLan ? 'yank' : 'pah'}
                className="h-1.5"
                striped={view.stage !== 'transferring'}
              />
              <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
                <span className="tabular">
                  {formatBytes(view.bytesDone)} / {formatBytes(view.totalBytes)}
                </span>
                <span className="tabular text-ink-muted">
                  {view.bytesPerSecond > 0 ? `${formatBytes(view.bytesPerSecond)}/s` : '—'}
                </span>
              </div>
            </div>
          </div>
        )}

        {view.stage === 'error' && (
          <p className="rounded-md border border-danger/25 bg-danger/[0.06] px-3 py-2 text-[11.5px] leading-relaxed text-danger">
            {view.message}
          </p>
        )}

        {view.stage === 'done' && (
          <p className="text-center text-[11.5px] text-ok">{view.message}</p>
        )}

        {!isLoggedIn && isLan && (
          <p className="text-center text-[11.5px] leading-relaxed text-ink-faint">
            收文件不需要登录。想留下接收记录，登录一次就行。
          </p>
        )}
        {!isLoggedIn && !isLan && (
          <p className="text-center text-[11.5px] leading-relaxed text-ink-faint">
            收文件不需要登录。想留下接收记录，登录一次就行。
          </p>
        )}
      </div>
      )}

      {/* 风险文件提示：拦截新房能挡住新上传，存量记录只能在这里提醒 */}
      {riskyFiles.length > 0 && (
        <div className="flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger/[0.06] px-4 py-3">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-danger">
              这批文件里有 {riskyFiles.length} 个可执行 / 脚本类文件
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
              {riskyFiles.map((f) => f.name).join('、')}
              <br />
              新发起的传输已不允许这类文件（{blockedExtensionListText()}）。这份是存量记录，
              如果来源不可信，请不要打开。
            </p>
          </div>
        </div>
      )}

      {/* 提醒 */}
      <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface/40 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] leading-relaxed text-ink-muted">
            只下载你认得的人发来的文件。链接本身就是凭证，别转发给第三方。
          </p>
          {/**
           * 票据入口只在文件清单**没渲染**时补在这里。
           *
           * 文本载荷（kind=text）没有文件清单那张卡片，入口条也就没有附着点；
           * 但一个只会转发链接的页面同样需要「这条内容有问题」的出口。
           * 两处都渲染会出现同一页两套按钮——那不是多一个入口，是让人怀疑哪个才算数。
           */}
          {transfer.kind !== 'file' && ticketKinds.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
              {ticketKinds.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => {
                    setTicketKind(kind);
                    setReportOpen(true);
                  }}
                  className={cn(
                    'inline-flex items-center gap-1 text-[11.5px] text-ink-faint transition-colors',
                    kind === 'report' ? 'hover:text-danger' : 'hover:text-ink-soft',
                  )}
                >
                  <Flag className="h-3 w-3" />
                  {kind === 'report'
                    ? '举报这条内容'
                    : kind === 'feedback'
                      ? '下载出问题了'
                      : '我对处置有异议'}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <TicketDialog
        code={transfer.code}
        kind={ticketKind}
        open={reportOpen}
        onClose={() => setReportOpen(false)}
      />
    </div>
  );
}

/**
 * 文本载荷的收件面板（B 组）。
 *
 * ## 为什么是「复制」而不是「下载」
 *
 * 文本不是文件：给它一个 .txt 下载按钮，用户还要去找文件、打开、全选、复制，
 * 而他要的只是把这段字贴到别处。所以主行动就是复制。
 *
 * ## 为什么不渲染 HTML / Markdown
 *
 * 用 `whitespace-pre-wrap` + React 的天然转义，保住用户自己的换行，
 * 同时**绝不**引入 `dangerouslySetInnerHTML`：
 * 一旦这条通道能渲染 HTML，它立刻变成一个 XSS 入口，
 * 而「传文本」这个功能本身根本不需要富文本。
 *
 * ## 复制失败要有兜底
 *
 * `navigator.clipboard` 在非 HTTPS / 非 localhost 下不可用（浏览器限制）。
 * 这时提示用户手动选中——`select-none` 不在这里用，正是为了让「选中复制」这条路永远可行。
 */
function TextReceivePanel({ text, capturedAt }: { text: string | null; capturedAt: string }) {
  const [copied, setCopied] = useState(false);

  /**
   * 锁定视图（设了提取码未解锁）时 text 是 null。
   * 这时不该显示一个空白的代码框——那和「发了段空白」长得一样。
   */
  if (text === null) {
    return (
      <div className="animate-slide-up rounded-xl border border-line bg-surface/40 px-4 py-6 text-center">
        <p className="text-[12.5px] text-ink-muted">这段文本还没有解锁。</p>
      </div>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('复制失败', {
        description: '浏览器限制了剪贴板访问（需要 HTTPS 或 localhost）。可以手动选中复制。',
      });
    }
  };

  const bytes = new TextEncoder().encode(text).byteLength;
  const isUrl = /^https?:\/\/\S+$/.test(text.trim());

  return (
    <div className="animate-slide-up space-y-3">
      <div className="card-surface overflow-hidden rounded-xl">
        <div className="flex items-center justify-between gap-3 border-b border-line/60 px-4 py-2.5">
          <p className="text-[11.5px] text-ink-faint">
            一段文本 · {text.length} 字 · {formatBytes(bytes)}
          </p>
          <Button variant="ghost" size="sm" className="text-ink-soft hover:text-ink" onClick={() => void copy()}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? '已复制' : '复制'}
          </Button>
        </div>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[12.5px] leading-relaxed text-ink-soft">
          {text}
        </pre>
      </div>

      {/* 纯链接时给一个直达入口：一段 URL 的全部用途就是点开它 */}
      {isUrl && (
        <a
          href={text.trim()}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="flex items-center justify-center gap-1.5 rounded-lg border border-yank-400/30 bg-yank-400/[0.06] px-3 py-2 text-[12px] text-yank-300 transition-colors hover:bg-yank-400/[0.1]"
        >
          <Globe2 className="h-3.5 w-3.5" />
          打开这个链接
        </a>
      )}

      <p className="text-[11px] leading-relaxed text-ink-faint">
        {formatRelativeTime(capturedAt)}发来。文本同样按保留期销毁，到期后这段字就没了。
      </p>
    </div>
  );
}

/**
 * 票据弹窗（举报 / 反馈 / 申诉共用）。
 * 不需要登录（举报人正是打开链接的外人），所以表单必须足够短：
 * 分类必填、说明选填。要求填一堆东西的入口，等于没有入口。
 *
 * 三个类型的差异只在「标题 + 分类选项」：
 * - 举报：内容违规 → 核实后下架
 * - 反馈：传输本身坏了 → 定位故障（不该下架任何东西）
 * - 申诉：发送方对被下架有异议 → 复议
 * 分类选项由 `categoriesForKind(kind)` 给出，与服务端校验用的是同一张表，
 * 因此不会出现「前端能选、后端拒收」这种最难排查的组合。
 */
function TicketDialog({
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
          title: '举报这条内容',
          desc: '举报不需要登录。核实后我们会下架内容并处理发送方，你可以选择留一个邮箱接收结果。',
          action: '提交举报',
        }
      : kind === 'feedback'
        ? {
            title: '反馈一个问题',
            desc: '下载失败、文件损坏、内容对不上——这些不需要下架任何东西，告诉我们就好。留个邮箱可以收到处理进展。',
            action: '提交反馈',
          }
        : {
            title: '我对处置有异议',
            desc: '这条传输被下架了，如果你认为处置有误，可以在这里申诉。我们会重新核对一次。',
            action: '提交申诉',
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
            <Label>{kind === 'feedback' ? '遇到什么情况' : '问题类型'}</Label>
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
            <Label htmlFor="report-detail">补充说明（选填）</Label>
            <Textarea
              id="report-detail"
              placeholder={
                kind === 'feedback'
                  ? '比如「点下载后一直卡在 0%」「解压出来是乱码」'
                  : '简单说一句你看到了什么，能帮我们更快判断'
              }
              value={detail}
              maxLength={500}
              onChange={(e) => setDetail(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-email">你的邮箱（选填）</Label>
            <Input
              id="report-email"
              type="email"
              placeholder="留了就能收到处理结果"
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
