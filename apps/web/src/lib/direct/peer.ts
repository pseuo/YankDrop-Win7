/**
 * PeerConnection 生命周期封装：只处理「怎么连上」，不关心「传什么」。
 * 主叫方（发送方）主动建通道，被叫方（接收方）等 ondatachannel。
 */
import { applyRemoteCandidate, type SignalClient, type SignalPayload } from './signal-client';

export interface PeerOptions {
  iceServers: RTCIceServer[];
  onStateChange?: (state: RTCPeerConnectionState) => void;
}

export function createPeerConnection(opts: PeerOptions): RTCPeerConnection {
  const pc = new RTCPeerConnection({
    iceServers: opts.iceServers,
    // 局域网优先：允许 P2P，不打洞成功才降级
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
  });

  if (opts.onStateChange) {
    pc.onconnectionstatechange = () => opts.onStateChange?.(pc.connectionState);
  }

  return pc;
}

/** 等到 ICE 收集完成（或超时），让 offer/answer 带上全部候选，省掉 trickle */
export function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();

  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/**
 * 我们采用「完整 ICE 收集后再交换 SDP」而不是 trickle：
 * 候选都在 SDP 里，少一轮来回，也不必为乱序候选做缓冲。
 * 但仍留一个兜底接收器，兼容对端万一发来独立候选。
 */
function pumpCandidates(signal: SignalClient, pc: RTCPeerConnection) {
  void (async () => {
    for (;;) {
      try {
        const payload = await signal.waitForSignal('candidate', 20_000);
        if (payload.kind === 'candidate') applyRemoteCandidate(pc, payload.candidate);
      } catch {
        return;
      }
    }
  })();
}

export interface Negotiated {
  channel: RTCDataChannel;
  pc: RTCPeerConnection;
}

/** 发送方：建通道 → createOffer → 发 offer → 等 answer */
export async function connectAsSender(
  signal: SignalClient,
  pc: RTCPeerConnection,
  label = 'yankdrop',
): Promise<Negotiated> {
  const channel = pc.createDataChannel(label, { ordered: true });
  channel.binaryType = 'arraybuffer';

  // 先挂上候选接收器（不 await：它是个循环，等到超时才结束）
  pumpCandidates(signal, pc);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);
  signal.sendSignal({ kind: 'offer', sdp: pc.localDescription?.sdp ?? '' });

  const answer = await signal.waitForSignal('answer');
  if (answer.kind !== 'answer') throw new Error('信令格式异常：期望 answer');
  await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });

  await waitForChannelOpen(channel);
  return { channel, pc };
}

/** 接收方：等 offer → createAnswer → 发 answer → 等 ondatachannel */
export async function connectAsReceiver(
  signal: SignalClient,
  pc: RTCPeerConnection,
  label = 'yankdrop',
): Promise<Negotiated> {
  pumpCandidates(signal, pc);

  const offer = await signal.waitForSignal('offer');
  if (offer.kind !== 'offer') throw new Error('信令格式异常：期望 offer');
  await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });

  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceGathering(pc);
  signal.sendSignal({ kind: 'answer', sdp: pc.localDescription?.sdp ?? '' });

  const channel = await waitForDataChannel(pc, label);
  return { channel, pc };
}

export function waitForDataChannel(pc: RTCPeerConnection, label: string, timeoutMs = 25_000): Promise<RTCDataChannel> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待数据通道超时')), timeoutMs);

    pc.ondatachannel = (ev) => {
      // 只接受约定 label，避免被其他通道干扰
      if (ev.channel.label !== label) return;
      clearTimeout(timer);
      ev.channel.binaryType = 'arraybuffer';
      resolve(ev.channel);
    };
  });
}

export function waitForChannelOpen(channel: RTCDataChannel, timeoutMs = 25_000): Promise<void> {
  if (channel.readyState === 'open') return Promise.resolve();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('数据通道建立超时'));
    }, timeoutMs);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('数据通道在打开前被关闭'));
    };

    channel.addEventListener('open', onOpen);
    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onClose);
  });
}

/** 背压：等通道缓冲降到低水位再继续灌数据 */
export function waitForDrain(
  channel: RTCDataChannel,
  lowWaterMark: number,
  signal?: AbortSignal,
): Promise<void> {
  if (channel.bufferedAmount <= lowWaterMark) return Promise.resolve();

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消', 'AbortError'));
      return;
    }

    const cleanup = () => {
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('数据通道已关闭'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('已取消', 'AbortError'));
    };

    // 必须先设阈值再监听，否则可能永远等不到事件
    channel.bufferedAmountLowThreshold = lowWaterMark;
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort);
  });
}

export type { SignalPayload };
