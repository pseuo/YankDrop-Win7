/**
 * 业务指标刷新（把「库里的事实」变成「抓取端能看到的数」）。
 *
 * ## 为什么不在 /metrics 里现查数据库
 *
 * 抓取端每 15~60 秒来一次，而这条路径上的每一次查询都是全表聚合。
 * 更要紧的是失败语义：如果 `/metrics` 里查库，那么库一慢，
 * 抓取就超时 —— Prometheus 记下的不是「数据库慢」，而是 **target down**。
 * 于是一个数据层问题会伪装成「API 进程挂了」，告警指向完全错误的方向。
 *
 * 因此这里由**巡检任务**每分钟刷新一次，`/metrics` 只读内存里的快照。
 * 代价是业务指标最多滞后一分钟 —— 而业务指标的时间尺度本来就是小时级。
 *
 * ## 为什么刷新失败不抛
 *
 * 巡检的其余环节（清理、提醒、告警、周报）都比指标重要得多。
 * 指标刷新失败只记日志 + 保留上一次的值，绝不能让整轮巡检失败。
 * 保留旧值是有意的：一个「停在 37 分钟前」的曲线比一条断掉的曲线
 * 更容易被人发现（后者看起来像抓取配置错了）。
 */
import { logger } from '../lib/logger.js';
import {
  auditOutboxDead,
  auditOutboxOldestAge,
  auditOutboxPending,
  expirySweepLastSuccess,
  relayBytesInUse,
  transfersByStatus,
} from '../lib/metrics.js';
import type { Repos } from '../repositories/types.js';

/**
 * 刷新业务指标。
 *
 * 返回是否成功，便于测试断言（而不是靠日志猜）。
 */
export async function refreshOpsMetrics(repos: Repos): Promise<boolean> {
  const now = new Date().toISOString();

  try {
    const [snapshot, outbox] = await Promise.all([
      repos.transfers.metricsSnapshot(now),
      repos.auditDeliveries.stats(now),
    ]);

    for (const [status, count] of Object.entries(snapshot.byStatus)) {
      transfersByStatus.set({ status }, count);
    }
    relayBytesInUse.set({}, snapshot.relayInUse);

    auditOutboxPending.set({}, outbox.pending);
    auditOutboxDead.set({}, outbox.dead);
    // 「最老一条等了多久」：没有积压时给 0 而不是留空，否则曲线会断
    auditOutboxOldestAge.set({}, (outbox.oldestPendingAgeMs ?? 0) / 1000);

    expirySweepLastSuccess.set({}, Date.now() / 1000);

    if (outbox.dead > 0) {
      /*
       * 死信是**需要人处理**的状态，所以它必须吵。
       *
       * 不打 error 级别：死信不影响任何业务结果（审计是旁路），
       * 用 error 会让「出错了」这件事贬值——真正的事故应当只有一种级别。
       * 但也不能 debug：死信意味着「有审计事件永远送不到下游」，
       * 企业客户对账时会缺失，这是要有人在当天看到的事。
       */
      logger.warn('audit outbox has dead letters', {
        dead: outbox.dead,
        pending: outbox.pending,
        oldestPendingAgeSeconds: Math.round((outbox.oldestPendingAgeMs ?? 0) / 1000),
      });
    }

    return true;
  } catch (err) {
    logger.warn('ops metrics refresh failed (keeping previous values)', {
      reason: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
