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
  RESUME_WAIT_MS,
  decodeFrame,
  decodeJson,
  encodeControl,
  encodeFrame,
  sha256OfBlob,
  type DigestBody,
  type ManifestBody,
  type ResumeStateBody,
  type VerifyResultBody,
} from './protocol';
import { waitForDrain } from './peer';

export interface SendProgress {
  /** 已发出的字节数（按「写进通道」计，不是对端已收） */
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
  /**
   * 其中有多少字节属于「对端已经有了、本轮没重传」的文件。
   *
   * 这部分**计入了 sentBytes**：进度条要能走到 100%，否则一次成功的
   * 续传在界面上停在 50%，用户会以为没传完。单独拆出来是为了让界面
   * 能如实说「接着上次继续」，而不是假装全量重收了一遍。
   */
  resumedBytes?: number;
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
  /**
   * 等对端回「我已有哪些文件」的最长时间（毫秒）。
   *
   * 这是**向下兼容的成本**：老版本接收方永远不回这一帧，发送方只能等到
   * 超时后按「对方什么都没有」处理。默认 1.2 秒（见 RESUME_WAIT_MS），
   * 局域网内一个来回是毫秒级，够用；再长就变成每次传输都白等。
   */
  resumeWaitMs?: number;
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
  /**
   * 本轮跳过了哪些文件（对端已经完整收到、不用重传）。
   * 空数组 = 这次是全量传的。
   */
  resumedFiles?: number[];
  /** 跳过的文件的总字节数 */
  resumedBytes?: number;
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

/**
 * 续传协商的等待器：等对端回答「你手上已经有哪些文件了」。
 *
 * **必须在发清单之前把监听挂上**——和下面 Ack 的竞态是同一个坑：
 * DataChannel 的 message 事件一旦没有监听器就是**丢弃**，不会排队重放。
 * 对端的 ResumeState 紧跟在清单之后到达，晚挂一步就永远收不到，
 * 只能白等到超时（表现为「这次没能续传」，功能静默失效）。
 *
 * 超时按「对端什么都没有」处理（全量重传），这是与老版本对端的兼容路径：
 * 老版本接收方不认识续传，永远不会回这一帧。
 */
function createResumeWaiter(
  channel: RTCDataChannel,
  opts: { signal?: AbortSignal; timeoutMs: number },
) {
  let settle: (v: ResumeStateBody | null) => void = () => {};
  let failWith: (e: Error) => void = () => {};
  let settled = false;

  const result = new Promise<ResumeStateBody | null>((resolve, reject) => {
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
      clearTimeout(timer);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => settle(null), opts.timeoutMs);

    const onMessage = (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const frame = decodeFrame(ev.data);
      if (!frame) return;

      if (frame.type === FrameType.ResumeState) {
        settle(decodeJson<ResumeStateBody>(frame.payload));
        return;
      }
      if (frame.type === FrameType.Abort) {
        const body = decodeJson<{ reason?: string }>(frame.payload);
        failWith(new DirectSendError(body?.reason ?? '对端中止了接收', 'aborted'));
      }
    };

    // 通道断了：按「没有续传状态」往下走，后面的发送会自己报「通道状态异常」
    const onClose = () => settle(null);
    const onAbort = () => failWith(new DirectSendError('发送已取消', 'aborted'));

    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);
    opts.signal?.addEventListener('abort', onAbort);
  });

  // 同 createAckWaiter：先挂空 catch，免得调用方还没 await 就被 reject 掉整个进程
  result.catch(() => undefined);

  return { result };
}

/** 续传协商的结果 */
interface ResumePlan {
  /** 可以跳过不传的文件序号 */
  skip: Set<number>;
  /** 跳过的文件的**本地**摘要（末尾校验直接复用，不用再算一遍） */
  digests: Record<number, string>;
  /** 没续上的原因（排查用；对用户不可见） */
  reason: string;
}

/**
 * 拿对端的 ResumeState 与自己的清单逐条核对，决定哪些文件可以跳过。
 *
 * ## 铁律：宁可多传，绝不跳过一个对不上的文件
 *
 * 对端说「我已经有 0 号文件」，这句话的可信度完全依赖我们的核对：
 * - 序号越界 / 重复 → 协议错乱，整单退回全量重传；
 * - 大小或名字与清单不符 → **对端那份不是这个文件**，跳过就是交付错内容，
 *   整单退回全量重传；
 * - 摘要对不上 → 对端那份内容不同，**只重传这一个文件**（其余文件仍然可信）。
 *
 * 最后一条为什么可以只重传一个：摘要是**逐文件**的证据，它只否定它自己
 * 那个文件，不牵连别人。而序号/大小这类结构性问题说明双方对「这是哪一单」
 * 的理解已经错位了，这时任何一条记录都不可信，只能整单重来。
 */
