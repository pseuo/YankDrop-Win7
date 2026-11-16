/**
 * 局域网房间的发送端状态机。
 *
 * 与首页的 useTransferOrchestrator 的差别只有一条：
 * **没有降级分支**。直连失败就是失败，绝不悄悄改走服务器。
 */
import { useCallback, useRef, useState } from 'react';
import { sendDirect } from '@/lib/direct';
import type { SendProgress } from '@/lib/direct/sender';
import { api, endpoints, friendlyMessage, getAccessToken } from '@/lib/api';

export type LanSendStage =
  | 'idle'
  | 'waiting' // 已建房，等对方扫码并通过校验
  | 'signaling'
  | 'connecting' // 对方进来了，打洞中
  | 'transferring'
  | 'done'
  | 'error';

export interface LanSendView {
  stage: LanSendStage;
  ratio: number;
  bytesDone: number;
  totalBytes: number;
  bytesPerSecond: number;
  currentFileName: string;
  message: string;
  peerJoined: boolean;
}

const INITIAL: LanSendView = {
  stage: 'idle',
  ratio: 0,
  bytesDone: 0,
  totalBytes: 0,
  bytesPerSecond: 0,
  currentFileName: '',
  message: '',
  peerJoined: false,
};

export interface StartLanArgs {
  /** 房间记录 id：用于推进传输状态（发送方已登录才拿得到） */
  transferId: string;
  code: string;
  files: File[];
  localIps?: string[];
  publicIp?: string | null;
}

export function useLanSender() {
  const [view, setView] = useState<LanSendView>(INITIAL);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  /** 保存最近一次的入参，供「重新等待」复用 */
  const lastArgsRef = useRef<StartLanArgs | null>(null);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
    setView((v) => ({ ...v, stage: 'idle', message: '已取消' }));
  }, []);

  const retryWait = useCallback(() => {
    const args = lastArgsRef.current;
    if (!args || runningRef.current) return;
    void startRef.current?.(args);
  }, []);

  const startRef = useRef<((args: StartLanArgs) => Promise<void>) | null>(null);

  const start = useCallback(async (args: StartLanArgs): Promise<void> => {
    if (runningRef.current) return;
    runningRef.current = true;
    lastArgsRef.current = args;

    const controller = new AbortController();
    abortRef.current = controller;

    const totalBytes = args.files.reduce((s, f) => s + f.size, 0);
    setView({
      ...INITIAL,
      stage: 'waiting',
      totalBytes,
      message: '房间已开好，等对方扫码进来……',
    });

    try {
      const token = getAccessToken();
      if (!token) throw new Error('登录态已失效，请重新登录');

      let advanced = false;
      const markTransferring = () => {
        if (advanced) return;
        advanced = true;
        void api
          .patch(endpoints.transferStatus(args.transferId), {
            status: 'transferring',
            transferredBytes: 0,
          })
          .catch(() => {
            /* 推进失败不阻断字节流 */
          });
      };

      const result = await sendDirect({
        code: args.code,
        token,
        files: args.files,
        localIps: args.localIps,
        publicIp: args.publicIp,
        label: '局域网发送方',
        signal: controller.signal,
        // 房间 2 小时有效，等待窗口放宽到 10 分钟：
        // 对方可能要现找 Wi-Fi、现扫码，60 秒就放弃太急了
        peerWaitMs: 10 * 60_000,
        onStage: (stage) => {
          if (stage === 'transferring') markTransferring();
          setView((v) => ({
            ...v,
            stage: stage === 'transferring' ? 'transferring' : stage,
            /*
             * peerJoined 只由 onPeerJoined 置真，不在这里按 stage 猜。
             *
             * 房间这条路径的等待可以长达 10 分钟，所以「对方还没进来」
             * 与「对方进来了、正在打洞」必须分开说清：前者要用户去催对方扫码，
             * 后者只要等一两秒。混成一句话会让用户在最该行动的时候干等着。
             */
            message:
              stage === 'signaling'
                ? '房间已开好，等对方扫码进来……'
                : stage === 'connecting'
                  ? v.peerJoined
                    ? '对方通过了校验，正在打洞……'
                    : '还在等对方扫码进来……'
                  : '正在直传，字节只在你俩的网上流动',
          }));
        },
        onPeerJoined: () => {
          /*
           * 进房之后立刻改口，不等到 transferring 才更新。
           *
           * 打洞本身有几秒到十几秒，这段时间如果还挂着「等对方扫码」，
           * 用户会以为对方没扫成功、又去催一遍。
           */
          setView((v) => ({
            ...v,
            peerJoined: true,
            message: '对方通过了校验，正在打洞……',
          }));
        },
        onProgress: (p: SendProgress) => {
          markTransferring();
          setView((v) => ({
            ...v,
            stage: 'transferring',
            peerJoined: true,
            ratio: p.totalBytes > 0 ? p.sentBytes / p.totalBytes : 0,
            bytesDone: p.sentBytes,
            totalBytes: p.totalBytes,
            bytesPerSecond: p.bytesPerSecond,
            currentFileName: p.currentFileName,
            message: p.verifying
              ? '字节已发完，正在逐文件核对 sha256……'
              : '正在直传，字节只在你俩的网上流动',
          }));
        },
      });

      /**
       * 校验失败不写 completed。
       * 服务端看到的 transferredBytes 是客户端自报的（它不碰字节），
       * 但「双方 sha256 一致」是客户端能提供的最强证据。既然发现不一致，
       * 就不能在审计记录里留一条「已完成」——那会误导后续排查。
       */
      if (result.verify === 'failed') {
        const names = (result.mismatches ?? []).map((m) => m.name).join('、');
        await api
          .patch(endpoints.transferStatus(args.transferId), {
            status: 'failed',
            transferredBytes: result.totalBytes,
            errorMessage: `sha256 校验不一致：${names || '部分文件'}`,
          })
          .catch(() => undefined);

        setView((v) => ({
          ...v,
          stage: 'error',
          ratio: 1,
          bytesDone: result.totalBytes,
          message: `sha256 与接收方不一致：${names || '部分文件'}。数据在途中可能被损坏，请重传。`,
        }));
        return;
      }

      await api
        .patch(endpoints.transferStatus(args.transferId), {
          status: 'completed',
          transferredBytes: result.totalBytes,
        })
        .catch(() => undefined);

      const verified = result.verify === 'verified';
      setView((v) => ({
        ...v,
        stage: 'done',
        ratio: 1,
        bytesDone: result.totalBytes,
        message: verified ? '传完了，sha256 与对方核对一致' : '传完了（本次未做校验）',
      }));
    } catch (err) {
      if (controller.signal.aborted) {
        setView((v) => ({ ...v, stage: 'idle', message: '已取消' }));
        return;
      }

      // 「等不到对方」不是失败：房间还在，重新挂上等待即可
      const raw = err instanceof Error ? err.message : String(err);
      const stillWaiting = /接收方还没打开链接|还没进来|等待对端|信令连接超时/.test(raw);
      setView((v) => ({
        ...v,
        stage: stillWaiting ? 'idle' : 'error',
        message: stillWaiting
          ? '还没等到对方进来，房间仍然有效——可以继续等，或把链接再发一次'
          : friendlyMessage(err),
      }));
    } finally {
      abortRef.current = null;
      runningRef.current = false;
    }
  }, []);

  startRef.current = start;

  return { view, start, cancel, retryWait };
}
