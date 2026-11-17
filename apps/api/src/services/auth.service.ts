/**
 * 认证服务：注册、登录、刷新、登出、会话管理。
 * 不依赖 Fastify 的请求对象，输入输出都是纯数据，便于单测。
 */
import type { AuthResponse, LoginInput, RegisterInput, User } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { logger } from '../lib/logger.js';
import type { Repos } from '../repositories/types.js';
import {
  createRefreshTokenValue,
  hashRefreshToken,
  refreshExpiry,
  signAccessToken,
} from './token.service.js';
import type { AccountService } from './account.service.js';

export interface SessionContext {
  userAgent: string | null;
  ip: string | null;
}

/** 轮转宽限期：并发刷新在此窗口内视为竞争而非泄露 */
const ROTATION_GRACE_MS = 15_000;

export interface AuthResult {
  response: AuthResponse;
  refreshToken: string;
}

function toPublicUser(row: {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
  /** 可选：调用点没查这一列时按「没有永久权限」处理（安全的一侧） */
  canUploadPermanent?: boolean;
}): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    createdAt: row.createdAt,
    /*
     * 目前用户表只有 self-registered 一种来源。
     * 保留这两个字段是为了让「匿名影子账号」这条路在类型层面已经打通：
     * 一旦打开 ANON_SEND_ENABLED，只需要在创建时带上 kind，不必再改契约。
     */
    kind: 'member',
    expiresAt: null,
    /** 前端据此决定「永久保存」这一档要不要显示 */
    canUploadPermanent: row.canUploadPermanent ?? false,
  };
}

export class AuthService {
  constructor(
    private readonly repos: Repos,
    /**
     * 账号自主服务（可选）。只有需要邀请码校验时才用到；
     * 不传就退化为「不需要邀请码」，与引入邀请前行为一致。
     */
    private readonly account?: AccountService,
  ) {}

  /**
   * 注册。
   *
   * 邀请码策略：
   * - `inviteRequired` 为 true 时必须带码，且**先校验再建用户**——
   *   反过来会出现「用户建好了、邀请码用不成」的半成品账号。
   * - 即便不强制，只要带了码就一定要校验：用户以为自己是用邀请进来的，
   *   实际邀请码失效却没人告诉他，比直接拒绝更糟。
   */
  async register(
    input: RegisterInput,
    ctx: SessionContext,
    opts?: { inviteCode?: string; inviteRequired?: boolean },
  ): Promise<AuthResult> {
    const inviteCode = opts?.inviteCode?.trim();
    const inviteRequired = opts?.inviteRequired ?? false;

    if (inviteRequired && !inviteCode) {
      throw Errors.forbidden('当前仅限受邀注册，请使用邀请链接进入');
    }

    const existing = await this.repos.users.findByEmail(input.email);
    if (existing) throw Errors.conflict('该邮箱已注册，请直接登录');

    if (inviteCode) {
      if (!this.account) throw Errors.unavailable('邀请码校验未启用');
      // 先检查（不消耗），把「码无效」这类问题挡在建用户之前
      await this.account.checkInvite(inviteCode, input.email);
    }

    const passwordHash = await hashPassword(input.password);
    const user = await this.repos.users.create({
      email: input.email,
      displayName: input.displayName,
      passwordHash,
    });

    /**
     * 建完用户再消耗邀请码。
     *
     * 顺序在「检查」之后、「发会话」之前：消耗失败（并发被抢光）时把刚建的用户
     * 停用掉并报错，比留下一个「注册成功但没用掉邀请码」的账号更干净。
     * 这里的窗口极小（同一码被两个请求同时抢），但代价是一致性，值得防。
     */
    if (inviteCode && this.account) {
      const consumed = await this.account.consumeInvite(inviteCode, input.email);
      if (!consumed) {
        await this.repos.users.setDisabled(user.id, new Date().toISOString());
        throw Errors.conflict('邀请码在注册过程中被用完或已失效，请联系邀请人重新发送');
      }
      logger.info('register with invite', { userId: user.id });
    }

    return this.issueSession(user, ctx);
  }

  async login(input: LoginInput, ctx: SessionContext): Promise<AuthResult> {
    const user = await this.repos.users.findByEmail(input.email);
    // 用户不存在与密码错误返回同一提示，避免账号枚举
    if (!user) throw Errors.unauthorized('邮箱或密码不正确');

    const ok = await verifyPassword(input.password, user.passwordHash);
    if (!ok) throw Errors.unauthorized('邮箱或密码不正确');

    /**
     * 封禁检查放在密码校验之后。
     * 反过来会让「这个账号被停用了」变成一次免费的账号枚举信号：
     * 输错密码也能知道账号存在。先验密码，再用「已停用」提示，信息量才不回给攻击者。
     */
    if (user.disabledAt) {
      throw Errors.forbidden('该账号已被停用，如有疑问请联系管理员');
    }

    return this.issueSession(user, ctx);
  }

