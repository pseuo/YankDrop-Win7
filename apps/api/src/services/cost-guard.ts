/**
 * 中转成本告警（O3）。
 *
 * 存在理由：配额本来就是「防止有人把服务器当网盘」的机制，
 * 但在引入告警之前，这件事只能在事后翻后台时被发现——
 * 而那时候磁盘可能已经写满了。配额是**闸门**，告警是**刹车灯**，
 * 两者缺一不可。
 *
 * 三条设计约束：
 *
 * 1. **阈值 0 = 关闭**。小规模部署里「占用到 5 GB 就报警」是纯噪音，
 *    而告警一旦成为噪音，真出事时就不会有人看。
 * 2. **去重**。同一档告警在一小时内只发一次。
 *    巡检每分钟醒一次，不去重的话一天 1440 封信——收件箱会先把这条通道废掉。
 * 3. **告警不是动作**。它不改配额、不封账号、不作废传输。
 *    自动处置在成本场景下极容易误伤（某个同事正常传了个大文件），
 *    先把「知情」这件事做对，再谈自动化。
 */
import { formatBytes } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Repos } from '../repositories/types.js';
import type { MailService } from './mail.service.js';
import { costAlertMail } from './mail-templates.js';

/** 同一档告警的静默期 */
const SILENCE_MS = 60 * 60_000;

type Level = 'warn' | 'critical';

interface AlertState {
  level: Level;
  at: number;
}

/** 按「告警维度 + 级别」记住上次发送时刻 */
const lastSent = new Map<string, AlertState>();

/**
 * 阈值分级（纯函数，便于单测与复用）。
 *
 * 抽出来而不是内联在 maybeAlertCost 里的原因：这段逻辑是「什么时候该吵」的
 * 全部定义，而它依赖的输入（占用、阈值）在测试里很容易伪造，依赖的环境变量却很难。
 * 把它做成纯函数，等于把「阈值语义」从「配置加载」里分离出来。
 *
 * @returns null 表示不告警（阈值未启用或水位未达 80%）
 */
export function classifyUsage(
  inUse: number,
  warnBytes: number,
): { level: Level; ratio: number } | null {
  if (warnBytes <= 0) return null;
  const ratio = inUse / warnBytes;
  if (ratio >= 1) return { level: 'critical', ratio };
  if (ratio >= 0.8) return { level: 'warn', ratio };
  return null;
}

/**
 * 静默期判定（纯函数）。
 *
 * 升级为 critical 时**立即放行**：那说明情况在恶化，
 * 如果因为「一小时前刚发过 warn」而压住它，等到的就是一封「已经满了」的信。
 */
export function allowSend(
  prev: AlertState | undefined,
  level: Level,
  now: number,
  silenceMs = SILENCE_MS,
): boolean {
  if (!prev) return true;
  if (level === 'critical' && prev.level !== 'critical') return true;
  return now - prev.at > silenceMs;
}

/**
 * 检查阈值并（必要时）发告警。
 *
 * 返回本次是否真的发了信，便于测试断言——而不是靠日志去猜。
 */
export async function maybeAlertCost(repos: Repos, mail: MailService): Promise<boolean> {
  const { totalWarnBytes, userWarnBytes, alertTo } = config.costGuard;
  if (totalWarnBytes <= 0 && userWarnBytes <= 0) return false;

  const cost = await repos.transfers.cost(new Date().toISOString(), userWarnBytes);
  const now = Date.now();

  /* ── 全局占用 ── */
  if (totalWarnBytes > 0) {
    const verdict = classifyUsage(cost.relayInUse, totalWarnBytes);

    if (verdict && allowSend(lastSent.get('global'), verdict.level, now)) {
      const { level, ratio } = verdict;
      const lines = [
        { label: '当前中转占用', value: formatBytes(cost.relayInUse) },
        { label: '告警阈值', value: formatBytes(totalWarnBytes) },
        { label: '水位', value: `${Math.round(ratio * 1000) / 10}%` },
        { label: '越线账号数', value: String(cost.breachedUsers) },
      ];
      const headline =
        level === 'critical'
          ? `中转占用已达告警阈值（${formatBytes(cost.relayInUse)}）`
          : `中转占用已达阈值的 ${Math.round(ratio * 100)}%`;

      await dispatch('global', mail, level, headline, lines, alertTo);
      return true;
    }
  }

  /* ── 单账号越线 ── */
  if (userWarnBytes > 0 && cost.breachedUsers > 0) {
    if (allowSend(lastSent.get('per-user'), 'warn', now)) {
      const lines = [
        { label: '越线账号数', value: String(cost.breachedUsers) },
        { label: '单账号阈值', value: formatBytes(userWarnBytes) },
        { label: '全局中转占用', value: formatBytes(cost.relayInUse) },
      ];
      await dispatch(
        'per-user',
        mail,
        'warn',
        `有 ${cost.breachedUsers} 个账号的未过期中转占用超过 ${formatBytes(userWarnBytes)}`,
        lines,
        alertTo,
      );
      return true;
    }
  }

  return false;
}

async function dispatch(
  key: string,
  mail: MailService,
  level: Level,
  headline: string,
  lines: Array<{ label: string; value: string }>,
  recipients: string[],
): Promise<void> {
  // 先登记再发送：发送本身可能超时或抛错，而静默期必须在两种情况下都生效
  lastSent.set(key, { level, at: Date.now() });

  /**
   * 没配收件人时只记日志。
   *
   * 这不是「静默失败」：日志里是 error 级别且带完整数值，
   * 有日志采集的部署能直接对接到任意告警平台。
   * 强制要求配 ALERT_EMAIL_TO 才能启用阈值，会让「只想先观察一下」的人放弃配置。
   */
  if (!mail.enabled || recipients.length === 0) {
    logger.warn('cost threshold breached (no alert recipient configured)', {
      level,
      headline,
      ...Object.fromEntries(lines.map((l) => [l.label, l.value])),
    });
    return;
  }

  const tpl = costAlertMail({ origin: mail.origin }, { level, headline, lines });
  const results = await mail.sendMany(tpl, recipients);
  logger.warn('cost alert dispatched', {
    level,
    recipients: recipients.length,
    sent: results.filter((r) => r === 'sent').length,
  });
}

/** 供测试重置静默状态 */
export function resetCostGuardState() {
  lastSent.clear();
}
