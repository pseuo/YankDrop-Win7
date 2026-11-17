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
import { useI18n } from '@/lib/i18n';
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
import { Progress } from '@/components/ui/progress';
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
  const { t } = useI18n();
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
      <div className="lan-guest-glass">
        <div className="gg-loading">
          <Loader2 className="mx-auto h-7 w-7 animate-spin text-yank-400" />
          <p>{t('lan.checkingSameNet')}</p>
        </div>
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
    <div className="lan-guest-glass">
      <div className="gg-loading">
        <Loader2 className="mx-auto h-7 w-7 animate-spin text-yank-400" />
        <p>{t('lan.verifyingSameLan')}</p>
      </div>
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
  const { t } = useI18n();
  return (
    <div className="lan-guest-glass">
      <div className="gg-state">
        <div className="gg-panel animate-yank-in">
          <span className="gg-state-icon">
            <Globe2 className="h-5 w-5" />
          </span>
          <h1 className="gg-state-title">{t('lan.sameNetOnly')}</h1>
          <p className="gg-state-desc">
            {t('lan.rejectWhy', { detail: verdict.detail })}
            <strong className="text-ink-soft">{t('lan.noServerMiddle')}</strong>
            {t('lan.rejectLanExplain2')}
          </p>

          <div className="gg-compare">
            <p className="eyebrow">{t('lan.compareTitle')}</p>
            <div className="gg-compare-row">
              <span>{t('lan.yourEgress')}</span>
              <code>{net?.publicIp ?? t('lan.notDetected')}</code>
            </div>
            <div className="gg-compare-row">
              <span>{t('lan.yourLanIp')}</span>
              <code>{net?.localIps[0] ?? t('lan.notDetected')}</code>
            </div>
            <div className="gg-compare-row">
              <span>{t('lan.verdictLabel')}</span>
              <span className="gg-badge gg-badge-warn">{t(BASIS_KEY[verdict.basis])}</span>
            </div>
          </div>

          <div className="gg-state-actions">
            <Button variant="secondary" block loading={retrying} onClick={onRetry}>
              <RotateCw className="h-3.5 w-3.5" />
              {t('lan.retryDetect')}
            </Button>
            <Button asChild variant="primary" block className="gg-cta">
              <Link to="/">
                {t('lan.backHome')}
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </Button>
          </div>
        </div>

        <div className="gg-note">
          <AlertTriangle />
          <div>
            <p>{t('lan.sameNetChecklistIntro')}</p>
            <ul className="gg-list">
              <li>{t('lan.tipSameWifi')}</li>
              <li>{t('lan.tipNoVpn')}</li>
              <li>{t('lan.tipCorpWifi')}</li>
            </ul>
            <p className="mt-2">{t('lan.diffNetFallback')}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

const BASIS_KEY: Record<LanJoinResult['basis'], string> = {
  'server-ip': 'lan.basisServerIpMatch',
  stun: 'lan.basisStunMatch',
  'lan-ip': 'lan.basisLanMatch',
  none: 'lan.basisNone',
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
  const { t } = useI18n();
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
    setMessage(t('lan.directConnecting'));

    try {
      const pass = readStoredPass(code);
      if (!pass) throw new Error(t('lan.passExpired'));

      const result = await receiveDirect({
        code,
        lanPass: pass,
        onStage: (s) => {
          setStage(s === 'transferring' ? 'transferring' : 'connecting');
          setMessage(
            s === 'connecting' ? t('lan.p2pOpening') : t('lan.directReceiving'),
          );
        },
        onProgress: (p: ReceiveProgress) => {
          setStage('transferring');
          setRatio(p.totalBytes > 0 ? p.receivedBytes / p.totalBytes : 0);
          setBytesDone(p.receivedBytes);
          setSpeed(p.bytesPerSecond);
          setCurrentFile(p.currentFileName);
          setMessage(
            p.verifying ? t('lan.verifyingSha') : t('lan.directReceiving'),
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
        setMessage(t('lan.shaMismatch', { names: names || t('lan.someFiles') }));
        toast.error(t('lan.verifyFailed'), {
          description: t('lan.verifyFailedDesc'),
        });
        return;
      }

      const verified = result.verify === 'verified';
      setStage('done');
      setRatio(1);
      setBytesDone(result.totalBytes);
      setMessage(
        verified ? t('lan.doneVerified') : t('lan.doneUnverified'),
      );
      toast.success(t('lan.received'), {
        description: `${t('lan.receivedDesc', {
          count: result.files.length,
          size: formatBytes(result.totalBytes),
        })}${verified ? t('lan.verifiedTag') : ''}`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        setStage('idle');
        setMessage(t('lan.canceled'));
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
    setMessage(t('lan.canceled'));
  };

  const percent = Math.round(ratio * 100);

  return (
    <div className="lan-guest-glass">
      <div className="gg-wrap">
        <header className="gg-head animate-yank-in">
          <div className="gg-badges">
            <span className="gg-badge gg-badge-yank">
              <Radio className="h-2.5 w-2.5" />
              {t('lan.lanRoomBadge')}
            </span>
            <span className="gg-badge gg-badge-ok">
              <ShieldCheck className="h-2.5 w-2.5" />
              {t('lan.sameNetVerified')}
            </span>
          </div>
          <h1 className="gg-title">
            {files.length > 1
              ? t('lan.multiFilesTitle', { count: files.length })
              : t('lan.singleFileTitle')}
          </h1>
          <p className="gg-lede">
            <strong>{formatBytes(totalBytes)}</strong>
            <span className="gg-sep">·</span>
            <span>{t('lan.from', { name: room.hostLabel })}</span>
            <span className="gg-sep">·</span>
            <span className="gg-code">{t('lan.roomCodeDisplay', { code: room.code })}</span>
          </p>
        </header>

        <div className="gg-panel gg-files animate-slide-up">
          {files.length === 0 ? (
            <div className="gg-file-loading">
              <Loader2 className="h-4 w-4 animate-spin text-yank-400" />
              <span>{t('lan.loadingFiles')}</span>
            </div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              {files.map((f, i) => (
                <div key={`${f.name}-${i}`} className="gg-file">
                  <FileGlyph name={f.name} mime={f.mime} />
                  <div className="gg-file-meta">
                    <p className="gg-file-name">{f.name}</p>
                    <p className="gg-file-size">{formatBytes(f.size)}</p>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="gg-panel-foot">
            <Radio />
            <span>{t('lan.directFootnote')}</span>
          </div>
        </div>

        <div className="gg-actions animate-slide-up">
          <Button
            variant="primary"
            block
            className="gg-cta"
            loading={running}
            disabled={running || files.length === 0}
            onClick={() => void start()}
          >
            {running ? (
              <>
                <RotateCw className="h-4 w-4 animate-spin" />
                {stage === 'transferring' ? t('receive.downloading') : t('receive.connecting')}
              </>
            ) : (
              <>
                <Download className="h-4 w-4" />
                {t('lan.receiveAll', { size: formatBytes(totalBytes) })}
              </>
            )}
          </Button>

          {(running || stage === 'done' || stage === 'error') && (
            <div className="gg-panel gg-progress">
              <div className="gg-progress-head">
                <div className="min-w-0 flex-1">
                  <p className="gg-progress-name">
                    {currentFile || (stage === 'done' ? t('lan.allComplete') : t('lan.preparing'))}
                  </p>
                  <p className={cn(
                    'gg-progress-msg',
                    stage === 'error' ? 'is-error' : stage === 'done' ? 'is-ok' : '',
                  )}>
                    {message}
                  </p>
                </div>
                {running && (
                  <button type="button" className="gg-progress-cancel" onClick={cancel}>
                    <X className="h-3.5 w-3.5 inline" />
                    {t('action.cancel')}
                  </button>
                )}
              </div>
              {stage !== 'error' && (
                <>
                  <div className="mt-2.5">
                    <Progress
                      value={percent}
                      tone="yank"
                      className="h-1.5"
                      striped={stage !== 'transferring'}
                    />
                  </div>
                  <div className="gg-progress-meta">
                    <span>
                      {formatBytes(bytesDone)} / {formatBytes(totalBytes)}
                    </span>
                    <span>{speed > 0 ? `${formatBytes(speed)}/s` : '—'}</span>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        <div className="gg-note">
          <AlertTriangle />
          <p>{t('lan.guestSafetyNote')}</p>
        </div>
      </div>
    </div>
  );
}

/* ── 兜底页面 ── */
function MissingCode() {
  const { t } = useI18n();
  return (
    <div className="lan-guest-glass">
      <div className="gg-state">
        <div className="gg-panel animate-yank-in">
          <span className="gg-state-icon">
            <Users className="h-5 w-5" />
          </span>
          <h1 className="gg-state-title">{t('lan.missingCode')}</h1>
          <p className="gg-state-desc">{t('lan.missingCodeDesc')}</p>
          <div className="gg-state-actions">
            <Button asChild variant="primary" block className="gg-cta">
              <Link to="/lan">
                {t('lan.wantOwnRoom')}
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RoomGone({ message }: { message: string }) {
  const { t } = useI18n();
  return (
    <div className="lan-guest-glass">
      <div className="gg-state">
        <div className="gg-panel animate-yank-in">
          <span className="gg-state-icon is-danger">
            <AlertTriangle className="h-5 w-5" />
          </span>
          <h1 className="gg-state-title">{t('lan.roomGone')}</h1>
          <p className="gg-state-desc">
            {message || t('lan.roomGoneFallback')}
          </p>
          <div className="gg-state-actions">
            <Button asChild variant="secondary" block>
              <Link to="/lan">{t('lan.openOwn')}</Link>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