  /**
   * 刷新令牌轮转：旧令牌立即失效，签发新令牌。
   *
   * 并发友好：轮转后短时间内旧令牌可能被并发的多个请求同时使用
   * （例如多标签页同时恢复会话、StrictMode 双次挂载）。
   * 这种「刚被轮转」的复用视为竞争而非泄露，正常放行；
   * 只有在宽限期之外复用，才判定为令牌泄露并吊销该用户全部会话。
   */
  async refresh(rawToken: string | undefined, ctx: SessionContext): Promise<AuthResult> {
    if (!rawToken) throw Errors.unauthorized('缺少刷新令牌，请重新登录');

    const tokenHash = hashRefreshToken(rawToken);
    const record = await this.repos.refreshTokens.findByHash(tokenHash);
    if (!record) throw Errors.unauthorized('刷新令牌无效，请重新登录');

    if (record.revokedAt) {
      const revokedAgo = Date.now() - new Date(record.revokedAt).getTime();
      if (revokedAgo > ROTATION_GRACE_MS) {
        // 宽限期外复用：当作令牌泄露，全量吊销
        await this.repos.refreshTokens.revokeAllForUser(record.userId);
        throw Errors.unauthorized('检测到令牌复用，已退出全部设备');
      }
      // 宽限期内：并发竞争，继续走正常签发流程
    }

    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Errors.unauthorized('登录已过期，请重新登录');
    }

    const user = await this.repos.users.findById(record.userId);
    if (!user) throw Errors.unauthorized('账号不存在');

    /*
     * 封禁后不允许再用刷新令牌续命。
     * 访问令牌是无状态的（JWT），签发出去就无法召回，最多再活 15 分钟；
     * 但刷新令牌是有状态的，这里必须拦住——否则封禁等于只生效 15 分钟。
     */
    if (user.disabledAt) {
      await this.repos.refreshTokens.revokeAllForUser(user.id);
      throw Errors.forbidden('该账号已被停用，如有疑问请联系管理员');
    }

    if (!record.revokedAt) {
      await this.repos.refreshTokens.revoke(record.id);
    }
    return this.issueSession(user, ctx);
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) return;
    const record = await this.repos.refreshTokens.findByHash(hashRefreshToken(rawToken));
    if (record && !record.revokedAt) {
      await this.repos.refreshTokens.revoke(record.id);
    }
  }

  /** 设备会话列表：只暴露可识别信息，不返回令牌本身 */
  async listSessions(userId: string): Promise<
    Array<{ id: string; userAgent: string | null; ip: string | null; createdAt: string; expiresAt: string }>
  > {    const rows = await this.repos.refreshTokens.listActiveForUser(userId);
    return rows.map((r) => ({
      id: r.id,
      userAgent: r.userAgent,
      ip: r.ip,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const rows = await this.repos.refreshTokens.listActiveForUser(userId);
    const target = rows.find((r) => r.id === sessionId);
    if (!target) throw Errors.notFound('会话不存在或已失效');
    await this.repos.refreshTokens.revoke(sessionId);
  }

  async me(userId: string): Promise<User> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.unauthorized('账号不存在');
    return toPublicUser(user);
  }

  /**
   * 签发会话（公开）：密码登录与 SSO 回调共用同一条会话签发路径。
   * SSO 拿到 IdP 鉴定的账号后调它，拿到的会话与密码登录完全同构
   * （同样的刷新令牌轮转、同样的访问令牌 TTL），不做「SSO 特权会话」。
   */
  async issueSession(
    user: {
      id: string;
      email: string;
      displayName: string;
      createdAt: string;
      canUploadPermanent?: boolean;
    },
    ctx: SessionContext,
  ): Promise<AuthResult> {
    const refreshToken = createRefreshTokenValue();
    await this.repos.refreshTokens.create({
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt: refreshExpiry(),
      revokedAt: null,
      userAgent: ctx.userAgent,
      ip: ctx.ip,
    });

    const access = await signAccessToken({
      sub: user.id,
      email: user.email,
      name: user.displayName,
    });

    return {
      refreshToken,
      response: {
        user: toPublicUser(user),
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt,
      },
    };
  }
}
