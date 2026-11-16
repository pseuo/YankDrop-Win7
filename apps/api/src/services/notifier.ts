/**
 * 通知编排。
 *
 * 与 MailService 的分工：
 * - MailService 只管「把一封信按 SMTP 发出去」
 * - Notifier 管「什么时候该发什么、发给谁、要不要发」
 *
 * 这样拆的原因是两类失败的性质完全不同：
 * SMTP 失败是传输层问题（重试可能有用），而「该不该发」是业务判断
 * （对方已取件了还发到期提醒，就是纯噪音）。
 */
import { formatBytes, formatRemaining, type Transfer } from '@yankdrop/shared';
import { logger } from '../lib/logger.js';
import type { Repos, TransferRecord } from '../repositories/types.js';
import type { MailService } from './mail.service.js';
import { expiryReminderMail, pickupInviteMail, pickupReceiptMail, reportReceiptMail } from './mail-templates.js';

/**
 * 取件通知（发给收件人）。
 *
 * 只在「填了收件邮箱」时调用，且只在创建时发一次。
 * 不做「对方已取件就不发」的判断——通知的意义就是让他知道有东西在等。
 */
export async function notifyPickup(
  mail: MailService,
  input: { senderName: string; recipientEmail: string; transfer: Transfer },
): Promise<void> {
  if (!mail.enabled) return;
  const { transfer } = input;

  /**
   * 直传没有过期时间，邮件里不能编一个出来。
   * 这类传输的「有效期」取决于发送方是否还开着页面，如实写「以对方页面关闭为准」，
   * 比写一个假的 6 小时更诚实。
   */
  const expiresText = transfer.expiresAt
    ? formatRemaining(transfer.expiresAt)
    : '发送方页面关闭后失效';

  const tpl = pickupInviteMail(
    { origin: mail.origin },
    {
      senderName: input.senderName,
      code: transfer.code,
      fileCount: transfer.files.length,
      totalBytesText: formatBytes(transfer.totalBytes),
      expiresText,
      // A2：用户的留言原样带进信里（模板负责转义）
      note: transfer.note,
      // A1：定向链接必须提前说清「要用哪个邮箱登录」，否则对方打开就是 404
      recipientOnly: transfer.recipientOnly,
      recipientEmail: transfer.recipientEmail,
    },
  );

  const result = await mail.send(tpl, input.recipientEmail);
  logger.info('pickup notification', {
    transferId: transfer.id,
    result,
    channel: transfer.mode,
  });
}

/**
 * 取件回执（发给发送方）。
 *
 * 只在**第一次**被取件时发：downloadCount 每次下载都会涨，
 * 每次都发的话，一个多文件传输（用户逐个点下载）能刷出十几封信。
 */
export async function notifyReceipt(
  mail: MailService,
  repos: Repos,
  input: { transferId: string; recipientLabel: string },
): Promise<void> {
  if (!mail.enabled) return;

  const row = await repos.transfers.findById(input.transferId);
  if (!row) return;

  const sender = await repos.users.findById(row.senderId);
  if (!sender) return;

  const tpl = pickupReceiptMail(
    { origin: mail.origin },
    {
      recipientLabel: input.recipientLabel,
      code: row.code,
      fileCount: row.files.length,
    },
  );

  const result = await mail.send(tpl, sender.email);
  logger.info('pickup receipt', { transferId: row.id, result });
}

/**
 * 到期前提醒（发给发送方）。
 *
 * 由巡检任务在「快到点且从未被取件」时触发。
 * 两个条件缺一不可：
 * - 已被取件的不提醒（东西到手了，提醒只是噪音）
 * - 只在临近到期时提醒（太早提醒等于催办，用户会忽略）
 *
 * 这里的「临近」不写死 1 小时：档位化之后有 1 小时档，
 * 固定提前 1 小时会变成「刚发出去就提醒快到期了」。
 * 实际提前量由调用方按档位算（见 expiry-sweeper 的 reminderLeadMs）。
 *
 * 幂等由调用方保证（一次性标记，见 expiry-sweeper 的注释）。
 */
export async function notifyExpiryReminder(
  mail: MailService,
  repos: Repos,
  row: TransferRecord,
): Promise<boolean> {
  if (!mail.enabled) return false;
  if (row.firstDownloadedAt) return false;
  if (!row.expiresAt) return false;
  // 中转才有「到期销毁」，局域网房间的到期只是「见个面」的凭据过期，提醒没有意义
  if (row.mode !== 'relay') return false;

  const sender = await repos.users.findById(row.senderId);
  if (!sender) return false;

  const tpl = expiryReminderMail(
    { origin: mail.origin },
    {
      code: row.code,
      fileCount: row.files.length,
      remainingText: formatRemaining(row.expiresAt),
    },
  );

  const result = await mail.send(tpl, sender.email);
  logger.info('expiry reminder', { transferId: row.id, result });
  return result === 'sent';
}

/**
 * 举报处置回执（A3）。
 *
 * 三个「不发」的条件，缺一个就会变成骚扰或泄露：
 * 1. 邮件通道没开 → 不发（不能假装发了）
 * 2. 举报人没留邮箱 → 不发（他说了不想被联系）
 * 3. 已经发过 → 不发（处置可改判，改判不应该再发一封信）
 *
 * 返回是否真的发出去了，供调用方决定要不要打时间戳——
 * 发失败就不能标记为「已通知」，否则运维再也看不到这条待补发的记录。
 */
export async function notifyReportReceipt(
  mail: MailService,
  input: {
    /** 举报人留的邮箱 */
    contactEmail: string | null;
    /** 被举报内容的接收码（让举报人知道这封信对应哪一件） */
    code: string;
    status: 'resolved' | 'rejected' | 'reviewing';
    resolution: string | null;
  },
): Promise<boolean> {
  if (!mail.enabled) return false;
  if (!input.contactEmail) return false;

  const tpl = reportReceiptMail(
    { origin: mail.origin },
    { code: input.code, status: input.status, resolution: input.resolution },
  );

  const result = await mail.send(tpl, input.contactEmail);
  logger.info('report receipt', { code: input.code, status: input.status, result });
  return result === 'sent';
}
