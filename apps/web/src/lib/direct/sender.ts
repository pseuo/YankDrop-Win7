/**
 * 直传发送端：把 File 切成 64 KiB 分片，按背压节奏灌进 DataChannel。
 *
 * 关键设计：
 * - **不查 ACK 才发下一片**：那样吞吐会被 RTT 锁死。只用 bufferedAmount 限流水位，
 *   SCTP 自己保证有序可靠。ACK 只用来更新 UI 进度。
 * - **发完立刻算 hash 交给上层**：接收方拿到 TransferEnd 后校验，失败可要求重传整单。
 * - **可取消**：AbortSignal 一拉，循环立即退出并发出 Abort 帧。
 */
import {
  CHUNK_SIZE,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  FrameType,
  decodeFrame,
  decodeJson,
  encodeControl,
  encodeFrame,
  sha256OfBlob,
  type DigestBody,
  type ManifestBody,
  type VerifyResultBody,
} from './protocol';
import { waitForDrain } from './peer';

export interface SendProgress {
  /** 已确认发出的字节数（按「写进通道」计，不是对端已收） */
  sentBytes: number;
  totalBytes: number;
  filesDone: number;
  totalFiles: number;
  /** 当前文件进度 0-1 */
  fileProgress: number;
  currentFileName: string;
  bytesPerSecond: number;
  /** 正在等对端算摘要 / 自己比对（不是传输阶段） */
  verifying?: boolean;
}

export interface SendOptions {
  channel: RTCDataChannel;
  files: File[];
  signal?: AbortSignal;
  onProgress?: (p: SendProgress) => void;
  /** 进度节流，默认 120ms，避免 UI 每帧重渲染 */
  progressIntervalMs?: number;
  /**
   * 是否做端到端 sha256 校验。默认 true。
   * 关掉它只是省掉算摘要的时间，但用户就失去了「内容确实一致」的保证。
   */
  verify?: boolean;
}

export interface SendResult {
  totalBytes: number;
  fileCount: number;
  durationMs: number;
  /** 端到端校验结论 */
  verify: 'verified' | 'failed' | 'skipped';
  /** 校验失败时的不一致明细 */
  mismatches?: VerifyResultBody['mismatches'];
  /**
   * 发送方本地算出的逐文件 sha256（key = 清单序号）。
   *
   * 对外暴露它是为了 A4：让用户看得见「可核验」。之前这些摘要算完就丢了，
   * 只有结论能传出去，于是「内容一致」永远只是一句系统内部的自述。
   * 校验没做成时是空对象——**不能**填假值，那会让界面把「没做」显示成「做了」。
   */
  digests?: Record<number, string>;
}

export class DirectSendError extends Error {
  constructor(
    message: string,
    readonly stage: 'manifest' | 'chunk' | 'finish' | 'aborted',
  ) {
    super(message);
    this.name = 'DirectSendError';
  }
}

function assertOpen(channel: RTCDataChannel) {
  if (channel.readyState !== 'open') {
    throw new DirectSendError(`数据通道状态异常：${channel.readyState}`, 'chunk');
  }
}

/**
 * 回执与摘要的接收器。
 *
 * **必须在发出 TransferEnd 之前就挂上监听器**。
 * DataChannel 的 message 事件一旦没有监听器就是**丢弃**，不会排队重放：
 * 接收方收到 TransferEnd 会立刻回 Ack，如果发送端此时正忙着算自己的 sha256
 * 而还没挂监听，这个 Ack 就永远丢了，只能干等到超时。
 * （这个竞态在真实浏览器 E2E 里确实复现过：小文件校验时间短，非确定性丢失。）
 *
 * 所以这里拆成两步：
 *   const waiter = createAckWaiter(...)   // 立刻挂监听，开始缓冲
 *   ...发 TransferEnd...
 *   await waiter.result                   // 才去等结论
 */
