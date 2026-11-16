import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  Clock,
  Copy,
  Gauge,
  Globe2,
  KeyRound,
  Lock,
  MessageSquare,
  Radio,
  Share2,
  ShieldCheck,
  Trash2,
  Type,
  UserRound,
  Wifi,
  X,
} from 'lucide-react';
import {
  formatBytes,
  formatRemaining,
  MAX_FILE_SIZE_BYTES,
  NOTE_MAX_LENGTH,
  RELAY_QUOTA_DEFAULTS,
  retentionLabel,
  TEXT_MAX_LENGTH,
  type RecentRecipient,
  type RouteProbeResult,
  type Transfer,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { useCapabilities, useRecentRecipients } from '@/hooks/use-transfers';
import { useSiteBanners } from '@/hooks/use-site-banners';
import { useTransferOrchestrator, type TransferProgressView } from '@/hooks/use-transfer-flow';
import { probeRouteCapability, type RouteCapability } from '@/lib/route-probe';
import type { CollectedFile } from '@/lib/folder-drop';
import { Dropzone, DropBar, FileRow } from '@/components/dropzone';
import { NoticeBar, PromoCards } from '@/components/site-banners';
import { QrCode } from '@/components/qr-code';
import { InstallPrompt } from '@/components/install-prompt';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { Input, Label, Textarea } from '@/components/ui/input';
import { toast } from 'sonner';

export function SendPage() {
  const { status, user } = useAuth();
  const capabilities = useCapabilities();
  /**
   * 公告与广告位。
   *
   * 拿不到就当作「没有」：首页的主职责是投放文件，
   * 公告服务挂了不该让整个首屏变成错误页（见 use-site-banners 的注释）。
   */
  const banners = useSiteBanners();
  /** 匿名通道打开时，未登录也能点发送（服务端会按影子账号计额度） */
  const canSend = status === 'authenticated' || Boolean(capabilities.data?.anonSendEnabled);
  /**
   * 文件用 CollectedFile 存：它带 `path`（目录递归才有），
   * 发送时既用于建单的 FileMeta，也决定 zip 里能不能还原目录结构。
   */
  const [files, setFiles] = useState<CollectedFile[]>([]);
  const [capability, setCapability] = useState<RouteCapability | null>(null);
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<Transfer | null>(null);
  /** U6：提取码与下载次数上限。默认都关着——内部同事互传不该被加一道门 */
  const [pin, setPin] = useState('');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  /**
   * 保留时长。
   *
   * `undefined` 表示「跟着服务端默认档走」，而不是某个具体数字：
   * 默认档可能被运维改动（今天 6 小时、下个月 12 小时），
   * 前端把它抄成常量就会在配置变化后静默偏离。
   */
  const [retentionHours, setRetentionHours] = useState<number | undefined>(undefined);
  /** 永久保存：只有特权账号能看到这个选项，因此默认 false */
  const [permanent, setPermanent] = useState(false);
  /**
   * 发件备注（A2）与收件人（A1 / A5）。
   *
   * 三者放在同一块「给谁的、说什么」里，因为它们回答的是同一个问题：
   * 「这条链接是给谁看的」。而提取码/下载上限回答的是另一个问题（怎么保护它），
   * 所以它们仍在下面那个独立的「加一道锁」面板里。
   */
  const [note, setNote] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [recipientOnly, setRecipientOnly] = useState(false);
  const recentRecipients = useRecentRecipients(status === 'authenticated');
  /**
   * 「带锁重发」的暂存（公网模式的主动提示用）。
   *
   * 为什么需要它：提取码只能在**建单时**定死（见规格「已知边界」——
   * 事后加锁会让已经发出去的链接突然变成要验证，对方只会以为文件坏了）。
   * 所以「给这条链接加锁」在技术上不可能，能做的只有「带锁再发一次」。
   * 而重发需要原始 File 对象，所以发完不能立刻扔掉——这里留一份。
   *
   * 只在**公网模式且没设提取码**时留：内部工具里同事互传不需要这道门，
   * 留一份大文件引用在内存里纯属浪费。
   */
  const [resendStash, setResendStash] = useState<CollectedFile[] | null>(null);
  /** 运行模式：公网才需要「这条链接谁拿到都能取」这句提醒 */
  const isPublicMode = capabilities.data?.mode === 'public';

  /**
   * 文本快传（B 组）。
   *
   * 单独一个模式而不是「拖进来的东西类型自动判断」：
   * 用户明确点了「甩一段文本」，才算进入这条路——
   * 自动判断会让「我想把一个 .txt 当文件传」变成不可控。
   */
  const [textMode, setTextMode] = useState(false);
  const [text, setText] = useState('');

  const flow = useTransferOrchestrator();
  const bus = flow.view;
  const busy = !['idle', 'done', 'error'].includes(bus.stage);
  /**
   * 后台还在传，但手上已经没有待发文件了（上一批）。
   *
   * 发送成功后文件列表立刻清空、页面回到投放区，而字节往往还在路上。
   * 这个布尔用于在投放区上方保留一条进度——否则用户关掉结果弹窗后
   * 就再也看不到上一批的死活了。
   */
  const backgroundBusy = busy && files.length === 0;

  const totalBytes = useMemo(() => files.reduce((s, f) => s + f.file.size, 0), [files]);

  const addFiles = useCallback(
    (incoming: CollectedFile[]) => {
      const tooBig = incoming.filter((f) => f.file.size > MAX_FILE_SIZE_BYTES);
      if (tooBig.length > 0) {
        toast.error('有文件超过单文件上限', {
          description: `${tooBig[0]!.file.name} 超过 ${formatBytes(MAX_FILE_SIZE_BYTES)}`,
        });
      }
      const ok = incoming.filter((f) => f.file.size <= MAX_FILE_SIZE_BYTES);
      if (ok.length === 0) return;

      setFiles((prev) => {
        /**
         * 去重键带 path：目录里 `src/a.ts` 与 `test/a.ts` 同名同尺寸，
         * 只用 name+size 会把其中一个静默吃掉，用户根本发现不了。
         */
        const seen = new Set(prev.map((f) => `${f.path}:${f.file.name}:${f.file.size}`));
        const merged = [...prev];
        for (const f of ok) {
          const key = `${f.path}:${f.file.name}:${f.file.size}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(f);
          }
        }
        return merged.slice(0, 500);
      });

      if (!capability && !probing) {
        setProbing(true);
        void probeRouteCapability()
          .then((cap) => setCapability(cap))
          .catch(() =>
            // 探测本身出错也要落到「走中转」，绝不能让界面停在探测中
            setCapability({
              webrtc: false,
              localIps: [],
              publicIp: null,
              reason: '网络探测失败，将走服务器中转',
              basis: 'none',
            }),
          )
          .finally(() => setProbing(false));
      }
    },
    [capability, probing],
  );

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSend = async () => {
    if (files.length === 0 || busy) return;

    /**
     * 首页重新启用同网直传，但**顺序反了过来**——这是两阶段的全部意义。
     *
     * 旧版之所以卡 60 秒：直传要求对方已在信令房间里，而接收链接要等流程跑完
     * 才交给用户。等对方进来，可对方还没拿到链接，必然等满整个窗口。
     *
     * 现在 `flow.start` 建单后**立刻返回**，链接当场弹给用户（可以现在就发出去、
     * 对方就在旁边的话可以直接扫码进来），字节传输在后台同步进行：
     *   · 对方真的同网且及时进来 → 直传成功，一个字节都不上传
     *   · 一直没人来 → 到点静默降级中转，**接收码不变**，链接一直有效
     *
     * 所以这里恢复成按探测结论报 mode，让直传有真实的机会成立。
     */
    const cap = capability ?? (await probeRouteCapability().catch(() => null));
    if (cap) setCapability(cap);

    const probe: RouteProbeResult | null = cap
      ? {
          mode: cap.webrtc && (cap.localIps.length > 0 || Boolean(cap.publicIp)) ? 'lan' : 'relay',
          rttMs: null,
          reason: cap.reason,
          basis: cap.basis,
          publicIp: cap.publicIp,
        }
      : { mode: 'relay', rttMs: null, reason: '网络探测失败', basis: 'none', publicIp: null };

    try {
      const transfer = await flow.start({
        files,
        probe,
        preferDirect: Boolean(cap?.webrtc),
        localIps: cap?.localIps,
        publicIp: cap?.publicIp,
        label: user?.displayName,
        pin: pin.trim() || undefined,
        maxDownloads: maxDownloads ? Number(maxDownloads) : undefined,
        retentionHours,
        permanent,
        // A2：空串由 hook 过滤掉，不会出现在请求体里
        note,
        // A1：只在勾了「只给某人」时才定向；否则就是个普通 bearer 链接
        recipientOnly,
        recipientEmail,
      });
      if (transfer) {
        setResult(transfer);
        /**
         * 公网模式下，没设提取码就留一份文件引用，供结果页「带锁重发」用。
         *
         * 为什么不留全部情况：内部工具里同事互传不需要这道门，
         * 而这份引用会一直占着内存（File 对象本身不占，但用户可能拖的是
         * 几个 GB 的目录，保留引用会让它们无法被回收）。
         * 所以只在「确实可能要重发」这一个分支里留。
         */
        setResendStash(isPublicMode && !pin.trim() && files.length > 0 ? files : null);
        setFiles([]);
        setPin('');
        setMaxDownloads('');
        // 保留档回到「跟随默认」：下一批文件通常不该继承上一次的临时选择
        setRetentionHours(undefined);
        setPermanent(false);
        // 留言与收件人同理：它们描述的是「这一批给谁的」，不该被下一批继承
        setNote('');
        setRecipientEmail('');
        setRecipientOnly(false);
      }
    } catch {
      // 错误提示已在 hook / mutation 层统一处理
    }
  };

  /**
   * 「带锁重发」（公网模式的提示入口）。
   *
   * 这里做的是**新发一条带锁的传输**，不是给旧链接上锁——
   * 后者在数据层就不支持（提取码建单时写死，`pinHash` 不存在「事后补」这条路径）。
   *
   * 三步都不做就是假动作：
   * 1. 把文件放回待发列表（用户刚才已经清空了）
   * 2. 展开「加一道锁」面板并把焦点送进提取码输入框
   * 3. **不自动发**：密码要他亲眼确认写对，自动发等于替他决定了那把钥匙
   *
   * 同时必须告诉他旧链接还是敞开的——否则他以为「重发」已经解决了问题，
   * 而旧链接仍然谁拿到都能取，风险反而更大（两份文件都在服务器上）。
   */
  const startLockedResend = () => {
    if (!resendStash) return;
    setFiles(resendStash);
    setResendStash(null);
    setResult(null);
    setAdvancedOpen(true);
    // 等面板渲染出来再把焦点送进去，否则 ref 还是 null
    requestAnimationFrame(() => {
      document.getElementById('share-pin')?.focus();
    });
    toast('旧链接仍然敞开', {
      description: '提取码只能在发的时候设定。这条新的加锁发出后，记得把旧的那条删掉。',
      duration: 8000,
    });
  };

  /**
   * 文本发送。
   *
   * 与文件发送有三处不同，都是文本这条路的本性决定的：
   * 1. 不做选路探测：文本一律走中转（32 KiB 打洞比直传还慢）
   * 2. 不支持定向链接：文本常用来发「一句话给还没注册的人看」，
   *    加一道登录门会让这条通道走不通（契约层也拒）
   * 3. 不传 files
   */
  const handleSendText = async () => {
    const value = text.trim();
    if (!value || busy) return;

    try {
      const transfer = await flow.start({
        files: [],
        text: value,
        probe: null,
        preferDirect: false,
        label: user?.displayName,
        pin: pin.trim() || undefined,
        maxDownloads: maxDownloads ? Number(maxDownloads) : undefined,
        retentionHours,
        permanent,
        note,
      });
      if (transfer) {
        setResult(transfer);
        setText('');
        setTextMode(false);
        setPin('');
        setMaxDownloads('');
        setRetentionHours(undefined);
        setPermanent(false);
        setNote('');
      }
    } catch {
      // 错误提示已在 hook / mutation 层统一处理
    }
  };

  return (
    <div className="space-y-10">
      {/* ── 顶端公告条：放在标题**之前**，因为它的作用就是「进门先说一句」 ── */}
      <NoticeBar items={banners.data?.notice ?? []} />

      {/* ── 标题区 ── */}
      <section className="animate-yank-in space-y-4 text-center">
        <div className="flex justify-center">
          <Badge tone="yank" dot pulse>
            同网直传 · 不经过服务器
          </Badge>
        </div>
        <h1 className="display mx-auto max-w-3xl text-4xl text-balance sm:text-6xl">
          猛拽过来，
          <span className="text-yank-300">最脆的一声</span>
        </h1>
        <p className="mx-auto max-w-xl text-[14.5px] leading-relaxed text-ink-muted text-balance">
          链接立刻给你，可以现在就发给对方；
          <span className="text-ink-soft">对方同网扫码进来就走直传，一个字节都不上传</span>，
          没人来就自动改走中转，<span className="text-ink-soft">到点连备份一起销毁</span>。
        </p>
      </section>

      {/**
       * 未登录提示（U1）。
       *
       * 两套文案对应两种部署姿态：
       * - 匿名通道关闭：说明「要登录一次」，这是价值交换，不是门槛
       * - 匿名通道打开：明确说「现在就能发，额度更小」，并把登录的好处讲清楚
       *
       * 都不写「必须注册」——注册是手段，不是目的；
       * 真正该说的是「登录能换来什么」（更大额度、传输记录、审计）。
       */}
      {status === 'anonymous' && (
        <div className="animate-pop-in flex flex-col items-center gap-3 rounded-xl border border-yank-400/25 bg-yank-400/[0.06] px-5 py-4 sm:flex-row sm:justify-between">
          {capabilities.data?.anonSendEnabled ? (
            <>
              <p className="text-[13.5px] leading-relaxed text-ink-soft">
                不登录也能发（单文件 ≤ 100 MB、每天有额度）。
                <span className="text-ink-muted">登录后额度更大、能在「记录」里查回执。</span>
              </p>
              <Button asChild variant="secondary" size="sm" className="shrink-0">
                <Link to="/login">
                  登录
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </>
          ) : (
            <>
              <p className="text-[13.5px] text-ink-soft">
                传输需要登录一次，之后每台设备记住你。
              </p>
              <Button asChild variant="primary" size="sm">
                <Link to="/login">
                  登录 / 注册
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </>
          )}
        </div>
      )}

      {/* ── 投放区 or 文件清单 ── */}
      <section className="animate-slide-up">
        {/**
         * 后台还在传时的常驻条（两阶段新增）。
         *
         * 发送后文件列表会被清空、页面回到投放区，但字节可能还在路上。
         * 没有这条，用户关掉结果弹窗后就彻底看不到进展了——
         * 他会以为传完了，或者以为没传（两种误判都很难受）。
         */}
        {backgroundBusy && (
          <div className="mb-4 animate-pop-in rounded-xl border border-line bg-canvas-raised px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-ink">
                  <span className="relative flex h-1.5 w-1.5">
                    <span className="absolute inset-0 animate-ping rounded-full bg-yank-400 opacity-70" />
                    <span className="h-1.5 w-1.5 rounded-full bg-yank-400" />
                  </span>
                  上一批还在后台传
                  {bus.degraded && <Badge tone="pah">已改走中转</Badge>}
                </p>
                <p className="mt-1 truncate text-[11.5px] text-ink-muted">{bus.message}</p>
                <div className="mt-2">
                  <Progress
                    value={Math.round(bus.ratio * 100)}
                    tone={bus.degraded ? 'pah' : 'yank'}
                    className="h-1"
                    striped
                  />
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={flow.cancel}
                className="shrink-0 text-ink-faint hover:text-danger"
              >
                取消
              </Button>
            </div>
          </div>
        )}

        {files.length === 0 && !textMode ? (
          <div className="space-y-3">
            <Dropzone onFiles={addFiles} />

            {/*
              文本快传入口（B 组）。
              放在投放区**旁边**而不是藏进菜单：它和拖文件是同一件事的两种形态，
              而「甩一段报错日志给同事」这种用法需要一眼看得到入口。
            */}
            <div className="flex items-center justify-center">
              <button
                type="button"
                onClick={() => setTextMode(true)}
                className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition-colors hover:bg-white/[0.04] hover:text-ink-soft"
              >
                <Type className="h-3.5 w-3.5" />
                或者，甩一段文本 / 链接
              </button>
            </div>

            {/*
              首访者说明（O6）。
              放在投放区**下方**而不是上方：它不遮挡最主要的那一个动作，
              但对「打开页面不知道这是什么」的陌生访客（公网场景）是真信息。
              默认折叠一半——只显示三句话，不逼人展开一屏营销文案。
            */}
            <FirstVisitNote />
          </div>
        ) : textMode ? (
          <TextComposer
            value={text}
            onChange={setText}
            onCancel={() => {
              setTextMode(false);
              setText('');
            }}
            onSend={() => void handleSendText()}
            busy={busy}
          />
        ) : (
          <div className="card-surface rounded-2xl p-5">
            <div className="mb-4 flex items-end justify-between">
              <div>
                <p className="eyebrow">待发送</p>
                <p className="display mt-1 text-2xl text-ink">
                  {files.length} 个文件
                  <span className="ml-2 tabular text-base font-normal text-ink-muted">
                    {formatBytes(totalBytes)}
                  </span>
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setFiles([])}
                className="text-ink-faint hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空
              </Button>
            </div>

            <div className="max-h-72 space-y-0.5 overflow-y-auto pr-1">
              {files.map((f, i) => (
                <FileRow
                  key={`${f.path}-${f.file.name}-${f.file.size}-${i}`}
                  name={f.file.name}
                  size={f.file.size}
                  mime={f.file.type}
                  path={f.path}
                  onRemove={() => removeFile(i)}
                />
              ))}
            </div>

            <div className="mt-3">
              <DropBar onFiles={addFiles} />
            </div>

            <Separator className="my-5" />

            <RoutePreview
              capability={capability}
              probing={probing}
              files={files}
            />

            {/* ── 保留时长：默认 6 小时，可选档位由服务端下发 ── */}
            <RetentionPicker
              options={capabilities.data?.retentionOptions ?? []}
              defaultHours={capabilities.data?.defaultRetentionHours ?? 6}
              value={retentionHours}
              onChange={setRetentionHours}
              permanent={permanent}
              onPermanentChange={setPermanent}
              canPermanent={Boolean(user?.canUploadPermanent)}
            />

            {/* ── A2 / A1 / A5：给谁的、说什么 ── */}
            <RecipientPanel
              note={note}
              onNoteChange={setNote}
              recipientEmail={recipientEmail}
              onRecipientEmailChange={setRecipientEmail}
              recipientOnly={recipientOnly}
              onRecipientOnlyChange={setRecipientOnly}
              recent={recentRecipients.data ?? []}
              canUseRecipient={status === 'authenticated'}
            />

            {/* ── U6：链接保护（默认关着，展开才出现）── */}
            <ShareGuard
              open={advancedOpen}
              onToggle={() => setAdvancedOpen((v) => !v)}
              pin={pin}
              onPinChange={setPin}
              maxDownloads={maxDownloads}
              onMaxDownloadsChange={setMaxDownloads}
            />

            {/* 传输进行中：显示真实进度，可取消 */}
            {busy && <TransferProgressPanel view={bus} onCancel={flow.cancel} />}

            <Button
              variant="primary"
              size="xl"
              block
              className="mt-5"
              disabled={!canSend || busy}
              loading={busy}
              onClick={() => void handleSend()}
            >
              {!canSend ? '登录后才能发送' : busy ? '正在拽……' : '拽过去'}
              {canSend && !busy && <ArrowRight className="h-4 w-4" />}
            </Button>

            {bus.stage === 'error' && (
              <p className="mt-2 text-center text-[11.5px] text-danger">{bus.message}</p>
            )}
          </div>
        )}
      </section>

      {/* ── 三条能力说明 ── */}
      <section className="grid gap-3 sm:grid-cols-3">
        {[
          {
            icon: Wifi,
            title: '同网直传',
            body: '链接给出后，对方同网扫码进来就直接传：不上传、不限速，能跑多快看路由器。',
            tone: 'yank' as const,
            to: undefined,
          },
          {
            icon: Globe2,
            title: '没等到人就走中转',
            body: '一直没人进来会自动改走服务器，接收码不变、链接一直有效；超大文件受配额限制。',
            tone: 'pah' as const,
            to: undefined,
          },
          {
            icon: ShieldCheck,
            title: '到点即销毁',
            body: '保留时长自己选（1 小时到 7 天），到期强制销毁文件实体，只留一条不可下载的过期记录。',
            tone: 'neutral' as const,
            to: undefined,
          },
        ].map((item) => {
          /**
           * 带 to 的卡片整块可点。
           *
           * 为什么做成可点而不是加一个小按钮：这张卡本身就在讲
           * 「你应该去那一页」，而卡片是这一屏里最大的一块目标。
           * 用户读完那句话时手指/光标就在卡上，再让他去找按钮是多余的一步。
           */
          const body = (
            <>
              <span
                className={cn(
                  'grid h-9 w-9 place-items-center rounded-md',
                  item.tone === 'yank' && 'bg-yank-400/12 text-yank-300',
                  item.tone === 'pah' && 'bg-pah-500/12 text-pah-300',
                  item.tone === 'neutral' && 'bg-white/[0.05] text-ink-muted',
                )}
              >
                <item.icon className="h-4 w-4" strokeWidth={1.8} />
              </span>
              <p className="mt-3 text-[13.5px] font-semibold text-ink">
                {item.title}
                {item.to && <ArrowRight className="ml-1 inline h-3 w-3 text-ink-faint" />}
              </p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">{item.body}</p>
            </>
          );

          return item.to ? (
            <Link
              key={item.title}
              to={item.to}
              className="card-surface group rounded-xl p-4 transition-colors hover:border-line-strong"
            >
              {body}
            </Link>
          ) : (
            <div
              key={item.title}
              className="card-surface group rounded-xl p-4 transition-colors hover:border-line-strong"
            >
              {body}
            </div>
          );
        })}
      </section>

      {/*
        ── 广告位 ──
        放在能力说明**之后**：用户先看到「这个工具是什么」，再看推广。
        顺序反过来的话，首屏最有信息量的位置就被商业内容占掉了——
        而这是个文件传输工具，不是内容站。
      */}
      <PromoCards items={banners.data?.promo ?? []} />

      <SendResultDialog
        /**
         * 用 flow.transfer 而不是建单时的局部快照做展示依据。
         *
         * 降级发生后 `flow.transfer` 会被替换成 mode='relay' 的新记录，
         * 而局部 transfer 变量永远停在 'lan'。用旧快照的后果是：
         * 明明走了服务器，弹窗却写着「局域网直传完成」——
         * 这是一句会直接影响用户判断数据去了哪的错误陈述。
         *
         * 两者都为空时说明弹窗该关了（局部快照是这条弹窗的开关）。
         */
        result={result ? (flow.transfer ?? result) : null}
        /* 弹窗要跟着后台的真实进展走：链接已经给出去了，用户就在这儿等字节落地 */
        progress={bus}
        onCancel={flow.cancel}
        onClose={() => setResult(null)}
        /* 公网模式：主动提醒「谁拿到都能取」，并给出带锁重发的入口 */
        showPublicLockPrompt={isPublicMode}
        canLockedResend={Boolean(resendStash)}
        onLockedResend={startLockedResend}
      />

      {/*
        安装提示（PWA 系统级入口）。
        触发条件是「刚成功发完一次」——那一刻用户才刚体会到这东西有用，
        也是唯一一个「我以后会常用它」这个判断成立的时刻。
        关掉之后不再问（组件内部记在 localStorage）。
      */}
      <InstallPrompt trigger={Boolean(result)} />
    </div>
  );
}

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
function RetentionPicker({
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
  // 服务端还没回来时先不渲染：亮一个空白的档位区比不显示更让人困惑
  if (options.length === 0) return null;

  /** 实际生效的档位：未选择时就是服务端默认档（界面要把这一档标出来） */
  const effective = permanent ? null : (value ?? defaultHours);

  return (
    <div className="mt-4 rounded-lg border border-line bg-canvas-raised/40 px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
          <Clock className="h-3 w-3" />
          保存多久
        </span>
        <span className="text-[11px] text-ink-faint">
          {permanent
            ? '永久保存，不会自动删除'
            : `${retentionLabel(effective)}后自动销毁`}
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
                  : 'border-line bg-white/[0.02] text-ink-muted hover:border-line-strong hover:text-ink-soft',
              )}
              aria-pressed={active}
            >
              {retentionLabel(hours)}
              {hours === defaultHours && (
                <span className="ml-1 text-[10px] text-ink-faint">默认</span>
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
                : 'border-line bg-white/[0.02] text-ink-muted hover:border-line-strong hover:text-ink-soft',
            )}
            aria-pressed={permanent}
          >
            永久保存
          </button>
        )}
      </div>

      {/*
        续约这件事必须**提前说**，不能等对方没取到才在记录页发现。
        写清「只能续一次 3 小时」是为了让人在建单时就选对档位，
        而不是靠续约去补——续约是一次例外，不是常规通道。
      */}
      <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
        {permanent
          ? '这条记录不会自动过期，也不占保留档。可在「记录」页随时手动删除。'
          : '到期后文件实体强制销毁，链接随即失效。对方没来得及取的话，每条记录还能续约一次（+3 小时）。'}
      </p>
    </div>
  );
}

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
function RecipientPanel({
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
            留一句话
            <span className="text-[11px] text-ink-faint">（可选）</span>
          </span>
          <span className="tabular text-[10.5px] text-ink-faint">
            {note.length}/{NOTE_MAX_LENGTH}
          </span>
        </div>
        <Textarea
          value={note}
          maxLength={NOTE_MAX_LENGTH}
          onChange={(e) => onNoteChange(e.target.value)}
          placeholder="比如：这是第三版，覆盖上一版。"
          className="min-h-[56px] text-[12.5px]"
        />
        <p className="text-[11px] leading-relaxed text-ink-faint">
          对方打开收件页会看到这句话。纯文本，不会执行任何东西。
        </p>
      </div>

      {/* ── A1 / A5 收件人 ── */}
      <div className="space-y-1.5 border-t border-line/60 pt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
            <UserRound className="h-3 w-3" />
            发给谁
            <span className="text-[11px] text-ink-faint">（可选）</span>
          </span>
          {/* 常用收件人：本人历史去重，一键回填。不做成通讯录，所以只给最近几个 */}
          {canUseRecipient && recent.length > 0 && (
            <span className="text-[10.5px] text-ink-faint">点一下回填</span>
          )}
        </div>

        <Input
          type="email"
          value={recipientEmail}
          maxLength={160}
          placeholder="对方的邮箱（填了就给他发一封取件通知）"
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
                title={`最近发给它 ${r.sendCount} 次`}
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
              : 'border-line bg-white/[0.02] hover:border-line-strong',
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
              只让这个邮箱的人取件
              {!canUseRecipient && (
                <span className="ml-1 text-[10.5px] text-ink-faint">（需登录）</span>
              )}
            </span>
            <span className="mt-0.5 block text-[10.5px] leading-relaxed text-ink-faint">
              {recipientOnly
                ? '对方必须用这个邮箱登录后才能打开链接。代价是他要先登录一次——所以别对陌生人用。'
                : '默认关：谁拿到链接谁就能取（零安装）。打开它就把链接从「凭证」变成「指派」。'}
            </span>
          </span>
        </label>

        {missingEmail && (
          <p className="rounded-sm border border-warn/25 bg-warn/[0.07] px-2 py-1.5 text-[10.5px] leading-relaxed text-warn">
            勾了「只让这个邮箱的人取件」就必须填写邮箱，否则没人是收件人。
          </p>
        )}
      </div>
    </div>
  );
}

/* ── 链接保护（U6）：默认收起，展开才出现输入框 ── */function ShareGuard({
  open,
  onToggle,
  pin,
  onPinChange,
  maxDownloads,
  onMaxDownloadsChange,
}: {
  open: boolean;
  onToggle: () => void;
  pin: string;
  onPinChange: (v: string) => void;
  maxDownloads: string;
  onMaxDownloadsChange: (v: string) => void;
}) {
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
          给这条链接加一道锁
          <span className="text-[11px] text-ink-faint">（可选）</span>
        </span>
        <span className="shrink-0 text-[11.5px] text-ink-faint">{open ? '收起' : '展开'}</span>
      </button>

      {open && (
        <div className="animate-pop-in mt-3 space-y-3 border-t border-line/60 pt-3">
          {/*
            为什么提示「单独告诉对方」：
            提取码和链接写进同一条消息，等于把钥匙和锁放在一个信封里——
            这条通道的保护就白设了。这是产品文案必须说清的事，不是用户自己该想到的。
          */}
          <div className="space-y-1.5">
            <Label htmlFor="share-pin">提取码（4–12 位）</Label>
            <Input
              id="share-pin"
              value={pin}
              maxLength={12}
              placeholder="留空则不设"
              onChange={(e) => onPinChange(e.target.value)}
            />
            <p className="text-[11px] leading-relaxed text-ink-faint">
              设了之后，对方要输对才能看到文件名。请把提取码单独告诉他，不要和链接放在一起。
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="share-max">最多下载几次</Label>
            <Input
              id="share-max"
              type="number"
              min={1}
              max={1000}
              value={maxDownloads}
              placeholder="留空则不限制"
              onChange={(e) => onMaxDownloadsChange(e.target.value)}
            />
            <p className="text-[11px] leading-relaxed text-ink-faint">
              达到上限后链接会拒绝下载，但记录仍然保留可供审计。
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── 文本快传（B 组）：甩一段文本 / 链接 ── */

/**
 * 文本编辑区。
 *
 * 三处刻意的不做：
 * 1. **不自动识别 URL 并做预览**：自动把链接变成卡片意味着要抓取目标页面，
 *    那是「服务端替用户访问一个陌生 URL」——与「我们不碰你的内容」相冲突。
 * 2. **不做 Markdown 预览**：这条通道的定位是「甩一段东西过去」，
 *    排版是收件方自己的事。
 * 3. **不给语法高亮**：同上。粘进来的代码片段原样保存、原样展示，
 *    才不会出现「看着对、复制出来错」。
 */
function TextComposer({
  value,
  onChange,
  onCancel,
  onSend,
  busy,
}: {
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSend: () => void;
  busy: boolean;
}) {
  const bytes = new TextEncoder().encode(value).byteLength;
  const tooLong = value.length > TEXT_MAX_LENGTH;
  const empty = value.trim().length === 0;

  return (
    <div className="card-surface rounded-2xl p-5">
      <div className="mb-3 flex items-end justify-between">
        <div>
          <p className="eyebrow">甩一段文本</p>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            文字、链接、报错日志都行。对方打开链接就能看到，不用装东西。
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={onCancel} className="text-ink-faint hover:text-ink-soft">
          <X className="h-3.5 w-3.5" />
          取消
        </Button>
      </div>

      <Textarea
        autoFocus
        placeholder={'比如一行命令、一个链接、一段报错……\n\n粘贴进来就行。'}
        value={value}
        rows={8}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-[12.5px] leading-relaxed"
      />

      <div className="mt-2 flex items-center justify-between gap-3">
        <p
          className={cn(
            'text-[11px] tabular',
            tooLong ? 'text-danger' : 'text-ink-faint',
          )}
        >
          {value.length} / {TEXT_MAX_LENGTH} 字 · {formatBytes(bytes)}
          {tooLong && ' · 超出上限'}
        </p>
        <Button
          variant="primary"
          size="sm"
          disabled={empty || tooLong || busy}
          loading={busy}
          onClick={onSend}
        >
          拽过去
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
        文本只有几十 KB，所以固定走服务器中转（比打洞还快），保留时长与文件一致。
      </p>
    </div>
  );
}

/* ── 首访者说明：把「不上传 / 到点销毁」这两个卖点写进产品首屏 ── */
function FirstVisitNote() {
  const [open, setOpen] = useState(false);

  return (
    <div className="card-surface rounded-xl px-4 py-3.5 text-left">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[12.5px] text-ink-soft">
          <span className="font-semibold text-ink">第一次用？</span>{' '}
          同网不上传、跨网到点销毁、收件方什么都不用装。
        </p>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="shrink-0 text-[11.5px] text-ink-faint transition-colors hover:text-ink-soft"
          aria-expanded={open}
        >
          {open ? '收起' : '它是怎么做到的？'}
        </button>
      </div>

      {open && (
        <dl className="animate-pop-in mt-3 space-y-2.5 border-t border-line/60 pt-3">
          <div>
            <dt className="text-[12px] font-medium text-ink">文件会不会留在服务器上？</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              你们在同一个局域网时不会——字节点对点流过，服务器只帮忙牵线，连文件名都看不到。
              只有跨网打不通时才走服务器中转，而中转的文件到期会被强制删除实体，
              只留一条不可下载的过期记录。
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">对方需要注册或装客户端吗？</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              不需要。把接收链接或 8 位接收码给他，用浏览器打开就能收。
              你自己需要登录一次，是为了让「谁在什么时候投给谁」有据可查。
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">「到点销毁」是硬性的吗？</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              是。到期后文件实体被删除，链接失效，没有恢复通道。
              保留时长在建单时选（默认 6 小时，最长 7 天），选了就按它执行——
              所以发之前确认对方会在那之前取。对方来不及取的话，
              每条记录还能续约一次，固定加 3 小时。
            </dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-ink">传了不该传的东西怎么办？</dt>
            <dd className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
              可执行文件、脚本与宏文档会被拒绝。收件页有举报入口，不需要登录，
              核实后会下架内容并处理发送方。
            </dd>
          </div>
        </dl>
      )}
    </div>
  );
}

/* ── 选路预览：让「它替你判断」这件事可见 ── */
/**
 * 这一块现在讲的是**后台会怎么传**，而不是「这条链接走哪条路」。
 *
 * 两阶段下链接与字节是分开的两件事：链接一律立刻生效（就是个接收码），
 * 而字节走直传还是中转由后台决定、且会随时降级。所以这里描述的是前者对后者的
 * 预期，并且必须写明「没等到人会自动改走中转」——否则用户会以为选了直传
 * 就一定不经过服务器。
 */
function RoutePreview({
  capability,
  probing,
  files,
}: {
  capability: RouteCapability | null;
  probing: boolean;
  files: CollectedFile[];
}) {
  if (probing) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-line bg-canvas-raised px-4 py-3">
        <span className="relative flex h-2 w-2">
          <span className="absolute inset-0 animate-ping rounded-full bg-warn opacity-70" />
          <span className="h-2 w-2 rounded-full bg-warn" />
        </span>
        <p className="text-[12.5px] text-ink-muted">正在探测你所在的网络……</p>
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
              {canDirect ? '你这端可以直传' : '走服务器中转'}
            </p>
            <Badge tone={canDirect ? 'yank' : 'pah'}>
              {canDirect ? '同网就不上传' : '到期自动销毁'}
            </Badge>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
            {canDirect
              ? '链接立刻给你，可以先发给对方。对方同网扫码进来就直接传，一个字节都不上传；一直没人来会自动改走中转，接收码不变。'
              : '链接立刻给你，对方在哪都能取。文件到期自动销毁，只留一条不可下载的记录。'}
          </p>

          {showQuota && (
            <p className="mt-2 flex items-start gap-1.5 rounded-sm border border-warn/25 bg-warn/[0.07] px-2 py-1.5 text-[11.5px] leading-relaxed text-warn">
              <ShieldCheck className="mt-px h-3 w-3 shrink-0" />
              <span>
                {oversizeFile
                  ? `「${oversizeFile.file.name}」超过中转单文件上限 ${formatBytes(
                      RELAY_QUOTA_DEFAULTS.maxFileSize,
                    )}，走中转会被拒。`
                  : `这批文件共 ${formatBytes(totalBytes)}，超过中转单次上限 ${formatBytes(
                      RELAY_QUOTA_DEFAULTS.maxRoomBytes,
                    )}。`}
                请压缩后重试，或改用「局域网」页面在同一网内直传——那条路不占服务器额度。
              </span>
            </p>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Gauge className="h-3 w-3 text-ink-faint" />
            {capability.publicIp && (
              <code className="tabular rounded-xs bg-yank-400/10 px-1.5 py-0.5 text-[10.5px] text-yank-300">
                出口 {capability.publicIp}
              </code>
            )}
            {capability.localIps.slice(0, 3).map((ip) => (
              <code
                key={ip}
                className="tabular rounded-xs bg-white/[0.06] px-1.5 py-0.5 text-[10.5px] text-ink-soft"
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

/* ── 传输进度面板：字节在动，用户才知道没卡死 ── */
function TransferProgressPanel({
  view,
  onCancel,
}: {
  view: TransferProgressView;
  onCancel: () => void;
}) {
  const percent = Math.round(view.ratio * 100);
  const settling = view.stage === 'signaling' || view.stage === 'connecting' || view.stage === 'creating';

  return (
    <div className="mt-4 rounded-lg border border-line bg-canvas-raised px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[13px] font-semibold text-ink">
              {view.currentFileName || '准备中'}
            </p>
            {view.degraded && <Badge tone="pah">已降级为中转</Badge>}
            {view.resumedBytes > 0 && (
              <Badge tone="neutral">续传 {formatBytes(view.resumedBytes)}</Badge>
            )}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">{view.message}</p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
          className="shrink-0 text-ink-faint hover:text-danger"
        >
          <X className="h-3.5 w-3.5" />
          取消
        </Button>
      </div>

      <div className="mt-3 space-y-1.5">
        <Progress
          value={percent}
          tone={view.degraded ? 'pah' : 'yank'}
          className="h-1.5"
          striped={settling}
        />
        <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
          <span className="tabular">
            {formatBytes(view.bytesDone)} / {formatBytes(view.totalBytes)}
          </span>
          <span className="tabular text-ink-muted">
            {view.bytesPerSecond > 0 ? `${formatBytes(view.bytesPerSecond)}/s` : '—'}
            {!settling && ` · ${percent}%`}
          </span>
        </div>
      </div>
    </div>
  );
}

/* ── 成功弹窗：把接收码做成可分享的主视觉 ── */
/**
 * 发送结果弹窗。
 *
 * `showPublicLockPrompt` 是**唯一**按运行模式分叉的地方（公网 vs 内部）：
 * 内部工具里同事互传，信任由组织保证，「谁拿到都能取」是正常状态，提醒是噪音；
 * 公网模式下这句话是真信息——链接会被转发、会被贴进群，而收件人是陌生人。
 */
function SendResultDialog({
  result,
  progress,
  onCancel,
  onClose,
  showPublicLockPrompt = false,
  canLockedResend = false,
  onLockedResend,
}: {
  result: Transfer | null;
  /** 后台传输的真实进展：链接先给出去，字节还在路上 */
  progress?: TransferProgressView;
  onCancel?: () => void;
  onClose: () => void;
  /** 公网模式：主动提示「谁拿到都能取」并给出加锁入口 */
  showPublicLockPrompt?: boolean;
  /** 是否还能重发（只在公网 + 未设提取码 + 文件还在手上时为 true） */
  canLockedResend?: boolean;
  onLockedResend?: () => void;
}) {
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
      toast.success('链接已复制');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('复制失败，请手动选择文本');
    }
  };

  const share = async () => {
    if (!result) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: '拽一下 · 收个文件',
          text: `给你传了 ${result.files.length} 个文件`,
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
                    ? '没传成功'
                    : inFlight
                      ? '链接已生效，正在上传'
                      : result.mode === 'lan'
                        ? '局域网直传完成'
                        : '服务器中转完成'}
                </Badge>
              </div>
              <DialogTitle>把这条链接丢给对方</DialogTitle>
              <DialogDescription>
                {result.files.length} 个文件 · {formatBytes(result.totalBytes)}
                {/*
                  到期文案按实际结果渲染，不写死 6 小时：
                  用户选了 7 天却看到「6 小时后自动销毁」，会以为自己选错了档。
                  永久档（expiresAt 为 null）单独说清，否则这里会显示成空。
                */}
                {result.mode === 'relay' &&
                  (result.permanent
                    ? ' · 永久保存，不会自动删除'
                    : result.expiresAt
                      ? ` · ${formatRemaining(result.expiresAt)}`
                      : '')}
              </DialogDescription>
            </DialogHeader>

            {/* 接收码：等宽大字，一眼能念出来 */}
            <div className="rounded-lg border border-line-strong bg-canvas p-4 text-center">
              <p className="eyebrow mb-2">接收码</p>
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
                    {failed ? '上传中断了，这条链接暂时取不到' : progress.message || '正在上传……'}
                  </p>
                  {inFlight && onCancel && (
                    <button
                      type="button"
                      onClick={onCancel}
                      className="shrink-0 text-[11px] text-ink-faint underline-offset-2 transition-colors hover:text-danger hover:underline"
                    >
                      取消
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
                    对方一直没进来的话，到点会自动改走中转（大约 1 分钟），不用守着。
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
                  <p className="mt-1.5 text-[10.5px] leading-relaxed text-ink-faint">
                    文件还在你手上，重新点一次「拽过去」会建一条新链接。
                  </p>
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
                链接现在就能发，但对方要等上传完才取得走——中途打开会看到「发送方还在上传」。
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
              <p className="text-[11.5px] text-ink-faint">手机相机扫一下，直接进收件页</p>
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
                {copied ? '已复制' : '复制'}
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
              <div className="mt-3 rounded-md border border-line bg-white/[0.025] px-3 py-2.5">
                <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-ink-muted">
                  <ShieldCheck className="mt-px h-3 w-3 shrink-0 text-ink-faint" />
                  <span>
                    这条链接<span className="text-ink-soft">谁拿到都能取</span>。
                    如果是发给外部的人、或者要贴进群里，建议加一个提取码。
                  </span>
                </p>

                {canLockedResend && onLockedResend ? (
                  <button
                    type="button"
                    onClick={onLockedResend}
                    className="mt-1.5 inline-flex items-center gap-1 text-[11.5px] text-yank-300 underline-offset-2 transition-colors hover:underline"
                  >
                    <KeyRound className="h-3 w-3" />
                    带提取码重发这条
                  </button>
                ) : (
                  <p className="mt-1.5 text-[10.5px] leading-relaxed text-ink-faint">
                    提取码只能在发送时设定。下次发之前，展开「给这条链接加一道锁」就能设。
                  </p>
                )}
              </div>
            )}

            {/* 设了提取码就把码也一起交代清楚，别让对方拿到链接才发现要密码 */}
            {result.hasPin && (
              <p className="mt-3 flex items-start gap-1.5 rounded-md border border-warn/25 bg-warn/[0.07] px-3 py-2 text-[11.5px] leading-relaxed text-warn">
                <KeyRound className="mt-px h-3 w-3 shrink-0" />
                <span>
                  这条链接设了提取码，请把提取码单独告诉对方（别和链接发在同一条消息里）。
                  {result.maxDownloads !== null && ` 最多可下载 ${result.maxDownloads} 次。`}
                </span>
              </p>
            )}

            {result.maxDownloads !== null && !result.hasPin && (
              <p className="mt-3 flex items-start gap-1.5 rounded-md border border-line bg-white/[0.03] px-3 py-2 text-[11.5px] leading-relaxed text-ink-muted">
                <Lock className="mt-px h-3 w-3 shrink-0" />
                这条链接最多可下载 {result.maxDownloads} 次，用完即止。
              </p>
            )}

            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" block onClick={() => void share()}>
                <Share2 className="h-3.5 w-3.5" />
                分享出去
              </Button>
              <Button variant="ghost" block onClick={onClose}>
                继续传别的
              </Button>
            </div>

            <p className="mt-4 text-center text-[11.5px] leading-relaxed text-ink-faint">
              {inFlight
                ? '链接现在就能发出去，等上面传完对方就能取。'
                : '对方打开链接就能收，不用装任何东西。'}
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
