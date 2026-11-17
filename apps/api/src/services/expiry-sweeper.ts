/**
 * 6 小时生命周期回收任务。
 *
 * 独立于请求处理器运行；幂等（重复执行只处理未过期的），
 * 失败不会抛出到进程外——记日志后下一轮重试。
 *
 * 两种节拍：
 * - **快拍（默认 60 秒）**：只问过期索引「有哪些到期了」，代价与历史记录量无关
 * - **慢拍（默认每 10 轮一次）**：强制走一次全表扫描兜底
 *
 * 为什么要有慢拍：Redis 可能丢数据（重启、被 flush、登记时恰好不可用），
 * 一旦索引缺条目，光靠快拍就永远清理不到那条记录。慢拍换来的是
 * 「无论索引是否完整，到期文件最终一定会被销毁」。
 *
 * 同一个节拍里还顺带做两件运营侧的事（O2 到期提醒 / O3 成本告警）：
 * 它们和「清理」共享「每分钟醒一次」这个事实，各开一个定时器只会让
 * 时间窗口互相错开，日志里变成两条不相干的时间线。
 */
import { getRepos } from '../repositories/index.js';
import { relayPurge } from '../services/relay.service.js';
import { TransferService } from '../services/transfer.service.js';
import { getExpiryIndex, resetExpiryIndex, type ExpiryIndex } from '../services/expiry-index.js';
import { getMailService } from '../services/mail.service.js';
import { getPushService } from '../services/push.service.js';
import { notifyExpiryReminder } from '../services/notifier.js';
import { formatRemaining } from '@yankdrop/shared';
import { maybeAlertCost } from '../services/cost-guard.js';
import { WeeklyDigestService } from '../services/weekly-digest.js';
import { getAudit } from '../services/audit-bus.js';
import { refreshOpsMetrics } from '../services/ops-metrics.js';
import { expirySweptTotal, expirySweepRunsTotal } from '../lib/metrics.js';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';

const INTERVAL_MS = 60_000;
/** 每 N 轮做一次全表兜底扫描 */
const FULL_SCAN_EVERY = 10;

/**
 * 到期前多久提醒（上限）。
 *
 * 1 小时是「还来得及处理」与「不是催办」之间的折中：
 * 原来只有 6 小时一档时，剩 1 小时意味着已经过去 5 小时，
 * 对方要么在忙要么没看到——这时候提醒一次是有效信息，不是噪音。
 *
 * 引入 1/3 小时档之后，「固定提前 1 小时」会直接失效：
 * 一条 1 小时档的记录在**建单瞬间**就落在提醒窗口里，
 * 于是用户刚发完就收到「快到期了」——那不是提醒，那是惊吓。
 * 因此实际提前量按档位缩短（见 reminderLeadMs），1 是上限。
 */
const REMINDER_LEAD_MS = 60 * 60_000;

/**
 * 这条记录该提前多久提醒。
 *
 * 取「1 小时」与「保留期的四分之一」中较小的那个：
 * - 6 小时档 → 仍按 1 小时（与原行为一致，不做无谓改变）
 * - 1 小时档 → 15 分钟
 * - 3 小时档 → 45 分钟
 *
 * 除以 4 而不是除以 2：提醒的意义是「留出反应时间」，
 * 占掉一半有效期去催促，对短档来说等于把整个生命周期都变成催办。
 */
function reminderLeadMs(retentionHours: number | null): number {
  if (retentionHours === null || retentionHours <= 0) return REMINDER_LEAD_MS;
  return Math.min(REMINDER_LEAD_MS, (retentionHours * 3600_000) / 4);
}

let timer: NodeJS.Timeout | null = null;
let ticks = 0;

/**
 * 已提醒过的传输 id。
 *
 * 用内存集合而不是落库字段：重启后最多重复提醒一次，
 * 而多一个 DB 列只为记「发过提醒」并不值得（提醒本身没有幂等性要求，
 * 重复一次只是多一封信）。上限 5000 条，超出后清空重来——
 * 这些 id 只要「最近一小时内」不重复即可，不需要永久保留。
 */
