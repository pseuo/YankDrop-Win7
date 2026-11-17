import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  HardDrive,
  Hash,
  Monitor,
  Pencil,
  QrCode as QrIcon,
  Radar,
  Radio,
  RotateCw,
  ShieldAlert,
  Terminal,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';
import {
  formatBytes,
  formatRelativeTime,
  MAX_FILE_SIZE_BYTES,
  PRESENCE_HEARTBEAT_SECONDS,
  type LanRoom,
  type LanRoomCreated,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useI18n } from '@/lib/i18n';
import { useAuth } from '@/hooks/use-auth';
import { useCreateLanRoom, useCloseLanRoom } from '@/hooks/use-lan-room';
import { buildJoinUrl, probeLocalNetwork, type LocalNetworkInfo } from '@/lib/lan-network';
import type { CollectedFile } from '@/lib/folder-drop';
import { useLanSender } from '@/hooks/use-lan-sender';
import { sendHeartbeat, useNearbyDevices } from '@/hooks/use-new-entry';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/separator';
import { Input } from '@/components/ui/input';
import { Dropzone, DropBar, FileRow } from '@/components/dropzone';
import { QrCode } from '@/components/qr-code';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { toast } from 'sonner';

/**
 * 局域网传输页。
 *
 * 与首页的区别：这里**只**走局域网，没有中转兜底。
 * 它的价值是省服务器资源——公司同事在同一个网里传大文件，
 * 字节根本不经过服务器；因此跨网的人会被明确挡在外面，并被引导回首页走中转通道。
 */
