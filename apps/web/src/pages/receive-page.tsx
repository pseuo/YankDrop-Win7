import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  Check,
  Clock,
  Copy,
  Download,
  Eye,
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
  formatBytes,
  formatRelativeTime,
  formatRemaining,
  isBlockedFileName,
  type ReportKind,
  type Transfer,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import {
  useAcceptReceive,
  useCapabilities,
  useIssueReceivePass,
  useReceiveGate,
  useReceiveInfo,
  useReportDownload,
  useReportVerify,
  transferKeys,
} from '@/hooks/use-transfers';
import { useAuth } from '@/hooks/use-auth';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/separator';
import { LockedGate } from '@/components/receive/locked-gate';
import { FileThumb } from '@/components/receive/file-thumb';
import { MediaPreview } from '@/components/receive/media-preview';
import { TicketDialog } from '@/components/receive/ticket-dialog';
import { SaveToDeviceHint } from '@/components/save-to-device-hint';
import { useI18n } from '@/lib/i18n';
import { isHeifMedia, mediaKindOf } from '@/lib/media';
import { receiveDirect } from '@/lib/direct';
import { saveReceivedFiles, type ReceiveProgress } from '@/lib/direct/receiver';
import {
  downloadRelayFileDecrypted,
  fetchRelayStatus,
  triggerRelayDownload,
  triggerRelayArchiveDownload,
} from '@/lib/relay-uploader';
import { api, endpoints, getAccessToken } from '@/lib/api';
import { toast } from 'sonner';

/**
 * 收件页：零安装。
 * 有 code 就直接展示文件；没有 code 让用户输入 8 位接收码。
 */
