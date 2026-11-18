import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '@/lib/i18n';
import {
  ArrowRight,
  Globe2,
  ShieldCheck,
  Trash2,
  Type,
  Wifi,
} from 'lucide-react';
import {
  formatBytes,
  MAX_FILE_SIZE_BYTES,
  type RouteProbeResult,
  type Transfer,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { useMyOrgs } from '@/hooks/use-orgs';
import { useCapabilities, useRecentRecipients, useTransferStream } from '@/hooks/use-transfers';
import { makeEncMeta } from '@/lib/e2ee';
import { useSiteBanners } from '@/hooks/use-site-banners';
import { useTransferOrchestrator } from '@/hooks/use-transfer-flow';
import { probeRouteCapability, type RouteCapability } from '@/lib/route-probe';

/**
 * 前端条目上限（与服务端 MAX_ENTRIES_PER_TRANSFER 默认值一致）。
 * 真正的裁决权在服务端：这里的价值是「拖多了当场提示」，而不是放行与否。
 */
const MAX_ENTRIES = 500;
import type { CollectedFile } from '@/lib/folder-drop';
import { Dropzone, DropBar, FileRow } from '@/components/dropzone';
import { NoticeBar, PromoCards } from '@/components/site-banners';
import { InstallPrompt } from '@/components/install-prompt';
import { FirstVisitNote } from '@/components/send/first-visit-note';
import { TransferProgressPanel } from '@/components/send/progress-panel';
import { RecipientPanel } from '@/components/send/recipient-panel';
import { RetentionPicker } from '@/components/send/retention-picker';
import { RoutePreview } from '@/components/send/route-preview';
import { SendResultDialog } from '@/components/send/result-dialog';
import { ShareGuard } from '@/components/send/share-guard';
import { TextComposer } from '@/components/send/text-composer';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { toast } from 'sonner';

export function SendPage() {
  const { t } = useI18n();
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
  /**
   * 端到端加密：字节在离开浏览器前就加密，服务器存的是密文。
   *
   * 开启后提取码**同时**是解密口令——不另设第二个秘密，
   * 用户要记的东西还是一样多，但服务器连内容都看不到。
   */
  const [e2ee, setE2ee] = useState(false);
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
  /**
   * 组织空间归属（NEW-6）：空串 = 个人传输。选中后建单带上 orgId，
   * 服务端校验成员身份并把额度算到空间头上。
   */
  const [orgId, setOrgId] = useState('');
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
  const orgs = useMyOrgs();
  const bus = flow.view;
  const busy = !['idle', 'done', 'error'].includes(bus.stage);

  /**
   * 实时订阅这条传输：对方取走了，弹窗里立刻显示，不用刷新页面。
   *
   * 只在弹窗开着的时候订阅——关掉就没必要占着一条长连接了。
   */
  const stream = useTransferStream(result?.id, Boolean(result));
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
        toast.error(t('send.fileTooLargeTitle'), {
          description: t('send.fileTooLargeDesc', {
            name: tooBig[0]!.file.name,
            size: formatBytes(MAX_FILE_SIZE_BYTES),
          }),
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
        /**
         * 条目上限裁剪**必须出声**：
         * 静默 slice 会让「拖了 600 个文件，发送时只有 500 个」这种事故
         * 直到对方收件才发现——而那时丢的内容已经无从追溯。
         * 裁掉几个、为什么裁，都要在 toast 里说清楚。
         */
        const kept = merged.slice(0, MAX_ENTRIES);
        const dropped = merged.length - kept.length;
        if (dropped > 0) {
          toast.warning(t('send.tooManyTitle'), {
            description: t('send.tooManyDesc', { max: MAX_ENTRIES, dropped }),
          });
        }
        return kept;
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
    [capability, probing, t],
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

    /**
     * 端到端加密：每个文件一份盐与 nonce 前缀。
     *
     * 必须在**建单之前**生成：清单是建单时写进数据库的，
     * 密文长度与盐都得那时就定下来，否则服务端的分片账目对不上。
     */
    const encMetas = e2ee ? files.map((f) => makeEncMeta(f.file.size)) : undefined;
    if (e2ee && !pin.trim()) {
      toast.error(t('send.e2eeNeedPin'));
      return;
    }

    try {
      const transfer = await flow.start({
        files,
        encMetas,
        passphrase: e2ee ? pin.trim() : undefined,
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
        orgId: orgId || undefined,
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
        // 空间归属同理：它描述的是「这一批归谁」，不继承
        setOrgId('');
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
    toast(t('send.oldLinkTitle'), {
      description: t('send.oldLinkDesc'),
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
        orgId: orgId || undefined,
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
            {t('send.heroBadge')}
          </Badge>
        </div>
        <h1 className="display mx-auto max-w-3xl text-4xl text-balance sm:text-6xl">
          {t('send.heroTitleLead')}
          <span className="text-yank-300">{t('send.heroTitleAccent')}</span>
        </h1>
        <p className="mx-auto max-w-xl text-[14.5px] leading-relaxed text-ink-muted text-balance">
          {t('send.heroDescLead')}
          <span className="text-ink-soft">{t('send.heroDescDirect')}</span>
          {t('send.heroDescRelay')}
          <span className="text-ink-soft">{t('send.heroDescDestroy')}</span>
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
                {t('send.anonSendHint')}
                <span className="text-ink-muted">{t('send.anonSendHintMore')}</span>
              </p>
              <Button asChild variant="secondary" size="sm" className="shrink-0">
                <Link to="/login">
                  {t('send.loginCta')}
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </>
          ) : (
            <>
              <p className="text-[13.5px] text-ink-soft">
                {t('send.loginRequiredHint')}
              </p>
              <Button asChild variant="primary" size="sm">
                <Link to="/login">
                  {t('nav.login')}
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
                  {t('send.backgroundBusy')}
                  {bus.degraded && <Badge tone="pah">{t('send.switchedToRelay')}</Badge>}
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
                {t('action.cancel')}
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
                className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition-colors hover:bg-wash hover:text-ink-soft"
              >
                <Type className="h-3.5 w-3.5" />
                {t('send.textEntry')}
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
                <p className="eyebrow">{t('send.pendingLabel')}</p>
                <p className="display mt-1 text-2xl text-ink">
                  {t('send.fileCount', { count: files.length })}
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
                {t('send.clear')}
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

            {/* ── NEW-6 组织空间：选了就把这一批记到空间名下（额度一起算）── */}
            {status === 'authenticated' && (orgs.data?.length ?? 0) > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <label className="text-[12px] text-ink-faint" htmlFor="send-org">
                  {t('send.orgLabel')}
                </label>
                <select
                  id="send-org"
                  value={orgId}
                  onChange={(e) => setOrgId(e.target.value)}
                  className="h-8 rounded-md border border-line bg-canvas-raised px-2 text-[12.5px] text-ink transition-colors hover:border-line-strong focus:border-yank-400/50 focus:outline-none"
                >
                  <option value="">{t('send.orgPersonal')}</option>
                  {(orgs.data ?? []).map(({ org, role }) => (
                    <option key={org.id} value={org.id}>
                      {t('send.orgOption', {
                        name: org.name,
                        role: role === 'owner' ? t('send.orgRoleOwner') : t('send.orgRoleMember'),
                      })}
                    </option>
                  ))}
                </select>
                <span className="text-[11px] leading-relaxed text-ink-faint">
                  {t('send.orgHint')}
                </span>
              </div>
            )}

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
              e2ee={e2ee}
              onE2eeChange={setE2ee}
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
              {!canSend ? t('send.loginToSend') : busy ? t('send.sending') : t('send.send')}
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
            title: t('send.featureDirectTitle'),
            body: t('send.featureDirectBody'),
            tone: 'yank' as const,
            to: undefined,
          },
          {
            icon: Globe2,
            title: t('send.featureRelayTitle'),
            body: t('send.featureRelayBody'),
            tone: 'pah' as const,
            to: undefined,
          },
          {
            icon: ShieldCheck,
            title: t('send.featureDestroyTitle'),
            body: t('send.featureDestroyBody'),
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
                  item.tone === 'neutral' && 'bg-wash text-ink-muted',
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
        /* 对方取件了：SSE 推来的实时状态，让「发出去了」和「对方收到了」分开显示 */
        pickedUp={stream.pickedUp}
        onCancel={flow.cancel}
        onClose={() => setResult(null)}
        /* 公网模式：主动提醒「谁拿到都能取」，并给出带锁重发的入口 */
        showPublicLockPrompt={isPublicMode}
        canLockedResend={Boolean(resendStash)}
        onLockedResend={startLockedResend}
        onDirectRetry={flow.retryDirect}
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
