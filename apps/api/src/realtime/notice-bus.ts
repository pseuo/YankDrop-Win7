/**
 * 紧急公告的进程内广播。
 *
 * ## 为什么需要它
 *
 * 普通公告靠客户端每 30 分钟拉一次就够了；但「服务今晚 23:00 停机」
 * 这种消息早 29 分钟到没有意义。所以紧急级别额外走一条 SSE 长连接，
 * 后台一保存就能推到当前在线的客户端。
 *
 * ## 为什么只有这一个订阅表，而不落 Redis pub/sub
 *
 * 当前部署形态是单副本 API（docker-compose 一个服务 + Caddy 反代）。
 * 多副本时每个副本只知道自己收到的变更，各自的连接收不到别的副本写的公告——
 * 那时再把这里换成 Redis 频道即可：接口（onNoticeSignal / emitNoticeSignal）
 * 不需要变，因为调用方只关心「有人告诉我变了」。
 *
 * ## 为什么推送的不是公告正文
 *
 * 推正文意味着「客户端渲染 SSE 载荷」这条第二路径，校验/过滤/版本区间
 * 都要在两条路上各做一遍。这里只推「变了」，客户端收到后再走一次
 * 正常的拉取接口——只有一条解析路径，也就只有一套规则。
 */
import type { ClientNoticeLevel } from '@yankdrop/shared';

export interface NoticeSignal {
  id: string;
  level: ClientNoticeLevel;
  /** true = 新增/修改，false = 删除或停用。客户端两种情况都只需重新拉一次 */
  alive: boolean;
}

type Listener = (signal: NoticeSignal) => void;

const listeners = new Set<Listener>();

/** 返回退订函数。SSE 连接关闭时必须调用，否则订阅表会随连接泄漏 */
export function onNoticeSignal(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitNoticeSignal(signal: NoticeSignal): void {
  for (const listener of [...listeners]) {
    try {
      listener(signal);
    } catch {
      // 单个连接写失败（对端已断开）不应影响其他订阅者
    }
  }
}

/** 仅供测试观测：当前挂着的连接数 */
export function noticeSignalListenerCount(): number {
  return listeners.size;
}
