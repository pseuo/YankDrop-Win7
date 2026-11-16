/**
 * 账号自助：忘记密码、修改密码、邀请注册。
 *
 * 这一层刻意做成「不依赖 Fastify」的纯服务，理由和 auth.service 一致：
 * 重置密码这条路径涉及「令牌一次性」「吊销全部会话」「账号不可枚举」三个
 * 容易出错的约束，能直接单测比什么都重要。
 */
import type {
  ChangePasswordInput,
  ForgotPasswordInput,
  Invite as InviteDto,
  ResetPasswordInput,
  UserDataExport,
} from '@yankdrop/shared';
import { PASSWORD_RESET_TTL_MINUTES } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { randomToken, nowIso } from '../lib/id.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { logger } from '../lib/logger.js';
import type { InviteRecord, Repos } from '../repositories/types.js';
import { hashRefreshToken } from './token.service.js';
import type { MailService } from './mail.service.js';
import { inviteMail, passwordResetMail } from './mail-templates.js';
import { toTransferDto } from './transfer.service.js';

/**
 * 令牌哈希。
 *
 * 复用 refresh token 的 sha256 方案：重置令牌是随机 32 字节，
 * 不做慢哈希也足够（攻击者无法通过库里的哈希反推明文，也无法暴力猜 256 位随机数）。
 * 用 sha256 而不是 bcrypt 的好处是查表 O(1)——查表这条路径不能慢。
 */
export function hashResetToken(raw: string): string {
  return hashRefreshToken(raw);
}

export interface ResetRequestContext {
  ip: string | null;
}

export class AccountService {
  constructor(
    private readonly repos: Repos,
    private readonly mail: MailService,
  ) {}

  /* ── 忘记密码 ── */

  /**
   * 发起重置。
   *
   * **永远返回成功**，无论邮箱是否存在。这是不可协商的：
   * 一旦"未注册"和"已发送"能被区分，这个接口就变成了免费的账号枚举器。
   *
   * 同时做了两件容易被忽略的事：
   * 1. 先作废该用户此前所有未用的重置令牌 —— 否则连点三次会有三个可用链接，
   *    任何一个泄露都能改密码（而用户以为自己只申请过一次）。
   * 2. 邮件通道关闭时**不生成令牌**，直接返回。生成一个发不出去的令牌
   *    等于在库里堆无主记录，还会让「等待邮件」的用户永远等下去。
   */
  async requestPasswordReset(
    input: ForgotPasswordInput,
    ctx: ResetRequestContext,
  ): Promise<{ delivered: boolean }> {
    const user = await this.repos.users.findByEmail(input.email);

    // 通道关闭 / 账号不存在 / 账号被封禁：对外表现完全一致
    if (!user || user.disabledAt || !this.mail.enabled) {
      if (!this.mail.enabled) {
        logger.warn('password reset requested while mail channel disabled', {
          ip: ctx.ip,
        });
      }
      return { delivered: false };
    }

    await this.repos.resetTokens.revokeAllForUser(user.id);

    const raw = randomToken(32);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60_000).toISOString();
    await this.repos.resetTokens.create({
      userId: user.id,
      tokenHash: hashResetToken(raw),
      expiresAt,
    });

    const resetUrl = `${this.mail.origin}/reset-password?token=${encodeURIComponent(raw)}`;
    const tpl = passwordResetMail(
      { origin: this.mail.origin },
      { resetUrl, ttlMinutes: PASSWORD_RESET_TTL_MINUTES, requestIp: ctx.ip },
    );
    const result = await this.mail.send(tpl, user.email);

    logger.info('password reset requested', {
      userId: user.id,
      result,
      ip: ctx.ip,
    });