export function LanPage() {
  const { t } = useI18n();
  const { status } = useAuth();
  /** 与首页一致：用 CollectedFile 保留目录结构（局域网传项目目录同样是真实场景） */
  const [files, setFiles] = useState<CollectedFile[]>([]);
  const [net, setNet] = useState<LocalNetworkInfo | null>(null);
  const [probing, setProbing] = useState(true);
  const [room, setRoom] = useState<LanRoomCreated | null>(null);

  const createRoom = useCreateLanRoom();
  const send = useLanSender();

  const totalBytes = useMemo(() => files.reduce((s, f) => s + f.file.size, 0), [files]);

  useEffect(() => {
    let alive = true;
    void probeLocalNetwork().then((info) => {
      if (!alive) return;
      setNet(info);
      setProbing(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  const share = useMemo(() => {
    if (!room) return null;
    const built = buildJoinUrl(room.room.code, net);
    return { ...built, code: room.room.code, room: room.room };
  }, [room, net]);
  const addFiles = useCallback((incoming: CollectedFile[]) => {
    const tooBig = incoming.filter((f) => f.file.size > MAX_FILE_SIZE_BYTES);
    if (tooBig.length > 0) {
      toast.error(t('lan.fileTooLargeTitle'), {
        description: t('lan.fileTooLargeDesc', {
          name: tooBig[0]!.file.name,
          size: formatBytes(MAX_FILE_SIZE_BYTES),
        }),
      });
    }
    const ok = incoming.filter((f) => f.file.size <= MAX_FILE_SIZE_BYTES);
    if (ok.length === 0) return;

    setFiles((prev) => {
      // 去重键带 path：目录里同名同尺寸的文件不该被静默合并成一个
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
  }, [t]);

  const startRoom = async () => {
    if (files.length === 0) return;
    const info = net ?? (await probeLocalNetwork());
    setNet(info);

    try {
      const created = await createRoom.mutateAsync({
        files: files.map((f) => ({
          name: f.file.name,
          size: f.file.size,
          mime: f.file.type || 'application/octet-stream',
          // 目录结构：局域网房间同样保留（接收端按 path 重建目录）
          path: f.path,
        })),
        label: t('lan.thisDevice'),
        fingerprint: { localIps: info.localIps, publicIp: info.publicIp },
      });
      setRoom(created);
      const filesToSend = files.map((f) => f.file);
      setFiles([]);

      // 建房即开始等对方进房间
      void send.start({
        transferId: created.transferId,
        code: created.room.code,
        files: filesToSend,
        localIps: info.localIps,
        publicIp: info.publicIp,
      });
    } catch {
      // 错误提示由 mutation 统一处理
    }
  };

  return (
    <div className="space-y-9">
      <section className="animate-yank-in space-y-4 text-center">
        <div className="flex justify-center">
          <Badge tone="yank" dot pulse>
            {t('lan.badgeDirect')}
          </Badge>
        </div>
        <h1 className="display mx-auto max-w-3xl text-4xl text-balance sm:text-5xl">
          {t('lan.titleLine1')}
          <span className="text-yank-300">{t('lan.titleHighlight')}</span>
        </h1>
        <p className="mx-auto max-w-xl text-[14.5px] leading-relaxed text-ink-muted text-balance">
          {t('lan.heroDesc')}
        </p>
      </section>

      {status !== 'authenticated' && (
        <div className="animate-pop-in flex flex-col items-center gap-3 rounded-xl border border-yank-400/25 bg-yank-400/[0.06] px-5 py-4 sm:flex-row sm:justify-between">
          <p className="text-[13.5px] text-ink-soft">{t('lan.loginRequiredHint')}</p>
          <Button asChild variant="primary" size="sm">
            <Link to="/login">
              {t('nav.login')}
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </Button>
        </div>
      )}

      {/* 同网设备（B 组）：浏览器拿不到 mDNS，这里看到的是服务端汇总的在场设备 */}
      {status === 'authenticated' && !room && <NearbyDevicesPanel />}

      {room && share ? (
        <RoomPanel
          room={room.room}
          code={room.room.code}
          joinUrl={share.url}
          reachable={share.reachable}
          hint={share.hint}
          blocked={share.blocked}
          net={net}
          send={send}
        />
      ) : (
        <section className="animate-slide-up">
          {files.length === 0 ? (
            <Dropzone onFiles={addFiles} />
          ) : (
            <div className="card-surface rounded-2xl p-5">
              <div className="mb-4 flex items-end justify-between">
                <div>
                  <p className="eyebrow">{t('lan.pending')}</p>
                  <p className="display mt-1 text-2xl text-ink">
                    {t('lan.fileCount', { count: files.length })}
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
                  {t('lan.clear')}
                </Button>
              </div>

              <div className="max-h-72 space-y-0.5 overflow-y-auto pr-1">
                {files.map((f, i) => (
                  <FileRow
                    key={`${f.path}:${f.file.name}-${f.file.size}-${i}`}
                    name={f.file.name}
                    size={f.file.size}
                    mime={f.file.type}
                    path={f.path}
                    onRemove={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                  />
                ))}
              </div>

              <div className="mt-3">
                <DropBar onFiles={addFiles} />
              </div>

              <Separator className="my-5" />

              <LocalAddressPanel net={net} probing={probing} />

              <Button
                variant="primary"
                size="xl"
                block
                className="mt-5"
                disabled={status !== 'authenticated' || createRoom.isPending}
                loading={createRoom.isPending}
                onClick={() => void startRoom()}
              >
                {status !== 'authenticated' ? t('lan.loginToCreate') : t('lan.createQr')}
                {status === 'authenticated' && !createRoom.isPending && (
                  <QrIcon className="h-4 w-4" />
                )}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

/* ── 建房成功后：二维码 + 链接 + 号码，三样都给 ── */
function RoomPanel({
  room,
  code,
  joinUrl,
  reachable,
  hint,
  blocked,
  net,
  send,
}: {
  room: LanRoom;
  code: string;
  joinUrl: string;
  reachable: boolean;
  hint: string;
  blocked: string;
  net: LocalNetworkInfo | null;
  send: ReturnType<typeof useLanSender>;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const closeRoom = useCloseLanRoom();
  const [closed, setClosed] = useState(false);

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success(t('lan.copiedLabel', { label }));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('lan.copyFailed'));
    }
  };

  const view = send.view;

  if (closed) {
    return (
      <div className="mx-auto max-w-md py-14 text-center">
        <h2 className="display text-2xl text-ink">{t('lan.roomClosed')}</h2>
        <p className="mt-2 text-[13px] text-ink-muted">{t('lan.roomClosedHint')}</p>
      </div>
    );
  }

  return (
    <section className="animate-pop-in space-y-4">
      <div className="card-surface rounded-2xl p-6">
        <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-start">
          {/* 二维码：主视觉 */}
          <div className="shrink-0 text-center">
            <QrCode value={joinUrl} size={188} />
            <p className="mt-2 text-[11.5px] text-ink-faint">{t('lan.scanHint')}</p>
          </div>

          <div className="min-w-0 flex-1 space-y-4">
            <div>
              <p className="eyebrow">{t('lan.roomCode')}</p>
              <div className="mt-1 flex items-baseline gap-3">
                <p className="tabular text-3xl font-semibold tracking-[0.16em] text-yank-300">
                  {code}
                </p>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('lan.copyRoomCodeAria')}
                  onClick={() => void copy(code, t('lan.roomCode'))}
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                </Button>
              </div>
              <p className="mt-1 text-[12px] text-ink-muted">
                {t('lan.roomMeta', { count: room.fileCount, size: formatBytes(room.totalBytes) })}
              </p>
            </div>

            {/* 链接 */}
            <div>
              <p className="eyebrow mb-1.5">{t('lan.linkLabel')}</p>
              <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2">
                <p className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-muted">
                  {joinUrl}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  className="shrink-0"
                  onClick={() => void copy(joinUrl, t('lan.linkLabel'))}
                >
                  <Copy className="h-3.5 w-3.5" />
                  {t('action.copy')}
                </Button>
                <Button
                  asChild
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0"
                  aria-label={t('lan.openNewTab')}
                >
                  <a href={joinUrl} target="_blank" rel="noreferrer">
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </Button>
              </div>
              {hint && (
                <p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-ink-faint">
                  <Wifi className="mt-px h-3 w-3 shrink-0" />
                  {hint}
                </p>
              )}
              {!reachable && blocked && (
                <p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-danger">
                  <ShieldAlert className="mt-px h-3 w-3 shrink-0" />
                  {blocked}
                </p>
              )}
            </div>

            {net && net.localIps.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Wifi className="h-3 w-3 text-ink-faint" />
                {net.localIps.slice(0, 3).map((ip) => (
                  <code
                    key={ip}
                    className="tabular rounded-xs bg-wash-strong px-1.5 py-0.5 text-[10.5px] text-ink-soft"
                  >
                    {ip}
                  </code>
                ))}
                {net.publicIp && (
                  <code className="tabular rounded-xs bg-yank-400/10 px-1.5 py-0.5 text-[10.5px] text-yank-300">
                    {t('lan.egressIp', { ip: net.publicIp })}
                  </code>
                )}
              </div>
            )}
          </div>
        </div>

        <Separator className="my-5" />

        {/* 实时状态：对方有没有进来、传了多少 */}
        <SendStatus view={view} onCancel={send.cancel} onRetryWait={send.retryWait} />

        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <Button
            variant="ghost"
            onClick={() => {
              void closeRoom.mutateAsync(code).catch(() => undefined);
              setClosed(true);
            }}
            className="text-ink-faint hover:text-danger"
          >
            <X className="h-3.5 w-3.5" />
            {t('lan.closeRoom')}
          </Button>
          <Button
            variant="secondary"
            className="sm:ml-auto"
            onClick={() => window.location.reload()}
          >
            <QrIcon className="h-3.5 w-3.5" />
            {t('lan.newRoom')}
          </Button>
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface/40 px-4 py-3">
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
        <p className="text-[12px] leading-relaxed text-ink-muted">
          {t('lan.roomScopeNote')}
        </p>
      </div>
    </section>
  );
}

/* ── 发送状态 ── */
function SendStatus({
  view,
  onCancel,
  onRetryWait,
}: {
  view: ReturnType<typeof useLanSender>['view'];
  onCancel: () => void;
  onRetryWait: () => void;
}) {
  const { t } = useI18n();
  const waiting = view.stage === 'waiting' || view.stage === 'signaling' || view.stage === 'idle';
  const percent = Math.round(view.ratio * 100);

  if (view.stage === 'idle') {
    return (
      <div className="rounded-lg border border-warn/25 bg-warn/[0.05] px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="relative mt-1 flex h-2 w-2 shrink-0">
              <span className="absolute inset-0 animate-ping rounded-full bg-warn opacity-70" />
              <span className="h-2 w-2 rounded-full bg-warn" />
            </span>
            <div className="min-w-0">
              <p className="text-[13px] font-semibold text-ink">{t('lan.roomStillOpen')}</p>
              <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
                {view.message || t('lan.waitingHint')}
              </p>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={onRetryWait}
            className="shrink-0"
          >
            <RotateCw className="h-3.5 w-3.5" />
            {t('lan.keepWaiting')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-line bg-canvas-raised px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[13px] font-semibold text-ink">
              {view.stage === 'done'
                ? t('lan.allDone')
                : view.stage === 'error'
                  ? t('lan.transferFailed')
                  : view.stage === 'connecting'
                    ? t('lan.peerConnecting')
                    : view.stage === 'transferring'
                      ? view.currentFileName || t('lan.transferring')
                      : t('lan.waitingScan')}
            </p>
            {view.stage === 'done' && <Badge tone="ok">{t('lan.badgeDone')}</Badge>}
            {view.stage === 'error' && <Badge tone="danger">{t('lan.badgeFailed')}</Badge>}
            {!view.peerJoined && view.stage === 'signaling' && (
              <Badge tone="warn">{t('lan.badgeNobody')}</Badge>
            )}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">{view.message}</p>
        </div>
        {!['done', 'error'].includes(view.stage) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onCancel}
            className="shrink-0 text-ink-faint hover:text-danger"
          >
            <X className="h-3.5 w-3.5" />
            {t('action.cancel')}
          </Button>
        )}
      </div>

      {!waiting && (
        <div className="mt-3 space-y-1.5">
          <Progress
            value={percent}
            tone={view.stage === 'error' ? 'pah' : 'yank'}
            className="h-1.5"
            striped={view.stage !== 'transferring'}
          />
          <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
            <span className="tabular">
              {formatBytes(view.bytesDone)} / {formatBytes(view.totalBytes)}
            </span>
            <span className="tabular text-ink-muted">
              {view.bytesPerSecond > 0 ? `${formatBytes(view.bytesPerSecond)}/s` : '—'}
              {view.stage === 'transferring' && ` · ${percent}%`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── 本机地址提示：解释二维码为什么可能扫不开 ── */
function LocalAddressPanel({
  net,
  probing,
}: {
  net: LocalNetworkInfo | null;
  probing: boolean;
}) {
  const { t } = useI18n();
  if (probing) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-line bg-canvas-raised px-4 py-3">
        <span className="h-2 w-2 animate-pulse rounded-full bg-warn" />
        <p className="text-[12.5px] text-ink-muted">{t('lan.probing')}</p>
      </div>
    );
  }
  if (!net) return null;

  return (
    <div
      className={cn(
        'rounded-lg border px-4 py-3',
        net.onLocalhost ? 'border-warn/25 bg-warn/[0.05]' : 'border-yank-400/25 bg-yank-400/[0.05]',
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-sm',
            net.onLocalhost ? 'bg-warn/15 text-warn' : 'bg-yank-400/15 text-yank-300',
          )}
        >
          {net.onLocalhost ? <Hash className="h-3.5 w-3.5" /> : <Radio className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-ink">
            {net.onLocalhost ? t('lan.onLocalhost') : t('lan.addressReady')}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
            {net.onLocalhost ? t('lan.localhostHint') : t('lan.addressHint')}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {net.localIps.slice(0, 4).map((ip) => (
              <code
                key={ip}
                className="tabular rounded-xs bg-wash-strong px-1.5 py-0.5 text-[10.5px] text-ink-soft"
              >
                {ip}
              </code>
            ))}
            {net.localIps.length === 0 && (
              <span className="text-[11px] text-ink-faint">{t('lan.noLocalIps')}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─────────────── 同网设备（B 组）─────────────── */

/**
 * 同网设备列表。
 *
 * ## 它解决什么
 *
 * Go 客户端跑 `yankdrop list` 能直接看到「张三的 MacBook」——
 * 因为它能发 mDNS 查询。浏览器**发不了**：组播 DNS 不是 Web API。
 * 所以在网页上要看到设备名，只能由服务端把「它自己观察到的连接」汇总给我们。
 *
 * ## 它显示的是「服务端说的」，不是「对方说的」
 *
 * - 设备名来自对方**自己**在设置里登记的名字（服务端是唯一写入方）
 * - 「同网」是服务端拿双方的来源地址算的，不是谁声称的
 * - IP 已脱敏：够回答「是不是一个网」，不够定位到具体机器
 *
 * 规格原话在这条功能上的落点是：「自报字段等于让访客自己给自己发签证」。
 * 所以这个面板里没有任何一个数字来自浏览器上报。
 *
 * ## 为什么要有心跳
 *
 * 列表靠「90 秒内有心跳」判断在线。心跳由这个页面自己每 30 秒打一次——
 * 用户不用它，别人就看不到你。这也是为什么心跳失败必须静默：
 * 弹错误提示只会让用户以为产品坏了，而他本来也没在等这个结果。
 */
function NearbyDevicesPanel() {
  const { t } = useI18n();
  const { user } = useAuth();
  const nearby = useNearbyDevices();
  /** 上一次心跳成功后，本轮会话里登记过的名字（用于「给自己这台起名」） */
  const [myName, setMyName] = useState(() => {
    try {
      return localStorage.getItem('yankdrop.deviceName') ?? '';
    } catch {
      return '';
    }
  });
  const [renaming, setRenaming] = useState(false);

  /* 心跳：进入页面立刻打一次，之后每 30 秒一次 */
  useEffect(() => {
    let alive = true;
    void sendHeartbeat(myName || undefined);

    const timer = setInterval(() => {
      if (!alive) return;
      void sendHeartbeat(myName || undefined);
      // 列表跟着一起刷：心跳与列表用不同频率（列表 10s、心跳 30s），
      // 所以这里只重拉心跳，列表由 useNearbyDevices 自己的 refetchInterval 负责
    }, PRESENCE_HEARTBEAT_SECONDS * 1000);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [myName]);

  const devices = nearby.data?.devices ?? [];
  const online = devices.filter((d) => d.sameNetwork);

  const saveName = async (name: string) => {
    const trimmed = name.trim().slice(0, 48);
    setMyName(trimmed);
    try {
      localStorage.setItem('yankdrop.deviceName', trimmed);
    } catch {
      /* 隐私模式下 localStorage 会抛，忽略即可 */
    }
    setRenaming(false);
    // 立刻用新名字打一次心跳，让别人马上看到改名结果
    await sendHeartbeat(trimmed || undefined);
  };

  return (
    <section className="animate-slide-up card-surface rounded-2xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
            <Radar className="h-3.5 w-3.5 text-yank-300" />
            {t('lan.devicesTitle')}
          </h2>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
            {nearby.data?.basis === 'server-ip' ? t('lan.basisServerIp') : t('lan.basisUnknown')}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0 text-ink-faint hover:text-ink-soft"
          onClick={() => setRenaming(true)}
        >
          <Pencil className="h-3.5 w-3.5" />
          {t('lan.renameMine')}
        </Button>
      </div>

      <Separator className="my-4" />

      {nearby.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-11 rounded-lg" />
          <Skeleton className="h-11 rounded-lg" />
        </div>
      ) : devices.length === 0 ? (
        <div className="py-4 text-center">
          <p className="text-[12.5px] text-ink-soft">{t('lan.noDevices')}</p>
          <p className="mx-auto mt-1 max-w-sm text-[11.5px] leading-relaxed text-ink-faint">
            {t('lan.noDevicesHintBefore')} <code className="font-mono">yankdrop list</code>
            {t('lan.noDevicesHintAfter')}
          </p>
        </div>
      ) : (
        <ul className="space-y-1.5">
          {devices.map((d) => (
            <li
              key={d.id}
              className="flex items-center gap-3 rounded-lg border border-line/70 bg-canvas-raised/40 px-3.5 py-2.5"
            >
              <span
                className={cn(
                  'grid h-8 w-8 shrink-0 place-items-center rounded-md',
                  d.sameNetwork ? 'bg-yank-400/12 text-yank-300' : 'bg-wash text-ink-faint',
                )}
              >
                {d.platform === 'cli' ? (
                  <Terminal className="h-4 w-4" />
                ) : d.platform === 'web' ? (
                  <Monitor className="h-4 w-4" />
                ) : (
                  <HardDrive className="h-4 w-4" />
                )}
              </span>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-[13px] text-ink">
                    {d.deviceName || t('lan.unnamedDevice')}
                  </span>
                  {d.sameNetwork ? (
                    <Badge tone="ok">{t('lan.sameNet')}</Badge>
                  ) : (
                    <Badge tone="neutral">{t('lan.diffNet')}</Badge>
                  )}
                  {d.roomCode && <Badge tone="yank">{t('lan.joinable')}</Badge>}
                </div>
                <p className="mt-0.5 truncate text-[11px] text-ink-faint">
                  {d.ownerLabel} · {d.ipMasked} · {formatRelativeTime(d.lastSeenAt)}
                </p>
              </div>

              {d.roomCode ? (
                <Button asChild size="sm" variant="secondary" className="shrink-0">
                  <Link to={`/lan/${d.roomCode}`}>
                    {t('lan.join')}
                    <ArrowRight className="h-3 w-3" />
                  </Link>
                </Button>
              ) : (
                <span className="shrink-0 text-[11px] text-ink-faint">{t('lan.noRoom')}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      {online.length > 0 && (
        <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
          {t('lan.sameNetCount', { count: online.length })}
        </p>
      )}

      {/* 给自己这台设备起名：只影响别人列表里显示的名字 */}
      <Dialog open={renaming} onOpenChange={setRenaming}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('lan.deviceNameTitle')}</DialogTitle>
            <DialogDescription>{t('lan.deviceNameDesc')}</DialogDescription>
          </DialogHeader>
          <NameEditor initial={myName} onSave={(v) => void saveName(v)} onCancel={() => setRenaming(false)} />
        </DialogContent>
      </Dialog>

      {/* user 只是用来触发重新渲染：换账号后名字要与账号一起变 */}
      <span className="hidden">{user?.id}</span>
    </section>
  );
}

function NameEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      <Input
        placeholder={t('lan.deviceNamePlaceholder')}
        value={value}
        maxLength={48}
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="flex gap-2">
        <Button variant="ghost" block onClick={onCancel}>
          {t('action.cancel')}
        </Button>
        <Button variant="primary" block onClick={() => onSave(value)}>
          {t('lan.save')}
        </Button>
      </div>
    </div>
  );
}
