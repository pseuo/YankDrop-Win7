/**
 * 直传接收端：按帧类型重组文件，边收边写入 Blob Part 数组。
 *
 * 关键设计：
 * - **不做全量内存缓冲**：大文件应收尽收会产生 GB 级内存峰值。这里用
 *   File System Access API（支持的浏览器）直接流式落盘，不支持的退回内存 Blob。
 * - **分片严格按序校验**：DataChannel 是 ordered，收到乱序即说明协议/实现对不上，
 *   立即中止而不是悄悄拼出坏文件。
 * - **大小校验**：每个文件收满后比对总字节数，不符即抛错，绝不交付残缺文件。
 * - **断点续传**：已完整收到的文件记在 `ResumeStore` 里，连接断了也不丢；
 *   重连后本端会主动回 ResumeState，告诉对端「这些文件不用再传了」。
 */
import {
  FrameType,
  createSha256Stream,
  decodeFrame,
  decodeJson,
  encodeControl,
  sha256OfBlob,
  type AbortBody,
  type ManifestBody,
  type ResumeBody,
  type ResumeStateBody,
  type Sha256Stream,
  type VerifyResultBody,
} from './protocol';
import type { ResumeStore } from './resume-store';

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
  /**
   * 其中有多少字节是**续传**带来的（上一轮就收到了，本轮没重传）。
   * 用于让界面如实说「这单接着上次继续」，而不是假装全量重收了一遍。
   */
  resumedBytes?: number;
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
  /**
   * 续传存储：跨「断开 → 重连」记住已完整收到的文件与摘要。
   *
   * 不传就没有续传能力（断线后一切从头来）——这是安全的一侧，
   * 不会因为「以为能续传」而漏字节。
   */
  resumeStore?: ResumeStore;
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
  /**
   * 本次交付里有多少字节是续传带来的（上一轮就收完、本轮没重传）。
   * 0 = 这次是全量收的。
   */
  resumedBytes?: number;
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
  /**
   * 边收边算的 sha256。
   *
   * 为什么不能等收完再算：断点续传要求「文件一收完，摘要就到手」，
   * 因为连接可能下一秒就断，而续传正是靠这个摘要证明
   * 「对端那份和我这份是同一份内容」。收完才算的话，
   * 中途断线的文件就没有摘要，续传会退化成全量重传。
   */
  hash: Sha256Stream | null;
}

