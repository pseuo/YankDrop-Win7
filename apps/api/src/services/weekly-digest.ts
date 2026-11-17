/**
 * 用量周报（C 组）。
 *
 * ## 为什么周报值得做，而不是「后台已经有看板了」
 *
 * 看板回答的是「全站今天怎么样」——那是运营视角。
 * 周报回答的是「**我这周发了多少、有没有人取走**」——那是使用者视角。
 * 两者不能互相替代：绝大多数人一辈子不会打开后台，但每个人都看得懂一封信。
 *
 * ## 三条设计约束
 *
 * 1. **只统计发送方视角**。收到的东西不需要提醒（已经到手了），
 *    而「发了多少、被取走多少」是唯一值得每周重复一遍的信息。
 * 2. **一个自然周**（周一 00:00 UTC 起算），不是「最近 7 天」。
 *    滚动窗口会让同一封邮件里的数字与上周重叠一天，同一个事实在两个尺度上
 *    永远对不上——而那是最容易被用户抓住的错。
 * 3. **没有活动就不发**。零数据的周报是一封纯噪音邮件，
 *    发三轮之后用户会退订，而退订是不可逆的。
 */
import { formatBytes, type WeeklyUsage } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Repos, UserRecord } from '../repositories/types.js';
import type { MailService } from './mail.service.js';
import { weeklyDigestMail } from './mail-templates.js';

/**
 * 计算「上一自然周」的窗口。
 *
 * 用**自然周**而不是「最近 7 天」：滚动窗口会让相邻两周重叠一天，
 * 于是「本周 12 条、上周 12 条」而总数只有 20 条——同一封信里的数字互相矛盾。
 *
 * 返回左闭右开 [from, to)。
 */
export function lastWeekWindow(nowMs: number): { from: string; to: string } {
  const now = new Date(nowMs);

  /*
   * 先归到「本周一 00:00 UTC」。
   *
   * 用 UTC 而不是本地时区：服务端在容器里通常是 UTC，而用户分布在不同时区。
   * 选一个全局一致的边界，比「每个用户按自己的时区切」更容易解释——
   * 后者的后果是「为什么我的周报里少了一条昨天发的」这类永远说不清的问题。
   */
  const dow = now.getUTCDay(); // 0=周日
  const daysSinceMonday = (dow + 6) % 7;
  const thisMonday = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysSinceMonday,
  );

  const week = 7 * 24 * 3600_000;
  return {
    from: new Date(thisMonday - week).toISOString(),
    to: new Date(thisMonday).toISOString(),
  };
}

/** 算「本周是否已经发过」。判重口径与仓储的查询条件必须一致 */
export function digestDue(
  user: Pick<UserRecord, 'weeklyDigestEnabled' | 'weeklyDigestSentAt'>,
  windowFromIso: string,
): boolean {
  if (!user.weeklyDigestEnabled) return false;
  if (!user.weeklyDigestSentAt) return true;
  // 上次发送早于本窗口起点 → 这一周还没发过
  return new Date(user.weeklyDigestSentAt).getTime() < new Date(windowFromIso).getTime();
}

export class WeeklyDigestService {
  constructor(
    private readonly repos: Repos,
    private readonly mail: MailService,
  ) {}

