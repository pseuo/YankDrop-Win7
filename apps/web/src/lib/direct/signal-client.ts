/**
 * 信令客户端：把 WebSocket 消息封装成「发消息 / 等某条消息」的 Promise 接口。
 *
 * 房间键是接收码（code），发送方与接收方各占一个 slot；
 * 服务端只转发 SDP/ICE，绝不接触文件字节。
 */
export type SignalPayload =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit };

export type SignalServerMessage =
  | { type: 'peer-joined'; role: 'sender' | 'receiver' }
  | { type: 'peer-left'; role: 'sender' | 'receiver' }
  | { type: 'signal'; payload: SignalPayload; from: 'sender' | 'receiver' }
  | { type: 'peer-info'; localIps: string[]; publicIp: string | null; label: string };

/** 返回 true 表示这条消息被认领；传 null 表示「信令已致命失败」，让等待者立即失败 */
type Listener = (msg: SignalServerMessage | null) => boolean;

export interface SignalClientOptions {
  code: string;
  role: 'sender' | 'receiver';
  /** 发送方必填；接收方留空即以匿名身份进入（零安装收件） */
  token?: string;
  /**
   * 局域网房间通行证。房间被标记 lanOnly 时接收方必须提供，
   * 它由 REST 的同网校验签发，服务端在 join 时会再验一次签名。
   */
  lanPass?: string;
  /** 本机候选地址与公网反射地址，用于服务端广播给对端做同网判断 */
  localIps?: string[];
  publicIp?: string | null;
  label?: string;
  url?: string;
}

export class SignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignalError';
  }
}

export class SignalClient {
  private ws: WebSocket | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly queue: SignalServerMessage[] = [];
  private fatal: SignalError | null = null;
  private closed = false;

  constructor(private readonly opts: SignalClientOptions) {}

  static urlFor(override?: string): string {
    if (override) return override;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws/signal`;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(SignalClient.urlFor(this.opts.url));
      this.ws = ws;

      const timer = setTimeout(() => {
        ws.close();
        reject(new SignalError('信令连接超时'));
      }, 10_000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'join',
            role: this.opts.role,
            code: this.opts.code,
            ...(this.opts.token ? { token: this.opts.token } : {}),
            ...(this.opts.lanPass ? { lanPass: this.opts.lanPass } : {}),
          }),
        );
        if (this.opts.localIps?.length || this.opts.publicIp) {
          ws.send(
            JSON.stringify({
              type: 'peer-info',
              localIps: this.opts.localIps ?? [],
              publicIp: this.opts.publicIp ?? null,
              label: this.opts.label ?? this.opts.role,
            }),
          );
        }
        clearTimeout(timer);
        resolve();
      };

      ws.onmessage = (ev) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const msg = parsed as SignalServerMessage | { type: 'error'; message: string };

        if (msg.type === 'error') {
          // 鉴权失败等致命错误：让所有正在等待的 promise 立即失败，
          // 否则调用方会一直等到超时，用户看到的是「卡在连接中」。
          this.fatal = new SignalError(msg.message);
          for (const listener of [...this.listeners]) listener(null);
          this.listeners.clear();
          return;
        }

        this.emit(msg);
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new SignalError('信令连接失败'));
      };

      ws.onclose = () => {
        this.closed = true;
      };
    });
  }

  private emit(msg: SignalServerMessage) {
    // 广播给所有等待者：answer 与 candidate 可能同时在等，只喂第一个会饿死另一个。
    // 谁真正认领（返回 true）由 predicate 决定。
    let consumed = false;
    for (const listener of [...this.listeners]) {
      if (listener(msg)) consumed = true;
    }
    if (consumed) return;

    // 没人认领就入队，留给后续的等待者（例如消息比 waitFor 先到）。
    // 上限兜底：异常情况下不让队列无限增长。
    this.queue.push(msg);
    if (this.queue.length > 200) this.queue.splice(0, this.queue.length - 200);
  }

  /** 等一条满足条件的消息；超时或信令报错则 reject */
  waitFor<T extends SignalServerMessage>(
    predicate: (msg: SignalServerMessage) => msg is T,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.fatal) return Promise.reject(this.fatal);

    // 队列里已经到过的直接取走
    const hit = this.queue.findIndex((m) => predicate(m));
    if (hit >= 0) {
      const [msg] = this.queue.splice(hit, 1);
      return Promise.resolve(msg as T);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new SignalError('等待对端响应超时'));
      }, timeoutMs);

      const listener: Listener = (msg) => {
        if (this.fatal || msg === null) {
          clearTimeout(timer);
          this.listeners.delete(listener);
          reject(this.fatal ?? new SignalError('信令连接已失效'));
          return true;
        }
        if (!predicate(msg)) return false;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(msg);
        return true;
      };

      this.listeners.add(listener);
    });
  }

  waitForSignal(kind: SignalPayload['kind'], timeoutMs = 30_000): Promise<SignalPayload> {
    return this.waitFor(
      (m): m is Extract<SignalServerMessage, { type: 'signal' }> =>
        m.type === 'signal' && m.payload.kind === kind,
      timeoutMs,
    ).then((m) => m.payload);
  }

  waitForPeerJoined(timeoutMs = 120_000): Promise<void> {
    return this.waitFor(
      (m): m is Extract<SignalServerMessage, { type: 'peer-joined' }> => m.type === 'peer-joined',
      timeoutMs,
    ).then(() => undefined);
  }

  sendSignal(payload: SignalPayload) {
    this.ws?.send(JSON.stringify({ type: 'signal', payload }));
  }

  sendPeerInfo(localIps: string[], publicIp: string | null, label: string) {
    this.ws?.send(JSON.stringify({ type: 'peer-info', localIps, publicIp, label }));
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.listeners.clear();
  }

  get isClosed() {
    return this.closed;
  }
}

/** 候选可能先于 remoteDescription 到达，失败可安全忽略 */
export function applyRemoteCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit) {
  void pc.addIceCandidate(candidate).catch(() => undefined);
}
