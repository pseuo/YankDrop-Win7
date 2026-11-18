/**
 * Prisma 仓储实现。与内存实现同接口，字段映射集中在此，
 * 避免大整数（BigInt）与 ISO 字符串的转换细节泄漏到服务层。
 */
import { AuditEventType } from '@yankdrop/shared';
import type {
  BannerFormat,
  BannerSlot,
  BannerTone,
  ClientNoticeDisplay,
  ClientNoticeLevel,
  FileMeta,
  PatScope,
  RecentRecipient,
  ReportStatus,
  StorageRefSnapshot,
  TransferMode,
  TransferStatus,
  TransferVerifySummary,
} from '@yankdrop/shared';
import { nowIso } from '../lib/id.js';
import { config } from '../lib/env.js';
import type {
  AdminUserRepo,
  AuditDeliveryPage,
  AuditDeliveryRecord,
  AuditDeliveryRepo,
  AuditOutboxStats,
  AuditWebhookRecord,
  AuditWebhookRepo,
  BannerCreateInput,
  BannerPatch,
  BannerRecord,
  BannerRepo,
  ClientNoticeCreateInput,
  ClientNoticePatch,
  ClientNoticeRecord,
  ClientNoticeRepo,
  CostAggregate,
  CreateTransferWithQuotaResult,
  FunnelAggregate,
  InviteRecord,
  InviteRepo,
  LanMeta,
  PasswordResetRecord,
  PasswordResetRepo,
  PatRecord,
  PatRepo,
  PresenceRecord,
  PresenceRepo,
  PushSubscriptionRecord,
  PushSubscriptionRepo,
  RefreshTokenRecord,
  RefreshTokenRepo,
  RelayQuotaCheck,
  AuditEventRecord,
  AuditEventRepo,
  OrgMemberRecord,
  OrgRepo,
  OrganizationRecord,
  Repos,
  ReportRecord,
  ReportRepo,
  SettingsRepo,
  SiteAssetRecord,
  SiteAssetRepo,
  SiteSettingsRecord,
  StorageSettingRecord,
  StorageSettingRepo,
  TransferCreateInput,
  TransferListQuery,
  TransferMetricsSnapshot,
  TransferOverviewAggregate,
  TransferRecord,
  TransferRepo,
  TransferRepoPage,
  UserListQuery,
  UserOverviewAggregate,
  UserRecord,
  UserRepoPage,
  UserUsageAggregate,
} from './types.js';