  /**
   * 跑一轮周报。
   *
   * 由巡检任务在「周一 9 点」的窗口里调用；`force` 供测试与手动补发使用。
   *
   * 分批（limit）而不是一次全发：订阅者数量不可预知，
   * 一次几百封同步 SMTP 会把这一轮巡检拖到分钟级，
   * 而巡检本身还背着「清理过期文件」的职责。
   */
  async run(options: {
    nowMs?: number;
    limit?: number;
    force?: boolean;
    /** 只发给这一个账号（设置页「发一封给我看看」用） */
    onlyUserId?: string;
  } = {}): Promise<{ window: { from: string; to: string }; sent: number; skipped: number }> {
    const nowMs = options.nowMs ?? Date.now();
    const window = lastWeekWindow(nowMs);
    const limit = options.limit ?? 200;

    if (!this.mail.enabled) {
      // 通道没开就不要假装跑过：调用方据此决定要不要打时间戳
      return { window, sent: 0, skipped: 0 };
    }

    const targets = options.onlyUserId
      ? [await this.repos.users.findById(options.onlyUserId)].filter(
          (u): u is UserRecord => u !== null,
        )
      : await this.repos.users.listWeeklyDigestTargets(window.from, limit);

    let sent = 0;
    let skipped = 0;

    for (const user of targets) {
      // 单发模式跳过判重（用户明确点了一次「发给我看看」）
      if (!options.force && !options.onlyUserId && !digestDue(user, window.from)) {
        skipped += 1;
        continue;
      }

      try {
        const agg = await this.repos.transfers.usageForSender(user.id, window.from, window.to);
        // 聚合结果 + 窗口拼成完整视图：窗口属于「这一封信」而不是「这个账号」
        const usage: WeeklyUsage = { ...agg, from: window.from, to: window.to };

        /*
         * 零活动不发。
         *
         * 一封「你这周发了 0 个文件」的邮件是纯噪音，发三轮之后用户会退订，
         * 而退订是不可逆的——用一个空报表换掉一个真实用户，代价明显不对等。
         * 例外是显式单发（用户自己要看的），那种情况必须发，哪怕是 0。
         */
        if (!options.onlyUserId && usage.created === 0) {
          skipped += 1;
          // 仍然打时间戳：否则「这周没活动」的账号会每周被重新捞出来算一次
          await this.repos.users.markWeeklyDigestSent(user.id, new Date(nowMs).toISOString());
          continue;
        }

        const tpl = weeklyDigestMail(
          { origin: this.mail.origin },
          {
            displayName: user.displayName || user.email,
            window,
            usage,
            usageText: formatUsage(usage),
          },
        );

        const result = await this.mail.send(tpl, user.email);
        if (result === 'sent') {
          sent += 1;
          /*
           * 预览（onlyUserId）**不写** lastSentAt。
           *
           * 预览是「让我看看它长什么样」，不是「本周那封已经发了」。
           * 落下去的直接后果是：用户点了预览，然后本周真的收不到周报——
           * 而他会以为是功能坏了，或者干脆忘了自己点过。
           */
          if (!options.onlyUserId) {
            await this.repos.users.markWeeklyDigestSent(user.id, new Date(nowMs).toISOString());
          }
          logger.info('weekly digest sent', { userId: user.id, preview: Boolean(options.onlyUserId) });
        } else {
          /*
           * 发失败**不打时间戳**。
           *
           * 打了就等于「这封信已经发过了」，而它其实没发出去——
           * 用户会永久缺失这一周，而运维再也看不到这条待补发的记录。
           */
          logger.warn('weekly digest send failed', { userId: user.id, result });
        }
      } catch (err) {
        logger.warn('weekly digest skipped', {
          userId: user.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { window, sent, skipped };
  }

  /**
   * 现在是「该发周报」的时间窗吗。
   *
   * 判据是「周一 9 点后的第一个巡检轮次」——用 `>=` 而不是 `===`：
   * 巡检每分钟跑一次，进程可能在 9:00 那一刻恰好重启，
   * 而 `=== '09:00'` 会让这一周整批漏发。判重由 `markWeeklyDigestSent` 兜底，
   * 所以「窗口放宽」不会导致重复发送。
   */
  static inSendWindow(nowMs: number): boolean {
    const now = new Date(nowMs);
    // getUTCDay：0=周日。周一 = 1
    if (now.getUTCDay() !== 1) return false;
    return now.getUTCHours() >= 9;
  }
}

/** 把聚合数字格式化成邮件里用的几行文本（纯文本主版本，HTML 复用同一份数据） */
export function formatUsage(usage: WeeklyUsage): {
  relayBytesText: string;
  directBytesText: string;
  pickupRateText: string;
  successRateText: string;
} {
  const total = usage.relayBytes + usage.directBytes;
  return {
    relayBytesText: formatBytes(usage.relayBytes),
    directBytesText: formatBytes(usage.directBytes),
    /*
     * 取件率与成功率都**显式处理分母为 0**：
     * 0/0 不是 0%，它是「没有可算的东西」。显示成 0% 会让用户
     * 以为「我发的东西全都没人取」，而实际上他这周一条都没发成功。
     */
    pickupRateText:
      usage.completedForPickup > 0
        ? `${Math.round((usage.pickedUp / usage.completedForPickup) * 100)}%`
        : '—',
    successRateText:
      usage.created > 0 ? `${Math.round((usage.completed / usage.created) * 100)}%` : '—',
  };
}

/** 站点根地址：周报里的链接与其它邮件保持同一口径 */
export function digestOrigin(mail: MailService): string {
  return config.http.publicOrigin ?? mail.origin;
}