export function ReceivePage() {
  const { code } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const { t } = useI18n();
  const { status } = useAuth();
  const [input, setInput] = useState('');

  const { data, isLoading, error } = useReceiveInfo(code);

  /**
   * 解锁后拿到的提取码（只在内存里）。
   *
   * 端到端加密的链接用它解密文件——服务器只有密文，
   * 解密必须发生在这台机器上。它不进 URL、不落盘。
   */
  const [unlockPin, setUnlockPin] = useState('');

  /**
   * 确认取件：登录用户打开链接就把这条传输绑定到自己的账号。
   *
   * 为什么自动做而不是给个按钮：绑定本身对用户没有任何可见收益，
   * 它的价值全在事后——「这条文件是谁取的」在记录里查得到。
   * 让用户为了一件自己看不见的好处点一次按钮，是把后台成本转嫁给用户。
   *
   * 未登录的人不绑：「零安装接收」是这条产品线的前提，
   * 为了可追溯而要求对方注册，等于把核心场景挡在门外。
   */
  const accept = useAcceptReceive(code);
  useEffect(() => {
    if (status !== 'authenticated') return;
    if (!code || !data || error) return;
    if (accept.isPending || accept.isSuccess) return;
    accept.mutate();
    // 只在「拿到记录之后」跑一次；accept 自身失败也不重试——
    // 绑定失败不影响收件本身，不该在这里反复重试。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, code, data, error]);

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
          <h1 className="display mt-4 text-2xl text-ink">{t('receive.enterCode')}</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
            {t('receive.enterCodeHint')}
          </p>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = input.trim().toLowerCase();
              if (clean.length < 4) {
                toast.error(t('receive.codeTooShort'));
                return;
              }
              navigate(`/receive/${clean}`);
            }}
            className="mt-5 space-y-3"
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t('receive.codePlaceholder')}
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
              {t('receive.pickup')}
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
            {needLogin ? t('receive.linkRestrictedTitle') : t('receive.notRecipientTitle')}
          </h1>
          <p className="mx-auto mt-2 max-w-sm text-[13px] leading-relaxed text-ink-muted">
            {needLogin
              ? t('receive.linkRestrictedDesc')
              : t('receive.notRecipientDesc')}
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
                  {t('receive.loginAsRecipient')}
                </Link>
              </Button>
            )}
            <Button asChild variant="secondary" size="md">
              <a href="/receive">{t('receive.tryAnotherCode')}</a>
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
        <h1 className="display mt-4 text-2xl text-ink">{t('receive.goneTitle')}</h1>
        <p className="mx-auto mt-2 max-w-xs text-[13px] leading-relaxed text-ink-muted">
          {error instanceof Error ? error.message : t('receive.invalidCodeOrExpired')}
          {t('receive.relayDestroyNote')}
        </p>
        <Button asChild variant="secondary" size="md" className="mt-5">
          <a href="/receive">{t('receive.tryAnotherCode')}</a>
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
    return <LockedGate transfer={data} onUnlock={setUnlockPin} />;
  }

  return (
    <ReceiveDetail
      transfer={data}
      isLoggedIn={status === 'authenticated'}
      unlockPin={unlockPin}
    />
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

function ReceiveDetail({
  transfer,
  isLoggedIn,
  unlockPin,
}: {
  transfer: Transfer;
  isLoggedIn: boolean;
  /** 解锁时输入的提取码：端到端加密链接用它解密 */
  unlockPin: string;
}) {
  const { t } = useI18n();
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
   * 预览的打开状态。
   *
   * 通行证在这里就换好、随预览一起带下去，而不是让灯箱自己再换一次：
   * 定向链接的取件人要连着翻好几张照片，每翻一张换一次 pass 既慢又容易漏，
   * 一旦漏了就变成「这张能看、下一张 404」——最难解释的一类 bug。
   */
  const [preview, setPreview] = useState<{ index: number; pass?: string } | null>(null);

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

  /**
   * 缩略图共用的通行证：定向链接下换一次就够，几十张图不能换几十次。
   * 用 ref 缓存 Promise（不是缓存结果）——并发挂载多个缩略图时也只触发一次换证。
   * 换证失败不缓存失败态：下次挂载还能重试，而不是让整页缩略图永久退回图标。
   */
  const thumbPassRef = useRef<Promise<string | undefined> | null>(null);
  const getThumbPass = useCallback((): Promise<string | undefined> => {
    if (!thumbPassRef.current) {
      thumbPassRef.current = obtainPass(true).catch((err: unknown) => {
        thumbPassRef.current = null;
        throw err;
      });
    }
    return thumbPassRef.current;
  }, [obtainPass]);

  const setStage = useCallback((patch: Partial<DownloadView>) => {
    setView((v) => ({ ...v, ...patch }));
  }, []);

  /**
   * 打开预览。
   *
   * 换通行证失败时**不要静默打开**：那会让灯箱里所有的图都加载失败，
   * 看起来像「这些照片坏了」。明确报错，用户才知道是链接权限的问题。
   */
  const openPreview = useCallback(
    (index: number) => {
      void obtainPass(true)
        .then((pass) => setPreview({ index, pass }))
        .catch((err: unknown) =>
          toast.error(t('receive.receiveFailed'), {
            description: err instanceof Error ? err.message : t('receive.passFailed'),
          }),
        );
    },
    [obtainPass, t],
  );

  /**
   * 中转下载：确认齐片 → 换通行证 → 交给浏览器原生下载。
   *
   * 抽成独立函数是为了**降级回退**能复用它：发送方在接收方等待期间
   * 把记录从 lan 改成了 relay（两阶段下这很正常），接收方要能立刻
   * 顺着这条路把文件拿走，而不是卡在「对方没连上」。
   */
  /**
   * 下载一个文件（端到端加密与明文走同一条入口）。
   *
   * 加密文件必须走 JS 解密：服务器存的是密文，
   * 把它当普通文件丢给浏览器下载，用户拿到的就是一堆乱码。
   */
  const downloadOne = useCallback(
    async (index: number, pass?: string) => {
      const meta = transfer.files[index];
      if (!meta) return;
      if (!meta.enc) {
        triggerRelayDownload(transfer.code, index, meta.name, pass);
        return;
      }
      if (!unlockPin) {
        throw new Error(t('receive.e2eeNeedPin'));
      }
      await downloadRelayFileDecrypted({
        code: transfer.code,
        fileIndex: index,
        filename: meta.name,
        enc: meta.enc,
        passphrase: unlockPin,
        pass,
      });
    },
    [transfer.code, transfer.files, unlockPin, t],
  );

  const downloadViaRelay = useCallback(async () => {
    const status = await fetchRelayStatus(transfer.code);
    if (!status.ready) {
      const pending = status.files
        .filter((f) => !f.completed)
        .map((f) => `${f.name}（${f.receivedParts.length}/${f.totalChunks}）`);
      throw new Error(t('receive.senderUploading', { names: pending.join('、') }));
    }

    /**
     * 定向链接（A1）：先换通行证再打下载。
     * 换不到就直接抛，不发一个必然 404 的请求——
     * 「点了没反应」比一句明确的报错难查得多。
     */
    const pass = await obtainPass(true);

    setStage({ stage: 'transferring', message: t('receive.relayFetching') });

    /**
     * 选择集（A6）决定打哪个下载口：
     * - 选满 → 整包（沿用既有行为，文件名不带「部分」暗示）
     * - 只选了一部分且多于 1 个 → 带 files= 的整包
     * - 只选了 1 个 → 直接单文件下载，不必为一个文件包一层 zip
     */
    const selected = transfer.files.map((_, i) => i).filter((i) => picked.has(i));

    if (selected.length === 0) {
      throw new Error(t('receive.pickFirstHint'));
    }

    if (selected.length === 1 && transfer.files.length > 1) {
      // 单个文件时不必打 zip：多一层解压是纯负担
      const only = selected[0]!;
      await downloadOne(only, pass);
      setView({
        ...IDLE_VIEW,
        stage: 'done',
        ratio: 1,
        bytesDone: transfer.files[only]!.size,
        totalBytes: transfer.files[only]!.size,
        message: t('receive.startedSelectedOne'),
      });
      return;
    }

    /**
     * 多文件走服务端打包：一次性拿一个 zip。
     * 逐个触发下载会在浏览器里连开 N 个连接、被弹窗拦截一半，
     * 而且用户还得自己找齐散落的文件。
     */
    /**
     * 端到端加密的文件**不能走服务端打包**：
     * 服务端只有密文，打出来的 zip 里也是密文——用户解开看到的是乱码，
     * 那比下载失败更糟（他以为文件坏了）。
     * 所以加密链接逐个下载：每个文件在浏览器里解密后单独保存。
     */
    const encrypted = selected.some((i) => transfer.files[i]?.enc);
    if (encrypted) {
      for (const i of selected) {
        await downloadOne(i, pass);
      }
      setView({
        ...IDLE_VIEW,
        stage: 'done',
        ratio: 1,
        bytesDone: pickedBytes,
        totalBytes: pickedBytes,
        message: t('receive.e2eeDownloaded', { count: selected.length }),
      });
      return;
    }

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
          ? t('receive.startedZipPicked', { count: selected.length })
          : t('receive.startedZipAll'),
      });
      return;
    }
  }, [transfer, obtainPass, picked, pickedBytes, setStage, t]);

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
    toast(t('receive.fallbackRelayTitle'), {
      description: t('receive.fallbackRelayDesc'),
    });

    try {
      await downloadViaRelay();
      return true;
    } catch {
      return false;
    }
  }, [qc, transfer.code, downloadViaRelay, t]);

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
      message: isLan ? t('receive.directConnecting') : t('receive.checkingReady'),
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
                  ? t('receive.waitingSender')
                  : stage === 'connecting'
                    ? t('receive.p2pOpening')
                    : t('receive.directReceiving'),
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
                ? t('receive.verifyingSha')
                : t('receive.directReceiving'),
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
          const msg = t('receive.shaMismatch', { names: names || t('receive.someFiles') });
          setView({
            ...IDLE_VIEW,
            stage: 'error',
            ratio: 1,
            bytesDone: result.totalBytes,
            totalBytes: result.totalBytes,
            message: msg,
          });
          toast.error(t('receive.verifyFailed'), { description: msg });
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
            ? t('receive.directDoneVerified')
            : t('receive.directDoneUnverified'),
        });
        toast.success(t('receive.received'), {
          description: `${t('receive.receivedDesc', {
            count: result.files.length,
            size: formatBytes(result.totalBytes),
          })}${verified ? t('receive.verifiedTag') : ''}`,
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
        setView({ ...IDLE_VIEW, stage: 'idle', message: t('receive.canceled') });
        return;
      }
      const message = err instanceof Error ? err.message : t('receive.downloadFailed');
      setView((v) => ({ ...v, stage: 'error', message }));
      toast.error(t('receive.receiveFailed'), { description: message });
    } finally {
      abortRef.current = null;
    }
  }, [isLan, running, setStage, transfer, reportDownload, reportVerify, downloadViaRelay, t]);

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setView({ ...IDLE_VIEW, stage: 'idle', message: t('receive.canceled') });
  };

  const percent = Math.round(view.ratio * 100);

  return (
    <div className="mx-auto max-w-xl space-y-5 py-4">
      {/* 头 */}
      <header className="animate-yank-in">
        <div className="flex items-center gap-2">
          <Badge tone={isLan ? 'yank' : 'pah'} dot>
            {isLan ? t('receive.modeLan') : t('receive.modeRelay')}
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
            ? t('receive.textReceivedTitle')
            : transfer.files.length > 1
              ? t('receive.multiFilesTitle', { count: transfer.files.length })
              : t('receive.singleFileTitle')}
        </h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-muted">
          {/**
           * 文本传输的字节数极小（几十字节），摆在标题下会让人以为「就这么点东西」。
           * 改用「一段文本」这四个字，把重点还给内容本身。
           */}
          <span className="tabular">
            {transfer.kind === 'text' ? t('receive.textBadge') : formatBytes(transfer.totalBytes)}
          </span>
          <span className="text-ink-faint/50">·</span>
          <span>{t('receive.from', { name: transfer.counterpartLabel })}</span>
          <span className="text-ink-faint/50">·</span>
          <span className="tabular text-ink-soft">{t('receive.codeDisplay', { code: transfer.code })}</span>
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
          <p className="eyebrow mb-1.5">{t('receive.senderNote')}</p>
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
        <p className="flex items-start gap-1.5 rounded-lg border border-line bg-wash px-3 py-2 text-[11.5px] leading-relaxed text-ink-muted">
          <Lock className="mt-px h-3 w-3 shrink-0 text-ink-faint" />
          <span>{t('receive.recipientOnlyNote')}</span>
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
              {t('receive.ticketPrompt')}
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
                    : 'text-ink-faint hover:bg-wash-strong hover:text-ink-soft',
                )}
              >
                <Flag className="h-3 w-3" />
                {kind === 'report'
                  ? t('receive.ticketReport')
                  : kind === 'feedback'
                    ? t('receive.ticketFeedback')
                    : t('receive.ticketAppeal')}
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
                  aria-label={t('receive.pickFile', { name: f.name })}
                  className="h-3.5 w-3.5 shrink-0 accent-yank-400"
                />
              )}
              <FileThumb
                code={transfer.code}
                index={i}
                name={f.name}
                mime={f.mime}
                // 只有中转的图片能出缩略图：直传没有服务端字节可读，HEIC 要 WASM 太重。
                // 两类都退回文件类型图标，点开预览的路径不受影响。
                enabled={
                  !isLan &&
                  mediaKindOf(f.name, f.mime) === 'image' &&
                  !isHeifMedia(f.name, f.mime)
                }
                getPass={getThumbPass}
                onOpen={() => openPreview(i)}
              />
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
                <>
                  {/**
                   * 预览入口只给图片/视频。
                   * 直传（isLan）不给：文件已经被推进了本机文件夹，浏览器手里没有字节，
                   * 更没有「服务器上那份」可读——摆一个点了必然失败的按钮是最差的设计。
                   */}
                  {mediaKindOf(f.name, f.mime) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 gap-1 px-2 text-[11px]"
                      onClick={() => openPreview(i)}
                      aria-label={t('receive.previewFile', { name: f.name })}
                    >
                      <Eye className="h-3 w-3" />
                      {t('receive.preview')}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-[11px]"
                    onClick={() => {
                      // 单个下载同样要带 pass（A1），否则定向链接会 404
                      void obtainPass(true)
                        .then((pass) => downloadOne(i, pass))
                        .catch((err: unknown) =>
                          toast.error(t('receive.receiveFailed'), {
                            description: err instanceof Error ? err.message : t('receive.passFailed'),
                          }),
                        );
                    }}
                  >
                    <Download className="h-3 w-3" />
                    {t('receive.single')}
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>

        <div className="border-t border-line bg-canvas-raised/50 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] leading-relaxed text-ink-muted">
            {isLan ? (
              <>
                <Radio className="h-3 w-3 shrink-0 text-yank-400" />
                <span>{t('receive.directFootnote')}</span>
              </>
            ) : (
              <>
                <Globe2 className="h-3 w-3 shrink-0 text-pah-400" />
                {/* 永久保存的中转没有过期时刻，formatRemaining 会退回「直传无期限」——
                    对一条中转记录说「直传」是错话。按意图分两支说清楚 */}
                <span>
                  {transfer.permanent
                    ? t('receive.relayPermanent')
                    : t('receive.relayUntil', { remaining: formatRemaining(transfer.expiresAt) })}
                </span>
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
                      toast.error(t('receive.zipFailed'), {
                        description: err instanceof Error ? err.message : t('receive.passFailed'),
                      }),
                    );
                }}
              >
                <Archive className="h-3 w-3" />
                {picked.size === transfer.files.length
                  ? t('receive.zip')
                  : t('receive.zipPicked', { count: picked.size })}
              </Button>

              {/* 全选 / 取消全选：文件多时逐个点太累，而这两件事都是高频 */}
              <button
                type="button"
                onClick={togglePickAll}
                className="text-[11px] text-ink-faint underline-offset-2 transition-colors hover:text-ink-soft hover:underline"
              >
                {allPicked ? t('receive.deselectAll') : t('receive.selectAll')}
              </button>
            </div>
          )}
        </div>
      </div>
      )}

      {/**
       * 媒体预览（灯箱）。
       *
       * 挂在清单外面、与清单同级：灯箱是覆盖层，不应该被清单那个
       * `max-h-80 overflow-y-auto` 的容器裁掉。
       */}
      {transfer.kind === 'file' && preview && (
        <MediaPreview
          open
          onOpenChange={(next) => {
            if (!next) setPreview(null);
          }}
          code={transfer.code}
          files={transfer.files}
          index={preview.index}
          onIndexChange={(i) => setPreview((prev) => (prev ? { ...prev, index: i } : prev))}
          pass={preview.pass}
          onDownload={(i) => {
            // 走与清单里那颗按钮完全相同的链路，避免两条路出现「一条带 pass 一条没带」
            void obtainPass(true)
              .then((pass) => downloadOne(i, pass))
              .catch((err: unknown) =>
                toast.error(t('receive.receiveFailed'), {
                  description: err instanceof Error ? err.message : t('receive.passFailed'),
                }),
              );
          }}
        />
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
              {view.stage === 'transferring' ? t('receive.downloading') : t('receive.connecting')}
            </>
          ) : (
            <>
              <Download className="h-4 w-4" />
              {/**
               * 按钮文案必须跟着勾选变（A6）。
               * 勾了 3 个却写「下载全部（120 MB）」，用户会以为自己的勾选没用——
               * 而这时候他已经准备点下去了。
               */}
              {isLan || allPicked
                ? t('receive.downloadAll', { size: formatBytes(transfer.totalBytes) })
                : picked.size === 0
                  ? t('receive.selectHint')
                  : t('receive.downloadPicked', {
                      count: picked.size,
                      size: formatBytes(pickedBytes),
                    })}
            </>
          )}
        </Button>

        {/* 真实进度：直传时逐字节刷新；中转交给浏览器下载条 */}
        {running && (
          <div className="rounded-lg border border-line bg-canvas-raised px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] font-medium text-ink">
                  {view.currentFileName || t('receive.preparing')}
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
                {t('action.cancel')}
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

        {/**
         * 移动端收件闭环的最后一环：零安装用户点完下载后最关心「文件去哪了」。
         * 桌面端组件内部返回 null，不会打扰；iOS/Android 按平台与文件类型给可操作指引。
         */}
        {view.stage === 'done' && transfer.kind === 'file' && (
          <SaveToDeviceHint files={transfer.files} />
        )}

        {!isLoggedIn && isLan && (
          <p className="text-center text-[11.5px] leading-relaxed text-ink-faint">
            {t('receive.loginHint')}
          </p>
        )}
        {!isLoggedIn && !isLan && (
          <p className="text-center text-[11.5px] leading-relaxed text-ink-faint">
            {t('receive.loginHint')}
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
              {t('receive.riskyFiles', { count: riskyFiles.length })}
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
              {riskyFiles.map((f) => f.name).join('、')}
              <br />
              {t('receive.riskyBlockedNew', { exts: blockedExtensionListText() })}
              <br />
              {t('receive.riskyDontOpen')}
            </p>
          </div>
        </div>
      )}

      {/* 提醒 */}
      <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface/40 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] leading-relaxed text-ink-muted">
            {t('receive.safetyNote')}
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
                    ? t('receive.ticketReportFull')
                    : kind === 'feedback'
                      ? t('receive.downloadIssue')
                      : t('receive.ticketAppealFull')}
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
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  /**
   * 锁定视图（设了提取码未解锁）时 text 是 null。
   * 这时不该显示一个空白的代码框——那和「发了段空白」长得一样。
   */
  if (text === null) {
    return (
      <div className="animate-slide-up rounded-xl border border-line bg-surface/40 px-4 py-6 text-center">
        <p className="text-[12.5px] text-ink-muted">{t('receive.textLocked')}</p>
      </div>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('receive.copyFailed'), {
        description: t('receive.copyFailedDesc'),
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
            {t('receive.textMeta', { count: text.length, size: formatBytes(bytes) })}
          </p>
          <Button variant="ghost" size="sm" className="text-ink-soft hover:text-ink" onClick={() => void copy()}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? t('action.copied') : t('action.copy')}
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
          {t('receive.openLink')}
        </a>
      )}

      <p className="text-[11px] leading-relaxed text-ink-faint">
        {t('receive.textArrived', { time: formatRelativeTime(capturedAt) })}
      </p>
    </div>
  );
}

