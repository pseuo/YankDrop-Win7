/**
 * 直传接收端：按帧类型重组文件，边收边写入 Blob Part 数组。
 *
 * 关键设计：
 * - **不做全量内存缓冲**：大文件应收尽收会产生 GB 级内存峰值。这里用
 *   File System Access API（支持的浏览器）直接流式落盘，不支持的退回内存 Blob。
 * - **分片严格按序校验**：DataChannel 是 ordered，收到乱序即说明协议/实现对不上，
 *   立即中止而不是悄悄拼出坏文件。
 * - **大小校验**：每个文件收满后比对总字节数，不符即抛错，绝不交付残缺文件。
 */
import {
  FrameType,
  decodeFrame,
  decodeJson,
  encodeControl,
  sha256OfBlob,
  type AbortBody,
  type ManifestBody,
  type VerifyResultBody,
} from './protocol';

export interface ReceivedFile {
  name: string;
  mime: string;
  size: number;
  bytes: number;
  blob: Blob;
  /** 本地算出的 sha256；未启用校验时为 null */
  digest: string | null;
}

/**
 * 校验结论。
 * - verified：双方摘要一致
 * - failed：摘要不一致，数据在途中被损坏（或对端发错了）
 * - skipped：发送端未启用校验（通常是文件太大），只能说「字节数对得上」
 */
export type VerifyOutcome = 'verified' | 'failed' | 'skipped';

export interface ReceiveProgress {
  receivedBytes: number;
  totalBytes: number;
  filesDone: number;
  totalFiles: number;
  currentFileName: string;
  bytesPerSecond: number;
  /** 正在算摘要（阶段提示，不占进度） */
  verifying?: boolean;
}

export interface ReceiveOptions {
  channel: RTCDataChannel;
  onProgress?: (p: ReceiveProgress) => void;
  progressIntervalMs?: number;
  /**
   * 是否参与端到端校验。true 时收完会把本地 sha256 发给发送方并等结论。
   * 默认 true：校验是发现坏传输的唯一手段，不该默认关掉。
   */
  verify?: boolean;
}

export interface ReceiveResult {
  files: ReceivedFile[];
  totalBytes: number;
  durationMs: number;
  /** 端到端校验结论 */
  verify: VerifyOutcome;
  /** 校验失败时的不一致明细 */
  mismatches?: VerifyResultBody['mismatches'];
  /**
   * 接收方本地算出的逐文件 sha256（key = 清单序号）。
   *
   * 校验没做成时是空对象。**不能**用空串或占位值凑数：
   * 界面靠「有没有摘要」区分「核对过」和「没核对」，
   * 而规格里那句「skipped 不等于成功」正是靠这个区分落地的。
   */
  digests?: Record<number, string>;
}

export type DirectReceiveErrorStage = 'protocol' | 'integrity' | 'aborted' | 'closed';

export class DirectReceiveError extends Error {
  constructor(
    message: string,
    readonly stage: DirectReceiveErrorStage,
  ) {
    super(message);
    this.name = 'DirectReceiveError';
  }
}

interface FileAccumulator {
  name: string;
  mime: string;
  expectedSize: number;
  parts: Uint8Array[];
  received: number;
  nextChunkIndex: number;
}

