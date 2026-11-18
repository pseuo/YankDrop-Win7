/**
 * 直传编排层：把「信令 → 打洞 → 数据通道 → 分块传输」串成一次调用。
 * 上层（页面）只需要给出 code + files，拿进度回调与最终结果，失败时自己决定降级。
 */
import { createPeerConnection, connectAsSender, connectAsReceiver } from './peer';
import { SignalClient } from './signal-client';
import { sendFilesDirect, type SendProgress, type SendResult } from './sender';
import {
  receiveFilesDirect,
  type ReceiveProgress,
  type ReceiveResult,
} from './receiver';
import { resumeStoreFor } from './resume-store';

export {
  ResumeStore,
  resumeStoreFor,
  dropResumeStore,
  type ResumeEntry,
} from './resume-store';

/** 默认 STUN：只用来发现公网反射地址，不参与中转（不配 TURN 就没有中转成本） */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

export interface DirectSessionOptions {
  code: string;
  /** 发送方必填；接收方可不传，匿名进信令房间（零安装收件） */
  token?: string;
  /** 局域网房间通行证：lanOnly 房间的访客必须提供 */
  lanPass?: string;
  localIps?: string[];
  publicIp?: string | null;
  label?: string;
  iceServers?: RTCIceServer[];
  /** 打洞总超时：超时即判定失败，交由上层降级 */
  connectTimeoutMs?: number;
  /**
   * 等待对端进房间的时长。
   * 局域网房间会在这里等很久（对方要扫码、可能正在找 Wi-Fi），
   * 所以允许调用方放宽，而不是一律 60 秒就放弃。
   */
  peerWaitMs?: number;
}

interface Session {
  signal: SignalClient;
  pc: RTCPeerConnection;
  dispose: () => void;
}

function buildSession(opts: DirectSessionOptions, role: 'sender' | 'receiver'): Session {
  const signal = new SignalClient({
    code: opts.code,
    role,
    token: opts.token,
    lanPass: opts.lanPass,
    localIps: opts.localIps,
    publicIp: opts.publicIp,
    label: opts.label,
  });

  const pc = createPeerConnection({
    iceServers: opts.iceServers ?? DEFAULT_ICE_SERVERS,
  });

  return {
    signal,
    pc,
    dispose: () => {
      try {
        pc.close();
      } catch {
        /* ignore */
      }
      signal.close();
    },
  };
}

/** 连接阶段超时：把「永远连不上」变成明确的失败信号 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export interface DirectSendOutcome extends SendResult {
  mode: 'lan';
}

/**
 * 发送方直传。
 * 抛错即代表「直传不可用」，调用方应改走中转并降级。
 */
export async function sendDirect(
  opts: DirectSessionOptions & {
    files: File[];
    signal?: AbortSignal;
    onProgress?: (p: SendProgress) => void;
    onStage?: (stage: 'signaling' | 'connecting' | 'transferring') => void;
    /**
     * 对端真正进入信令房间时触发一次。
     *
     * 为什么单独给一个回调，而不是让调用方从 onStage 推断：
     * `connecting` 这一段里**包含**了「等对方进来」和「打洞」两件事，
     * 而这两件事对用户意味着完全不同的行动（去催对方打开链接 vs 什么都不用做）。
     * 只有这里才知道对端是什么时候真的到场的。
     *
     * 首页不走直传，这个回调目前由局域网房间使用。
     */
    onPeerJoined?: () => void;
    /** 关闭端到端 sha256 校验（默认开启） */
    verify?: boolean;
  },
): Promise<DirectSendOutcome> {
  const session = buildSession(opts, 'sender');

  try {
    opts.onStage?.('signaling');
    await withTimeout(session.signal.connect(), 10_000, '信令连接超时');

    // 等接收方进房间；对方没来就别急着发 offer
    opts.onStage?.('connecting');
    const peerWait = opts.peerWaitMs ?? 60_000;
    await withTimeout(
      session.signal.waitForPeerJoined(peerWait),
      peerWait + 5_000,
      '接收方还没打开链接',
    );
    opts.onPeerJoined?.();

    const negotiated = await withTimeout(
      connectAsSender(session.signal, session.pc),
      opts.connectTimeoutMs ?? 20_000,
      '打洞超时，对方网络可能不支持直连',
    );

    opts.onStage?.('transferring');
    const result = await sendFilesDirect({
      channel: negotiated.channel,
      files: opts.files,
      signal: opts.signal,
      onProgress: opts.onProgress,
      verify: opts.verify,
    });

    return { ...result, mode: 'lan' };
  } finally {
    session.dispose();
  }
}

export interface DirectReceiveOutcome extends ReceiveResult {
  mode: 'lan';
}

/** 接收方直传（收件页用） */
export async function receiveDirect(
  opts: DirectSessionOptions & {
    onProgress?: (p: ReceiveProgress) => void;
    onStage?: (stage: 'signaling' | 'connecting' | 'transferring') => void;
    /** 关闭端到端 sha256 校验（默认开启） */
    verify?: boolean;
  },
): Promise<DirectReceiveOutcome> {
  const session = buildSession(opts, 'receiver');

  try {
    opts.onStage?.('signaling');
    await withTimeout(session.signal.connect(), 10_000, '信令连接超时');

    // 发送方可能已经在等，也可能还没来；两者都等
    const peerWait = opts.peerWaitMs ?? 60_000;
    await withTimeout(
      session.signal.waitForPeerJoined(peerWait),
      peerWait + 5_000,
      '发送方还没进来',
    );

    opts.onStage?.('connecting');
    const negotiated = await withTimeout(
      connectAsReceiver(session.signal, session.pc),
      opts.connectTimeoutMs ?? 25_000,
      '打洞超时',
    );

    opts.onStage?.('transferring');
    const result = await receiveFilesDirect({
      channel: negotiated.channel,
      onProgress: opts.onProgress,
      verify: opts.verify,
      /**
       * 续传存储：按接收码取（`resumeStoreFor`）。
       *
       * 为什么是「按码取」而不是每次新建：断点续传的前提是**断开之后重新连**，
       * 而重新连通常发生在同一个页面里（用户再点一次「下载全部」）。
       * 字节存在页面内存里，续传状态也得跟着活过这一次调用——
       * 所以状态由模块级的容器保管；页面一刷新，它和字节一起消失（退回全量重传）。
       */
      resumeStore: resumeStoreFor(opts.code),
    });

    return { ...result, mode: 'lan' };
  } finally {
    session.dispose();
  }
}