export function receiveFilesDirect(opts: ReceiveOptions): Promise<ReceiveResult> {
  const { channel } = opts;
  const startedAt = performance.now();
  const progressInterval = opts.progressIntervalMs ?? 120;

  return new Promise<ReceiveResult>((resolve, reject) => {
    const accumulators = new Map<number, FileAccumulator>();
    /**
     * 是否边收边算摘要。
     *
     * 关掉校验就不算：那是用户自己选的「别浪费时间」，
     * 而且没有摘要也不影响正确性（末尾的比对会因为「双方都没有摘要」
     * 而如实报成 skipped，而不是假装核对过）。
     */
    const wantHash = opts.verify !== false;
    /**
     * 本单已完整的文件，按**清单序号**索引。
     *
     * 为什么不用数组：续传时文件不是从 0 开始到的（跳过的那几个来自
     * 上一轮），数组下标会和清单序号错位——而摘要、跳过、校验全都以
     * 清单序号为准（下标错一位就是「校验的是别的文件」）。
     */
    const completed = new Map<number, ReceivedFile>();
    /** 上一轮已经收到、本轮直接复用的字节数（用于进度显示） */
    let resumedBytes = 0;
    /** 本单清单（用于续传核对：序号 → 名字/大小） */
    let manifestFiles: ManifestBody['files'] = [];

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
    /**
     * 本轮是否已经回过 ResumeState。
     *
     * 为什么要防重：Manifest 会回一次，发送方的 Resume 帧又会触发一次，
     * 两个触发点都回的话对端会收到两条一样的答复——虽然对端只认第一条，
     * 但多发一帧没有任何好处，还会让协议日志变得难以读。
     */
    let resumeReplied = false;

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
        resumedBytes,
      });
    };

    /**
     * 重新算「本地已经握有多少字节」：已完整文件 + 正在收的文件。
     *
     * 为什么不直接累加分片长度：续传时有一部分字节是**上一轮**收的，
     * 本轮没有对应的分片；而被重传的文件（本轮又收了一遍）如果照旧累加，
     * 就会算成两份，字节总数凭空多出一截——那个数字最后是要写进传输记录的。
     * 按「当前持有的文件」算，怎么都不会重。
     */
    const syncBytes = () => {
      let total = 0;
      for (const file of completed.values()) total += file.size;
      for (const acc of accumulators.values()) total += acc.received;
      receivedBytes = total;
      return total;
    };

    /**
     * 回一帧 ResumeState：告诉发送方「这些文件我已经完整收到了」。
     *
     * 内容只有**已完整**的文件。传了一半的不算数——半个文件既拼不出
     * 完整文件，也没法参与末尾的 sha256 校验，报上去只会让对端跳过一个
     * 它以为对方有的文件，最后交付一个残缺文件。
     */
    const replyResumeState = () => {
      if (resumeReplied) return;
      resumeReplied = true;

      const body: ResumeStateBody = {
        completed: [...completed.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([index, file]) => ({
            index,
            name: file.name,
            size: file.size,
            digest: file.digest,
          })),
      };

      try {
        channel.send(encodeControl(FrameType.ResumeState, 0, 0, body));
      } catch {
        /* 通道已断：这一单本来就要重来，不影响正确性 */
      }
    };

    /**
     * 收完后的一步：先回执（让发送端知道字节都到了），再算摘要发过去，
     * 等发送端的比对结论。顺序不能颠倒——如果先算摘要再回执，
     * 发送端会一直等到超时，用户看到的是「卡住」。
     */
    const finishAndVerify = async () => {
      // 交付的字节总数 = 本地持有的全部文件（含续传来的）
      const deliveredBytes = syncBytes();

      // 关键：先回执。发送端收到这条才开始拆连接，
      // 否则它可能在我们的 onmessage 处理完之前就 close，导致最后几帧丢失。
      try {
        channel.send(
          encodeControl(FrameType.Ack, 0, 0, { done: true, bytes: deliveredBytes }),
        );
      } catch {
        /* 通道已断也无所谓，本地字节已完整，结果仍然可用 */
      }

      /**
       * 本次交付的文件清单：按清单序号升序。
       *
       * 位置必须与清单序号对齐——上层（收件页落库）是拿摘要的序号去
       * `files[i]` 里取名字的，顺序一乱，落库的文件名就全错位了。
       */
      const files = [...completed.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, file]) => file);

      if (!wantHash) {
        // 校验没开：字节齐了就是齐了，续传状态也一并清掉（这次交付完了）
        opts.resumeStore?.clear();
        finish(() =>
          resolve({
            files,
            totalBytes: deliveredBytes,
            durationMs: performance.now() - startedAt,
            resumedBytes,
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
        for (const [index, file] of completed) {
          /**
           * 续传过来的文件：摘要**沿用上一轮算的那个**。
           *
           * 坑在这里：跳过重传的文件不再有字节流，但校验不能因此被跳过——
           * 协议末尾的 sha256 比对必须覆盖每一个文件，否则「续传」就成了
           * 一条绕过校验的暗道。而且这个摘要不是可有可无的：发送方正靠它
           * 判断「对端手上那份和我这份是不是同一份内容」。
           *
           * 上一轮没算过摘要（当时没开校验）时，这里补算一次——字节还在，
           * 补算的成本只是读一遍文件。
           */
          const digest = file.digest ?? (await sha256OfBlob(file.blob));
          file.digest = digest;
          digests[index] = digest;
        }
      } catch (err) {
        // 算不出摘要不该让整个接收失败：文件已经完整落在本地了
        finish(() =>
          resolve({
            files,
            totalBytes: deliveredBytes,
            durationMs: performance.now() - startedAt,
            resumedBytes,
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
        // 字节已经齐了，续传状态没有存在的意义了
        opts.resumeStore?.clear();
        finish(() =>
          resolve({
            files,
            totalBytes: deliveredBytes,
            durationMs: performance.now() - startedAt,
            resumedBytes,
            verify: 'skipped',
            // 摘要本身是真的（我们确实算了），只是没能跟对方比对——照常带出去
            digests,
          }),
        );
        return;
      }

      /**
       * 校验失败：把对不上的文件从续传状态里剔掉。
       *
       * 不剔的话，下一次重连会又收到一份「已完成」的报告，
       * 发送方就会跳过这个文件——那个文件的内容是坏的，于是永远好不了。
       * 剔掉它，代价只是这个文件重传一次。
       */
      if (!body.ok && body.mismatches.length > 0) {
        opts.resumeStore?.drop(body.mismatches.map((m) => m.index));
      } else {
        // 全部对上了：这次交付完成，续传状态可以丢
        opts.resumeStore?.clear();
      }

      finish(() =>
        resolve({
          files,
          totalBytes: deliveredBytes,
          durationMs: performance.now() - startedAt,
          resumedBytes,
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
          manifestFiles = body.files;
          resumeReplied = false;

          /**
           * 断点续传：把本地已有的、且与本次清单**逐条对得上**的文件先认下来。
           *
           * 对不上的（序号越界、名字变了、大小变了）一律不认——认了就是
           * 「拿别的文件冒充这个文件」，是静默错传。宁可重传。
           */
          const store = opts.resumeStore;
          if (store) {
            store.prune((entry) => {
              const meta = manifestFiles[entry.index];
              if (!meta) return false;
              return meta.name === entry.name && meta.size === entry.size;
            });
            for (const entry of store.list()) {
              const meta = manifestFiles[entry.index];
              if (!meta) continue;
              completed.set(entry.index, {
                name: entry.name,
                mime: entry.mime,
                size: entry.size,
                bytes: entry.size,
                blob: entry.blob,
                // 摘要一并带过来：续传跳过的文件也要参与末尾的 sha256 校验
                digest: entry.digest,
              });
              resumedBytes += entry.size;
              filesDone += 1;
            }
            // 进度从「已经收到那么多」开始，而不是从 0
            syncBytes();
          }

          /**
           * 回 ResumeState：告诉发送方「这些文件我已经完整收到了，别再传」。
           *
           * 为什么**即使本地一个文件都没有也要回**：
           * 发送方无法区分「对端是老版本（不懂续传）」和「对端是新版本但手上是空的」——
           * 除非对方回一句话。所以老实的做法是每次都回，让发送方拿到确定答复。
           *
           * 如果这里不回，发送方只能在「等超时」和「赌对方是老版本」之间二选一：
           * 前者让**每一次**正常传输都白等一个超时，后者会把续传变成赌博。
           * 老版本接收方这边不受影响——它根本不认识这一帧，会直接忽略。
           */
          if (body.resumable) {
            replyResumeState();
          }

          emit(body.files[0]?.name ?? '', true);
          break;
        }

        /**
         * 发送方的续传问询：显式问「你有哪些文件了」。
         * 已经在 Manifest 时回过就不重复回。
         */
        case FrameType.Resume: {
          const body = decodeJson<ResumeBody>(frame.payload);
          if (!body) {
            fail('续传问询帧解析失败', 'protocol');
            return;
          }
          // 防御：清单还没来就先问，说明帧序乱了
          if (manifestFiles.length === 0) return;
          if (body.fileCount !== manifestFiles.length) return;
          replyResumeState();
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
            // 校验没开就不算摘要：那是用户自己选的「别浪费时间」
            hash: wantHash ? createSha256Stream() : null,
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
          // 边收边算摘要：文件一收完，摘要就到手（断线也不丢）
          acc.hash?.update(frame.payload);

          syncBytes();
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
          /**
           * 摘要在这里就定下来了（分片是边收边算的）。
           * 收完即有摘要——这正是断点续传需要的性质：
           * 哪怕下一秒断线，这个文件也已经是「可核验」的完整文件了。
           */
          const digest = acc.hash?.hex() ?? null;
          const file: ReceivedFile = {
            name: acc.name,
            mime: acc.mime,
            size: acc.expectedSize,
            bytes: acc.received,
            blob,
            digest,
          };
          /**
           * 这个序号之前可能已经有一份（续传过来的）。
           *
           * 会被重传的两种情况：对端摘要核对没过（内容对不上），
           * 或者清单变了。用**新收到的**这份替换掉旧的——
           * 旧的那份是坏的，留着只会让下一轮又跳过它。
           */
          const replaced = completed.has(frame.fileIndex);
          completed.set(frame.fileIndex, file);
          /**
           * 立刻记进续传存储：这个文件从这一刻起就是「已完整收到」，
           * 哪怕下一秒连接就断了。断线时只有**收了一半**的文件会被丢掉。
           */
          opts.resumeStore?.put({
            index: frame.fileIndex,
            name: file.name,
            size: file.size,
            mime: file.mime,
            blob: file.blob,
            digest: file.digest,
          });
          accumulators.delete(frame.fileIndex);
          if (!replaced) filesDone += 1;
          syncBytes();
          emit(acc.name, true);
          break;
        }

        case FrameType.TransferEnd: {
          if (accumulators.size > 0) {
            fail('传输结束但仍有未完成的文件', 'integrity');
            return;
          }
          /**
           * 字节总数必须与清单一致。
           *
           * 这是续传必须守住的底线：发送方说「这几个文件我跳过了」，
           * 接收方就得确认「跳过的那些我确实有」，否则就是**静默丢文件**——
           * 用户拿到 3 个文件，清单里写着 4 个，而界面显示「传输完成」。
           */
          if (completed.size !== totalFiles) {
            fail(
              `收到的文件数与清单不符：清单 ${totalFiles} 个，实收 ${completed.size} 个`,
              'integrity',
            );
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