const remindedIds = new Set<string>();

/** 供测试与健康检查读取当前索引实现 */
export function getSweeperIndex(): ExpiryIndex {
  return getExpiryIndex(config.persistence.redisUrl);
}

export function startExpirySweeper() {
  if (timer) return;

  const index = getExpiryIndex(config.persistence.redisUrl);

  const tick = async () => {
    ticks += 1;
    /**
     * 首轮走全表：覆盖「引入索引之前就已存在的存量记录」。
     * 注意全表扫描并不回填索引——漏登记的记录靠慢拍直接清掉就够了，
     * 回填反而要再写一次 Redis，在它刚恢复时不值得。
     */
    const fullScan = ticks % FULL_SCAN_EVERY === 1;
    try {
      const repos = await getRepos();
      const service = new TransferService(repos, index);

      // 先删实体再标记过期：实体删失败时状态保持不变，下一轮还会被扫到。
      // 每条记录按自己的存储快照路由（存量传输可能还在后台切换前的存储上）
      const cleaned = await service.sweepExpired(relayPurge(), {
        useIndex: !fullScan,
      });

      if (cleaned.length > 0) {
        expirySweptTotal.inc({ path: fullScan ? 'full-scan' : 'index' }, cleaned.length);
        logger.info('expiry sweep completed', {
          count: cleaned.length,
          path: fullScan ? 'full-scan' : 'index',
          ids: cleaned.map((r) => r.id),
        });
      }

      // 到期前提醒：只碰还活着的记录，与清理互不干扰
      await sendReminders(repos, service);

      // 成本告警：同一轮里检查阈值，避免再开一个定时器
      await maybeAlertCost(repos, getMailService());

      /*
       * 审计外送投递：同一轮里顺带跑。
       *
       * 为什么挂在清理巡检里而不是自带定时器：outbox 的语义就是
       * 「攒着，等到下一次有人经过时送出去」。它的延迟容忍度是分钟级
       * （下游是 SIEM，不是实时告警），与过期清理的时间尺度一致。
       * 单独开一个 5 秒的定时器只会让日志里多一条无关的时间线。
       */
      try {
        const audit = getAudit();
        const result = await audit.dispatchDue();
        if (result.attempted > 0) {
          logger.info('audit dispatch completed', result);
        }
      } catch (err) {
        // 审计服务未初始化（比如某个测试只起了部分依赖）不该拖垮清理
        logger.warn('audit dispatch unavailable', {
          reason: err instanceof Error ? err.message : String(err),
        });
      }

      /*
       * 用量周报：只在「周一 9 点之后」的轮次里尝试。
       *
       * 判重交给 markWeeklyDigestSent（同一天后续轮次会被跳过），
       * 所以这里用「>= 9 点」而不是「正好 9:00」——进程恰好在 9:00 重启
       * 不能让整批用户这一周都收不到信。
       */
      if (config.weeklyDigest.enabled && WeeklyDigestService.inSendWindow(Date.now())) {
        const digest = new WeeklyDigestService(repos, getMailService());
        const result = await digest.run();
        if (result.sent > 0) {
          logger.info('weekly digest batch', result);
        }
      }

      /*
       * 本地审计事件的保留期清理（NEW-3）：每小时跑一次（每 60 轮）。
       * 本地留存不是「永远留着」：合规留存期默认 90 天，
       * 到期清理是刻意的——审计表无限增长会让每次翻页越来越慢，
       * 而 90 天是绝大多数合规要求（等保 / ISO 27001 例行做法）的下限。
       */
      if (ticks % 60 === 0) {
        try {
          const before = new Date(Date.now() - 90 * 24 * 3600_000).toISOString();
          const purged = await repos.auditEvents.purgeOld(before);
          if (purged > 0) {
            logger.info('audit events purged', { count: purged, olderThan: before });
          }
        } catch (err) {
          logger.warn('audit events purge failed', {
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }

      /*
       * 指标快照：放在最后。
       *
       * 顺序是有意的——它的两个数（中转占用 / outbox 积压）恰好是
       * 这一轮前面几步的结果，所以放在最后才能反映「本轮清理之后」的真实水位。
       * 它也不会抛（见 services/ops-metrics.ts），放最后同时保证
       * 「即使它出问题，前面该干的活已经干完了」。
       */
      await refreshOpsMetrics(repos);

      expirySweepRunsTotal.inc({ result: 'ok' });
    } catch (err) {
      expirySweepRunsTotal.inc({ result: 'error' });
      logger.error('expiry sweep failed, will retry next round', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // 启动后延迟首跑，避免和冷启动抢资源
  setTimeout(() => void tick(), 5_000);
  timer = setInterval(() => void tick(), INTERVAL_MS);
  timer.unref?.();

  logger.info('expiry sweeper started', {
    intervalMs: INTERVAL_MS,
    fullScanEvery: FULL_SCAN_EVERY,
    index: config.persistence.redisUrl ? 'redis' : 'none',
    reminders: config.mail.enabled ? 'on' : 'off',
  });
}

/**
 * 扫一遍「即将到期且从未取件」的中转记录并提醒发送方。
 *
 * 取数方式是「按过期时间倒排取一批」，而不是新加一个仓储方法：
 * 需要提醒的记录必然是**最近 1 小时内到期**的，量极小；
 * 为它加一个专门的 SQL 索引不值得，而全表扫又会随历史数据线性变慢。
 * 所以这里用「限量的最近到期记录」近似——漏掉的那些下一轮还会被看到。
 */
async function sendReminders(
  repos: Awaited<ReturnType<typeof getRepos>>,
  service: TransferService,
): Promise<void> {
  // 邮件与 Push 任一通道开着就跑：只配了 VAPID 的部署也需要到期提醒
  if (!config.mail.enabled && !config.webPush.enabled) return;
  if (remindedIds.size > 5000) remindedIds.clear();

  const mail = getMailService();
  const push = getPushService(repos);
  const now = Date.now();
  const lead = now + REMINDER_LEAD_MS;

  // 复用 sweepExpired 的取数逻辑不合适（它会清理），这里单独查
  const candidates = await repos.transfers.findExpired(new Date(lead).toISOString());

  for (const row of candidates) {
    if (row.status === 'expired' || row.status === 'canceled' || row.status === 'failed') continue;
    if (!row.expiresAt) continue;
    if (row.firstDownloadedAt) continue;
    if (remindedIds.has(row.id)) continue;

    /**
     * 只提醒「真的快到点」的：findExpired(lead) 会连带返回所有更早到期的，
     * 而其中一些可能已经过期但还没被清理。过期的不提醒（清理会处理它们）。
     */
    const expiresAt = new Date(row.expiresAt).getTime();
    if (expiresAt <= now) continue;

    /**
     * 再按这一条的实际档位收紧一次窗口。
     *
     * 取数用的是最大提前量（1 小时），所以短档记录会在这里被筛掉——
     * 不加这一步的话，1 小时档的记录会在建单几分钟后就被提醒，
     * 那会变成「刚发出去就告诉你快到期了」。
     */
    if (expiresAt - now > reminderLeadMs(row.retentionHours)) continue;

    remindedIds.add(row.id);
    // 两个通道各自独立try：一个失败不该拖累另一个，更不该让巡检这一轮崩掉
    if (config.mail.enabled) {
      try {
        await notifyExpiryReminder(mail, repos, row);
      } catch (err) {
        logger.warn('expiry reminder failed', {
          channel: 'mail',
          transferId: row.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (config.webPush.enabled) {
      try {
        await push.notifyExpiry({
          senderId: row.senderId,
          code: row.code,
          remainingText: formatRemaining(row.expiresAt),
        });
      } catch (err) {
        logger.warn('expiry reminder failed', {
          channel: 'push',
          transferId: row.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // service 参数保留：后续若要把提醒记录落库（当前是内存集合），可以从这里复用服务
  void service;
}

export function stopExpirySweeper() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  resetExpiryIndex();
  remindedIds.clear();
  ticks = 0;
}
