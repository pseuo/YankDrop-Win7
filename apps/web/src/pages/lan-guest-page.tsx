import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  Globe2,
  Loader2,
  Radio,
  RotateCw,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { formatBytes, type FileMeta, type LanJoinResult, type LanRoom } from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { probeLocalNetwork, type LocalNetworkInfo } from '@/lib/lan-network';
import {
  clearPass,
  readStoredPass,
  useJoinLanRoom,
  useLanFiles,
  useLanRoom,
} from '@/hooks/use-lan-room';
import { receiveDirect } from '@/lib/direct';
import { saveReceivedFiles, type ReceiveProgress } from '@/lib/direct/receiver';
import { friendlyMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/separator';
import { FileGlyph } from '@/components/dropzone';
import { toast } from 'sonner';

/**
 * 访客端：扫码/点链接进来的页面。
 *
 * 三种状态严格区分，绝不混在一起：
 * 1. 校验中 —— 正在探测网络并向服务端申请加入
 * 2. 被拒绝 —— 不是同一个局域网。这里必须把「为什么」说清楚，
 *    并且**不展示任何文件名**（服务端也没给）
 * 3. 已放行 —— 才展示文件清单和下载按钮
 */
export function LanGuestPage() {
  const { code } = useParams<{ code: string }>();
  const { data: room, isLoading, error } = useLanRoom(code);

  const [net, setNet] = useState<LocalNetworkInfo | null>(null);
  const [netProbing, setNetProbing] = useState(true);
  const [joinResult, setJoinResult] = useState<LanJoinResult | null>(null);
  const join = useJoinLanRoom();
  const attemptedRef = useRef(false);

  /* 探测本机网络：拿 STUN 反射地址与内网地址，作为同网判断的交叉证据 */
  useEffect(() => {
    let alive = true;
    void probeLocalNetwork().then((info) => {
      if (!alive) return;
      setNet(info);
      setNetProbing(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  /* 拿到房间信息 + 网络指纹齐全后，自动发起一次加入申请 */
  useEffect(() => {
    if (!code || !room || netProbing || attemptedRef.current) return;
    attemptedRef.current = true;

    void join
      .mutateAsync({
        code,
        fingerprint: { localIps: net?.localIps ?? [], publicIp: net?.publicIp ?? null },
      })
      .then((result) => setJoinResult(result))
      .catch(() => {
        // 网络错误等：允许用户点重试
        attemptedRef.current = false;
      });
  }, [code, room, net, netProbing, join]);

  const retry = useCallback(() => {
    if (!code) return;
    attemptedRef.current = true;
    setJoinResult(null);
    clearPass(code);
    void join
      .mutateAsync({
        code,
        fingerprint: { localIps: net?.localIps ?? [], publicIp: net?.publicIp ?? null },
      })
      .then((result) => setJoinResult(result))
      .catch(() => {
        attemptedRef.current = false;
      });
  }, [code, join, net]);

  if (!code) {
    return <MissingCode />;
  }

  if (isLoading || netProbing) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-10">
        <Skeleton className="h-8 w-56 rounded-md" />
        <Skeleton className="h-32 rounded-xl" />
        <Skeleton className="h-12 rounded-lg" />
        <p className="pt-2 text-center text-[12px] text-ink-faint">正在确认你们是不是同一个网……</p>
      </div>
    );
  }

  if (error || !room) {
    return <RoomGone message={friendlyMessage(error)} />;
  }

  // 已放行
  if (joinResult?.allowed) {
    return <GuestDetail room={joinResult.room} files={joinResult.files} code={code} />;
  }

  // 被拒绝：跨网时把用户引回首页走通用中转，而不是死守这个房间
  if (joinResult && !joinResult.allowed) {
    return (
      <Rejected
        verdict={joinResult}
        net={net}
        retrying={join.isPending}
        onRetry={retry}
      />
    );
  }

  // 校验中（请求在飞）
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <Loader2 className="mx-auto h-6 w-6 animate-spin text-yank-400" />
      <p className="mt-4 text-[13px] text-ink-muted">正在校验你是不是连在同一个局域网……</p>
    </div>
  );
}

/* ── 被拒绝 ── */
function Rejected({
  verdict,
  net,
  retrying,
  onRetry,
}: {
  verdict: LanJoinResult;
  net: LocalNetworkInfo | null;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto max-w-lg space-y-5 py-8">
      <div className="card-surface animate-yank-in rounded-xl p-7 text-center">
        <span className="mx-auto grid h-12 w-12 place-items-center rounded-xl border border-warn/25 bg-warn/10">
          <Globe2 className="h-5 w-5 text-warn" />
        </span>
        <h1 className="display mt-4 text-2xl text-ink sm:text-3xl">这个房间只在同一个网里能用</h1>
        <p className="mx-auto mt-2 max-w-sm text-[13px] leading-relaxed text-ink-muted">
          {verdict.detail}。局域网房间走的是两台设备之间的直连，
          <span className="text-ink-soft">不经过服务器</span>
          ，所以要求双方在同一个局域网——这也是它快且不占服务器资源的原因。
        </p>

        <div className="mt-5 space-y-2 rounded-lg border border-line bg-canvas px-4 py-3 text-left">
          <p className="eyebrow">网络比对</p>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="text-ink-muted">你的出口地址</span>
            <code className="tabular text-ink-soft">{net?.publicIp ?? '没探测到'}</code>
          </div>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="text-ink-muted">你的内网地址</span>
            <code className="tabular text-ink-soft">{net?.localIps[0] ?? '没探测到'}</code>
          </div>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="text-ink-muted">判定结果</span>
            <Badge tone="warn">{BASIS_LABEL[verdict.basis]}</Badge>
          </div>
        </div>

        <div className="mt-5 flex flex-col gap-2 sm:flex-row">
          <Button variant="secondary" block loading={retrying} onClick={onRetry}>
            <RotateCw className="h-3.5 w-3.5" />
            再检测一次
          </Button>
          <Button asChild variant="primary" block>
            <Link to="/">
              回首页传文件
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </Button>
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface/40 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
        <div className="text-[12px] leading-relaxed text-ink-muted">
          <p>想在这个房间里收，先让两台设备真的在同一个网：</p>
          <ul className="mt-1 list-inside list-disc space-y-0.5">
            <li>连同一个 Wi-Fi（手机别用蜂窝流量）</li>
            <li>关掉手机上的代理 / VPN，它们会把出口换到别处</li>
            <li>公司里请连内网 Wi-Fi，别连访客网络</li>
          </ul>
          <p className="mt-2 text-ink-soft">
            不在同一个网也没关系：让对方用首页「拽过去」，那条路会自动走服务器中转。
          </p>
        </div>
      </div>
    </div>
  );
}

const BASIS_LABEL: Record<LanJoinResult['basis'], string> = {
  'server-ip': '出口一致',
  stun: '反射地址一致',
  'lan-ip': '内网地址一致',
  none: '对不上',
};

/* ── 已放行：展示文件并接收 ── */
type GuestStage = 'idle' | 'connecting' | 'transferring' | 'done' | 'error';

function GuestDetail({
  room,
  files: initialFiles,
  code,
}: {
  room: LanRoom;
  files: FileMeta[];
  code: string;
}) {
  // 刷新后文件清单可能丢（通行证还在），用带通行证的接口恢复
  const { data: recovered } = useLanFiles(code, initialFiles.length === 0);
  const files = initialFiles.length > 0 ? initialFiles : (recovered?.files ?? []);
  const totalBytes =
    initialFiles.length > 0 ? room.totalBytes : (recovered?.totalBytes ?? room.totalBytes);

  const [stage, setStage] = useState<GuestStage>('idle');
  const [ratio, setRatio] = useState(0);
  const [bytesDone, setBytesDone] = useState(0);
  const [speed, setSpeed] = useState(0);
  const [currentFile, setCurrentFile] = useState('');
  const [message, setMessage] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const running = stage === 'connecting' || stage === 'transferring';

  const start = async () => {
    if (running) return;
    const controller = new AbortController();
    abortRef.current = controller;

    setStage('connecting');
    setMessage('正在和对方建立直连……');

    try {
      const pass = readStoredPass(code);
      if (!pass) throw new Error('通行证已失效，请刷新页面重新校验');

      const result = await receiveDirect({
        code,
        lanPass: pass,
        onStage: (s) => {
          setStage(s === 'transferring' ? 'transferring' : 'connecting');
          setMessage(
            s === 'connecting' ? '正在打通点对点通道……' : '正在直传接收，不经过服务器',
          );
        },
        onProgress: (p: ReceiveProgress) => {
          setStage('transferring');
          setRatio(p.totalBytes > 0 ? p.receivedBytes / p.totalBytes : 0);
          setBytesDone(p.receivedBytes);
          setSpeed(p.bytesPerSecond);
          setCurrentFile(p.currentFileName);
          setMessage(
            p.verifying
              ? '字节已收齐，正在逐文件核对 sha256……'
              : '正在直传接收，不经过服务器',
          );
        },
      });

      saveReceivedFiles(result.files);

      // 校验失败必须让用户知道：文件在，但内容可能与源不一致
      if (result.verify === 'failed') {
        const names = (result.mismatches ?? []).map((m) => m.name).join('、');
        setStage('error');
        setRatio(1);
        setBytesDone(result.totalBytes);
        setMessage(
          `sha256 与发送方不一致：${names || '部分文件'}。文件已保存但可能损坏，建议让对方重新发送。`,
        );
        toast.error('校验没通过', {
          description: '文件内容与发送方不一致，建议重传',
        });
        return;
      }

      const verified = result.verify === 'verified';
      setStage('done');
      setRatio(1);
      setBytesDone(result.totalBytes);
      setMessage(
        verified ? '收完了，sha256 已与发送方核对一致' : '收完了，文件已保存（本次未做校验）',
      );
      toast.success('文件已收到', {
        description: `${result.files.length} 个文件 · ${formatBytes(result.totalBytes)}${
          verified ? ' · 已校验' : ''
        }`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        setStage('idle');
        setMessage('已取消');
        return;
      }
      setStage('error');
      setMessage(friendlyMessage(err));
    } finally {
      abortRef.current = null;
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStage('idle');
    setMessage('已取消');
  };

  const percent = Math.round(ratio * 100);

  return (
    <div className="mx-auto max-w-xl space-y-5 py-4">
      <header className="animate-yank-in">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="yank" dot>
            局域网房间
          </Badge>
          <Badge tone="ok">
            <ShieldCheck className="h-2.5 w-2.5" />
            同网已校验
          </Badge>
        </div>
        <h1 className="display mt-3 text-3xl text-ink sm:text-4xl">
          {files.length > 1 ? `${files.length} 个文件，一起拽过来` : '有人给你拽了个文件'}
        </h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-muted">
          <span className="tabular">{formatBytes(totalBytes)}</span>
          <span className="text-ink-faint/50">·</span>
          <span>来自 {room.hostLabel}</span>
          <span className="text-ink-faint/50">·</span>
          <span className="tabular text-ink-soft">房间 {room.code}</span>
        </p>
      </header>

      <div className="card-surface animate-slide-up overflow-hidden rounded-xl">
        {files.length === 0 ? (
          <div className="flex items-center gap-2.5 px-4 py-6">
            <Loader2 className="h-4 w-4 animate-spin text-ink-faint" />
            <p className="text-[12.5px] text-ink-muted">正在读取文件清单……</p>
          </div>
        ) : (
          <div className="max-h-80 divide-y divide-line/60 overflow-y-auto">
            {files.map((f, i) => (
              <div key={`${f.name}-${i}`} className="flex items-center gap-3 px-4 py-3">
                <FileGlyph name={f.name} mime={f.mime} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-ink">{f.name}</p>
                  <p className="tabular text-[11.5px] text-ink-faint">{formatBytes(f.size)}</p>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="border-t border-line bg-canvas-raised/50 px-4 py-3">
          <div className="flex items-center gap-2 text-[11.5px] leading-relaxed text-ink-muted">
            <Radio className="h-3 w-3 shrink-0 text-yank-400" />
            <span>直传不经过服务器，字节点对点流过，速度取决于你们之间的网络。</span>
          </div>
        </div>
      </div>

      <div className="animate-slide-up space-y-2">
        <Button
          variant="primary"
          size="xl"
          block
          loading={running}
          disabled={running || files.length === 0}
          onClick={() => void start()}
        >
          {running ? (
            <>
              <RotateCw className="h-4 w-4 animate-spin" />
              {stage === 'transferring' ? '正在接收……' : '正在连接……'}
            </>
          ) : (
            <>
              <Download className="h-4 w-4" />
              {`接收全部（${formatBytes(totalBytes)}）`}
            </>
          )}
        </Button>

        {(running || stage === 'done' || stage === 'error') && (
          <div className="rounded-lg border border-line bg-canvas-raised px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] font-medium text-ink">
                  {currentFile || (stage === 'done' ? '全部完成' : '准备中')}
                </p>
                <p
                  className={cn(
                    'mt-0.5 text-[11.5px]',
                    stage === 'error' ? 'text-danger' : stage === 'done' ? 'text-ok' : 'text-ink-muted',
                  )}
                >
                  {message}
                </p>
              </div>
              {running && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={cancel}
                  className="shrink-0 text-ink-faint hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                  取消
                </Button>
              )}
            </div>
            {stage !== 'error' && (
              <div className="mt-2.5 space-y-1.5">
                <Progress
                  value={percent}
                  tone="yank"
                  className="h-1.5"
                  striped={stage !== 'transferring'}
                />
                <div className="flex items-center justify-between text-[10.5px] text-ink-faint">
                  <span className="tabular">
                    {formatBytes(bytesDone)} / {formatBytes(totalBytes)}
                  </span>
                  <span className="tabular text-ink-muted">
                    {speed > 0 ? `${formatBytes(speed)}/s` : '—'}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-line bg-surface/40 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
        <p className="text-[12px] leading-relaxed text-ink-muted">
          只接收你认得的人发来的文件。接收方不需要登录，但发送方必须处于这个房间的等待状态。
        </p>
      </div>
    </div>
  );
}

/* ── 兜底页面 ── */
function MissingCode() {
  return (
    <div className="mx-auto max-w-md py-14 text-center">
      <span className="mx-auto grid h-11 w-11 place-items-center rounded-lg bg-yank-400/12 text-yank-300">
        <Users className="h-5 w-5" />
      </span>
      <h1 className="display mt-4 text-2xl text-ink">缺一个房间号</h1>
      <p className="mt-1.5 text-[13px] text-ink-muted">
        让发送方把二维码或链接再发一次，房间号也要到位。
      </p>
      <Button asChild variant="primary" size="md" className="mt-5">
        <Link to="/lan">
          我也要开一个房间
          <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </Button>
    </div>
  );
}

function RoomGone({ message }: { message: string }) {
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <span className="mx-auto grid h-12 w-12 place-items-center rounded-xl border border-danger/25 bg-danger/10">
        <AlertTriangle className="h-5 w-5 text-danger" />
      </span>
      <h1 className="display mt-4 text-2xl text-ink">这个房间已经关了</h1>
      <p className="mx-auto mt-2 max-w-xs text-[13px] leading-relaxed text-ink-muted">
        {message || '房间号无效、已过期，或者发送方提前关闭了。'}
      </p>
      <Button asChild variant="secondary" size="md" className="mt-5">
        <Link to="/lan">自己开一个</Link>
      </Button>
    </div>
  );
}