async function planResume(opts: {
  files: File[];
  state: ResumeStateBody | null;
  verify: boolean;
  onDigest?: (fileName: string) => void;
}): Promise<ResumePlan> {
  const none = (reason: string): ResumePlan => ({
    skip: new Set<number>(),
    digests: {},
    reason,
  });

  const state = opts.state;
  if (!state) return none('对端没有回续传状态');
  if (!Array.isArray(state.completed)) return none('续传状态格式异常');
  if (state.completed.length > opts.files.length) {
    return none('对端报告的文件数超过清单');
  }

  const skip = new Set<number>();
  const digests: Record<number, string> = {};
  const seen = new Set<number>();

  for (const item of state.completed) {
    const index = item?.index;
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= opts.files.length
    ) {
      return none('对端报告的文件序号越界');
    }
    if (seen.has(index)) return none('对端报告里有重复的文件序号');
    seen.add(index);

    const file = opts.files[index]!;
    if (item.size !== file.size) return none('对端报告的文件大小与清单不符');
    if (item.name !== file.name) return none('对端报告的文件名与清单不符');

    if (opts.verify) {
      /**
       * 校验开着时，光靠「大小和名字一样」不足以跳过：
       * 同名同大小但内容不同的文件会被当成「已收」，交付出去就是错的。
       *
       * 对端没给摘要 → 不敢跳（宁可多传一次）。
       * 对端给了摘要 → 本地算一遍对比：
       *   - 一致 → 确认是同一份内容，可以放心跳过；
       *   - 不一致 → 只重传这一个文件。
       *
       * 本地算摘要的成本（读一遍文件）远低于重传（走一遍网络），
       * 而它换来的是「跳过的一定是对的」。
       */
      if (!item.digest) continue;
      let mine = digests[index];
      if (!mine) {
        opts.onDigest?.(file.name);
        mine = await sha256OfBlob(file);
        digests[index] = mine;
      }
      if (mine !== item.digest) continue;
    }

    skip.add(index);
  }

  return {
    skip,
    digests,
    reason: skip.size > 0 ? `跳过 ${skip.size} 个已收文件` : '对端没有已收文件',
  };
}

export async function sendFilesDirect(opts: SendOptions): Promise<SendResult> {
  const { channel, files, signal } = opts;
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const startedAt = performance.now();

  let sentBytes = 0;
  let filesDone = 0;
  let resumedBytes = 0;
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
      resumedBytes,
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

    /**
     * ① 清单帧：接收方据此提前知道要收几个文件、多大。
     *
     * resumable 标记告诉接收方「本单支持续传」——老版本接收方解析 JSON 时
     * 会忽略这个未知字段，行为一点不变（照收全部），所以这里加字段是安全的。
     */
    const manifest: ManifestBody = {
      files: files.map((f) => ({
        name: f.name,
        size: f.size,
        mime: f.type || 'application/octet-stream',
      })),
      totalBytes,
      resumable: true,
    };

    /**
     * 续传监听器**先挂上**，再发清单。
     *
     * 顺序反了的话，对端回 ResumeState 时发送端还没人监听，
     * 这一帧会被 DataChannel 直接丢弃（不排队、不重放），
     * 续传就静默失效了——还查不出原因，因为传输本身是成功的。
     */
    const resumeWaiter = createResumeWaiter(channel, {
      signal,
      timeoutMs: opts.resumeWaitMs ?? RESUME_WAIT_MS,
    });

    channel.send(encodeControl(FrameType.Manifest, 0, 0, manifest));
    /**
     * 显式问一句「你手上有哪些文件了」。
     *
     * 清单里已经带 resumable 标记了，为什么还要多问一句：
     * 标记只说明「我支持续传」，问句才是「现在告诉我你有什么」——
     * 后者让接收方在**开始收之前**就能把状态说出来，
     * 而不是让发送方靠猜。
     */
    channel.send(encodeControl(FrameType.Resume, 0, 0, { fileCount: files.length }));
    emit(files[0]?.name ?? '', 0, true);

    /**
     * 等对端的答复。超时按「什么都没有」处理：全量重传，结果依然正确，
     * 只是没有续传收益（老版本对端就是这样）。
     */
    const resumeState = await resumeWaiter.result;

    const plan = await planResume({
      files,
      state: resumeState,
      verify: opts.verify !== false,
      onDigest: (name) => {
        opts.onProgress?.({
          sentBytes,
          totalBytes,
          filesDone,
          totalFiles: files.length,
          fileProgress: 0,
          currentFileName: name,
          bytesPerSecond: 0,
          verifying: true,
        });
      },
    });

    // ② 逐文件、逐片（已收完整的文件直接跳过）
    for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
      throwIfAborted();
      const file = files[fileIndex]!;

      /**
       * 对端已经完整收到的文件：不重传。
       *
       * 注意这里**不发 FileBegin/FileEnd**：接收方那边这份文件已经在了，
       * 重发一遍纯属浪费带宽（而省带宽正是续传存在的意义）。
       */
      if (plan.skip.has(fileIndex)) {
        resumedBytes += file.size;
        // 计入 sentBytes：进度条要能走到 100%，否则一次成功的续传停在半路
        sentBytes += file.size;
        filesDone += 1;
        emit(file.name, 1, true);
        continue;
      }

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
     *
     * **跳过的文件也要算**——这是续传最容易漏的一处：
     * 被跳过的文件没有字节流，但如果不给出它的摘要，
     * 末尾的逐文件比对就会因为「对端有摘要、我没有」而跳过这个文件，
     * 等于给续传开了一条绕过校验的暗道。
     * 好在协商阶段为了确认「对端那份确实是这份内容」已经算过一遍了，
     * 这里直接复用，不用重算。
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
          const cached = plan.digests[i];
          localDigests[i] = cached ?? (await sha256OfBlob(files[i]!));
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
      // 续传痕迹：本次跳过了哪些文件、折合多少字节
      ...(plan.skip.size > 0
        ? { resumedFiles: [...plan.skip].sort((a, b) => a - b), resumedBytes }
        : {}),
    };
  } catch (err) {
    if (err instanceof DirectSendError) throw err;
    throw new DirectSendError(
      err instanceof Error ? err.message : String(err),
      signal?.aborted ? 'aborted' : 'chunk',
    );
  }
}