function createAckWaiter(
  channel: RTCDataChannel,
  opts: { signal?: AbortSignal; wantDigest: boolean; timeoutMs?: number },
) {
  let gotAck = false;
  /** 摘要可能在 result 被 await 之前就到了，先存起来 */
  let bufferedDigest: DigestBody | null = null;
  let settle: (v: DigestBody | null) => void = () => {};
  let failWith: (e: Error) => void = () => {};
  let settled = false;

  const result = new Promise<DigestBody | null>((resolve, reject) => {
    settle = (v) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(v);
    };
    failWith = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    };

    const cleanup = () => {
      clearTimeout(ackTimer);
      clearTimeout(digestTimer);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    /**
     * 总超时：从挂上监听开始算，覆盖「接收方根本没收到 TransferEnd」的情况。
     * 收到 Ack 后重新计时为较短的摘要宽限（对端算完就会发，几秒内必到）。
     */
    let ackTimer: NodeJS.Timeout | undefined = setTimeout(() => {
      failWith(new DirectSendError('等待对端确认超时', 'finish'));
    }, opts.timeoutMs ?? 30_000);

    let digestTimer: NodeJS.Timeout | undefined;

    const onMessage = (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const frame = decodeFrame(ev.data);
      if (!frame) return;

      if (frame.type === FrameType.Abort) {
        const body = decodeJson<{ reason?: string }>(frame.payload);
        failWith(new DirectSendError(body?.reason ?? '对端中止了接收', 'aborted'));
        return;
      }

      if (frame.type === FrameType.Ack && !gotAck) {
        gotAck = true;
        if (!opts.wantDigest) {
          settle(null);
          return;
        }
        clearTimeout(ackTimer);
        // 继续等摘要，换成较短的宽限
        digestTimer = setTimeout(() => settle(null), 30_000);
        return;
      }

      if (frame.type === FrameType.Digest) {
        if (!gotAck) return;
        const body = decodeJson<DigestBody>(frame.payload);
        bufferedDigest = body;
        settle(body);
      }
    };

    const onClose = () => {
      // 已经收到 Ack 但没等到摘要：字节是齐的，只是校验没做成
      if (gotAck) settle(bufferedDigest);
      else failWith(new DirectSendError('数据通道在确认前关闭', 'finish'));
    };
    const onAbort = () => {
      failWith(new DirectSendError('发送已取消', 'aborted'));
    };

    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);
    opts.signal?.addEventListener('abort', onAbort);
  });

  /**
   * 立刻挂一个空 catch，保住这个 promise 的「已处理」状态。
   *
   * 调用方拿到 waiter 之后还要**先算自己的 sha256**（见 sendFilesDirect 的 ④），
   * 那一步可能耗时几秒。在这段空档里对端可能已经断开，于是 `failWith`
   * 会 reject 这个 promise——而那时调用方还没 await 它。
   *
   * 在浏览器里这只会打一条 console 警告；在 Node（我们的回归测试就运行在 Node）
   * 里它是 unhandled rejection，**直接终止进程**，断言永远跑不到。
   * 更实际的影响是：这条错误信息会被吞掉，用户只看到「传完了」但实际上失败了。
   *
   * 加一个空 catch 不改变任何语义——调用方仍然 await 原 promise 取错误。
   */
  result.catch(() => undefined);

  return { result };
}