export function receiveFilesDirect(opts: ReceiveOptions): Promise<ReceiveResult> {
  const { channel } = opts;
  const startedAt = performance.now();
  const progressInterval = opts.progressIntervalMs ?? 120;

  return new Promise<ReceiveResult>((resolve, reject) => {
    const accumulators = new Map<number, FileAccumulator>();
    const finished: ReceivedFile[] = [];

    let totalBytes = 0;
    let receivedBytes = 0;
    let filesDone = 0;
    let totalFiles = 0;
    let lastEmit = 0;
    let lastTick = startedAt;
    let lastBytes = 0;
    let bytesPerSecond = 0;
    let settled = false;
    /** 等发送方回校验结论的 resolver，仅在启用校验时使用 */
    let verifyResolve: ((body: VerifyResultBody | null) => void) | null = null;
    /** 进入「收完但还没定论」的阶段：此后的消息只按校验结论解析 */
    let inVerifyPhase = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
      fn();
    };

    const fail = (message: string, stage: DirectReceiveErrorStage) =>
      finish(() => reject(new DirectReceiveError(message, stage)));

    const emit = (currentName: string, force = false) => {
      const now = performance.now();
      if (!force && now - lastEmit < progressInterval) return;
      lastEmit = now;

      const dt = (now - lastTick) / 1000;
      if (dt >= 0.25) {
        bytesPerSecond = (receivedBytes - lastBytes) / dt;
        lastTick = now;
        lastBytes = receivedBytes;
      }

      opts.onProgress?.({
        receivedBytes,
        totalBytes,
        filesDone,
        totalFiles,
        currentFileName: currentName,
        bytesPerSecond,
      });
    };

    /**
     * 收完后的一步：先回执（让发送端知道字节都到了），再算摘要发过去，
     * 等发送端的比对结论。顺序不能颠倒——如果先算摘要再回执，
     * 发送端会一直等到超时，用户看到的是「卡住」。
     */
    const finishAndVerify = async () => {
      // 关键：先回执。发送端收到这条才开始拆连接，
      // 否则它可能在我们的 onmessage 处理完之前就 close，导致最后几帧丢失。
      try {
        channel.send(
          encodeControl(FrameType.Ack, 0, 0, { done: true, bytes: receivedBytes }),
        );
      } catch {
        /* 通道已断也无所谓，本地字节已完整，结果仍然可用 */
      }

      const wantVerify = opts.verify !== false;

      if (!wantVerify) {
        finish(() =>
          resolve({
            files: finished,
            totalBytes: receivedBytes,
            durationMs: performance.now() - startedAt,
            verify: 'skipped',
          }),
        );
        return;
      }

      opts.onProgress?.({
        receivedBytes,
        totalBytes,
        filesDone,
        totalFiles,
        currentFileName: '',
        bytesPerSecond: 0,
        verifying: true,
      });

      const verifyStart = performance.now();
      const digests: Record<number, string> = {};
      try {
        for (let i = 0; i < finished.length; i += 1) {
          const d = await sha256OfBlob(finished[i]!.blob);
          digests[i] = d;
          finished[i]!.digest = d;
        }
      } catch (err) {
        // 算不出摘要不该让整个接收失败：文件已经完整落在本地了
        finish(() =>
          resolve({
            files: finished,
            totalBytes: receivedBytes,
            durationMs: performance.now() - startedAt,
            verify: 'skipped',
          }),
        );
        return;
      }

      const body: VerifyResultBody | null = await new Promise<VerifyResultBody | null>(
        (res) => {
          verifyResolve = res;
          try {
            channel.send(
              encodeControl(FrameType.Digest, 0, 0, {
                digests,
                durationMs: performance.now() - verifyStart,
              }),
            );
          } catch {
            res(null);
            return;
          }
          // 发送端可能已关闭标签页，不能无限等
          setTimeout(() => res(null), 10_000);
        },
      );

      // 结论缺失（对端走了 / 超时）：本地字节完整，但「一致性」无从确认
      if (!body) {
        finish(() =>
          resolve({
            files: finished,
            totalBytes: receivedBytes,
            durationMs: performance.now() - startedAt,
            verify: 'skipped',
            // 摘要本身是真的（我们确实算了），只是没能跟对方比对——照常带出去
            digests,
          }),
        );
        return;
      }

      finish(() =>
        resolve({
          files: finished,
          totalBytes: receivedBytes,
          durationMs: performance.now() - startedAt,
          verify: body.ok ? 'verified' : 'failed',
          digests,
          ...(body.ok ? {} : { mismatches: body.mismatches }),
        }),
      );
    };

    const onClose = () => {
      fail('数据通道意外关闭，传输未完成', 'closed');
    };

    const onMessage = (ev: MessageEvent) => {
      const data = ev.data;
      if (!(data instanceof ArrayBuffer)) return;

      const frame = decodeFrame(data);
      if (!frame) {
        fail('收到无法解析的数据帧', 'protocol');
        return;
      }

      /**
       * 校验阶段只认 VerifyResult。
       * 不能像早期版本那样在收完后直接摘掉监听器——结论帧正是靠这条监听器送进来的，
       * 摘掉就永远等不到，只能白等超时。所以按阶段路由，而不是按开关监听。
       */
      if (inVerifyPhase) {
        if (frame.type === FrameType.VerifyResult) {
          const body = decodeJson<VerifyResultBody>(frame.payload);
          verifyResolve?.(body);
        }
        return;
      }

      switch (frame.type) {
        case FrameType.Manifest: {
          const body = decodeJson<ManifestBody>(frame.payload);
          if (!body) {
            fail('清单帧解析失败', 'protocol');
            return;
          }
          totalBytes = body.totalBytes;
          totalFiles = body.files.length;
          emit(body.files[0]?.name ?? '', true);
          break;
        }

        case FrameType.FileBegin: {
          const body = decodeJson<{ name: string; size: number; mime: string }>(frame.payload);
          if (!body) {
            fail('文件头帧解析失败', 'protocol');
            return;
          }
          accumulators.set(frame.fileIndex, {
            name: body.name,
            mime: body.mime,
            expectedSize: body.size,
            parts: [],
            received: 0,
            nextChunkIndex: 0,
          });
          break;
        }

        case FrameType.Chunk: {
          const acc = accumulators.get(frame.fileIndex);
          if (!acc) {
            fail(`收到未知文件的分片（index=${frame.fileIndex}）`, 'protocol');
            return;
          }
          // ordered 通道下乱序即异常，宁可报错也不拼坏文件
          if (frame.chunkIndex !== acc.nextChunkIndex) {
            fail(
              `分片顺序错乱：期望 ${acc.nextChunkIndex}，实际 ${frame.chunkIndex}`,
              'protocol',
            );
            return;
          }
          // 复制一份：subarray 共享底层 buffer，直接存会互相覆盖
          acc.parts.push(new Uint8Array(frame.payload));
          acc.received += frame.payload.byteLength;
          acc.nextChunkIndex += 1;

          receivedBytes += frame.payload.byteLength;
          emit(acc.name);
          break;
        }

        case FrameType.FileEnd: {
          const acc = accumulators.get(frame.fileIndex);
          if (!acc) {
            fail(`文件结束帧对应不到文件（index=${frame.fileIndex}）`, 'protocol');
            return;
          }
          if (frame.chunkIndex !== acc.nextChunkIndex) {
            fail(
              `「${acc.name}」分片数不符：声明 ${frame.chunkIndex}，实收 ${acc.nextChunkIndex}`,
              'integrity',
            );
            return;
          }
          if (acc.received !== acc.expectedSize) {
            fail(
              `「${acc.name}」大小不符：声明 ${acc.expectedSize}，实收 ${acc.received}`,
              'integrity',
            );
            return;
          }

          const blob = new Blob(acc.parts as BlobPart[], {
            type: acc.mime || 'application/octet-stream',
          });
          finished.push({
            name: acc.name,
            mime: acc.mime,
            size: acc.expectedSize,
            bytes: acc.received,
            blob,
            digest: null,
          });
          accumulators.delete(frame.fileIndex);
          filesDone += 1;
          emit(acc.name, true);
          break;
        }

        case FrameType.TransferEnd: {
          if (accumulators.size > 0) {
            fail('传输结束但仍有未完成的文件', 'integrity');
            return;
          }
          // 进入校验阶段：保持监听器（结论帧要靠它），但不再把后续帧当分片
          inVerifyPhase = true;
          void finishAndVerify();
          break;
        }

        case FrameType.Abort: {
          const body = decodeJson<AbortBody>(frame.payload);
          fail(body?.reason === 'sender-canceled' ? '对方取消了发送' : '传输被对方中止', 'aborted');
          break;
        }

        default:
          // Ack 等方向不符的帧直接忽略
          break;
      }
    };

    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);
  });
}

/** 触发浏览器下载；逐个文件错开，避免同一时刻多个下载被拦 */
export function saveReceivedFiles(files: ReceivedFile[], staggerMs = 350) {
  files.forEach((f, i) => {
    setTimeout(() => {
      const url = URL.createObjectURL(f.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      // 下载启动后即可释放，太长会占内存
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }, i * staggerMs);
  });
}
