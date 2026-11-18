/**
 * 传输编排：一次「拽过去」的完整状态机。
 *
 * 流程分**两阶段**，这是第二版的核心改动：
 *
 *   阶段一（几毫秒）：建单 → **立刻把接收码交出去**
 *   阶段二（后台）：lan → 直传；直传失败 → 静默降级中转，接着传
 *                   relay → 分片上传（带断点续传）
 *
 * 为什么必须分两阶段：直传的前提是对方此刻已经站在信令房间里，
 * 而接收链接只有在「流程跑完」之后才会交到用户手上。旧版把这两件事串成一条直线，
 * 于是形成死锁——等对方进来，但对方还没拿到链接，必然等满整个对端等待窗口。
 * 现在链接先给出去，用户扫码/转发的同时后台开始尝试打洞；对方真的在同网且动作够快，
 * 直传就能成立；否则到点降级中转，而**接收码全程不变**（degrade 不改 code），
 * 所以用户手上那条链接一直有效。
 *
 * 关键：降级对用户透明。只在界面上中性提示一句，不弹错误、不让用户选。
 */
import { useCallback, useRef, useState } from 'react';
import type { FileEncMeta, RouteProbeResult, Transfer } from '@yankdrop/shared';
import { formatRemaining } from '@yankdrop/shared';
import { sendDirect } from '@/lib/direct';
import type { SendProgress } from '@/lib/direct/sender';
import {
  completeRelayUpload,
  uploadRelayFiles,
  type RelayUploadProgress,
} from '@/lib/relay-uploader';
import { api, endpoints, getAccessToken } from '@/lib/api';
import { cipherSizeOf } from '@/lib/e2ee';
import type { CollectedFile } from '@/lib/folder-drop';
import { useCreateTransfer, useAdvanceTransfer, useDegradeTransfer } from './use-transfers';

export type TransferStage =
  | 'idle'
  | 'creating' // 建单中
  | 'signaling' // 等对方进房间
  | 'connecting' // 打洞中
  | 'transferring' // 字节流动中
  | 'finalizing' // 收尾（complete）
  | 'done'
  | 'error';

export interface TransferProgressView {
  stage: TransferStage;
  /** 0-1 */
  ratio: number;
  bytesDone: number;
  totalBytes: number;
  bytesPerSecond: number;
  currentFileName: string;
  /** 是否已降级为中转 */
  degraded: boolean;
  /** 断点续传跳过的字节数 */
  resumedBytes: number;
  message: string;
}

const INITIAL: TransferProgressView = {
  stage: 'idle',
  ratio: 0,
  bytesDone: 0,
  totalBytes: 0,
  bytesPerSecond: 0,
  currentFileName: '',
  degraded: false,
  resumedBytes: 0,
  message: '',
};

export interface StartTransferArgs {
  /**
   * 待发送的文件。
   *
   * 用 CollectedFile 而不是裸 File：目录拖拽时每个条目带相对路径，
   * 中转的 FileMeta.path 与 zip 内的目录结构都从这里来。
   * 普通选择/粘贴时 path 是空串（filesWithoutPaths 负责补）。
   *
   * 文本快传时这里是空数组（契约层保证「文件 xor 文本」）。
   */
  files: CollectedFile[];
  /**
   * 文本载荷（B 组：剪贴板快传）。给了它就不再走文件路径。
   *
   * 文本**不经过** WebRTC，也不走分片上传：它由服务端直接落库下发
   * （32 KiB 打洞的开销远高于直接传）。所以下面遇到 text 会早返回，
   * 不进入 signaling / transferring 那几段。
   */
  text?: string;
  probe: RouteProbeResult | null;
  preferDirect: boolean;
  /** 同网判断时上报给对端的信息 */
  localIps?: string[];
  publicIp?: string | null;
  label?: string;
  /** 提取码（U6）：非空时接收方需要它才能取件 */
  pin?: string;
  /**
   * 端到端加密元数据（每个文件一份，顺序与 files 一致）。
   *
   * 传了就意味着「这份传输走中转、字节在离开浏览器前就被加密」：
   * 服务器存的是密文，运维看不到文件内容。提取码同时就是解密口令。
   */
  encMetas?: FileEncMeta[];
  /** 端到端加密口令（就是提取码） */
  passphrase?: string;
  /** 下载次数上限（U6）：留空表示不限 */
  maxDownloads?: number;
  /** 保留档（小时）：留空 = 服务端默认档（见 capabilities.defaultRetentionHours） */
  retentionHours?: number;
  /** 要求永久保存：仅具备「永久保存」权限的账号可用 */
  permanent?: boolean;
  /** 发件备注（A2）：一句话留言，留空 = 不留言 */
  note?: string;
  /** 定向链接（A1）：只允许 recipientEmail 对应的账号取件 */
  recipientOnly?: boolean;
  /** 收件邮箱：定向链接必填；普通链接填了就顺手发一封取件通知 */
  recipientEmail?: string;
  /** 组织空间归属（NEW-6）：选中的空间一起算额度与归属；不选 = 个人传输 */
  orgId?: string;
}