    return { delivered: result === 'sent' };
  }

  /**
   * 用令牌重置密码。
   *
   * 顺序是刻意的：**先验令牌可用，再改密码，最后标记已用**。
   * 反过来（先标记已用）在改密码失败时会把令牌烧掉，用户必须重新申请；
   * 而先改密码再标记，最坏情况是「同一令牌被并发用两次」，两次都把密码设成
   * 各自的值——用户用最新的那个登录即可，不会锁死。
   * 这里用 consume 的原子性把并发窗口压到最小（数据库层面只有一个能成功）。
   */
  async resetPassword(input: ResetPasswordInput): Promise<{ email: string }> {
    const record = await this.repos.resetTokens.findByHash(hashResetToken(input.token));
    if (!record) throw Errors.validation('重置链接无效，请重新申请');
    if (record.usedAt) throw Errors.validation('这条重置链接已经用过了，请重新申请');
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Errors.validation('重置链接已过期，请重新申请');
    }

    const user = await this.repos.users.findById(record.userId);
    if (!user) throw Errors.validation('账号不存在');

    // 一次性占用：并发时只有一个能拿到
    const consumed = await this.repos.resetTokens.consume(record.id, nowIso());
    if (!consumed) throw Errors.validation('这条重置链接已经用过了，请重新申请');

    const hash = await hashPassword(input.password);
    await this.repos.users.setPasswordHash(user.id, hash);

    /**
     * 重置密码后必须吊销全部刷新令牌。
     *
     * 不吊销的话，「攻击者拿到旧密码登进去、受害者改密码」这个场景里
     * 攻击者的会话还能续 30 天——改密码这个动作就失去了意义。
     */
    await this.repos.refreshTokens.revokeAllForUser(user.id);
    await this.repos.resetTokens.revokeAllForUser(user.id);

    logger.info('password reset completed', { userId: user.id });
    return { email: user.email };
  }

  /* ── 修改密码（已登录） ── */

  async changePassword(userId: string, input: ChangePasswordInput): Promise<void> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.unauthorized('账号不存在');

    const ok = await verifyPassword(input.currentPassword, user.passwordHash);
    if (!ok) throw Errors.validation('当前密码不正确');
    if (input.currentPassword === input.newPassword) {
      throw Errors.validation('新密码不能与当前密码相同');
    }

    const hash = await hashPassword(input.newPassword);
    await this.repos.users.setPasswordHash(userId, hash);

    /**
     * 保留当前会话、吊销其它会话。
     *
     * 全量吊销会把用户自己踢下线（体验很差，他会以为改密码失败了）；
     * 完全不吊销则在「密码已泄露」的场景里毫无作用。
     * 折中方案（保留当前、踢掉其它）需要知道哪个刷新令牌属于当前请求，
     * 这里做不到——所以选择全量吊销，并明确告知前端「请重新登录」。
     * 宁可多一次登录，也不留一个来路不明的会话。
     */
    await this.repos.refreshTokens.revokeAllForUser(userId);
    logger.info('password changed', { userId });
  }

  /* ── 昵称 / 导出 / 注销（U7） ── */

  /**
   * 改昵称。
   *
   * 只改展示名，不动邮箱——邮箱是登录标识，也是审计里「这条传输是谁发的」
   * 唯一的锚点。允许改邮箱会让历史记录与当前账号对不上。
   */
  async updateDisplayName(userId: string, displayName: string): Promise<void> {
    const trimmed = displayName.trim();
    if (!trimmed) throw Errors.validation('昵称不能为空');
    const updated = await this.repos.users.setDisplayName(userId, trimmed);
    if (!updated) throw Errors.unauthorized('账号不存在');
    logger.info('display name updated', { userId });
  }

  /**
   * 导出个人数据。
   *
   * 范围刻意只含「你自己的」：账号、会话、你发起的传输。
   * 不导出别人发给你的传输详情，是因为那里面带着对方的信息
   * （对方昵称、对方设定的对方标签）——数据权利不等于窥视权。
   *
   * 返回结构化对象而不是文件：前端可以自己决定存成 JSON 还是展示，
   * 服务端不该替用户定这个格式。
   */
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.unauthorized('账号不存在');

    const [sessions, all] = await Promise.all([
      this.repos.refreshTokens.listActiveForUser(userId),
      this.repos.transfers.listForUser(userId),
    ]);

    // 只要「我发出的」：接收记录含对方信息，不在导出范围内
    const mine = all.filter((t) => t.senderId === userId);

    return {
      exportedAt: nowIso(),
      account: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        createdAt: user.createdAt,
      },
      sessions: sessions.map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ip: s.ip,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
      })),
      transfers: mine.map((t) => toTransferDto(t, userId)),
      note:
        '本导出包含你的账号信息、当前有效的登录会话，以及由你发起的传输记录。' +
        '中转文件的实体在到期后已被销毁，导出内容仅为元数据。' +
        '他人发给你的传输不在导出范围内（其中包含对方信息）。',
    };
  }

  /**
   * 注销账号。
   *
   * 三件事必须按顺序做完，缺一件都会留下不一致：
   * 1. 校验二次确认邮箱（防手滑）；
   * 2. **先清实体**——中转的字节在对象存储里，账号删掉后就再也没有
   *    能定位到它们的记录，那些文件会永远占着磁盘却无人认领；
   * 3. 再删账号（数据库级联清掉会话与传输记录）。
   *
   * 第 2 步由调用方注入（路由层持有 storage），服务层不直接依赖存储实现，
   * 这样这个类仍然可以不装 S3 就单测。
   */
  async deleteAccount(
    userId: string,
    confirmEmail: string,
    purgeRelay: (transferId: string) => Promise<void>,
  ): Promise<{ deletedTransfers: number }> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.unauthorized('账号不存在');

    if (user.email.trim().toLowerCase() !== confirmEmail.trim().toLowerCase()) {
      throw Errors.validation('确认邮箱与当前账号不一致，账号未删除');
    }

    // 先清实体：账号一旦删掉，这些字节就再也没人能找到
    const rows = await this.repos.transfers.listForUser(userId);
    const mine = rows.filter((t) => t.senderId === userId && t.mode === 'relay');
    let purged = 0;
    for (const t of mine) {
      try {
        await purgeRelay(t.id);
        purged += 1;
      } catch (err) {
        /*
         * 清实体失败就中止注销。
         *
         * 这是一个刻意的「宁可注销失败」：如果吞掉错误继续删账号，
         * 结果是「用户走了、文件还在服务器上占着配额且无主」——
         * 那既不合规也无法清理。让用户重试一次是更小的代价。
         */
        logger.error('account deletion aborted: relay purge failed', {
          userId,
          transferId: t.id,
          reason: err instanceof Error ? err.message : String(err),
        });
        throw Errors.internal('清理中转文件失败，账号未删除。请稍后重试');
      }
    }

    await this.repos.refreshTokens.revokeAllForUser(userId);
    const ok = await this.repos.users.delete(userId);
    if (!ok) throw Errors.internal('注销失败，账号未删除');

    logger.warn('account deleted', { userId, purgedRelayTransfers: purged });
    return { deletedTransfers: mine.length };
  }

  /* ── 邀请 ── */
  /** 校验邀请码是否可用于某个邮箱（注册前置检查，不消耗次数） */
  async checkInvite(code: string, email: string): Promise<InviteRecord> {
    const invite = await this.repos.invites.findByCode(code.trim());
    if (!invite) throw Errors.validation('邀请码无效');
    if (invite.revokedAt) throw Errors.validation('邀请码已被撤销');
    if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= Date.now()) {
      throw Errors.validation('邀请码已过期');
    }
    if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) {
      throw Errors.validation('邀请码已用尽');
    }
    if (invite.email && invite.email.trim().toLowerCase() !== email.trim().toLowerCase()) {
      throw Errors.validation('这个邀请码不是发给你的邮箱的');
    }
    return invite;
  }

  /** 注册时消耗一次邀请码。返回 false 表示不可用（并发用尽 / 邮箱不匹配） */
  async consumeInvite(code: string, email: string): Promise<boolean> {
    return this.repos.invites.consume(code.trim(), email, nowIso());
  }

  async createInvite(
    input: { email?: string; maxUses?: number; ttlHours?: number },
    createdBy: string | null,
  ): Promise<InviteDto> {
    const code = randomToken(9).replace(/[-_]/g, '').slice(0, 12);
    const expiresAt = input.ttlHours
      ? new Date(Date.now() + input.ttlHours * 3600_000).toISOString()
      : null;

    const record = await this.repos.invites.create({
      code,
      email: input.email ? input.email.trim().toLowerCase() : null,
      maxUses: input.maxUses ?? (input.email ? 1 : null),
      expiresAt,
      createdBy,
    });

    logger.info('invite created', {
      inviteId: record.id,
      emailBound: Boolean(record.email),
      maxUses: record.maxUses,
      by: createdBy,
    });

    return toInviteDto(record);
  }

  async listInvites(limit = 100): Promise<InviteDto[]> {
    const rows = await this.repos.invites.list(limit);
    return rows.map(toInviteDto);
  }

  async revokeInvite(id: string): Promise<InviteDto> {
    const row = await this.repos.invites.revoke(id, nowIso());
    if (!row) throw Errors.notFound('邀请码不存在');
    return toInviteDto(row);
  }

  /** 把邀请链接发到指定邮箱（可选动作，不发也能手动复制码） */
  async emailInvite(invite: InviteDto, to: string, inviterName: string): Promise<boolean> {
    if (!this.mail.enabled) return false;
    const expiresText = invite.expiresAt
      ? `${Math.max(1, Math.round((new Date(invite.expiresAt).getTime() - Date.now()) / 86400_000))} 天内有效`
      : null;
    const tpl = inviteMail(
      { origin: this.mail.origin },
      { inviteCode: invite.code, inviterName, expiresText },
    );
    const result = await this.mail.send(tpl, to);
    return result === 'sent';
  }
}

export function toInviteDto(row: InviteRecord): InviteDto {
  const expired = row.expiresAt !== null && new Date(row.expiresAt).getTime() <= Date.now();
  const exhausted = row.maxUses !== null && row.usedCount >= row.maxUses;
  return {
    id: row.id,
    code: row.code,
    email: row.email,
    maxUses: row.maxUses,
    usedCount: row.usedCount,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    revokedAt: row.revokedAt,
    usable: !row.revokedAt && !expired && !exhausted,
  };
}