/* Prisma 生成类型延迟引入：内存模式启动时不要求 prisma generate 已完成 */
type PrismaLike = {
  user: {
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    create(args: unknown): Promise<Record<string, unknown>>;
    update(args: unknown): Promise<Record<string, unknown>>;
    /** 周报发送时刻只写一列，不读改写整行 */
    updateMany(args: unknown): Promise<{ count: number }>;
    /** 注销账号：级联删除会话与传输记录（由 schema 的 onDelete: Cascade 保证） */
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  refreshToken: {
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    create(args: unknown): Promise<Record<string, unknown>>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    groupBy(args: unknown): Promise<Record<string, unknown>[]>;
  };
  transfer: {
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    create(args: unknown): Promise<Record<string, unknown>>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    aggregate(args: unknown): Promise<unknown>;
    groupBy(args: unknown): Promise<Record<string, unknown>[]>;
  };
  passwordResetToken: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  invite: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
  };
  transferReport: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    update(args: unknown): Promise<Record<string, unknown>>;
    /** 看板按票据类型分组计数（举报/反馈/申诉 各自的待处理数） */
    groupBy(args: unknown): Promise<Record<string, unknown>[]>;
  };
  siteSetting: {
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    upsert(args: unknown): Promise<Record<string, unknown>>;
  };
  storageSetting: {
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    upsert(args: unknown): Promise<Record<string, unknown>>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  banner: {
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    create(args: unknown): Promise<Record<string, unknown>>;
    update(args: unknown): Promise<Record<string, unknown>>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  clientNotice: {
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    create(args: unknown): Promise<Record<string, unknown>>;
    update(args: unknown): Promise<Record<string, unknown>>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  siteAsset: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  /** 个人访问令牌（B 组：开放 API） */
  personalAccessToken: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  /** 设备在场（B 组：同网设备列表） */
  devicePresence: {
    upsert(args: unknown): Promise<Record<string, unknown>>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
  /** Web Push 订阅 */
  pushSubscription: {
    upsert(args: unknown): Promise<Record<string, unknown>>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
  /** 审计外送配置（C 组） */
  auditWebhook: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  /** 审计外送投递队列（outbox） */
  auditDelivery: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    update(args: unknown): Promise<Record<string, unknown>>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  /** 本地持久化审计事件（NEW-3） */
  auditEvent: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    count(args: unknown): Promise<number>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
  /** 组织空间（NEW-6） */
  organization: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    update(args: unknown): Promise<Record<string, unknown>>;
    delete(args: unknown): Promise<Record<string, unknown>>;
  };
  organizationMember: {
    create(args: unknown): Promise<Record<string, unknown>>;
    findUnique(args: unknown): Promise<Record<string, unknown> | null>;
    findFirst(args: unknown): Promise<Record<string, unknown> | null>;
    findMany(args: unknown): Promise<Record<string, unknown>[]>;
    delete(args: unknown): Promise<Record<string, unknown>>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  /** 受影响行数。原子校验写入（jsonb_set 合并）用它 */
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  /**
   * 交互式事务：回调里拿到的 tx 与 PrismaLike 同形。
   * 只用于「加锁 → 汇总 → 校验 → 插入」这类必须原子的组合。
   */
  $transaction<T>(fn: (tx: PrismaLike) => Promise<T>): Promise<T>;
  $disconnect(): Promise<void>;
};

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return nowIso();
}

/**
 * 判断 prisma 错误是否为 idempotency_key 唯一约束冲突（P2002）。
 * 不引 @prisma/client 的错误类：PrismaLike 是运行时鸭子类型，这里只看 code 与 meta。
 */
function isIdempotencyConflict(err: unknown): boolean {
  if ((err as { code?: string } | null)?.code !== 'P2002') return false;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  const names = Array.isArray(target)
    ? target.map(String)
    : typeof target === 'string'
      ? target.split(',')
      : [];
  return names.some((t) => t.toLowerCase().includes('idempotency'));
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function toUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    displayName: String(row.displayName),
    passwordHash: String(row.passwordHash),
    createdAt: toIso(row.createdAt),
    disabledAt: toIsoOrNull(row.disabledAt),
    canUploadPermanent: Boolean(row.canUploadPermanent ?? false),
    /*
     * 默认 true，且**不能**写成 Boolean(...)。
     *
     * Boolean(undefined) === false，那会在「迁移已加列、但读到的行来自
     * 旧快照/旧客户端」的窗口里把所有人静默退订——而退订是不可见的：
     * 用户只会觉得「周报怎么不发了」，没人会去看设置页那个开关。
     */
    weeklyDigestEnabled:
      row.weeklyDigestEnabled === undefined || row.weeklyDigestEnabled === null
        ? true
        : Boolean(row.weeklyDigestEnabled),
    weeklyDigestSentAt: toIsoOrNull(row.weeklyDigestSentAt),
  };
}

function toRefreshToken(row: Record<string, unknown>): RefreshTokenRecord {
  return {
    id: String(row.id),
    userId: String(row.userId),
    tokenHash: String(row.tokenHash),
    expiresAt: toIso(row.expiresAt),
    revokedAt: toIsoOrNull(row.revokedAt),
    userAgent: (row.userAgent as string | null) ?? null,
    ip: (row.ip as string | null) ?? null,
    createdAt: toIso(row.createdAt),
  };
}

function toTransfer(row: Record<string, unknown>): TransferRecord {
  return {
    id: String(row.id),
    code: String(row.code),
    senderId: String(row.senderId),
    recipientEmail: (row.recipientEmail as string | null) ?? null,
    recipientUserId: (row.recipientUserId as string | null) ?? null,
    mode: row.mode as TransferMode,
    status: row.status as TransferStatus,
    lanOnly: Boolean(row.lanOnly ?? false),
    files: row.files as FileMeta[],
    totalBytes: Number(row.totalBytes ?? 0),
    transferredBytes: Number(row.transferredBytes ?? 0),
    counterpartLabel: String(row.counterpartLabel ?? ''),
    createdAt: toIso(row.createdAt),
    expiresAt: toIsoOrNull(row.expiresAt),
    completedAt: toIsoOrNull(row.completedAt),
    errorMessage: (row.errorMessage as string | null) ?? null,
    lanMeta: (row.lanMeta as LanMeta | null) ?? null,
    // 存储快照（无密钥）：NULL = 早期记录，按「当前生效存储」路由
    storageRef: (row.storageRef as StorageRefSnapshot | null) ?? null,
    firstDownloadedAt: toIsoOrNull(row.firstDownloadedAt),
    downloadCount: Number(row.downloadCount ?? 0),
    degradedAt: toIsoOrNull(row.degradedAt),
    degradeReason: (row.degradeReason as string | null) ?? null,
    pinHash: (row.pinHash as string | null) ?? null,
    maxDownloads: row.maxDownloads === null || row.maxDownloads === undefined
      ? null
      : Number(row.maxDownloads),
    notifiedAt: toIsoOrNull(row.notifiedAt),
    extendedCount: Number(row.extendedCount ?? 0),
    /*
     * 保留档。兼容「有 expiresAt 但没这一列」的存量行：
     * 那时只有 6 小时一档，所以缺省填 6 比填 null 更接近事实——
     * 填 null 会被界面解读成「永久保存」，而它们明明会过期。
     */
    retentionHours:
      row.retentionHours === null || row.retentionHours === undefined
        ? (row.expiresAt ? 6 : null)
        : Number(row.retentionHours),
    /*
     * 永久意图。老行没有这一列时按 false 处理——
     * 迁移之前不存在「永久」这个选项，把它们当永久会制造一批永不清理的记录。
     */
    permanent: Boolean(row.permanent ?? false),
    /* ── A2 / A1 / A4 ── */
    note: (row.note as string | null) ?? null,
    recipientOnly: Boolean(row.recipientOnly ?? false),
    /*
     * 校验汇总。null = 没做过校验，**不能**退化成 `{sender:null,receiver:null}`：
     * 界面对「没有记录」与「有记录但两侧都空」的文案应当不同，
     * 而把两者压成同一个形状就只能靠猜。
     */
    verify: (row.verify as TransferVerifySummary | null) ?? null,
    /* ── B 组：载荷类型 ── */
    /*
     * kind 缺省 'file'：迁移新增这一列之前的行没有值，而它们全部是文件。
     * 认不出的值也当 file 处理——把一条未知载荷标成 text 会让收件页
     * 去读一个不存在的 text 字段，然后显示一片空白。
     */
    kind: row.kind === 'text' ? 'text' : 'file',
    text: (row.text as string | null) ?? null,
    /* ── 配额与归属维度 ── */
    senderIp: (row.senderIp as string | null) ?? null,
    orgId: (row.orgId as string | null) ?? null,
    idempotencyKey: (row.idempotencyKey as string | null) ?? null,
  };
}

class PrismaUserRepo implements AdminUserRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async findByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });
    return row ? toUser(row) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { id } });
    return row ? toUser(row) : null;
  }

  async findByIds(ids: string[]): Promise<UserRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.user.findMany({ where: { id: { in: ids } } });
    return rows.map(toUser);
  }

  async create(
    input: Omit<
      UserRecord,
      'id' | 'createdAt' | 'disabledAt' | 'canUploadPermanent' | 'weeklyDigestEnabled' | 'weeklyDigestSentAt'
    >,
  ): Promise<UserRecord> {
    const row = await this.prisma.user.create({
      data: {
        email: input.email.trim().toLowerCase(),
        displayName: input.displayName,
        passwordHash: input.passwordHash,
      },
    });
    return toUser(row);
  }

  async search(query: UserListQuery): Promise<UserRepoPage> {
    const where: Record<string, unknown> = {};
    if (query.state === 'disabled') where.disabledAt = { not: null };
    if (query.state === 'active') where.disabledAt = null;

    const needle = query.search?.trim();
    if (needle) {
      // 搜索下推到 SQL：邮箱/昵称用 contains，id 精确匹配（运维常按 id 定位）
      where.OR = [
        { email: { contains: needle, mode: 'insensitive' } },
        { displayName: { contains: needle, mode: 'insensitive' } },
        { id: needle },
      ];
    }

    // count 与 findMany 用同一份 where，保证 total 与当页内容一致
    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);

    return { rows: rows.map(toUser), total };
  }

  async setDisabled(id: string, disabledAt: string | null): Promise<UserRecord | null> {
    try {
      const row = await this.prisma.user.update({
        where: { id },
        data: { disabledAt: disabledAt ? new Date(disabledAt) : null },
      });
      return toUser(row);
    } catch {
      // update 找不到行会抛错；后台语义上这是「用户不存在」而不是 500
      return null;
    }
  }

  async setCanUploadPermanent(id: string, allowed: boolean): Promise<UserRecord | null> {
    try {
      const row = await this.prisma.user.update({
        where: { id },
        data: { canUploadPermanent: allowed },
      });
      return toUser(row);
    } catch {
      return null;
    }
  }

  async setPasswordHash(id: string, hash: string): Promise<UserRecord | null> {    try {
      const row = await this.prisma.user.update({
        where: { id },
        data: { passwordHash: hash },
      });
      return toUser(row);
    } catch {
      return null;
    }
  }

  async setDisplayName(id: string, displayName: string): Promise<UserRecord | null> {
    try {
      const row = await this.prisma.user.update({
        where: { id },
        data: { displayName },
      });
      return toUser(row);
    } catch {
      return null;
    }
  }

  /**
   * 删除账号。会话与传输记录由数据库的 ON DELETE CASCADE 一并清掉。
   * Prisma 在找不到行时抛错，这里折成 false（语义是「没删到」）。
   */
  async delete(id: string): Promise<boolean> {
    try {
      await this.prisma.user.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }

  /* ── 用量周报（C 组）── */

  async setWeeklyDigestEnabled(id: string, enabled: boolean): Promise<UserRecord | null> {
    try {
      const row = await this.prisma.user.update({
        where: { id },
        data: { weeklyDigestEnabled: enabled },
      });
      return toUser(row);
    } catch {
      return null;
    }
  }

  async listWeeklyDigestTargets(sinceIso: string, limit: number): Promise<UserRecord[]> {
    const rows = await this.prisma.user.findMany({
      where: {
        weeklyDigestEnabled: true,
        // 停用账号不发：那个邮箱可能已经不属于这个人了
        disabledAt: null,
        OR: [{ weeklyDigestSentAt: null }, { weeklyDigestSentAt: { lt: new Date(sinceIso) } }],
      },
      // 按创建时间正序：老用户先发。周报是「用得越久越该收到」的东西，
      // 而限量的分批发送必然有「这一轮没轮到」的情况——那样也该是新人等下一轮。
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return rows.map(toUser);
  }

  async markWeeklyDigestSent(id: string, atIso: string): Promise<void> {
    // 单条 UPDATE，不读改写：这一列只是「最近一次发送」，并发下谁后到谁赢
    await this.prisma.user.updateMany({
      where: { id },
      data: { weeklyDigestSentAt: new Date(atIso) },
    });
  }

  async overview(): Promise<UserOverviewAggregate> {
    const dayAgo = new Date(Date.now() - 24 * 3600_000);
    const [total, disabled, last24h] = await Promise.all([
      this.prisma.user.count({ where: {} }),
      this.prisma.user.count({ where: { disabledAt: { not: null } } }),
      this.prisma.user.count({ where: { createdAt: { gte: dayAgo } } }),
    ]);
    return { total, disabled, last24h };
  }
}

class PrismaRefreshTokenRepo implements RefreshTokenRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    record: Omit<RefreshTokenRecord, 'id' | 'createdAt'>,
  ): Promise<RefreshTokenRecord> {
    const row = await this.prisma.refreshToken.create({
      data: {
        userId: record.userId,
        tokenHash: record.tokenHash,
        expiresAt: new Date(record.expiresAt),
        userAgent: record.userAgent,
        ip: record.ip,
      },
    });
    return toRefreshToken(row);
  }

  async findByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const row = await this.prisma.refreshToken.findFirst({ where: { tokenHash } });
    return row ? toRefreshToken(row) : null;
  }

  async revoke(id: string): Promise<void> {
    await this.prisma.refreshToken.update({
      where: { id },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async listActiveForUser(userId: string): Promise<RefreshTokenRecord[]> {
    const rows = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toRefreshToken);
  }

  async countActive(): Promise<number> {
    return this.prisma.refreshToken.count({
      where: { revokedAt: null, expiresAt: { gt: new Date() } },
    });
  }

  async countActiveByUser(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    // groupBy 一次算完，避免列表页对每个用户各发一条 count（N+1）
    const rows = (await this.prisma.refreshToken.groupBy({
      by: ['userId'],
      where: {
        userId: { in: userIds },
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      _count: { _all: true },
    })) as Array<{ userId: string; _count?: { _all?: number } }>;

    const out: Record<string, number> = {};
    for (const row of rows) out[String(row.userId)] = Number(row._count?._all ?? 0);
    return out;
  }
}

class PrismaTransferRepo implements TransferRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(record: TransferCreateInput): Promise<TransferRecord> {
    try {
      const row = await this.prisma.transfer.create({ data: this.toCreateData(record) });
      return toTransfer(row);
    } catch (err) {
      // 幂等键撞唯一约束 = 并发重试：按「同键返回已建记录」的约定处理（与内存实现一致）
      if (record.idempotencyKey && isIdempotencyConflict(err)) {
        const existing = await this.findByIdempotencyKey(record.idempotencyKey);
        if (existing) return existing;
      }
      throw err;
    }
  }

  /** createWithRelayQuota 事务内的插入同样可能撞幂等键，语义一致 */
  private async createInsideTx(tx: PrismaLike, record: TransferCreateInput): Promise<TransferRecord> {
    try {
      const row = await tx.transfer.create({ data: this.toCreateData(record) });
      return toTransfer(row);
    } catch (err) {
      if (record.idempotencyKey && isIdempotencyConflict(err)) {
        const row = await tx.transfer.findUnique({ where: { idempotencyKey: record.idempotencyKey } });
        if (row) return toTransfer(row);
      }
      throw err;
    }
  }

  /** create 的 data 拼装（create 与 createWithRelayQuota 共用，保证两路字段一致） */
  private toCreateData(record: TransferCreateInput): Record<string, unknown> {
    return {
      code: record.code,
      senderId: record.senderId,
      recipientEmail: record.recipientEmail,
      recipientUserId: record.recipientUserId,
      mode: record.mode,
      status: record.status,
      lanOnly: record.lanOnly ?? false,
      files: record.files,
      totalBytes: BigInt(record.totalBytes),
      transferredBytes: BigInt(record.transferredBytes),
      counterpartLabel: record.counterpartLabel,
      expiresAt: record.expiresAt ? new Date(record.expiresAt) : null,
      lanMeta: (record.lanMeta ?? null) as never,
      // 建单盖戳：这条传输的分片从此固定在这个存储上（直传为 null）
      storageRef: (record.storageRef ?? null) as never,
      /**
       * 提取码存哈希、下载上限可空。
       * 这两列只在创建时写入一次——创建后不允许「事后补一把锁」，
       * 因为那会让已经发出去的链接突然变成需要验证，对方只会以为坏了。
       */
      pinHash: record.pinHash,
      maxDownloads: record.maxDownloads,
      // 保留档：null = 永久（只有特权账号能走到这里，见 TransferService.create）
      retentionHours: record.retentionHours ?? null,
      permanent: record.permanent ?? false,
      // A2 / A1：发件备注与定向开关，同样只在建单时定死
      note: record.note,
      recipientOnly: record.recipientOnly,
      // B 组：载荷类型与文本内容。缺省 file（全部存量记录与既有调用点都是文件）
      kind: record.kind ?? 'file',
      text: record.text ?? null,
      // 配额与归属维度
      senderIp: record.senderIp ?? null,
      orgId: record.orgId ?? null,
      idempotencyKey: record.idempotencyKey ?? null,
    };
  }

  async findByIdempotencyKey(key: string): Promise<TransferRecord | null> {
    const row = await this.prisma.transfer.findUnique({ where: { idempotencyKey: key } });
    return row ? toTransfer(row) : null;
  }

  async findById(id: string): Promise<TransferRecord | null> {
    const row = await this.prisma.transfer.findUnique({ where: { id } });
    return row ? toTransfer(row) : null;
  }

  async findByCode(code: string): Promise<TransferRecord | null> {
    const row = await this.prisma.transfer.findUnique({ where: { code } });
    return row ? toTransfer(row) : null;
  }

  async listForUser(userId: string): Promise<TransferRecord[]> {
    const rows = await this.prisma.transfer.findMany({
      where: { OR: [{ senderId: userId }, { recipientUserId: userId }] },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map(toTransfer);
  }

  async update(id: string, patch: Partial<TransferRecord>): Promise<TransferRecord | null> {
    const data: Record<string, unknown> = {};
    if (patch.status !== undefined) data.status = patch.status;
    if (patch.mode !== undefined) data.mode = patch.mode;
    if (patch.transferredBytes !== undefined) {
      data.transferredBytes = BigInt(patch.transferredBytes);
    }
    if (patch.recipientUserId !== undefined) data.recipientUserId = patch.recipientUserId;
    if (patch.counterpartLabel !== undefined) data.counterpartLabel = patch.counterpartLabel;
    if (patch.completedAt !== undefined) {
      data.completedAt = patch.completedAt ? new Date(patch.completedAt) : null;
    }
    if (patch.errorMessage !== undefined) data.errorMessage = patch.errorMessage;
    if (patch.lanOnly !== undefined) data.lanOnly = patch.lanOnly;
    if (patch.lanMeta !== undefined) data.lanMeta = patch.lanMeta as never;
    // 降级为中转时盖存储戳（建单时是直传，没有这个维度）
    if (patch.storageRef !== undefined) data.storageRef = patch.storageRef as never;
    if (patch.expiresAt !== undefined) {
      data.expiresAt = patch.expiresAt ? new Date(patch.expiresAt) : null;
    }
    if (patch.degradedAt !== undefined) {
      data.degradedAt = patch.degradedAt ? new Date(patch.degradedAt) : null;
    }
    if (patch.degradeReason !== undefined) data.degradeReason = patch.degradeReason;
    if (patch.downloadCount !== undefined) data.downloadCount = patch.downloadCount;
    if (patch.firstDownloadedAt !== undefined) {
      data.firstDownloadedAt = patch.firstDownloadedAt ? new Date(patch.firstDownloadedAt) : null;
    }
    if (patch.notifiedAt !== undefined) {
      data.notifiedAt = patch.notifiedAt ? new Date(patch.notifiedAt) : null;
    }
    // 续约要同时推进 expiresAt 与 extendedCount，两个都必须能写进来
    if (patch.extendedCount !== undefined) data.extendedCount = patch.extendedCount;
    if (patch.retentionHours !== undefined) data.retentionHours = patch.retentionHours;
    if (patch.permanent !== undefined) data.permanent = patch.permanent;
    // A4：整份校验汇总（读改写合并由 setVerifySide 负责，这里只负责落库）
    if (patch.verify !== undefined) data.verify = patch.verify as never;

    if (Object.keys(data).length === 0) return this.findById(id);
    const row = await this.prisma.transfer.update({ where: { id }, data });
    return toTransfer(row);
  }

  async findExpired(nowIsoStr: string): Promise<TransferRecord[]> {
    const rows = await this.prisma.transfer.findMany({
      where: {
        expiresAt: { lte: new Date(nowIsoStr) },
        status: { not: 'expired' },
      },
      take: 500,
    });
    return rows.map(toTransfer);
  }

  async findByIds(ids: string[]): Promise<TransferRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.transfer.findMany({ where: { id: { in: ids } } });
    return rows.map(toTransfer);
  }

  async sumRelayBytesForUser(userId: string, nowIsoStr: string): Promise<number> {
    // 用 aggregate 让数据库算总和：这条查询每次建房都会跑，不能把行拉回内存
    const result = (await this.prisma.transfer.aggregate({
      where: {
        senderId: userId,
        mode: 'relay',
        status: { notIn: ['expired', 'canceled', 'failed'] },
        /**
         * 永久保存（expiresAt 为 null）的记录**同样计入占用**。
         *
         * 这一条很容易写漏，而漏掉的后果很严重：永久文件永远不过期，
         * 于是永远不占配额，特权账号就能无限往服务器里堆字节。
         * 「永久」指的是不自动删除，不是不占地方。
         */
        OR: [{ expiresAt: { gt: new Date(nowIsoStr) } }, { expiresAt: null }],
      },
      _sum: { totalBytes: true },
    })) as { _sum?: { totalBytes?: unknown } };

    return Number(result._sum?.totalBytes ?? 0);
  }

  /**
   * 原子建单（带中转配额守卫）。
   *
   * 并发正确性全靠这一段：两条「查额度再插入」的请求若不做临界区，
   * 都会在对方提交前读到旧的占用值，然后双双通过检查、双双插入——
   * 配额瞬间被突破两倍。事务内按维度键取 **pg_advisory_xact_lock**，
   * 同一账号 / 同一 IP / 同一组织的建单严格串行；不同键之间互不阻塞。
   *
   * 锁必须按 key 排序获取，否则两个相反顺序的持锁者会互相等待（死锁）。
   */
  async createWithRelayQuota(
    record: TransferCreateInput,
    checks: RelayQuotaCheck[],
  ): Promise<CreateTransferWithQuotaResult> {
    // 只锁真正启用的维度；空列表等价于普通 create（但仍走事务以共享同一段代码）
    const active = checks
      .filter((c) => c.limitBytes > 0)
      .sort((a, b) => (a.dimension + a.key).localeCompare(b.dimension + b.key));

    return this.prisma.$transaction(async (tx) => {
      for (const check of active) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${check.dimension}:${check.key}`}))`;
      }

      // 事务内取一次时刻：所有维度的聚合共享同一快照语义
      const now = new Date();
      const dayStart = new Date(now);
      dayStart.setUTCHours(0, 0, 0, 0);

      for (const check of active) {
        const where: Record<string, unknown> = {
          mode: 'relay',
          status: { notIn: ['expired', 'canceled', 'failed'] },
        };
        if (check.dimension === 'user') {
          where.senderId = check.key;
          // 与 sumRelayBytesForUser 同口径：在途占用，永久记录照样计入
          where.OR = [{ expiresAt: { gt: now } }, { expiresAt: null }];
        } else if (check.dimension === 'org') {
          where.orgId = check.key;
          where.OR = [{ expiresAt: { gt: now } }, { expiresAt: null }];
        } else {
          // IP 日额度：按「今天发过多少」计，不随过期释放
          where.senderIp = check.key;
          where.createdAt = { gte: dayStart };
        }

        const result = (await tx.transfer.aggregate({
          where,
          _sum: { totalBytes: true },
        })) as { _sum?: { totalBytes?: unknown } };
        const used = Number(result._sum?.totalBytes ?? 0);

        if (used + check.incomingBytes > check.limitBytes) {
          return {
            ok: false as const,
            dimension: check.dimension,
            used,
            limit: check.limitBytes,
          };
        }
      }

      const row = await this.createInsideTx(tx, record);
      return { ok: true as const, record: row };
    });
  }

  /**
   * 乐观并发更新（compare-and-set）。
   *
   * 用 updateMany 把期望旧值放进 WHERE：数据库在行锁下重新核对条件，
   * 基于过期快照的写入会直接 count=0 失败——这正是「续约只能续一次」
   * 「绑定不被后来者顶掉」要的保证。
   */
  async conditionalUpdate(
    id: string,
    expect: Partial<
      Pick<TransferRecord, 'extendedCount' | 'expiresAt' | 'recipientUserId' | 'status'>
    >,
    patch: Partial<TransferRecord>,
  ): Promise<TransferRecord | null> {
    const where: Record<string, unknown> = { id };
    if (expect.extendedCount !== undefined) where.extendedCount = expect.extendedCount;
    if (expect.status !== undefined) where.status = expect.status;
    if (expect.recipientUserId !== undefined) where.recipientUserId = expect.recipientUserId;
    if (expect.expiresAt !== undefined) {
      where.expiresAt = expect.expiresAt ? new Date(expect.expiresAt) : null;
    }

    const data: Record<string, unknown> = {};
    if (patch.status !== undefined) data.status = patch.status;
    if (patch.recipientUserId !== undefined) data.recipientUserId = patch.recipientUserId;
    if (patch.counterpartLabel !== undefined) data.counterpartLabel = patch.counterpartLabel;
    if (patch.expiresAt !== undefined) {
      data.expiresAt = patch.expiresAt ? new Date(patch.expiresAt) : null;
    }
    if (patch.extendedCount !== undefined) data.extendedCount = patch.extendedCount;
    if (patch.notifiedAt !== undefined) {
      data.notifiedAt = patch.notifiedAt ? new Date(patch.notifiedAt) : null;
    }
    if (patch.transferredBytes !== undefined) data.transferredBytes = BigInt(patch.transferredBytes);
    if (patch.errorMessage !== undefined) data.errorMessage = patch.errorMessage;
    if (patch.completedAt !== undefined) {
      data.completedAt = patch.completedAt ? new Date(patch.completedAt) : null;
    }

    const { count } = await this.prisma.transfer.updateMany({ where, data });
    if (count === 0) return null;
    return this.findById(id);
  }

  async sumRelayBytesForUsers(userIds: string[], nowIsoStr: string): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    const now = new Date(nowIsoStr);
    const rows = (await this.prisma.transfer.groupBy({
      by: ['senderId'],
      where: {
        senderId: { in: userIds },
        mode: 'relay',
        status: { notIn: ['expired', 'canceled', 'failed'] },
        OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
      },
      _sum: { totalBytes: true },
    })) as Array<{ senderId: string; _sum?: { totalBytes?: unknown } }>;

    const out: Record<string, number> = {};
    for (const id of userIds) out[id] = 0;
    for (const row of rows) out[String(row.senderId)] = Number(row._sum?.totalBytes ?? 0);
    return out;
  }

  async countForSenders(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    const rows = (await this.prisma.transfer.groupBy({
      by: ['senderId'],
      where: { senderId: { in: userIds } },
      _count: { _all: true },
    })) as Array<{ senderId: string; _count?: { _all?: number } }>;

    const out: Record<string, number> = {};
    for (const id of userIds) out[id] = 0;
    for (const row of rows) out[String(row.senderId)] = Number(row._count?._all ?? 0);
    return out;
  }

  async search(query: TransferListQuery, _nowIso: string): Promise<TransferRepoPage> {
    const where: Record<string, unknown> = {};
    if (query.mode) where.mode = query.mode;
    if (query.status) where.status = query.status;
    if (query.lanOnly !== null) where.lanOnly = query.lanOnly;
    if (query.senderId) where.senderId = query.senderId;

    const needle = query.search?.trim();
    if (needle) {
      /**
       * 文件名存在 JSONB 列里，Prisma 的 where 无法表达
       * 「数组里任一元素的 name 含子串」，所以先让数据库筛出命中的 id，
       * 再把这批 id 并进主查询的 OR。
       * 这里仍是**下推到 SQL** 的：没有任何一步是把整表读进进程再过滤。
       */
      const hits = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM transfers
        WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements(files) AS f
          WHERE f->>'name' ILIKE ${`%${needle}%`}
        )
        LIMIT 500
      `;
      where.OR = [
        { code: { contains: needle, mode: 'insensitive' } },
        { counterpartLabel: { contains: needle, mode: 'insensitive' } },
        { recipientEmail: { contains: needle, mode: 'insensitive' } },
        { id: needle },
        { id: { in: hits.map((h) => h.id) } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.transfer.count({ where }),
      this.prisma.transfer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);

    return { rows: rows.map(toTransfer), total };
  }

  async overview(nowIsoStr: string): Promise<TransferOverviewAggregate> {
    const now = new Date(nowIsoStr);
    const dayAgo = new Date(now.getTime() - 24 * 3600_000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000);
    const holdingWhere = {
      mode: 'relay',
      status: { notIn: ['expired', 'canceled', 'failed'] },
      /**
       * 永久保存（expiresAt = null）的记录同样计入占用。
       * 看板要回答的是「服务器上现在压着多少字节」，
       * 而永久文件恰恰是压得最久、最该被看见的那一类。
       */
      OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
    };

    const [
      total,
      last24h,
      last7d,
      lanRooms,
      statusRows,
      modeRows,
      declared,
      relayInUse,
      lanClaimed,
      dailyRows,
      topRelayUsers,
    ] = await Promise.all([
      this.prisma.transfer.count({ where: {} }),
      this.prisma.transfer.count({ where: { createdAt: { gte: dayAgo } } }),
      this.prisma.transfer.count({ where: { createdAt: { gte: weekAgo } } }),
      this.prisma.transfer.count({ where: { lanOnly: true } }),
      this.prisma.transfer.groupBy({ by: ['status'], where: {}, _count: { _all: true } }),
      this.prisma.transfer.groupBy({ by: ['mode'], where: {}, _count: { _all: true } }),
      this.prisma.transfer.aggregate({ where: {}, _sum: { totalBytes: true } }),
      this.prisma.transfer.aggregate({ where: holdingWhere, _sum: { totalBytes: true } }),
      this.prisma.transfer.aggregate({
        where: { mode: 'lan' },
        _sum: { transferredBytes: true },
      }),
      // 按天切桶交给数据库：date_trunc + count filter，比取回 7 天所有行再统计便宜
      this.prisma.$queryRaw<Array<{ date: string; transfers: bigint; relay: bigint; lan: bigint }>>`
        SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS date,
               count(*)::int AS transfers,
               count(*) FILTER (WHERE mode = 'relay')::int AS relay,
               count(*) FILTER (WHERE mode = 'lan')::int AS lan
        FROM transfers
        WHERE created_at >= ${weekAgo}
        GROUP BY 1
        ORDER BY 1
      `,
      this.topRelayUsers(nowIsoStr, 5),
    ]);

    const byStatus = emptyStatusCount();
    for (const row of statusRows as Array<{ status: TransferStatus; _count?: { _all?: number } }>) {
      byStatus[row.status] = Number(row._count?._all ?? 0);
    }
    const byMode = { lan: 0, relay: 0 };
    for (const row of modeRows as Array<{ mode: TransferMode; _count?: { _all?: number } }>) {
      byMode[row.mode] = Number(row._count?._all ?? 0);
    }

    // 数据库只返回有数据的那几天，缺的日期要补 0，否则图表会断轴
    const dailyMap = new Map<string, { transfers: number; relay: number; lan: number }>();
    for (let i = 6; i >= 0; i -= 1) {
      dailyMap.set(dayKey(now.getTime() - i * 24 * 3600_000), { transfers: 0, relay: 0, lan: 0 });
    }
    for (const row of dailyRows) {
      dailyMap.set(String(row.date), {
        transfers: Number(row.transfers),
        relay: Number(row.relay),
        lan: Number(row.lan),
      });
    }

    return {
      total,
      last24h,
      last7d,
      byStatus,
      byMode,
      lanRooms,
      declaredTotal: sumOf(declared, 'totalBytes'),
      relayInUse: sumOf(relayInUse, 'totalBytes'),
      lanClaimed: sumOf(lanClaimed, 'transferredBytes'),
      topRelayUsers,
      daily: [...dailyMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, v]) => ({ date, ...v })),
    };
  }

  async topRelayUsers(
    nowIsoStr: string,
    limit: number,
  ): Promise<Array<{ userId: string; relayBytes: number }>> {
    const rows = (await this.prisma.transfer.groupBy({
      by: ['senderId'],
      where: {
        mode: 'relay',
        status: { notIn: ['expired', 'canceled', 'failed'] },
        // 永久记录也占空间：这里是「谁占得最多」的排行榜，不能漏掉永久文件
        OR: [{ expiresAt: { gt: new Date(nowIsoStr) } }, { expiresAt: null }],
      },
      _sum: { totalBytes: true },
      orderBy: { _sum: { totalBytes: 'desc' } },
      take: limit,
    })) as Array<{ senderId: string; _sum?: { totalBytes?: unknown } }>;

    return rows.map((r) => ({
      userId: String(r.senderId),
      relayBytes: Number(r._sum?.totalBytes ?? 0),
    }));
  }

  async countForSender(userId: string): Promise<number> {
    return this.prisma.transfer.count({ where: { senderId: userId } });
  }

  /**
   * 指标快照：状态计数 + 当前中转占用。
   *
   * 与 overview() 的区别只有「少算了什么」，代价差一个量级：
   * overview 还做漏斗、Top 账号、7 天切桶（十几条查询）。
   * 这个方法是给每分钟跑一次的巡检用的，只要两个数。
   */
  async metricsSnapshot(nowIsoStr: string): Promise<TransferMetricsSnapshot> {
    const now = new Date(nowIsoStr);
    const holdingWhere = {
      mode: 'relay',
      status: { notIn: ['expired', 'canceled', 'failed'] },
      // 与 overview / topRelayUsers 同一口径：永久记录同样占磁盘
      OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
    };

    const [statusRows, relayInUse] = await Promise.all([
      this.prisma.transfer.groupBy({ by: ['status'], where: {}, _count: { _all: true } }),
      this.prisma.transfer.aggregate({ where: holdingWhere, _sum: { totalBytes: true } }),
    ]);

    const byStatus = emptyStatusCount();
    for (const row of statusRows as Array<{ status: TransferStatus; _count?: { _all?: number } }>) {
      byStatus[row.status] = Number(row._count?._all ?? 0);
    }

    return { byStatus, relayInUse: sumOf(relayInUse, 'totalBytes') };
  }

  async recentForSender(userId: string, limit: number): Promise<TransferRecord[]> {
    const rows = await this.prisma.transfer.findMany({
      where: { senderId: userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(toTransfer);
  }

  /**
   * 记录一次下载。
   *
   * 用 `update` 的 `increment` 而不是「先读再写」：两个标签页同时点下载时，
   * 读改写的写法会把两次下载记成一次，而「到底被取了几次」正是这个字段存在的理由。
   * firstDownloadedAt 只在为空时写，用 `updateMany + firstDownloadedAt: null` 保证
   * 并发的两个请求不会互相覆盖成较晚的时间。
   */
  async markDownloaded(id: string, atIso: string): Promise<TransferRecord | null> {
    const at = new Date(atIso);
    // 先把「第一次取件时刻」钉住：条件更新，已经有人写过就不会再改
    await this.prisma.transfer.updateMany({
      where: { id, firstDownloadedAt: null },
      data: { firstDownloadedAt: at },
    });
    try {
      const row = await this.prisma.transfer.update({
        where: { id },
        data: { downloadCount: { increment: 1 } },
      });
      return toTransfer(row);
    } catch {
      return null;
    }
  }

  /**
   * 写入一侧的校验结果（A4）。
   *
   * 合并必须**在数据库里**完成，而不是「读出来在 JS 里合并再写回」：
   * 发送方与接收方是两个独立请求，两段读改写交错时后写者会把先写的一侧抹掉
   * ——「两侧摘要都齐了」这件事在并发下永远凑不齐。
   * jsonb_set 只替换本侧的键，另一侧在 UPDATE 内部原样保留（单条语句原子生效）。
   */
  async setVerifySide(
    id: string,
    side: 'sender' | 'receiver',
    patch: { side: TransferVerifySummary['sender']; mismatches?: TransferVerifySummary['mismatches'] },
  ): Promise<TransferRecord | null> {
    const sideJson = JSON.stringify(patch.side ?? null);

    /*
     * 不一致明细跟着「谁给出的结论」走：只有发送方能判定 mismatch。
     * 发送方带明细时一并写入；否则单条 UPDATE 只动本侧键，另一侧与明细原样保留。
     * 基底是字面 SQL 常量（保证 verify 为 NULL 时仍是完整三键形状，与内存实现一致）。
     */
    if (side === 'sender' && patch.mismatches) {
      const mismatchesJson = JSON.stringify(patch.mismatches);
      await this.prisma.$executeRaw`
        UPDATE transfers
        SET verify = jsonb_set(
              jsonb_set(
                COALESCE(verify, '{"sender":null,"receiver":null,"mismatches":[]}'::jsonb),
                ARRAY['sender']::text[], ${sideJson}::jsonb, true
              ),
              ARRAY['mismatches']::text[], ${mismatchesJson}::jsonb, true
            )
        WHERE id = ${id}
      `;
    } else {
      await this.prisma.$executeRaw`
        UPDATE transfers
        SET verify = jsonb_set(
              COALESCE(verify, '{"sender":null,"receiver":null,"mismatches":[]}'::jsonb),
              ARRAY[${side}]::text[], ${sideJson}::jsonb, true
            )
        WHERE id = ${id}
      `;
    }

    return this.findById(id);
  }

  /**
   * 常用收件人（A5）：按收件邮箱去重，取最近一次与次数。
   *
   * 一条 `$queryRaw` 完成分组，绝不把历史记录捞进进程再数：
   * 这条查询每次打开发送页都会跑，数据量随使用时间线性增长。
   *
   * 只按 sender_id 过滤是刻意的——不做全局通讯录，也不做「组织内可见」，
   * 那会把它变成一个社交产品而不是一个便利功能。
   */
  async recentRecipients(senderId: string, limit: number): Promise<RecentRecipient[]> {
    const rows = await this.prisma.$queryRaw<
      Array<{ email: string; last_used_at: Date | string; send_count: bigint | number }>
    >`
      SELECT
        lower(recipient_email) AS email,
        max(created_at) AS last_used_at,
        count(*)::int AS send_count
      FROM transfers
      WHERE sender_id = ${senderId}
        AND recipient_email IS NOT NULL
        AND recipient_email <> ''
        -- 已取消的记录不算「常用」：发错了又撤回的东西不该出现在快捷列表里
        AND status <> 'canceled'
      GROUP BY lower(recipient_email)
      ORDER BY max(created_at) DESC
      LIMIT ${limit}
    `;

    return rows.map((r) => ({
      email: r.email,
      lastUsedAt: toIso(r.last_used_at),
      sendCount: Number(r.send_count ?? 0),
    }));
  }

  /**
   * 漏斗聚合（O1）。
   *
   * 全部在 SQL 里算完。刻意用一条 `$queryRaw` 而不是拼七八次 Prisma 调用：
   * 这些指标共用同一批过滤条件（时间窗、通道），拆开写会让「同一个页面上的数字
   * 来自不同时刻的快照」，算出来互相矛盾（比如成功率 >100%）。
   * 一条查询 = 一个 MVCC 快照 = 数字自洽。
   */
  async funnel(nowIsoStr: string): Promise<FunnelAggregate> {
    const now = new Date(nowIsoStr);

    const rows = await this.prisma.$queryRaw<
      Array<{
        registered_users: number;
        activated_users: number;
        lan_started: number;
        lan_completed: number;
        relay_started: number;
        relay_completed: number;
        attempted_direct: number;
        degraded: number;
        completed_total: number;
        picked_up: number;
      }>
    >`
      WITH base AS (
        SELECT id, sender_id, mode, status, degraded_at, first_downloaded_at
        FROM transfers
      ),
      user_activation AS (
        SELECT (SELECT count(*)::int FROM users) AS registered_users,
               (SELECT count(DISTINCT sender_id)::int FROM base) AS activated_users
      ),
      by_mode AS (
        SELECT
          count(*) FILTER (WHERE mode = 'lan')::int AS lan_started,
          count(*) FILTER (WHERE mode = 'lan' AND status = 'completed')::int AS lan_completed,
          count(*) FILTER (WHERE mode = 'relay')::int AS relay_started,
          count(*) FILTER (WHERE mode = 'relay' AND status = 'completed')::int AS relay_completed
        FROM base
      ),
      degrade AS (
        -- 分母：尝试过直连的记录 = 现在是直传的 + 曾经降级过的
        -- 一开始就判为中转的不算，它们没有「打洞」这个动作
        SELECT
          count(*) FILTER (WHERE mode = 'lan' OR degraded_at IS NOT NULL)::int AS attempted_direct,
          count(*) FILTER (WHERE degraded_at IS NOT NULL)::int AS degraded
        FROM base
      ),
      pickup AS (
        SELECT
          count(*) FILTER (WHERE status = 'completed')::int AS completed_total,
          count(*) FILTER (WHERE status = 'completed' AND first_downloaded_at IS NOT NULL)::int AS picked_up
        FROM base
      )
      SELECT ua.registered_users, ua.activated_users,
             bm.lan_started, bm.lan_completed, bm.relay_started, bm.relay_completed,
             dg.attempted_direct, dg.degraded,
             pk.completed_total, pk.picked_up
      FROM user_activation ua, by_mode bm, degrade dg, pickup pk
    `;

    const r = rows[0];
    if (!r) {
      return emptyFunnel();
    }

    // 失败原因分布：errorMessage 是自由文本，先归一化再计数，否则每条都是「唯一原因」
    const reasonRows = await this.prisma.$queryRaw<Array<{ reason: string; count: bigint }>>`
      SELECT COALESCE(NULLIF(trim(error_message), ''), '(未填写原因)') AS reason,
             count(*)::int AS count
      FROM transfers
      WHERE status IN ('failed', 'expired') OR (error_message IS NOT NULL AND error_message <> '')
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 10
    `;

    return {
      activation: {
        registeredUsers: Number(r.registered_users ?? 0),
        activatedUsers: Number(r.activated_users ?? 0),
      },
      successByMode: {
        lan: { started: Number(r.lan_started ?? 0), completed: Number(r.lan_completed ?? 0) },
        relay: { started: Number(r.relay_started ?? 0), completed: Number(r.relay_completed ?? 0) },
        overall: {
          started: Number(r.lan_started ?? 0) + Number(r.relay_started ?? 0),
          completed: Number(r.lan_completed ?? 0) + Number(r.relay_completed ?? 0),
        },
      },
      degradation: {
        attemptedDirect: Number(r.attempted_direct ?? 0),
        degraded: Number(r.degraded ?? 0),
      },
      failureReasons: reasonRows.map((x) => ({
        reason: String(x.reason),
        count: Number(x.count),
      })),
      pickup: {
        completed: Number(r.completed_total ?? 0),
        pickedUp: Number(r.picked_up ?? 0),
      },
    };
  }

  /**
   * 成本聚合（O3）：按天新增中转字节 + 越线账号数。
   *
   * 按 `created_at` 切桶而不是 `expires_at`：成本发生在「占用被创建」的那一刻，
   * 按过期日看会得到一条滞后 6 小时的曲线，判断不了今天到底涨了多少。
   */
  /**
   * 单个账号在窗口 [from, to) 内的用量（C 组：周报）。
   *
   * 全部下推成聚合 SQL：
   * 周报要遍历每个订阅者，如果改成「按 senderId 取全部记录再在进程里算」，
   * 一个重度用户的周报就会把他几百条历史读进内存，而这里只需要六个数。
   *
   * 窗口左闭右开：闭区间会让相邻两周重叠一条记录，于是
   * 「本周 12 条、上周 12 条」而总数只有 20 条——同一封信里数字互相矛盾。
   */
  async usageForSender(
    senderId: string,
    fromIso: string,
    toIso: string,
  ): Promise<UserUsageAggregate> {
    const from = new Date(fromIso);
    const to = new Date(toIso);

    const [agg] = await this.prisma.$queryRaw<
      Array<{
        created: number;
        completed: number;
        failed: number;
        relay_bytes: bigint | number | null;
        direct_bytes: bigint | number | null;
        picked_up: number;
      }>
    >`
      SELECT
        count(*)::int AS created,
        count(*) FILTER (WHERE status = 'completed')::int AS completed,
        count(*) FILTER (WHERE status = 'failed')::int AS failed,
        COALESCE(sum(total_bytes) FILTER (WHERE mode = 'relay'), 0) AS relay_bytes,
        COALESCE(sum(total_bytes) FILTER (WHERE mode = 'lan'), 0) AS direct_bytes,
        count(*) FILTER (WHERE status = 'completed' AND first_downloaded_at IS NOT NULL)::int AS picked_up
      FROM transfers
      WHERE sender_id = ${senderId}
        AND created_at >= ${from}
        AND created_at < ${to}
    `;

    /*
     * 收件人分布。
     *
     * 只统计填了邮箱的：文本快传与临时链接本来就没有收件人，
     * 把它们算进去会得到一个「你最常投给（空）」的荒谬结论。
     * 按 lower(email) 分组：同一地址大小写不同不该算两个人。
     */
    const recipients = await this.prisma.$queryRaw<
      Array<{ email: string; count: bigint | number }>
    >`
      SELECT lower(recipient_email) AS email, count(*)::int AS count
      FROM transfers
      WHERE sender_id = ${senderId}
        AND created_at >= ${from}
        AND created_at < ${to}
        AND recipient_email IS NOT NULL
        AND recipient_email <> ''
      GROUP BY 1
      ORDER BY 2 DESC, 1 ASC
      LIMIT 3
    `;

    const completed = Number(agg?.completed ?? 0);

    return {
      created: Number(agg?.created ?? 0),
      completed,
      failed: Number(agg?.failed ?? 0),
      relayBytes: Number(agg?.relay_bytes ?? 0),
      directBytes: Number(agg?.direct_bytes ?? 0),
      /*
       * 取件率的分母只算「本周完成的」。
       *
       * 把失败的也放进分母，等于用「传递失败」去拉低「对方没取」这个指标——
       * 两件事的改进方向完全不同（一个修网络，一个催收件人）。
       */
      completedForPickup: completed,
      pickedUp: Number(agg?.picked_up ?? 0),
      topRecipients: recipients.map((r) => ({
        email: String(r.email),
        count: Number(r.count),
      })),
    };
  }

  async cost(nowIsoStr: string, userWarnBytes: number): Promise<CostAggregate> {
    const now = new Date(nowIsoStr);
    const weekAgo = new Date(now.getTime() - 6 * 24 * 3600_000);
    const holdingWhere = {
      mode: 'relay',
      status: { notIn: ['expired', 'canceled', 'failed'] },
      // 同 overview：永久记录也算占用（见该处说明）
      OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
    };

    const [dailyRows, inUse, perUser] = await Promise.all([
      this.prisma.$queryRaw<Array<{ date: string; bytes: bigint; cnt: number }>>`
        SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS date,
               COALESCE(sum(total_bytes), 0)::bigint AS bytes,
               count(*)::int AS cnt
        FROM transfers
        WHERE mode = 'relay' AND created_at >= ${weekAgo}
        GROUP BY 1
        ORDER BY 1
      `,
      this.prisma.transfer.aggregate({ where: holdingWhere, _sum: { totalBytes: true } }),
      this.prisma.transfer.groupBy({
        by: ['senderId'],
        where: holdingWhere,
        _sum: { totalBytes: true },
      }) as Promise<Array<{ senderId: string; _sum?: { totalBytes?: unknown } }>>,
    ]);

    // 数据库只返回有数据的那几天，缺的补 0，否则趋势图会断轴
    const map = new Map<string, { relayBytes: number; relayTransfers: number }>();
    for (let i = 6; i >= 0; i -= 1) {
      map.set(dayKey(now.getTime() - i * 24 * 3600_000), { relayBytes: 0, relayTransfers: 0 });
    }
    for (const row of dailyRows) {
      map.set(String(row.date), {
        relayBytes: Number(row.bytes ?? 0),
        relayTransfers: Number(row.cnt ?? 0),
      });
    }

    const breachedUsers =
      userWarnBytes > 0
        ? perUser.filter((u) => Number(u._sum?.totalBytes ?? 0) >= userWarnBytes).length
        : 0;

    return {
      dailyRelayBytes: [...map.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, v]) => ({ date, ...v })),
      relayInUse: sumOf(inUse, 'totalBytes'),
      breachedUsers,
    };
  }
}

/** aggregate 结果的 _sum 取值：Prisma 把 BigInt 原样返回，统一转 number */
function sumOf(result: unknown, field: string): number {
  const sum = (result as { _sum?: Record<string, unknown> })?._sum;
  return Number(sum?.[field] ?? 0);
}
function emptyStatusCount(): Record<TransferStatus, number> {
  return {
    pending: 0,
    connecting: 0,
    transferring: 0,
    completed: 0,
    expired: 0,
    failed: 0,
    canceled: 0,
  };
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function emptyFunnel(): FunnelAggregate {
  return {
    activation: { registeredUsers: 0, activatedUsers: 0 },
    successByMode: {
      lan: { started: 0, completed: 0 },
      relay: { started: 0, completed: 0 },
      overall: { started: 0, completed: 0 },
    },
    degradation: { attemptedDirect: 0, degraded: 0 },
    failureReasons: [],
    pickup: { completed: 0, pickedUp: 0 },
  };
}

/* ─────────────── 密码重置令牌 ─────────────── */

function toResetToken(row: Record<string, unknown>): PasswordResetRecord {
  return {
    id: String(row.id),
    userId: String(row.userId),
    tokenHash: String(row.tokenHash),
    expiresAt: toIso(row.expiresAt),
    usedAt: toIsoOrNull(row.usedAt),
    createdAt: toIso(row.createdAt),
  };
}

class PrismaPasswordResetRepo implements PasswordResetRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    record: Omit<PasswordResetRecord, 'id' | 'createdAt' | 'usedAt'>,
  ): Promise<PasswordResetRecord> {
    const row = await this.prisma.passwordResetToken.create({
      data: {
        userId: record.userId,
        tokenHash: record.tokenHash,
        expiresAt: new Date(record.expiresAt),
      },
    });
    return toResetToken(row);
  }

  async findByHash(tokenHash: string): Promise<PasswordResetRecord | null> {
    const row = await this.prisma.passwordResetToken.findFirst({ where: { tokenHash } });
    return row ? toResetToken(row) : null;
  }

  /**
   * 一次性占用。
   *
   * 用 `updateMany` + `usedAt: null` 做条件更新，靠数据库的行锁保证
   * 「两个并发的重置请求只有一个能成功」——先查再改会存在竞态窗口，
   * 而这个窗口的后果是同一个令牌被用两次。
   */
  async consume(id: string, atIso: string): Promise<boolean> {
    const { count } = await this.prisma.passwordResetToken.updateMany({
      where: { id, usedAt: null },
      data: { usedAt: new Date(atIso) },
    });
    return count > 0;
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
  }
}

/* ─────────────── 邀请码 ─────────────── */

function toInvite(row: Record<string, unknown>): InviteRecord {
  return {
    id: String(row.id),
    code: String(row.code),
    email: (row.email as string | null) ?? null,
    maxUses: row.maxUses === null || row.maxUses === undefined ? null : Number(row.maxUses),
    usedCount: Number(row.usedCount ?? 0),
    expiresAt: toIsoOrNull(row.expiresAt),
    createdAt: toIso(row.createdAt),
    createdBy: (row.createdBy as string | null) ?? null,
    revokedAt: toIsoOrNull(row.revokedAt),
  };
}

class PrismaInviteRepo implements InviteRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    input: Omit<InviteRecord, 'id' | 'createdAt' | 'usedCount' | 'revokedAt'>,
  ): Promise<InviteRecord> {
    const row = await this.prisma.invite.create({
      data: {
        code: input.code,
        email: input.email,
        maxUses: input.maxUses,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        createdBy: input.createdBy,
      },
    });
    return toInvite(row);
  }

  async findByCode(code: string): Promise<InviteRecord | null> {
    const row = await this.prisma.invite.findUnique({ where: { code } });
    return row ? toInvite(row) : null;
  }

  /**
   * 占用一次。
   *
   * 与重置令牌同理：条件更新 + usedCount 自增，避免两个并发注册
   * 都用掉「最后一次」而实际进去两个人。
   * 邮箱绑定的一对一邀请在这里一并校验，避免「把别人的专属链接转发出去」。
   */
  async consume(code: string, email: string, nowIsoStr: string): Promise<boolean> {
    const now = new Date(nowIsoStr);
    const invite = await this.findByCode(code);
    if (!invite) return false;
    if (invite.revokedAt) return false;
    if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= now.getTime()) return false;
    if (invite.email && invite.email.trim().toLowerCase() !== email.trim().toLowerCase()) {
      return false;
    }
    if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) return false;

    const { count } = await this.prisma.invite.updateMany({
      where: {
        code,
        revokedAt: null,
        ...(invite.maxUses !== null ? { usedCount: { lt: invite.maxUses } } : {}),
      },
      data: { usedCount: { increment: 1 } },
    });
    return count > 0;
  }

  async list(limit: number): Promise<InviteRecord[]> {
    const rows = await this.prisma.invite.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(toInvite);
  }

  async revoke(id: string, atIso: string): Promise<InviteRecord | null> {
    try {
      const row = await this.prisma.invite.update({
        where: { id },
        data: { revokedAt: new Date(atIso) },
      });
      return toInvite(row);
    } catch {
      return null;
    }
  }
}

/* ─────────────── 内容票据（举报 / 反馈 / 申诉）─────────────── */

function toReport(row: Record<string, unknown>): ReportRecord {
  return {
    id: String(row.id),
    transferId: String(row.transferId),
    transferCode: String(row.transferCode),
    /*
     * kind 缺省兜底成 'report'：迁移新增这一列之前写入的行不会有值，
     * 而「这一行是什么票据」不允许是空——空值会让它在后台的三个分组里同时消失。
     */
    kind: (row.kind as string | null) ?? 'report',
    category: String(row.category),
    detail: (row.detail as string | null) ?? null,
    contactEmail: (row.contactEmail as string | null) ?? null,
    status: String(row.status) as ReportRecord['status'],
    ip: (row.ip as string | null) ?? null,
    createdAt: toIso(row.createdAt),
    resolvedAt: toIsoOrNull(row.resolvedAt),
    resolution: (row.resolution as string | null) ?? null,
    receiptNotifiedAt: toIsoOrNull(row.receiptNotifiedAt),
    appealOfId: (row.appealOfId as string | null) ?? null,
  };
}

class PrismaReportRepo implements ReportRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    input: Omit<
      ReportRecord,
      'id' | 'createdAt' | 'resolvedAt' | 'resolution' | 'status' | 'receiptNotifiedAt'
    >,
  ): Promise<ReportRecord> {
    const row = await this.prisma.transferReport.create({
      data: {
        transferId: input.transferId,
        transferCode: input.transferCode,
        kind: input.kind,
        category: input.category,
        detail: input.detail,
        contactEmail: input.contactEmail,
        ip: input.ip,
        appealOfId: input.appealOfId,
      },
    });
    return toReport(row);
  }

  async findById(id: string): Promise<ReportRecord | null> {
    const row = await this.prisma.transferReport.findUnique({ where: { id } });
    return row ? toReport(row) : null;
  }

  async existsForTransfer(transferId: string, kind: string): Promise<boolean> {
    const row = await this.prisma.transferReport.findFirst({
      where: { transferId, kind, status: { in: ['open', 'reviewing'] } },
    });
    return Boolean(row);
  }

  async findLatestForTransfer(transferId: string, kind: string): Promise<ReportRecord | null> {
    const row = await this.prisma.transferReport.findFirst({
      where: { transferId, kind },
      orderBy: { createdAt: 'desc' },
    });
    return row ? toReport(row) : null;
  }

  async list(query: {
    status: ReportStatus | null;
    kind: string | null;
    page: number;
    pageSize: number;
  }): Promise<{ rows: ReportRecord[]; total: number }> {
    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.kind) where.kind = query.kind;

    const [total, rows] = await Promise.all([
      this.prisma.transferReport.count({ where }),
      this.prisma.transferReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return { rows: rows.map(toReport), total };
  }

  async countOpen(): Promise<number> {
    return this.prisma.transferReport.count({ where: { status: { in: ['open', 'reviewing'] } } });
  }

  async countOpenByKind(): Promise<Record<string, number>> {
    /*
     * 用 groupBy 而不是「取全部再在内存里数」：票据表是只增不减的（合规证据要留存），
     * 内存计数会随上线时间线性变慢，而看板是每次打开都要算的。
     */
    const rows = await this.prisma.transferReport.groupBy({
      by: ['kind'],
      where: { status: { in: ['open', 'reviewing'] } },
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const row of rows) {
      const kind = typeof row.kind === 'string' ? row.kind : 'report';
      const counts = row._count as { _all?: number } | undefined;
      out[kind] = counts?._all ?? 0;
    }
    return out;
  }

  async update(
    id: string,
    patch: {
      status: ReportStatus;
      resolution: string | null;
      resolvedAt: string | null;
      receiptNotifiedAt?: string | null;
    },
  ): Promise<ReportRecord | null> {
    try {
      const row = await this.prisma.transferReport.update({
        where: { id },
        data: {
          status: patch.status,
          resolution: patch.resolution,
          resolvedAt: patch.resolvedAt ? new Date(patch.resolvedAt) : null,
          // 只在调用方明确给出时才写：不传表示「这次不动回执标记」
          ...(patch.receiptNotifiedAt !== undefined
            ? {
                receiptNotifiedAt: patch.receiptNotifiedAt
                  ? new Date(patch.receiptNotifiedAt)
                  : null,
              }
            : {}),
        },
      });
      return toReport(row);
    } catch {
      return null;
    }
  }
}

/* ─────────────── 运行时站点设置 ─────────────── */

const SETTINGS_ID = 'singleton';

function toSettings(row: Record<string, unknown>): SiteSettingsRecord {
  const mode = String(row.mode ?? 'internal');
  return {
    mode: mode === 'public' ? 'public' : 'internal',
    inviteRequired: Boolean(row.inviteRequired ?? false),
    anonSendEnabled: Boolean(row.anonSendEnabled ?? false),
    updatedAt: toIso(row.updatedAt),
    updatedBy: (row.updatedBy as string | null) ?? null,
  };
}

class PrismaSettingsRepo implements SettingsRepo {
  constructor(private readonly prisma: PrismaLike) {}

  /**
   * 读设置。
   *
   * 无记录时**不写库**，直接返回调用方给的初始值：
   * 「只读一次看板」不应该产生副作用，否则一个只读接口会在库里造出记录来。
   * 真正落库发生在第一次 save。
   */
  async load(defaults: SiteSettingsRecord): Promise<SiteSettingsRecord> {
    const row = await this.prisma.siteSetting.findUnique({ where: { id: SETTINGS_ID } });
    return row ? toSettings(row) : { ...defaults };
  }

  async save(next: SiteSettingsRecord): Promise<SiteSettingsRecord> {
    // upsert：单行表没有「先建后改」的区分，两种情形都是写同一行
    const row = await this.prisma.siteSetting.upsert({
      where: { id: SETTINGS_ID },
      create: {
        id: SETTINGS_ID,
        mode: next.mode,
        inviteRequired: next.inviteRequired,
        anonSendEnabled: next.anonSendEnabled,
        updatedAt: new Date(next.updatedAt),
        updatedBy: next.updatedBy,
      },
      update: {
        mode: next.mode,
        inviteRequired: next.inviteRequired,
        anonSendEnabled: next.anonSendEnabled,
        updatedAt: new Date(next.updatedAt),
        updatedBy: next.updatedBy,
      },
    });
    return toSettings(row);
  }
}

/* ─────────────── 中转存储的后台配置 ─────────────── */

const STORAGE_SETTINGS_ID = 'singleton';

function toStorageSetting(row: Record<string, unknown>): StorageSettingRecord {
  return {
    driver: row.driver === 's3' ? 's3' : 'local',
    provider: (row.provider as StorageSettingRecord['provider']) ?? null,
    endpoint: (row.endpoint as string | null) ?? null,
    bucket: (row.bucket as string | null) ?? null,
    region: (row.region as string | null) ?? null,
    accessKey: (row.accessKey as string | null) ?? null,
    secretKey: (row.secretKey as string | null) ?? null,
    forcePathStyle:
      row.forcePathStyle === null || row.forcePathStyle === undefined
        ? null
        : Boolean(row.forcePathStyle),
    updatedAt: toIso(row.updatedAt),
    updatedBy: (row.updatedBy as string | null) ?? null,
  };
}

class PrismaStorageSettingRepo implements StorageSettingRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async load(): Promise<StorageSettingRecord | null> {
    const row = await this.prisma.storageSetting.findUnique({ where: { id: STORAGE_SETTINGS_ID } });
    return row ? toStorageSetting(row) : null;
  }

  async save(next: StorageSettingRecord): Promise<StorageSettingRecord> {
    const row = await this.prisma.storageSetting.upsert({
      where: { id: STORAGE_SETTINGS_ID },
      create: {
        id: STORAGE_SETTINGS_ID,
        driver: next.driver,
        provider: next.provider,
        endpoint: next.endpoint,
        bucket: next.bucket,
        region: next.region,
        accessKey: next.accessKey,
        secretKey: next.secretKey,
        forcePathStyle: next.forcePathStyle,
        updatedAt: new Date(next.updatedAt),
        updatedBy: next.updatedBy,
      },
      update: {
        driver: next.driver,
        provider: next.provider,
        endpoint: next.endpoint,
        bucket: next.bucket,
        region: next.region,
        accessKey: next.accessKey,
        secretKey: next.secretKey,
        forcePathStyle: next.forcePathStyle,
        updatedAt: new Date(next.updatedAt),
        updatedBy: next.updatedBy,
      },
    });
    return toStorageSetting(row);
  }

  async remove(): Promise<boolean> {
    try {
      await this.prisma.storageSetting.delete({ where: { id: STORAGE_SETTINGS_ID } });
      return true;
    } catch {
      // 记录本来就不存在：目标状态（跟随部署配置）已经达成
      return false;
    }
  }
}

/* ─────────────── 首页公告 / 广告位 ─────────────── */

const BANNER_SLOTS: ReadonlySet<string> = new Set(['notice', 'promo']);
const BANNER_FORMATS: ReadonlySet<string> = new Set(['text', 'html', 'image']);
const BANNER_TONES: ReadonlySet<string> = new Set(['info', 'success', 'warning', 'danger', 'neutral']);

/**
 * 库里的字符串收敛回枚举。
 *
 * 必须兜底：`slot` / `format` / `tone` 在库里是 TEXT 而不是 PG enum，
 * 是为了让加一个基调不需要写迁移。代价是**库里的值不受约束**——
 * 手工改过库、或者回滚过一次发版，都可能留下一个不认识的字符串。
 * 不兜底的话它会一路穿到前端，变成一个渲染不出任何样式的空白横幅。
 */
function toBanner(row: Record<string, unknown>): BannerRecord {
  const slot = String(row.slot ?? 'notice');
  const format = String(row.format ?? 'text');
  const tone = String(row.tone ?? 'info');
  return {
    id: String(row.id),
    slot: (BANNER_SLOTS.has(slot) ? slot : 'notice') as BannerSlot,
    format: (BANNER_FORMATS.has(format) ? format : 'text') as BannerFormat,
    tone: (BANNER_TONES.has(tone) ? tone : 'info') as BannerTone,
    body: String(row.body ?? ''),
    imageUrl: (row.imageUrl as string | null) ?? null,
    imageAlt: (row.imageAlt as string | null) ?? null,
    linkUrl: (row.linkUrl as string | null) ?? null,
    linkExternal: Boolean(row.linkExternal ?? false),
    sortOrder: Number(row.sortOrder ?? 0),
    enabled: Boolean(row.enabled ?? true),
    startsAt: toIsoOrNull(row.startsAt),
    endsAt: toIsoOrNull(row.endsAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    createdBy: (row.createdBy as string | null) ?? null,
  };
}

function toSiteAsset(row: Record<string, unknown>): SiteAssetRecord {
  return {
    id: String(row.id),
    mime: String(row.mime ?? 'application/octet-stream'),
    bytes: Number(row.bytes ?? 0),
    filename: (row.filename as string | null) ?? null,
    createdAt: toIso(row.createdAt),
    createdBy: (row.createdBy as string | null) ?? null,
  };
}

/**
 * 这两个类对外导出，只为了能被 scripts/banner-prisma-test.mts 直接用真实
 * PrismaClient 驱动一遍。
 *
 * 为什么值得为测试开这个口子：`PrismaLike` 是手写接口，delegate 名拼错
 * 或 `Bytes` 字段读回形状不对，**类型检查一律看不出来**——只会在生产
 * 第一次「新增公告 / 上传图片」时炸。让测试连真库跑一遍是唯一能提前发现的办法。
 */
export class PrismaBannerRepo implements BannerRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async listVisible(slot: BannerSlot | null, nowIsoStr: string): Promise<BannerRecord[]> {
    const now = new Date(nowIsoStr);
    const rows = await this.prisma.banner.findMany({
      where: {
        ...(slot ? { slot } : {}),
        enabled: true,
        // 时间窗过滤在库里做：见 BannerRepo.listVisible 的说明
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      // 与内存实现严格一致：sortOrder 升序 → 同序号按创建时间倒序
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map(toBanner);
  }

  async listAll(slot: BannerSlot | null): Promise<BannerRecord[]> {
    const rows = await this.prisma.banner.findMany({
      where: slot ? { slot } : {},
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map(toBanner);
  }

  async findById(id: string): Promise<BannerRecord | null> {
    const row = await this.prisma.banner.findUnique({ where: { id } });
    return row ? toBanner(row) : null;
  }

  async create(input: BannerCreateInput): Promise<BannerRecord> {
    const row = await this.prisma.banner.create({
      data: {
        slot: input.slot,
        format: input.format,
        tone: input.tone,
        body: input.body,
        imageUrl: input.imageUrl,
        imageAlt: input.imageAlt,
        linkUrl: input.linkUrl,
        linkExternal: input.linkExternal,
        sortOrder: input.sortOrder,
        enabled: input.enabled,
        startsAt: input.startsAt ? new Date(input.startsAt) : null,
        endsAt: input.endsAt ? new Date(input.endsAt) : null,
        createdBy: input.createdBy,
      },
    });
    return toBanner(row);
  }

  async update(id: string, patch: BannerPatch): Promise<BannerRecord | null> {
    /**
     * 只把 patch 里**确实存在**的键放进 data。
     *
     * Prisma 的 update 本身就忽略 undefined 字段，但显式挑字段还多一层保障：
     * 将来若有人把 patch 从 Partial<> 改成带默认值的完整对象，
     * 这个写法会让「不动的那一列」继续不被写上，而不是被默默重置。
     */
    const data: Record<string, unknown> = {};
    if (patch.slot !== undefined) data.slot = patch.slot;
    if (patch.format !== undefined) data.format = patch.format;
    if (patch.tone !== undefined) data.tone = patch.tone;
    if (patch.body !== undefined) data.body = patch.body;
    if (patch.imageUrl !== undefined) data.imageUrl = patch.imageUrl;
    if (patch.imageAlt !== undefined) data.imageAlt = patch.imageAlt;
    if (patch.linkUrl !== undefined) data.linkUrl = patch.linkUrl;
    if (patch.linkExternal !== undefined) data.linkExternal = patch.linkExternal;
    if (patch.sortOrder !== undefined) data.sortOrder = patch.sortOrder;
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    if (patch.startsAt !== undefined) data.startsAt = patch.startsAt ? new Date(patch.startsAt) : null;
    if (patch.endsAt !== undefined) data.endsAt = patch.endsAt ? new Date(patch.endsAt) : null;
    // 改过的记录必须有 updatedAt，否则后台「上次修改」永远停在创建时刻
    data.updatedAt = new Date();

    try {
      const row = await this.prisma.banner.update({ where: { id }, data });
      return toBanner(row);
    } catch {
      // 记录不存在时 Prisma 抛 P2025；这里统一折成 null，由调用方转 404
      return null;
    }
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.prisma.banner.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }
}

/* ─────────────── 桌面客户端公告 ─────────────── */

const CLIENT_NOTICE_LEVELS: ReadonlySet<string> = new Set(['info', 'warning', 'critical']);
const CLIENT_NOTICE_DISPLAYS: ReadonlySet<string> = new Set(['bar', 'modal']);

/**
 * 库里的字符串收敛回枚举，理由与 toBanner 相同：
 * level / display 是 TEXT 列，手工改库或回滚发版都可能留下不认识的值。
 * 不兜底的话客户端会拿到一个渲染不出样式的级别，公告等于没发。
 */
function toClientNotice(row: Record<string, unknown>): ClientNoticeRecord {
  const level = String(row.level ?? 'info');
  const display = String(row.display ?? 'bar');
  return {
    id: String(row.id),
    level: (CLIENT_NOTICE_LEVELS.has(level) ? level : 'info') as ClientNoticeLevel,
    display: (CLIENT_NOTICE_DISPLAYS.has(display) ? display : 'bar') as ClientNoticeDisplay,
    title: String(row.title ?? ''),
    body: String(row.body ?? ''),
    actionLabel: (row.actionLabel as string | null) ?? null,
    actionUrl: (row.actionUrl as string | null) ?? null,
    minVersion: (row.minVersion as string | null) ?? null,
    maxVersion: (row.maxVersion as string | null) ?? null,
    enabled: Boolean(row.enabled ?? true),
    sortOrder: Number(row.sortOrder ?? 0),
    startsAt: toIsoOrNull(row.startsAt),
    endsAt: toIsoOrNull(row.endsAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    createdBy: (row.createdBy as string | null) ?? null,
  };
}

export class PrismaClientNoticeRepo implements ClientNoticeRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async listVisible(nowIsoStr: string): Promise<ClientNoticeRecord[]> {
    const now = new Date(nowIsoStr);
    const rows = await this.prisma.clientNotice.findMany({
      where: {
        enabled: true,
        // 时间窗下推到库里，与 BannerRepo.listVisible 同一口径
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map(toClientNotice);
  }

  async listAll(): Promise<ClientNoticeRecord[]> {
    const rows = await this.prisma.clientNotice.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map(toClientNotice);
  }

  async findById(id: string): Promise<ClientNoticeRecord | null> {
    const row = await this.prisma.clientNotice.findUnique({ where: { id } });
    return row ? toClientNotice(row) : null;
  }

  async create(input: ClientNoticeCreateInput): Promise<ClientNoticeRecord> {
    const row = await this.prisma.clientNotice.create({
      data: {
        level: input.level,
        display: input.display,
        title: input.title,
        body: input.body,
        actionLabel: input.actionLabel,
        actionUrl: input.actionUrl,
        minVersion: input.minVersion,
        maxVersion: input.maxVersion,
        enabled: input.enabled,
        sortOrder: input.sortOrder,
        startsAt: input.startsAt ? new Date(input.startsAt) : null,
        endsAt: input.endsAt ? new Date(input.endsAt) : null,
        createdBy: input.createdBy,
      },
    });
    return toClientNotice(row);
  }

  async update(id: string, patch: ClientNoticePatch): Promise<ClientNoticeRecord | null> {
    // 只把真的出现过的键放进 data：undefined ≠ 置空
    const data: Record<string, unknown> = {};
    if (patch.level !== undefined) data.level = patch.level;
    if (patch.display !== undefined) data.display = patch.display;
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.body !== undefined) data.body = patch.body;
    if (patch.actionLabel !== undefined) data.actionLabel = patch.actionLabel;
    if (patch.actionUrl !== undefined) data.actionUrl = patch.actionUrl;
    if (patch.minVersion !== undefined) data.minVersion = patch.minVersion;
    if (patch.maxVersion !== undefined) data.maxVersion = patch.maxVersion;
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    if (patch.sortOrder !== undefined) data.sortOrder = patch.sortOrder;
    if (patch.startsAt !== undefined) data.startsAt = patch.startsAt ? new Date(patch.startsAt) : null;
    if (patch.endsAt !== undefined) data.endsAt = patch.endsAt ? new Date(patch.endsAt) : null;
    data.updatedAt = new Date();

    try {
      const row = await this.prisma.clientNotice.update({ where: { id }, data });
      return toClientNotice(row);
    } catch {
      // P2025（记录不存在）折成 null，由调用方转 404
      return null;
    }
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.prisma.clientNotice.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }
}

export class PrismaSiteAssetRepo implements SiteAssetRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(input: {
    mime: string;
    filename: string | null;
    data: Uint8Array;
    createdBy: string | null;
  }): Promise<SiteAssetRecord> {
    const row = await this.prisma.siteAsset.create({
      data: {
        mime: input.mime,
        bytes: input.data.byteLength,
        filename: input.filename,
        // Prisma 的 Bytes 收 Buffer / Uint8Array；这里转成 Buffer 是为了
        // 在两种 pg 驱动（adapter 与原生）下行为一致
        data: Buffer.from(input.data),
        createdBy: input.createdBy,
      },
    });
    return toSiteAsset(row);
  }

  async findData(id: string): Promise<{ meta: SiteAssetRecord; data: Uint8Array } | null> {
    const row = await this.prisma.siteAsset.findUnique({ where: { id } });
    if (!row) return null;
    const raw = row.data;
    const data =
      raw instanceof Uint8Array
        ? new Uint8Array(raw)
        : Buffer.isBuffer(raw)
          ? new Uint8Array(raw)
          : new Uint8Array(0);
    return { meta: toSiteAsset(row), data };
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.prisma.siteAsset.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }
}

/* ─────────────── 个人访问令牌（B 组：开放 API）─────────────── */

function toPat(row: Record<string, unknown>): PatRecord {
  return {
    id: String(row.id),
    userId: String(row.userId),
    name: String(row.name ?? ''),
    tokenHash: String(row.tokenHash),
    hint: String(row.hint ?? ''),
    /*
     * scopes 存的是逗号分隔字符串。解析时**过滤未知值**：
     * 以后若删掉某个 scope，老令牌不该因此整把失效——
     * 它只是少了那一条权限，剩下该干的活照样干。
     */
    scopes: parseScopes(row.scopes),
    expiresAt: toIsoOrNull(row.expiresAt),
    revokedAt: toIsoOrNull(row.revokedAt),
    lastUsedAt: toIsoOrNull(row.lastUsedAt),
    ip: (row.ip as string | null) ?? null,
    createdAt: toIso(row.createdAt),
  };
}

/** 逗号分隔 → PatScope[]。未知值直接丢弃（见 toPat 的说明） */
function parseScopes(raw: unknown): PatScope[] {
  const text = typeof raw === 'string' ? raw : '';
  const known: PatScope[] = ['transfers:read', 'transfers:write', 'upload:relay'];
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is PatScope => (known as string[]).includes(s));
}

class PrismaPatRepo implements PatRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    input: Omit<PatRecord, 'id' | 'createdAt' | 'revokedAt' | 'lastUsedAt'>,
  ): Promise<PatRecord> {
    const row = await this.prisma.personalAccessToken.create({
      data: {
        userId: input.userId,
        name: input.name,
        tokenHash: input.tokenHash,
        hint: input.hint,
        scopes: input.scopes.join(','),
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        ip: input.ip,
      },
    });
    return toPat(row);
  }

  async findByHash(tokenHash: string): Promise<PatRecord | null> {
    const row = await this.prisma.personalAccessToken.findUnique({ where: { tokenHash } });
    return row ? toPat(row) : null;
  }

  async listForUser(userId: string): Promise<PatRecord[]> {
    const rows = await this.prisma.personalAccessToken.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toPat);
  }

  async revoke(id: string, atIso: string): Promise<PatRecord | null> {
    /*
     * 幂等：只撤「还没撤销的」那一行。
     *
     * 用 updateMany + revokedAt: null 而不是 update：
     * 界面上点两次是常态，而 update 的第二次会把撤销时刻刷新成「刚刚」，
     * 于是审计里「什么时候撤的」就变成了「他最后点了一下」。 
     */
    await this.prisma.personalAccessToken.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: new Date(atIso) },
    });
    const row = await this.prisma.personalAccessToken.findUnique({ where: { id } });
    return row ? toPat(row) : null;
  }

  async touch(id: string, atIso: string): Promise<void> {
    /*
     * 单条 UPDATE，不读改写。
     *
     * 这一列只是「最近一次用」，并发下谁后到谁赢完全无所谓；
     * 而「读出来再写回去」会在并发请求里互相覆盖——更糟的是，
     * 若把整行读出来再写回，会把同时发生的 revoke 一并覆盖掉。
     */
    await this.prisma.personalAccessToken.updateMany({
      where: { id },
      data: { lastUsedAt: new Date(atIso) },
    });
  }

  async revokeAllForUser(userId: string, atIso: string): Promise<number> {
    const res = await this.prisma.personalAccessToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date(atIso) },
    });
    return res.count;
  }
}

/* ─────────────── 设备在场（B 组：同网设备列表）─────────────── */

function toPresence(row: Record<string, unknown>): PresenceRecord {
  const platform = row.platform;
  return {
    id: String(row.id),
    userId: String(row.userId),
    deviceKey: String(row.deviceKey),
    deviceName: String(row.deviceName ?? ''),
    ip: String(row.ip ?? ''),
    platform: platform === 'web' || platform === 'cli' ? platform : 'unknown',
    lastSeenAt: toIso(row.lastSeenAt),
    createdAt: toIso(row.createdAt),
  };
}

class PrismaPresenceRepo implements PresenceRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async touch(input: {
    userId: string;
    deviceKey: string;
    ip: string;
    platform: 'web' | 'cli' | 'unknown';
    deviceName?: string;
    atIso: string;
  }): Promise<PresenceRecord> {
    const row = await this.prisma.devicePresence.upsert({
      where: { userId_deviceKey: { userId: input.userId, deviceKey: input.deviceKey } },
      create: {
        userId: input.userId,
        deviceKey: input.deviceKey,
        deviceName: input.deviceName ?? '',
        ip: input.ip,
        platform: input.platform,
        lastSeenAt: new Date(input.atIso),
      },
      update: {
        ip: input.ip,
        platform: input.platform,
        lastSeenAt: new Date(input.atIso),
        /*
         * deviceName 刻意**不在 update 里**。
         *
         * 心跳不该改名：用户在设置里改过名字之后，下一次心跳
         * 若带着空值/旧值把它写回去，那个名字就会神秘地消失。
         * 改名走 setDeviceName，那是一条显式动作。
         */
      },
    });
    return toPresence(row);
  }

  async listOnline(query: {
    sinceIso: string;
    excludeUserId: string | null;
  }): Promise<PresenceRecord[]> {
    const where: Record<string, unknown> = {
      lastSeenAt: { gte: new Date(query.sinceIso) },
    };
    if (query.excludeUserId) where.userId = { not: query.excludeUserId };

    const rows = await this.prisma.devicePresence.findMany({
      where,
      orderBy: { lastSeenAt: 'desc' },
      take: 200,
    });
    return rows.map(toPresence);
  }

  async purgeStale(beforeIso: string): Promise<number> {
    const res = await this.prisma.devicePresence.deleteMany({
      where: { lastSeenAt: { lt: new Date(beforeIso) } },
    });
    return res.count;
  }

  async setDeviceName(id: string, userId: string, name: string): Promise<PresenceRecord | null> {
    // 只能改自己的：where 里带 userId 就是权限边界，不靠调用方记得先查
    await this.prisma.devicePresence.updateMany({
      where: { id, userId },
      data: { deviceName: name },
    });
    const rows = await this.prisma.devicePresence.findMany({ where: { id, userId }, take: 1 });
    const row = rows[0];
    return row ? toPresence(row) : null;
  }
}

/* ─────────────── Web Push 订阅 ─────────────── */

function toPushSubscription(row: Record<string, unknown>): PushSubscriptionRecord {
  return {
    id: String(row.id),
    userId: String(row.userId),
    endpoint: String(row.endpoint),
    p256dh: String(row.p256dh ?? ''),
    auth: String(row.auth ?? ''),
    deviceLabel: String(row.deviceLabel ?? ''),
    createdAt: toIso(row.createdAt),
  };
}

class PrismaPushSubscriptionRepo implements PushSubscriptionRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async upsert(input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    deviceLabel: string;
  }): Promise<PushSubscriptionRecord> {
    // endpoint 是唯一键：重订阅覆盖密钥与设备标签
    const row = await this.prisma.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: {
        userId: input.userId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel: input.deviceLabel,
      },
      update: {
        userId: input.userId,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel: input.deviceLabel,
      },
    });
    return toPushSubscription(row);
  }

  async listByUser(userId: string): Promise<PushSubscriptionRecord[]> {
    const rows = await this.prisma.pushSubscription.findMany({ where: { userId } });
    return rows.map(toPushSubscription);
  }

  async remove(userId: string, endpoint: string): Promise<boolean> {
    // where 同时带 userId + endpoint：越权退订删不到别人的设备
    const res = await this.prisma.pushSubscription.deleteMany({
      where: { userId, endpoint },
    });
    return res.count > 0;
  }

  async removeByEndpoint(endpoint: string): Promise<boolean> {
    const res = await this.prisma.pushSubscription.deleteMany({ where: { endpoint } });
    return res.count > 0;
  }
}

/* ─────────────── 审计日志外送（C 组：webhook）─────────────── */

/** 逗号分隔的事件类型 → AuditEventType[]。未知值丢弃（与 parseScopes 同一口径） */
function parseEventTypes(raw: unknown): AuditEventType[] {
  const text = typeof raw === 'string' ? raw : '';
  const known = AuditEventType.options as readonly string[];
  return text
    .split(',')
    .map((x) => x.trim())
    .filter((x): x is AuditEventType => known.includes(x));
}

function toAuditWebhook(row: Record<string, unknown>): AuditWebhookRecord {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    url: String(row.url ?? ''),
    events: parseEventTypes(row.events),
    enabled: Boolean(row.enabled ?? true),
    // 明文密钥：只允许投递器用，任何管理端 DTO 都不得包含它
    secret: String(row.secret ?? ''),
    secretHint: String(row.secretHint ?? ''),
    lastDeliveryAt: toIsoOrNull(row.lastDeliveryAt),
    lastDeliveryOk: row.lastDeliveryOk === null || row.lastDeliveryOk === undefined
      ? null
      : Boolean(row.lastDeliveryOk),
    lastDeliveryError: (row.lastDeliveryError as string | null) ?? null,
    createdAt: toIso(row.createdAt),
    createdBy: (row.createdBy as string | null) ?? null,
  };
}

function toAuditDelivery(row: Record<string, unknown>): AuditDeliveryRecord {
  const status = String(row.status ?? 'pending');
  return {
    id: String(row.id),
    webhookId: String(row.webhookId),
    eventId: String(row.eventId),
    eventType: String(row.eventType) as AuditEventType,
    payload: (row.payload as Record<string, unknown> | null) ?? {},
    status:
      status === 'delivered' || status === 'failed' || status === 'dead' ? status : 'pending',
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: toIso(row.nextAttemptAt),
    responseStatus: row.responseStatus === null || row.responseStatus === undefined
      ? null
      : Number(row.responseStatus),
    error: (row.error as string | null) ?? null,
    createdAt: toIso(row.createdAt),
    lastAttemptAt: toIsoOrNull(row.lastAttemptAt),
  };
}

class PrismaAuditWebhookRepo implements AuditWebhookRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(
    input: Omit<
      AuditWebhookRecord,
      'id' | 'createdAt' | 'lastDeliveryAt' | 'lastDeliveryOk' | 'lastDeliveryError'
    >,
  ): Promise<AuditWebhookRecord> {
    const row = await this.prisma.auditWebhook.create({
      data: {
        name: input.name,
        url: input.url,
        events: input.events.join(','),
        enabled: input.enabled,
        secret: input.secret,
        secretHint: input.secretHint,
        createdBy: input.createdBy,
      },
    });
    return toAuditWebhook(row);
  }

  async findById(id: string): Promise<AuditWebhookRecord | null> {
    const row = await this.prisma.auditWebhook.findUnique({ where: { id } });
    return row ? toAuditWebhook(row) : null;
  }

  async list(): Promise<AuditWebhookRecord[]> {
    const rows = await this.prisma.auditWebhook.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toAuditWebhook);
  }

  async listEnabledForEvent(eventType: AuditEventType): Promise<AuditWebhookRecord[]> {
    const rows = await this.prisma.auditWebhook.findMany({ where: { enabled: true } });
    /*
     * 订阅过滤在进程里做，因为 events 是逗号分隔字符串。
     *
     * 为什么不在 SQL 里 LIKE：`events LIKE '%transfer.created%'` 会误命中
     * `transfer.createdX`；更麻烦的是它还会命中 `transfer.created` 是
     * 另一个值的一部分这类情况。webhook 数量是个位数，进程里精确匹配更可靠。
     */
    return rows.map(toAuditWebhook).filter((w) => w.events.includes(eventType));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<AuditWebhookRecord, 'name' | 'url' | 'events' | 'enabled' | 'secret' | 'secretHint'>
    >,
  ): Promise<AuditWebhookRecord | null> {
    const data: Record<string, unknown> = {};
    if (patch.name !== undefined) data.name = patch.name;
    if (patch.url !== undefined) data.url = patch.url;
    if (patch.events !== undefined) data.events = patch.events.join(',');
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    if (patch.secret !== undefined) data.secret = patch.secret;
    if (patch.secretHint !== undefined) data.secretHint = patch.secretHint;

    try {
      const row = await this.prisma.auditWebhook.update({ where: { id }, data });
      return toAuditWebhook(row);
    } catch {
      return null;
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      await this.prisma.auditWebhook.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }

  async recordDeliveryOutcome(
    id: string,
    atIso: string,
    ok: boolean,
    error: string | null,
  ): Promise<void> {
    // 成功时把上一条错误清掉：留着它会让后台一直显示「上次失败」，
    // 而那条失败早已被后面的成功覆盖
    await this.prisma.auditWebhook.updateMany({
      where: { id },
      data: {
        lastDeliveryAt: new Date(atIso),
        lastDeliveryOk: ok,
        lastDeliveryError: ok ? null : error,
      },
    });
  }
}

class PrismaAuditDeliveryRepo implements AuditDeliveryRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async enqueue(input: {
    webhookId: string;
    eventId: string;
    eventType: AuditEventType;
    payload: Record<string, unknown>;
  }): Promise<AuditDeliveryRecord | null> {
    /*
     * 幂等：同一 (webhookId, eventId) 只入队一次。
     *
     * 先查后插在这里是安全的：eventId 由服务端生成且一次事件只生成一个，
     * 重复调用来自「业务重试」而不是高并发抢同一事件。
     * 真正的并发防线是「一个事件一份快照」，不需要数据库唯一约束兜底。
     */
    const existing = await this.prisma.auditDelivery.findFirst({
      where: { webhookId: input.webhookId, eventId: input.eventId },
    });
    if (existing) return null;

    const row = await this.prisma.auditDelivery.create({
      data: {
        webhookId: input.webhookId,
        eventId: input.eventId,
        eventType: input.eventType,
        payload: input.payload,
      },
    });
    return toAuditDelivery(row);
  }

  async due(nowIsoStr: string, limit: number): Promise<AuditDeliveryRecord[]> {
    const rows = await this.prisma.auditDelivery.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: new Date(nowIsoStr) } },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
    return rows.map(toAuditDelivery);
  }

  async markAttempt(
    id: string,
    patch: {
      status: AuditDeliveryRecord['status'];
      attempts: number;
      nextAttemptAt: string;
      responseStatus: number | null;
      error: string | null;
      atIso: string;
    },
  ): Promise<void> {
    await this.prisma.auditDelivery.updateMany({
      where: { id },
      data: {
        status: patch.status,
        attempts: patch.attempts,
        nextAttemptAt: new Date(patch.nextAttemptAt),
        responseStatus: patch.responseStatus,
        error: patch.error,
        lastAttemptAt: new Date(patch.atIso),
      },
    });
  }

  async page(input: {
    webhookId: string | null;
    page: number;
    pageSize: number;
  }): Promise<AuditDeliveryPage> {
    const where: Record<string, unknown> = {};
    if (input.webhookId) where.webhookId = input.webhookId;

    // count 与 findMany 用同一份 where，保证 total 与当页内容一致
    const [total, rows] = await Promise.all([
      this.prisma.auditDelivery.count({ where }),
      this.prisma.auditDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (input.page - 1) * input.pageSize,
        take: input.pageSize,
      }),
    ]);
    return { rows: rows.map(toAuditDelivery), total };
  }

  async requeue(id: string, nowIsoStr: string): Promise<AuditDeliveryRecord | null> {
    /*
     * 手动重投把 attempts 归零。
     *
     * 人工点「重投」的语义是「环境已经修好了，当作一次新尝试」。
     * 保留计数会让它一上来就贴着 AUDIT_MAX_ATTEMPTS，一次网络抖动就进死信——
     * 于是运维点了一次按钮却什么都没发生。
     */
    await this.prisma.auditDelivery.updateMany({
      where: { id },
      data: {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(nowIsoStr),
        error: null,
        responseStatus: null,
      },
    });
    const row = await this.prisma.auditDelivery.findUnique({ where: { id } });
    return row ? toAuditDelivery(row) : null;
  }

  /**
   * outbox 水位。
   *
   * 三条 count 合成一次 Promise.all；最老一条用 orderBy + take 1 取，
   * 而不是把 pending 全捞出来再算 min——积压越多越慢的写法在这里最致命。
   */
  async stats(nowIsoStr: string): Promise<AuditOutboxStats> {
    const [pending, dead, delivered, oldest] = await Promise.all([
      this.prisma.auditDelivery.count({ where: { status: 'pending' } }),
      this.prisma.auditDelivery.count({ where: { status: 'dead' } }),
      this.prisma.auditDelivery.count({ where: { status: 'delivered' } }),
      this.prisma.auditDelivery.findFirst({
        where: { status: 'pending' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);

    const now = new Date(nowIsoStr).getTime();
    // 走 toIso：Prisma 可能给 Date，也可能在少数适配器下给字符串
    const oldestAt = oldest ? new Date(toIso(oldest.createdAt)).getTime() : null;

    return {
      pending,
      dead,
      delivered,
      oldestPendingAgeMs: oldestAt === null ? null : Math.max(0, now - oldestAt),
    };
  }
}

/* ── 本地持久化审计事件（NEW-3）── */

function toAuditEvent(row: Record<string, unknown>): AuditEventRecord {
  return {
    id: String(row.id),
    eventType: String(row.eventType),
    payload: (row.payload as Record<string, unknown>) ?? {},
    createdAt: toIso(row.createdAt),
  };
}

class PrismaAuditEventRepo implements AuditEventRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async append(input: {
    eventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    // eventId 是主键：重复 append 走 catch 静默跳过（emit 重试语义），避免先查后插的往返
    try {
      await this.prisma.auditEvent.create({
        data: { id: input.eventId, eventType: input.eventType, payload: input.payload as never },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') return;
      throw err;
    }
  }

  async page(input: {
    eventType: string | null;
    page: number;
    pageSize: number;
  }): Promise<{ rows: AuditEventRecord[]; total: number }> {
    const where: Record<string, unknown> = {};
    if (input.eventType) where.eventType = input.eventType;

    const [total, rows] = await Promise.all([
      this.prisma.auditEvent.count({ where }),
      this.prisma.auditEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (input.page - 1) * input.pageSize,
        take: input.pageSize,
      }),
    ]);
    return { rows: rows.map(toAuditEvent), total };
  }

  async purgeOld(beforeIso: string): Promise<number> {
    const { count } = await this.prisma.auditEvent.deleteMany({
      where: { createdAt: { lt: new Date(beforeIso) } },
    });
    return count;
  }
}

/* ── 组织空间（NEW-6）── */

function toOrganization(row: Record<string, unknown>): OrganizationRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    maxRelayBytes:
      row.maxRelayBytes === null || row.maxRelayBytes === undefined
        ? null
        : Number(row.maxRelayBytes),
    createdAt: toIso(row.createdAt),
    createdBy: (row.createdBy as string | null) ?? null,
  };
}

function toOrgMember(row: Record<string, unknown>): OrgMemberRecord {
  return {
    id: String(row.id),
    orgId: String(row.orgId),
    userId: String(row.userId),
    role: row.role === 'owner' ? 'owner' : 'member',
    createdAt: toIso(row.createdAt),
  };
}

class PrismaOrgRepo implements OrgRepo {
  constructor(private readonly prisma: PrismaLike) {}

  async create(input: {
    name: string;
    slug: string;
    maxRelayBytes: number | null;
    createdBy: string;
  }): Promise<OrganizationRecord> {
    /* 建组织 + owner 成员关系在同一事务里：只成功一半的组织（无主空间）比全失败更糟 */
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.organization.create({
        data: {
          name: input.name,
          slug: input.slug,
          maxRelayBytes: input.maxRelayBytes === null ? null : BigInt(input.maxRelayBytes),
          createdBy: input.createdBy,
        },
      });
      await tx.organizationMember.create({
        data: { orgId: String(row.id), userId: input.createdBy, role: 'owner' },
      });
      return toOrganization(row);
    });
  }

  async findById(id: string): Promise<OrganizationRecord | null> {
    const row = await this.prisma.organization.findUnique({ where: { id } });
    return row ? toOrganization(row) : null;
  }

  async findBySlug(slug: string): Promise<OrganizationRecord | null> {
    const row = await this.prisma.organization.findUnique({ where: { slug } });
    return row ? toOrganization(row) : null;
  }

  async listForUser(userId: string): Promise<Array<{ org: OrganizationRecord; role: string }>> {
    const rows = (await this.prisma.organizationMember.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    })) as Array<Record<string, unknown>>;
    // member 行不带组织本体：逐条取（一个人的组织数是个位数，不必为它写 join）
    const out: Array<{ org: OrganizationRecord; role: string }> = [];
    for (const m of rows) {
      const org = await this.prisma.organization.findUnique({ where: { id: String(m.orgId) } });
      if (org) out.push({ org: toOrganization(org), role: m.role === 'owner' ? 'owner' : 'member' });
    }
    return out;
  }

  async list(): Promise<OrganizationRecord[]> {
    const rows = await this.prisma.organization.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(toOrganization);
  }

  async listMembers(orgId: string): Promise<OrgMemberRecord[]> {
    const rows = await this.prisma.organizationMember.findMany({
      where: { orgId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toOrgMember);
  }

  async addMember(
    orgId: string,
    userId: string,
    role: 'owner' | 'member',
  ): Promise<OrgMemberRecord> {
    /* 幂等：唯一约束 (orgId, userId) 命中已有关系时返回它，不覆盖角色 */
    const existing = await this.prisma.organizationMember.findUnique({
      where: { orgId_userId: { orgId, userId } },
    });
    if (existing) return toOrgMember(existing);
    const row = await this.prisma.organizationMember.create({
      data: { orgId, userId, role },
    });
    return toOrgMember(row);
  }

  async removeMember(orgId: string, userId: string): Promise<boolean> {
    const { count } = await this.prisma.organizationMember.deleteMany({
      where: { orgId, userId },
    });
    return count > 0;
  }

  async findMembership(orgId: string, userId: string): Promise<OrgMemberRecord | null> {
    const row = await this.prisma.organizationMember.findUnique({
      where: { orgId_userId: { orgId, userId } },
    });
    return row ? toOrgMember(row) : null;
  }

  async delete(id: string): Promise<boolean> {
    try {
      await this.prisma.organization.delete({ where: { id } });
      return true;
    } catch {
      return false;
    }
  }
}

export async function createPrismaRepos(): Promise<Repos> {
  const { PrismaClient } = await import('@prisma/client');
  const { PrismaPg } = await import('@prisma/adapter-pg');

  const connectionString = config.persistence.databaseUrl;
  if (!connectionString) throw new Error('缺少 DATABASE_URL，无法连接 PostgreSQL');

  // Prisma 7 必须显式传驱动适配器，连接串不再从 schema 里读
  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter }) as unknown as PrismaLike;

  return {
    users: new PrismaUserRepo(prisma),
    refreshTokens: new PrismaRefreshTokenRepo(prisma),
    transfers: new PrismaTransferRepo(prisma),
    resetTokens: new PrismaPasswordResetRepo(prisma),
    invites: new PrismaInviteRepo(prisma),
    reports: new PrismaReportRepo(prisma),
    settings: new PrismaSettingsRepo(prisma),
    storageSettings: new PrismaStorageSettingRepo(prisma),
    banners: new PrismaBannerRepo(prisma),
    clientNotices: new PrismaClientNoticeRepo(prisma),
    assets: new PrismaSiteAssetRepo(prisma),
    pats: new PrismaPatRepo(prisma),
    presence: new PrismaPresenceRepo(prisma),
    pushSubscriptions: new PrismaPushSubscriptionRepo(prisma),
    auditWebhooks: new PrismaAuditWebhookRepo(prisma),
    auditDeliveries: new PrismaAuditDeliveryRepo(prisma),
    auditEvents: new PrismaAuditEventRepo(prisma),
    orgs: new PrismaOrgRepo(prisma),
    driver: 'prisma',
    ping: async () => {
      try {
        await prisma.$queryRaw`SELECT 1`;
        return true;
      } catch {
        return false;
      }
    },
  };
}