export function useTransferOrchestrator() {
  const [view, setView] = useState<TransferProgressView>(INITIAL);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const directRetryRef = useRef<{ transfer: Transfer; args: StartTransferArgs } | null>(null);
  /**
   * 当前这次传输的服务端 id。
   *
   * 取消时要靠它把记录也收掉——只 abort 本地请求的话，服务端那条记录会永远停在
   * `pending`，然后以「等待接收方」的样子留在记录页里。用户点了取消，
   * 却在记录里看到一条活着的传输，那是最难自证清白的一种状态。
   */
  const currentIdRef = useRef<string | null>(null);

  const createTransfer = useCreateTransfer();
  const advance = useAdvanceTransfer();
  const degrade = useDegradeTransfer();

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    /**
     * 用 canceled 状态收尾，**不删实体**。
     *
     * 与 deleteMine（先删分片再改状态）的区别：此刻分片写入可能还在收尾，
     * 立刻删存储会和正在进行的写入抢同一批对象，留下没人认领的孤儿分片。
     * 改成 canceled 之后，过期巡检仍会按 expiresAt 把字节清掉——
     * 那是唯一能保证「记录没了、盘也干净了」的顺序。
     */
    const id = currentIdRef.current;
    currentIdRef.current = null;
    if (id) {
      void api
        .patch(endpoints.transferStatus(id), { status: 'canceled' })
        .catch(() => {
          /* 收尾失败不打扰用户：字节侧已经停了，这条记录最多多留一会儿 */
        });
    }

    setView((v) => ({ ...v, stage: 'idle', message: '已取消' }));
  }, []);

  const reset = useCallback(() => {
    setView(INITIAL);
    setTransfer(null);
    currentIdRef.current = null;
    directRetryRef.current = null;
  }, []);

  /**
   * 阶段一：建单，把记录**立刻**交回给调用方（用于弹出链接），
   * 然后把字节传输丢到后台继续跑（阶段二）。
   *
   * 返回值语义变了：以前它是「传输完成后的最终记录」，现在是「刚建好的记录」。
   * 调用方拿到它就该立刻弹窗给链接——这正是解开死锁的那一步。
   * 传输的进展与结局通过 `view` 与 `onSettled` 观察。
   */
  const start = useCallback(
    async (args: StartTransferArgs): Promise<Transfer | null> => {
      const controller = new AbortController();
      abortRef.current = controller;

      const isText = typeof args.text === 'string' && args.text.trim().length > 0;
      const totalBytes = isText
        ? new TextEncoder().encode(args.text ?? '').byteLength
        : args.files.reduce((s, f) => s + f.file.size, 0);
      setView({
        ...INITIAL,
        stage: 'creating',
        totalBytes,
        currentFileName: isText ? '一段文本' : (args.files[0]?.file.name ?? ''),
        message: isText ? '正在保存这段文本……' : '正在创建传输……',
      });

      // ① 建单：这一步必须 await，没有接收码就没有链接可给
      let created: Transfer;
      try {
        created = await createTransfer.mutateAsync({
          files: isText
            ? []
            : args.files.map((f, i) => {
                const enc = args.encMetas?.[i];
                return {
                  name: f.file.name,
                  /**
                   * 加密时清单里的 size 是**密文长度**，不是原文件长度——
                   * 服务端按这个值算分片总数与存储字节数，填错了整个上传就对不上。
                   * 原文件长度记在 enc.plainSize 里（界面显示它）。
                   */
                  size: enc ? cipherSizeOf(f.file.size) : f.file.size,
                  mime: f.file.type || 'application/octet-stream',
                  // 目录结构：非目录拖拽时是空串，与 FileMeta.path 的默认值语义一致
                  path: f.path,
                  ...(enc ? { enc } : {}),
                };
              }),
          ...(isText ? { text: args.text } : {}),
          // 文本一律走中转（服务端也会强制），前端这里跟随，避免出现「选了直传但没打洞」
          /**
           * 端到端加密**必须**走中转这条路：
           * 局域网直传的字节压根不经过服务器（天生端到端），
           * 而加密后的字节要按中转的分片尺寸切——两条路分片尺寸不同，
           * 一条传输不能中途换尺寸。所以加密传输直接排除直传。
           */
          preferDirect: isText || args.encMetas ? false : args.preferDirect,
          probe: isText ? null : args.probe,
          pin: args.pin,
          maxDownloads: args.maxDownloads,
          retentionHours: args.retentionHours,
          permanent: args.permanent,
          note: args.note,
          recipientOnly: args.recipientOnly,
          recipientEmail: args.recipientEmail,
          orgId: args.orgId,
        });
      } catch (err) {
        // 建单失败：这时候还没有链接可给，只能如实报错
        const message = err instanceof Error ? err.message : '传输失败';
        setView((v) => ({ ...v, stage: 'error', message }));
        abortRef.current = null;
        throw err;
      }

      setTransfer(created);
      currentIdRef.current = created.id;
      directRetryRef.current = created.mode === 'lan' ? { transfer: created, args } : null;

      /**
       * 阶段二从这里开始，**不再 await**。
       *
       * 文本快传没有传输环节：字节在阶段一已经落在服务端了，
       * 只剩把状态推到 completed（否则记录页永远显示「等待接收方」）。
       * 这一步同样放后台——用户此刻要的是链接，不是等一个状态位。
       */
      if (created.kind === 'text') {
        setView((v) => ({ ...v, stage: 'finalizing', ratio: 1, message: '文本已就绪' }));
        void advance
          .mutateAsync({
            id: created.id,
            status: 'completed',
            transferredBytes: created.totalBytes,
          })
          .then((done) => {
            setTransfer(done);
            currentIdRef.current = null;
            setView((v) => ({
              ...v,
              stage: 'done',
              ratio: 1,
              bytesDone: done.totalBytes,
              message: '文本已就绪',
            }));
          })
          .catch((err: unknown) => {
            // 文本的状态位推不上去是**真问题**：记录页会显示成还在等
            const message = err instanceof Error ? err.message : '文本状态更新失败';
            setView((v) => ({ ...v, stage: 'error', message }));
          });
        return created;
      }

      void transferInBackground(created, args, controller);
      return created;
    },
    // transferInBackground 是 useCallback 且只依赖 ref/state setter，引用稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [advance, createTransfer],
  );

  /** 中转分片上传 + 收尾。返回最终记录，供调用方（后台流程）落状态。 */
  const runRelay = useCallback(
    async (
      created: Transfer,
      collected: CollectedFile[],
      signal: AbortSignal,
      enc?: { encMetas?: FileEncMeta[]; passphrase?: string },
    ): Promise<Transfer> => {
      // 分片上传只按字节切片，不需要 path（目录结构已随建单的 FileMeta 上报）
      const files = collected.map((f) => f.file);
      setView((v) => ({
        ...v,
        stage: 'transferring',
        message: v.degraded ? '已改走中转，正在上传分片……' : '正在上传分片……',
      }));

      const result = await uploadRelayFiles({
        code: created.code,
        files,
        signal,
        // 端到端加密：分片在离开浏览器前就加密，服务器存的是密文
        encMetas: enc?.encMetas,
        passphrase: enc?.passphrase,
        onProgress: (p: RelayUploadProgress) => {
          setView((v) => ({
            ...v,
            stage: 'transferring',
            ratio: p.ratio,
            bytesDone: p.uploadedBytes,
            totalBytes: p.totalBytes,
            bytesPerSecond: p.bytesPerSecond,
            currentFileName: p.currentFileName,
            resumedBytes: p.resumedBytes,
            message: p.resumedBytes > 0 ? '从中断处继续上传……' : '正在上传分片……',
          }));
        },
      });

      setView((v) => ({ ...v, stage: 'finalizing', ratio: 1, message: '正在收尾……' }));

      const completed = await completeRelayUpload(created.code);

      const finalTransfer: Transfer = {
        ...created,
        status: 'completed',
        transferredBytes: result.uploadedBytes,
        id: completed.id || created.id,
      };
      setTransfer(finalTransfer);
      // 已经完成，不再需要「取消时顺手收尾」这条路
      currentIdRef.current = null;
      setView((v) => ({
        ...v,
        stage: 'done',
        ratio: 1,
        /*
         * 文案跟着实际保留档走，不写死 6 小时。
         * 用户选了 7 天却看到「6 小时后自动销毁」，会以为自己选错了档，
         * 然后重新发一遍——这条提示的目的本该是让他放心，而不是制造疑问。
         */
        message: finalTransfer.permanent
          ? '中转完成，文件将永久保存'
          : finalTransfer.expiresAt
            ? `中转完成，${formatRemaining(finalTransfer.expiresAt)}`
            : '中转完成',
      }));

      return finalTransfer;
    },
    [],
  );

  /**
   * 阶段二：真正搬字节。失败只更新 view，不再往外抛——
   * 调用方已经在阶段一拿到链接并弹了窗，这里没有 await 它的人。
   */
  const transferInBackground = useCallback(
    async (
      created: Transfer,
      args: StartTransferArgs,
      controller: AbortController,
    ): Promise<void> => {
      try {
        const token = getAccessToken();
        if (!token) throw new Error('登录态已失效，请重新登录');

        // ② 直传（对方可能真的扫码进来了）
        if (created.mode === 'lan') {
          // 重试继承传输中状态；是否已有字节进展单独跟踪，不能用它决定状态迁移。
          let advanced = created.status === 'transferring';
          let directStarted = false;
          try {
            setView((v) => ({ ...v, stage: 'signaling', message: '链接已给出，同时正在等对方打开……' }));
            /** 对端是否已经进了房间：决定 connecting 阶段该说「等对方」还是「在打洞」 */
            let peerJoined = false;

            // 状态机要求 pending → transferring → completed，不能一步跳到 completed
            const markTransferring = () => {
              if (advanced) return;
              advanced = true;
              directRetryRef.current = { transfer: { ...created, status: 'transferring' }, args };
              void advance
                .mutateAsync({ id: created.id, status: 'transferring', transferredBytes: 0 })
                .catch(() => {
                  // 推进失败不阻断字节流，收尾时还会再试
                });
            };

            const result = await sendDirect({
              code: created.code,
              token,
              // 直传只关心字节，path 由服务端 FileMeta 承担（zip 打包在中转路径）
              files: args.files.map((f) => f.file),
              localIps: args.localIps,
              publicIp: args.publicIp,
              label: args.label,
              signal: controller.signal,
              onStage: (stage) => {
                setView((v) => ({
                  ...v,
                  stage,
                  /**
                   * `connecting` 在 sendDirect 里覆盖了**两段完全不同**的等待：
                   * 先等接收方进房间（可能根本没人来），再打洞。
                   * 合成一句「正在打通点对点通道」会让「对方还没打开链接」
                   * 看起来像「网络在打洞」——用户等下去也不知道该去催谁。
                   *
                   * 所以这里按有没有收到对端进房消息分开说。
                   * peerJoined 由 sendDirect 的 onPeerJoined 提前打上标记。
                   */
                  message:
                    stage === 'signaling'
                      ? '链接已给出，同时正在等对方打开……'
                      : stage === 'connecting'
                        ? peerJoined
                          ? '对方已就位，正在打通点对点通道……'
                          : '还在等对方打开这条链接……'
                        : '正在直传，不经过服务器',
                }));
              },
              onPeerJoined: () => {
                /*
                 * 进房就立刻改口：打洞还有几秒到十几秒，
                 * 这段时间若仍挂着「还在等对方打开链接」，用户会重复去催。
                 */
                peerJoined = true;
                setView((v) => ({ ...v, message: '对方已就位，正在打通点对点通道……' }));
              },
              onProgress: (p: SendProgress) => {
                directStarted = true;
                markTransferring();
                setView((v) => ({
                  ...v,
                  stage: 'transferring',
                  ratio: p.totalBytes > 0 ? p.sentBytes / p.totalBytes : 0,
                  bytesDone: p.sentBytes,
                  totalBytes: p.totalBytes,
                  bytesPerSecond: p.bytesPerSecond,
                  currentFileName: p.currentFileName,
                  message: '正在直传，不经过服务器',
                }));
              },
            });

            // 直传完成：服务端只记状态，不碰字节
            await advance.mutateAsync({
              id: created.id,
              status: 'completed',
              transferredBytes: result.totalBytes,
            });

            /**
             * 发送侧上报校验结果（A4）。
             *
             * 为什么发送侧也要报：接收侧只知道自己算出来的摘要，
             * 「两边一致」这个结论只有发送方比完才知道。少了这一半，
             * 记录页永远只能显示「未完成校验」，而实际上比对是做过的。
             *
             * 不 await、失败静默：直传已经完成了，落库是事后可查的事。
             */
            void api
              .post(endpoints.receiveVerify(created.code), {
                outcome: result.verify,
                files: Object.entries(result.digests ?? {}).map(([idx, sha256]) => {
                  const i = Number(idx);
                  return {
                    index: i,
                    name: args.files[i]?.file.name ?? '',
                    size: args.files[i]?.file.size ?? 0,
                    sha256,
                  };
                }),
                mismatches: result.mismatches ?? [],
              })
              .catch(() => {
                /* 静默：用户在完成页，不该被一个附属动作报错打断 */
              });

            currentIdRef.current = null;
            setView((v) => ({
              ...v,
              stage: 'done',
              ratio: 1,
              bytesDone: result.totalBytes,
              message: '直传完成',
            }));
            return;
          } catch (err) {
            if (controller.signal.aborted) {
              setView((v) => ({ ...v, stage: 'idle', message: '已取消' }));
              return;
            }

            // 一旦开始传字节，保留原房间供接收方重连接续传；只有建连失败才自动降级。
            if (created.status === 'transferring' || directStarted) throw err;

            // ③ 静默降级：改写为 relay，继续走中转（code 不变，链接仍可用）
            const reason = err instanceof Error ? err.message : '直连失败';
            const degraded = await degrade.mutateAsync({
              id: created.id,
              reason,
            });
            setTransfer(degraded);
            setView((v) => ({
              ...v,
              degraded: true,
              stage: 'transferring',
              ratio: 0,
              bytesDone: 0,
              message: '对方没连上，已自动改走中转',
            }));

            await runRelay(degraded, args.files, controller.signal, args);
            return;
          }
        }

        // ④ 一开始就是中转
        await runRelay(created, args.files, controller.signal, args);
      } catch (err) {
        if (controller.signal.aborted) {
          setView((v) => ({ ...v, stage: 'idle', message: '已取消' }));
          return;
        }
        const message = err instanceof Error ? err.message : '传输失败';
        setView((v) => ({ ...v, stage: 'error', message }));
      } finally {
        abortRef.current = null;
      }
    },
    [advance, degrade, runRelay],
  );

  const retryDirect = useCallback(() => {
    const retry = directRetryRef.current;
    if (!retry || abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    currentIdRef.current = retry.transfer.id;
    setView({
      ...INITIAL,
      stage: 'signaling',
      totalBytes: retry.args.files.reduce((sum, file) => sum + file.file.size, 0),
      currentFileName: retry.args.files[0]?.file.name ?? '',
      message: '正在原房间重连并协商续传……',
    });
    void transferInBackground(retry.transfer, retry.args, controller);
  }, [transferInBackground]);

  return { view, transfer, start, cancel, reset, retryDirect };
}

/** 续传：只对 relay 且未完成的传输有意义 */
export async function resumeRelayTransfer(transfer: Transfer): Promise<Transfer> {
  const res = await api.get<Transfer>(endpoints.transfer(transfer.id));
  return res;
}