export async function sendFilesDirect(opts: SendOptions): Promise<SendResult> {
  const { channel, files, signal } = opts;
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const startedAt = performance.now();

  let sentBytes = 0;
  let filesDone = 0;
  let lastTick = startedAt;
  let lastBytes = 0;
  let bytesPerSecond = 0;
  const progressInterval = opts.progressIntervalMs ?? 120;
  let lastEmit = 0;

  const emit = (fileName: string, fileProgress: number, force = false) => {
    const now = performance.now();
    if (!force && now - lastEmit < progressInterval) return;
    lastEmit = now;

    const dt = (now - lastTick) / 1000;
    if (dt >= 0.25) {
      bytesPerSecond = (sentBytes - lastBytes) / dt;
      lastTick = now;
      lastBytes = sentBytes;
    }

    opts.onProgress?.({
      sentBytes,
      totalBytes,
      filesDone,
      totalFiles: files.length,
      fileProgress,
      currentFileName: fileName,
      bytesPerSecond,
    });
  };

  const throwIfAborted = () => {
    if (signal?.aborted) {
      try {
        channel.send(encodeControl(FrameType.Abort, 0, 0, { reason: 'sender-canceled' }));
      } catch {
        /* 通道可能已断，忽略 */
      }
      throw new DirectSendError('发送已取消', 'aborted');
    }
  };

  try {
    assertOpen(channel);

    // ① 清单帧：接收方据此提前知道要收几个文件、多大
    const manifest: ManifestBody = {
      files: files.map((f) => ({
        name: f.name,
        size: f.size,
        mime: f.type || 'application/octet-stream',
      })),
      totalBytes,
    };
    channel.send(encodeControl(FrameType.Manifest, 0, 0, manifest));
    emit(files[0]?.name ?? '', 0, true);

    // ② 逐文件、逐片
    for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
      throwIfAborted();
      const file = files[fileIndex]!;

      channel.send(
        encodeControl(FrameType.FileBegin, fileIndex, 0, {
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
        }),
      );

      let offset = 0;
      let chunkIndex = 0;

      while (offset < file.size) {
        // 水位过高就等，避免把浏览器内存打爆
        if (channel.bufferedAmount > HIGH_WATER_MARK) {
          await waitForDrain(channel, LOW_WATER_MARK, signal);
        }
        throwIfAborted();
        assertOpen(channel);

        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const slice = file.slice(offset, end);
        const buf = await slice.arrayBuffer();

        channel.send(
          encodeFrame({
            type: FrameType.Chunk,
            fileIndex,
            chunkIndex,
            payload: new Uint8Array(buf),
          }),
        );

        const size = end - offset;
        offset = end;
        chunkIndex += 1;
        sentBytes += size;

        emit(file.name, file.size > 0 ? offset / file.size : 1);
      }

      // chunkIndex 此时等于该文件的分片总数，接收方据此校验是否有缺片
      channel.send(encodeControl(FrameType.FileEnd, fileIndex, chunkIndex, { name: file.name }));
      filesDone += 1;
      emit(file.name, 1, true);
    }

    const wantVerify = opts.verify !== false;

    /**
     * 先把回执监听器挂上，再发 TransferEnd。
     * 顺序反过来的话，接收方的 Ack 可能在发送端算摘要期间到达并被丢弃
     * （没有监听器的 message 事件不会排队），结果只能干等超时。
     */
    const waiter = createAckWaiter(channel, { signal, wantDigest: wantVerify });

    // ③ 整单结束
    channel.send(encodeControl(FrameType.TransferEnd, 0, 0, { totalBytes }));
    emit('', 1, true);

    /**
     * ④ 算自己的摘要。这一步放在发完之后：传输期间 CPU 要留给分片与编码，
     * 提前算会和发送抢资源，反而拖慢整体。
     */
    let localDigests: Record<number, string> = {};
    if (wantVerify) {
      opts.onProgress?.({
        sentBytes,
        totalBytes,
        filesDone,
        totalFiles: files.length,
        fileProgress: 1,
        currentFileName: '',
        bytesPerSecond: 0,
        verifying: true,
      });
      try {
        for (let i = 0; i < files.length; i += 1) {
          localDigests[i] = await sha256OfBlob(files[i]!);
        }
      } catch {
        // 算不出摘要不算失败：字节已经发出去了，只是校验这一步做不成
        localDigests = {};
      }
    }

    // ⑤ 等对端回执 + 摘要，再收工
    const theirDigest = await waiter.result;

    /* ⑥ 比对并回结论 */
    let verifyOutcome: SendResult['verify'] = 'skipped';
    let mismatches: VerifyResultBody['mismatches'] | undefined;

    const haveBothSides =
      wantVerify && theirDigest !== null && Object.keys(localDigests).length > 0;

    if (haveBothSides && theirDigest) {
      const found: VerifyResultBody['mismatches'] = [];
      for (let i = 0; i < files.length; i += 1) {
        const mine = localDigests[i];
        const theirs = theirDigest.digests[i];
        // 双方都必须给出摘要才算比过；缺一个就说明这次校验没做成
        if (!mine || !theirs) continue;
        if (mine !== theirs) {
          found.push({
            index: i,
            name: files[i]!.name,
            senderDigest: mine,
            receiverDigest: theirs,
          });
        }
      }
      mismatches = found;
      verifyOutcome = found.length === 0 ? 'verified' : 'failed';

      // 结论回给接收方，让它也能如实告诉用户
      try {
        channel.send(
          encodeControl(FrameType.VerifyResult, 0, 0, {
            ok: found.length === 0,
            mismatches: found,
          } satisfies VerifyResultBody),
        );
      } catch {
        /* 通道已断：发送端自己知道结论就够了 */
      }
    }

    return {
      totalBytes,
      fileCount: files.length,
      durationMs: performance.now() - startedAt,
      verify: verifyOutcome,
      ...(mismatches ? { mismatches } : {}),
      // A4：把本地摘要带回去，让上层能落库并在记录页展示
      ...(Object.keys(localDigests).length > 0 ? { digests: localDigests } : {}),
    };
  } catch (err) {
    if (err instanceof DirectSendError) throw err;
    throw new DirectSendError(
      err instanceof Error ? err.message : String(err),
      signal?.aborted ? 'aborted' : 'chunk',
    );
  }
}
