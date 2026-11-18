/**
 * 内存仓储：零依赖实现，供本地开发与冒烟测试使用。
 * 接口与 Prisma 实现完全一致，切换只改环境变量。
 */
import { nowIso, uuid } from '../lib/id.js';
import type {
  AuditEventType,
  BannerSlot,
  RecentRecipient,
  ReportStatus,
  TransferStatus,
  TransferVerifySummary,
} from '@yankdrop/shared';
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

class MemoryUserRepo implements AdminUserRepo {
  private readonly rows = new Map<string, UserRecord>();

  async findByEmail(email: string): Promise<UserRecord | null> {
    const target = email.trim().toLowerCase();
    for (const row of this.rows.values()) {
      if (row.email === target) return { ...row };
    }
    return null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async findByIds(ids: string[]): Promise<UserRecord[]> {
    const out: UserRecord[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row) out.push({ ...row });
    }
    return out;
  }

  async create(input: Omit<UserRecord, 'id' | 'createdAt' | 'disabledAt' | 'canUploadPermanent'>): Promise<UserRecord> {
    const record: UserRecord = {
      ...input,
      email: input.email.trim().toLowerCase(),
      id: uuid(),
      createdAt: nowIso(),
      disabledAt: null,
      // 新账号一律是普通账号：永久保存必须由后台显式授予
      canUploadPermanent: false,
      // 周报默认订阅：价值随使用量增长，默认关等于没人会打开
      weeklyDigestEnabled: true,
      weeklyDigestSentAt: null,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async search(query: UserListQuery): Promise<UserRepoPage> {
    const needle = query.search?.trim().toLowerCase() ?? '';
    const filtered = [...this.rows.values()]
      .filter((r) => {
        if (query.state === 'disabled' && !r.disabledAt) return false;
        if (query.state === 'active' && r.disabledAt) return false;
        if (!needle) return true;
        return (
          r.email.toLowerCase().includes(needle) ||
          r.displayName.toLowerCase().includes(needle) ||
          r.id === query.search
        );
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const start = (query.page - 1) * query.pageSize;
    return {
      rows: filtered.slice(start, start + query.pageSize).map((r) => ({ ...r })),
      total: filtered.length,
    };
  }

  async setDisabled(id: string, disabledAt: string | null): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.disabledAt = disabledAt;
    return { ...row };
  }

  async setCanUploadPermanent(id: string, allowed: boolean): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.canUploadPermanent = allowed;
    return { ...row };
  }

  async setPasswordHash(id: string, hash: string): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.passwordHash = hash;
    return { ...row };
  }

  async setDisplayName(id: string, displayName: string): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.displayName = displayName;
    return { ...row };
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async setWeeklyDigestEnabled(id: string, enabled: boolean): Promise<UserRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.weeklyDigestEnabled = enabled;
    return { ...row };
  }

  async listWeeklyDigestTargets(sinceIso: string, limit: number): Promise<UserRecord[]> {
    const since = new Date(sinceIso).getTime();
    return [...this.rows.values()]
      .filter((r) => {
        if (!r.weeklyDigestEnabled) return false;
        // 停用的账号不发：他的邮箱可能已经不属于这个人了
        if (r.disabledAt) return false;
        if (!r.weeklyDigestSentAt) return true;
        return new Date(r.weeklyDigestSentAt).getTime() < since;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async markWeeklyDigestSent(id: string, atIso: string): Promise<void> {
    const row = this.rows.get(id);
    if (!row) return;
    row.weeklyDigestSentAt = atIso;
  }

  async overview(): Promise<UserOverviewAggregate> {
    const all = [...this.rows.values()];
    const dayAgo = Date.now() - 24 * 3600_000;
    return {
      total: all.length,
      disabled: all.filter((r) => r.disabledAt !== null).length,
      last24h: all.filter((r) => new Date(r.createdAt).getTime() >= dayAgo).length,
    };
  }
}

class MemoryRefreshTokenRepo implements RefreshTokenRepo {
  private readonly rows = new Map<string, RefreshTokenRecord>();

  async create(
    record: Omit<RefreshTokenRecord, 'id' | 'createdAt'>,
  ): Promise<RefreshTokenRecord> {
    const row: RefreshTokenRecord = { ...record, id: uuid(), createdAt: nowIso() };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    for (const row of this.rows.values()) {
      if (row.tokenHash === tokenHash) return { ...row };
    }
    return null;
  }

  async revoke(id: string): Promise<void> {
    const row = this.rows.get(id);
    if (row) row.revokedAt = nowIso();
  }

  async revokeAllForUser(userId: string): Promise<void> {
    const ts = nowIso();
    for (const row of this.rows.values()) {
      if (row.userId === userId && !row.revokedAt) row.revokedAt = ts;
    }
  }

  async listActiveForUser(userId: string): Promise<RefreshTokenRecord[]> {
    const now = Date.now();
    return [...this.rows.values()]
      .filter(
        (r) => r.userId === userId && !r.revokedAt && new Date(r.expiresAt).getTime() > now,
      )
      .map((r) => ({ ...r }));
  }

  async countActive(): Promise<number> {
    const now = Date.now();
    let count = 0;
    for (const r of this.rows.values()) {
      if (!r.revokedAt && new Date(r.expiresAt).getTime() > now) count += 1;
    }
    return count;
  }

  async countActiveByUser(userIds: string[]): Promise<Record<string, number>> {
    const wanted = new Set(userIds);
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const r of this.rows.values()) {
      if (r.revokedAt || new Date(r.expiresAt).getTime() <= now) continue;
      if (!wanted.has(r.userId)) continue;
      out[r.userId] = (out[r.userId] ?? 0) + 1;
    }
    return out;
  }
}

class MemoryTransferRepo implements TransferRepo {
  private readonly rows = new Map<string, TransferRecord>();

  /**
   * 注册用户数（激活率的分母）。
   * 真实仓储那边是 SQL 里 join users 表，内存模式由 createMemoryRepos 注入计数器，
   * 两边对外的接口形状保持一致。
   */
  constructor(private readonly userCount: () => number = () => 0) {}

  async create(record: TransferCreateInput): Promise<TransferRecord> {
    // 幂等键重试：同键返回已创建的那条，不产生第二条记录（与 prisma 唯一约束语义一致）
    if (record.idempotencyKey) {
      const existing = await this.findByIdempotencyKey(record.idempotencyKey);
      if (existing) return existing;
    }

    const row: TransferRecord = {
      ...record,
      lanOnly: record.lanOnly ?? false,
      lanMeta: record.lanMeta ?? null,
      id: uuid(),
      createdAt: nowIso(),
      completedAt: null,
      errorMessage: null,
      firstDownloadedAt: null,
      downloadCount: 0,
      degradedAt: null,
      degradeReason: null,
      notifiedAt: null,
      extendedCount: 0,
      retentionHours: record.retentionHours ?? null,
      permanent: record.permanent ?? false,
      // A2 / A1 建单即定死；A4 的 verify 一定是「创建之后才发生的事」
      note: record.note ?? null,
      recipientOnly: record.recipientOnly ?? false,
      verify: null,
      /*
       * 载荷类型与文本内容（B 组）。
       *
       * kind 缺省成 'file'：全部存量记录都是文件，而那时还没有「文本」这个概念。
       * text 缺省 null：只有 kind='text' 才有值，用 null 而不是空串表达
       * 「这个维度不适用」——收件页对这两种情况的文案完全不同。
       */
      kind: record.kind ?? 'file',
      text: record.text ?? null,
      // 配额与归属维度
      senderIp: record.senderIp ?? null,
      orgId: record.orgId ?? null,
      idempotencyKey: record.idempotencyKey ?? null,
      // 存储快照：中转建单盖戳，直传为 null
      storageRef: record.storageRef ?? null,
    };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findByIdempotencyKey(key: string): Promise<TransferRecord | null> {
    for (const row of this.rows.values()) {
      if (row.idempotencyKey === key) return { ...row };
    }
    return null;
  }

  /**
   * 原子建单（带中转配额守卫）。
   *
   * 内存版没有跨进程并发，但**必须**把「求和 → 校验 → 插入」放在
   * 没有 await 的同步段里：Node 单线程保证这一段原子完成。
   */
  async createWithRelayQuota(
    record: TransferCreateInput,
    checks: RelayQuotaCheck[],
  ): Promise<CreateTransferWithQuotaResult> {
    const active = checks.filter((c) => c.limitBytes > 0);
    const now = Date.now();
    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);

    for (const check of active) {
      let used = 0;
      for (const row of this.rows.values()) {
        if (row.mode !== 'relay') continue;
        if (row.status === 'expired' || row.status === 'canceled' || row.status === 'failed') {
          continue;
        }
        if (check.dimension === 'user') {
          if (row.senderId !== check.key) continue;
          const holding =
            row.expiresAt === null || new Date(row.expiresAt).getTime() > now;
          if (!holding) continue;
        } else if (check.dimension === 'org') {
          if (row.orgId !== check.key) continue;
          const holding =
            row.expiresAt === null || new Date(row.expiresAt).getTime() > now;
          if (!holding) continue;
        } else {
          if ((row.senderIp ?? null) !== check.key) continue;
          if (new Date(row.createdAt).getTime() < dayStart.getTime()) continue;
        }
        used += row.totalBytes;
      }

      if (used + check.incomingBytes > check.limitBytes) {
        return { ok: false, dimension: check.dimension, used, limit: check.limitBytes };
      }
    }

    const row = await this.create(record);
    return { ok: true, record: row };
  }

  /**
   * 乐观并发更新（compare-and-set）。内存版在同步段内完成「比对 + 应用」，
   * 语义与 prisma 的条件 UPDATE 完全一致：期望值不匹配就不动。
   */
  async conditionalUpdate(
    id: string,
    expect: Partial<
      Pick<TransferRecord, 'extendedCount' | 'expiresAt' | 'recipientUserId' | 'status'>
    >,
    patch: Partial<TransferRecord>,
  ): Promise<TransferRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;

    if (expect.extendedCount !== undefined && row.extendedCount !== expect.extendedCount) return null;
    if (expect.status !== undefined && row.status !== expect.status) return null;
    if (expect.recipientUserId !== undefined && row.recipientUserId !== expect.recipientUserId) {
      return null;
    }
    if (expect.expiresAt !== undefined && row.expiresAt !== expect.expiresAt) return null;

    Object.assign(row, patch, { id: row.id, createdAt: row.createdAt });
    return { ...row };
  }

  async findById(id: string): Promise<TransferRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async findByCode(code: string): Promise<TransferRecord | null> {
    for (const row of this.rows.values()) {
      if (row.code === code) return { ...row };
    }
    return null;
  }

  async listForUser(userId: string): Promise<TransferRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.senderId === userId || r.recipientUserId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r }));
  }

  async update(id: string, patch: Partial<TransferRecord>): Promise<TransferRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id, createdAt: row.createdAt });
    return { ...row };
  }

  async findExpired(nowIsoStr: string): Promise<TransferRecord[]> {
    const now = new Date(nowIsoStr).getTime();
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.expiresAt !== null &&
          new Date(r.expiresAt).getTime() <= now &&
          r.status !== 'expired',
      )
      .map((r) => ({ ...r }));
  }

  async findByIds(ids: string[]): Promise<TransferRecord[]> {
    const out: TransferRecord[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row) out.push({ ...row });
    }
    return out;
  }

  async sumRelayBytesForUser(userId: string, nowIsoStr: string): Promise<number> {
    const now = new Date(nowIsoStr).getTime();
    let total = 0;
    for (const row of this.rows.values()) {
      if (row.senderId !== userId) continue;
      if (row.mode !== 'relay') continue;
      if (row.status === 'expired' || row.status === 'canceled' || row.status === 'failed') {
        continue;
      }
      /**
       * expiresAt 为空 = 永久保存，**照样占配额**。
       * 「永久」只是不自动删除，不是不占地方——这一点与 prisma 实现保持一致，
       * 否则两个驱动会算出不同的额度，测试与线上对不上。
       */
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= now) continue;
      total += row.totalBytes;
    }
    return total;
  }

  async sumRelayBytesForUsers(userIds: string[], nowIsoStr: string): Promise<Record<string, number>> {
    const wanted = new Set(userIds);
    const out: Record<string, number> = {};
    for (const id of userIds) out[id] = 0;

    const now = new Date(nowIsoStr).getTime();
    for (const row of this.rows.values()) {
      if (!wanted.has(row.senderId)) continue;
      if (row.mode !== 'relay') continue;
      if (row.status === 'expired' || row.status === 'canceled' || row.status === 'failed') {
        continue;
      }
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= now) continue;
      out[row.senderId] = (out[row.senderId] ?? 0) + row.totalBytes;
    }
    return out;
  }

  async countForSenders(userIds: string[]): Promise<Record<string, number>> {
    const wanted = new Set(userIds);
    const out: Record<string, number> = {};
    for (const id of userIds) out[id] = 0;
    for (const row of this.rows.values()) {
      if (!wanted.has(row.senderId)) continue;
      out[row.senderId] = (out[row.senderId] ?? 0) + 1;
    }
    return out;
  }

  async search(query: TransferListQuery, nowIsoStr: string): Promise<TransferRepoPage> {
    const now = new Date(nowIsoStr).getTime();
    const needle = query.search?.trim().toLowerCase() ?? '';

    const filtered = [...this.rows.values()]
      .filter((r) => {
        if (query.mode && r.mode !== query.mode) return false;
        if (query.status && r.status !== query.status) return false;
        if (query.lanOnly !== null && r.lanOnly !== query.lanOnly) return false;
        if (query.senderId && r.senderId !== query.senderId) return false;
        // 过期但巡检还没跑到：按当前时间判，别让界面显示成「还在」
        if (query.status === 'expired' && r.status !== 'expired' && !isPastExpiry(r, now)) return false;
        if (!needle) return true;
        if (r.code.toLowerCase().includes(needle)) return true;
        if (r.id === query.search) return true;
        if (r.counterpartLabel.toLowerCase().includes(needle)) return true;
        if (r.recipientEmail?.toLowerCase().includes(needle)) return true;
        return r.files.some((f) => f.name.toLowerCase().includes(needle));
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const start = (query.page - 1) * query.pageSize;
    return {
      rows: filtered.slice(start, start + query.pageSize).map((r) => ({ ...r })),
      total: filtered.length,
    };
  }

  async overview(nowIsoStr: string): Promise<TransferOverviewAggregate> {
    const now = new Date(nowIsoStr).getTime();
    const dayAgo = now - 24 * 3600_000;
    const weekAgo = now - 7 * 24 * 3600_000;

    const byStatus = emptyStatusCount();
    const byMode = { lan: 0, relay: 0 };
    const dailyMap = new Map<string, { transfers: number; relay: number; lan: number }>();
    for (let i = 6; i >= 0; i -= 1) {
      dailyMap.set(dayKey(now - i * 24 * 3600_000), { transfers: 0, relay: 0, lan: 0 });
    }

    let total = 0;
    let last24h = 0;
    let last7d = 0;
    let lanRooms = 0;
    let declaredTotal = 0;
    let relayInUse = 0;
    let lanClaimed = 0;

    for (const row of this.rows.values()) {
      total += 1;
      byStatus[row.status] += 1;
      byMode[row.mode] += 1;
      if (row.lanOnly) lanRooms += 1;
      declaredTotal += row.totalBytes;

      const created = new Date(row.createdAt).getTime();
      if (created >= dayAgo) last24h += 1;
      if (created >= weekAgo) last7d += 1;

      const bucket = dailyMap.get(dayKey(created));
      if (bucket) {
        bucket.transfers += 1;
        bucket[row.mode] += 1;
      }

      if (row.mode === 'relay') {
        if (isRelaySpaceHolding(row, now)) relayInUse += row.totalBytes;
      } else {
        lanClaimed += row.transferredBytes;
      }
    }

    return {
      total,
      last24h,
      last7d,
      byStatus,
      byMode,
      lanRooms,
      declaredTotal,
      relayInUse,
      lanClaimed,
      topRelayUsers: this.relayUsageByUser(now).slice(0, 5),
      daily: [...dailyMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, v]) => ({ date, ...v })),
    };
  }

  async topRelayUsers(nowIsoStr: string, limit: number): Promise<Array<{ userId: string; relayBytes: number }>> {
    return this.relayUsageByUser(new Date(nowIsoStr).getTime()).slice(0, limit);
  }

  /**
   * 指标快照：状态计数 + 当前中转占用。
   *
   * 刻意不复用 overview()：那个方法还算了 7 天切桶与 Top 账号，
   * 而这里每分钟被巡检调用一次，只需要两个数。
   */
  async metricsSnapshot(nowIsoStr: string): Promise<TransferMetricsSnapshot> {
    const now = new Date(nowIsoStr).getTime();
    const byStatus = emptyStatusCount();
    let relayInUse = 0;

    for (const row of this.rows.values()) {
      byStatus[row.status] += 1;
      if (row.mode === 'relay' && isRelaySpaceHolding(row, now)) relayInUse += row.totalBytes;
    }

    return { byStatus, relayInUse };
  }

  async countForSender(userId: string): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.senderId === userId) count += 1;
    }
    return count;
  }

  async recentForSender(userId: string, limit: number): Promise<TransferRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.senderId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  /**
   * 记录一次下载。
   *
   * 与 Prisma 实现语义一致：计数自增、首次取件时刻只钉一次。
   * 内存实现没有数据库行锁，但 Node 单线程 + 这里没有任何 await 落在读改写之间，
   * 所以整段是原子的——「两个并发请求都读到 0」在内存模式下不会发生。
   */
  async markDownloaded(id: string, atIso: string): Promise<TransferRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    if (!row.firstDownloadedAt) row.firstDownloadedAt = atIso;
    row.downloadCount += 1;
    return { ...row };
  }

  /** 写入一侧的校验结果（A4）。读改写合并，语义与 prisma 实现一致。 */
  async setVerifySide(
    id: string,
    side: 'sender' | 'receiver',
    patch: { side: TransferVerifySummary['sender']; mismatches?: TransferVerifySummary['mismatches'] },
  ): Promise<TransferRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;

    const prev = row.verify ?? { sender: null, receiver: null, mismatches: [] };
    row.verify = {
      sender: side === 'sender' ? patch.side : prev.sender,
      receiver: side === 'receiver' ? patch.side : prev.receiver,
      mismatches: patch.mismatches ?? prev.mismatches ?? [],
    };
    return { ...row };
  }

  /**
   * 常用收件人（A5）。
   *
   * 内存版在应用层聚合——这只是为了「不装数据库也能跑通」，
   * 与 prisma 版的差别是性能而不是语义。排序与去重口径必须对齐：
   * 都按邮箱小写去重、都按最近一次倒序、都不含已取消记录。
   */
  async recentRecipients(senderId: string, limit: number): Promise<RecentRecipient[]> {
    const map = new Map<string, { lastUsedAt: string; sendCount: number }>();
    for (const row of this.rows.values()) {
      if (row.senderId !== senderId) continue;
      if (row.status === 'canceled') continue;
      const email = row.recipientEmail?.trim().toLowerCase();
      if (!email) continue;

      const prev = map.get(email);
      if (!prev) {
        map.set(email, { lastUsedAt: row.createdAt, sendCount: 1 });
      } else {
        prev.sendCount += 1;
        if (row.createdAt > prev.lastUsedAt) prev.lastUsedAt = row.createdAt;
      }
    }

    return [...map.entries()]
      .map(([email, v]) => ({ email, lastUsedAt: v.lastUsedAt, sendCount: v.sendCount }))
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .slice(0, limit);
  }

  async usageForSender(
    senderId: string,
    fromIso: string,
    toIso: string,
  ): Promise<UserUsageAggregate> {
    const from = new Date(fromIso).getTime();
    const to = new Date(toIso).getTime();

    /*
     * 左闭右开 [from, to)。
     *
     * 闭区间会让相邻两周重叠一条记录 —— 于是「本周 12 条、上周 12 条」
     * 而总数只有 20 条，同一封信里的数字互相矛盾。
     */
    const rows = [...this.rows.values()].filter((r) => {
      if (r.senderId !== senderId) return false;
      const at = new Date(r.createdAt).getTime();
      return at >= from && at < to;
    });

    let relayBytes = 0;
    let directBytes = 0;
    for (const r of rows) {
      if (r.mode === 'relay') relayBytes += r.totalBytes;
      else directBytes += r.totalBytes;
    }

    const completedRows = rows.filter((r) => r.status === 'completed');

    // 收件人分布：只统计填了邮箱的。文本快传与临时链接本来就没有收件人
    const emailCount = new Map<string, number>();
    for (const r of rows) {
      const email = r.recipientEmail?.trim().toLowerCase();
      if (!email) continue;
      emailCount.set(email, (emailCount.get(email) ?? 0) + 1);
    }

    return {
      created: rows.length,
      completed: completedRows.length,
      failed: rows.filter((r) => r.status === 'failed').length,
      relayBytes,
      directBytes,
      // 取件率的分母只算「本周完成的」：把失败的也放进分母，
      // 等于用「传递失败」去拉低「对方没取」这个指标，两件事不该混
      completedForPickup: completedRows.length,
      pickedUp: completedRows.filter((r) => r.firstDownloadedAt !== null).length,
      topRecipients: [...emailCount.entries()]
        .map(([email, count]) => ({ email, count }))
        .sort((a, b) => b.count - a.count || a.email.localeCompare(b.email))
        .slice(0, 3),
    };
  }

  async funnel(_nowIsoStr: string): Promise<FunnelAggregate> {
    const all = [...this.rows.values()];
    const registeredUsers = this.userCount();

    const activatedUsers = new Set(all.map((r) => r.senderId)).size;

    const byMode = (mode: 'lan' | 'relay') => {
      const rows = all.filter((r) => r.mode === mode);
      return {
        started: rows.length,
        completed: rows.filter((r) => r.status === 'completed').length,
      };
    };
    const lan = byMode('lan');
    const relay = byMode('relay');

    // 分母：尝试过直连 = 现在是直传 + 曾经降级过（与 Prisma 口径一致）
    const attemptedDirect = all.filter((r) => r.mode === 'lan' || r.degradedAt !== null).length;
    const degraded = all.filter((r) => r.degradedAt !== null).length;

    const reasonMap = new Map<string, number>();
    for (const row of all) {
      const reason = row.errorMessage?.trim();
      if (row.status !== 'failed' && row.status !== 'expired' && !reason) continue;
      const key = reason && reason.length > 0 ? reason : '(未填写原因)';
      reasonMap.set(key, (reasonMap.get(key) ?? 0) + 1);
    }

    const completed = all.filter((r) => r.status === 'completed');
    const pickedUp = completed.filter((r) => r.firstDownloadedAt !== null);

    return {
      activation: { registeredUsers, activatedUsers },
      successByMode: {
        lan,
        relay,
        overall: { started: lan.started + relay.started, completed: lan.completed + relay.completed },
      },
      degradation: { attemptedDirect, degraded },
      failureReasons: [...reasonMap.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      pickup: { completed: completed.length, pickedUp: pickedUp.length },
    };
  }

  async cost(nowIsoStr: string, userWarnBytes: number): Promise<CostAggregate> {
    const now = new Date(nowIsoStr).getTime();
    const map = new Map<string, { relayBytes: number; relayTransfers: number }>();
    for (let i = 6; i >= 0; i -= 1) {
      map.set(dayKey(now - i * 24 * 3600_000), { relayBytes: 0, relayTransfers: 0 });
    }

    const usage = new Map<string, number>();
    let relayInUse = 0;

    for (const row of this.rows.values()) {
      if (row.mode === 'relay') {
        const bucket = map.get(dayKey(new Date(row.createdAt).getTime()));
        if (bucket) {
          bucket.relayBytes += row.totalBytes;
          bucket.relayTransfers += 1;
        }
      }
      if (!isRelaySpaceHolding(row, now)) continue;
      relayInUse += row.totalBytes;
      usage.set(row.senderId, (usage.get(row.senderId) ?? 0) + row.totalBytes);
    }

    const breachedUsers =
      userWarnBytes > 0 ? [...usage.values()].filter((v) => v >= userWarnBytes).length : 0;

    return {
      dailyRelayBytes: [...map.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, v]) => ({ date, ...v })),
      relayInUse,
      breachedUsers,
    };
  }

  private relayUsageByUser(now: number): Array<{ userId: string; relayBytes: number }> {
    const usage = new Map<string, number>();
    for (const row of this.rows.values()) {
      if (row.mode !== 'relay') continue;
      if (!isRelaySpaceHolding(row, now)) continue;
      usage.set(row.senderId, (usage.get(row.senderId) ?? 0) + row.totalBytes);
    }
    return [...usage.entries()]
      .map(([userId, relayBytes]) => ({ userId, relayBytes }))
      .sort((a, b) => b.relayBytes - a.relayBytes);
  }
}

/* ─────────────── 密码重置令牌 ─────────────── */

class MemoryPasswordResetRepo implements PasswordResetRepo {
  private readonly rows = new Map<string, PasswordResetRecord>();

  async create(
    record: Omit<PasswordResetRecord, 'id' | 'createdAt' | 'usedAt'>,
  ): Promise<PasswordResetRecord> {
    const row: PasswordResetRecord = {
      ...record,
      id: uuid(),
      createdAt: nowIso(),
      usedAt: null,
    };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findByHash(tokenHash: string): Promise<PasswordResetRecord | null> {
    for (const row of this.rows.values()) {
      if (row.tokenHash === tokenHash) return { ...row };
    }
    return null;
  }

  async consume(id: string, atIso: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.usedAt) return false;
    row.usedAt = atIso;
    return true;
  }

  async revokeAllForUser(userId: string): Promise<void> {
    const ts = nowIso();
    for (const row of this.rows.values()) {
      if (row.userId === userId && !row.usedAt) row.usedAt = ts;
    }
  }
}

/* ─────────────── 邀请码 ─────────────── */

class MemoryInviteRepo implements InviteRepo {
  private readonly rows = new Map<string, InviteRecord>();

  async create(
    input: Omit<InviteRecord, 'id' | 'createdAt' | 'usedCount' | 'revokedAt'>,
  ): Promise<InviteRecord> {
    const row: InviteRecord = {
      ...input,
      id: uuid(),
      createdAt: nowIso(),
      usedCount: 0,
      revokedAt: null,
    };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findByCode(code: string): Promise<InviteRecord | null> {
    for (const row of this.rows.values()) {
      if (row.code === code) return { ...row };
    }
    return null;
  }

  async consume(code: string, email: string, nowIsoStr: string): Promise<boolean> {
    const now = new Date(nowIsoStr).getTime();
    for (const row of this.rows.values()) {
      if (row.code !== code) continue;
      if (row.revokedAt) return false;
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= now) return false;
      if (row.email && row.email.trim().toLowerCase() !== email.trim().toLowerCase()) return false;
      if (row.maxUses !== null && row.usedCount >= row.maxUses) return false;
      row.usedCount += 1;
      return true;
    }
    return false;
  }

  async list(limit: number): Promise<InviteRecord[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async revoke(id: string, atIso: string): Promise<InviteRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    row.revokedAt = atIso;
    return { ...row };
  }
}

/* ─────────────── 内容票据（举报 / 反馈 / 申诉）─────────────── */

class MemoryReportRepo implements ReportRepo {
  private readonly rows = new Map<string, ReportRecord>();

  async create(
    input: Omit<
      ReportRecord,
      'id' | 'createdAt' | 'resolvedAt' | 'resolution' | 'status' | 'receiptNotifiedAt'
    >,
  ): Promise<ReportRecord> {
    const row: ReportRecord = {
      ...input,
      id: uuid(),
      status: 'open',
      createdAt: nowIso(),
      resolvedAt: null,
      resolution: null,
      receiptNotifiedAt: null,
    };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findById(id: string): Promise<ReportRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async existsForTransfer(transferId: string, kind: string): Promise<boolean> {
    for (const row of this.rows.values()) {
      if (row.transferId !== transferId) continue;
      if (row.kind !== kind) continue;
      if (row.status === 'open' || row.status === 'reviewing') return true;
    }
    return false;
  }

  async findLatestForTransfer(transferId: string, kind: string): Promise<ReportRecord | null> {
    const matched = [...this.rows.values()]
      .filter((r) => r.transferId === transferId && r.kind === kind)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matched[0] ? { ...matched[0] } : null;
  }

  async list(query: {
    status: ReportStatus | null;
    kind: string | null;
    page: number;
    pageSize: number;
  }): Promise<{ rows: ReportRecord[]; total: number }> {
    const filtered = [...this.rows.values()]
      .filter((r) => (query.status ? r.status === query.status : true))
      .filter((r) => (query.kind ? r.kind === query.kind : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const start = (query.page - 1) * query.pageSize;
    return {
      rows: filtered.slice(start, start + query.pageSize).map((r) => ({ ...r })),
      total: filtered.length,
    };
  }

  async countOpen(): Promise<number> {
    return [...this.rows.values()].filter((r) => r.status === 'open' || r.status === 'reviewing')
      .length;
  }

  async countOpenByKind(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const row of this.rows.values()) {
      if (row.status !== 'open' && row.status !== 'reviewing') continue;
      out[row.kind] = (out[row.kind] ?? 0) + 1;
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
    const row = this.rows.get(id);
    if (!row) return null;
    row.status = patch.status;
    row.resolution = patch.resolution;
    row.resolvedAt = patch.resolvedAt;
    // 不传 = 不动这一列（语义与 prisma 实现保持一致）
    if (patch.receiptNotifiedAt !== undefined) row.receiptNotifiedAt = patch.receiptNotifiedAt;
    return { ...row };
  }
}

/* ─────────────── 运行时站点设置 ─────────────── */

class MemorySettingsRepo implements SettingsRepo {
  private row: SiteSettingsRecord | null = null;

  async load(defaults: SiteSettingsRecord): Promise<SiteSettingsRecord> {
    // 无记录时返回调用方给的初始值，而不是 null：见 SettingsRepo 的说明
    return this.row ? { ...this.row } : { ...defaults };
  }

  async save(next: SiteSettingsRecord): Promise<SiteSettingsRecord> {
    this.row = { ...next };
    return { ...this.row };
  }
}

/* ─────────────── 中转存储的后台配置 ─────────────── */

class MemoryStorageSettingRepo implements StorageSettingRepo {
  private row: StorageSettingRecord | null = null;

  async load(): Promise<StorageSettingRecord | null> {
    // 与 prisma 实现一致：后台没设置过返回 null（由存储解析层决定 env 兜底）
    return this.row ? { ...this.row } : null;
  }

  async save(next: StorageSettingRecord): Promise<StorageSettingRecord> {
    this.row = { ...next };
    return { ...this.row };
  }

  async remove(): Promise<boolean> {
    const existed = this.row !== null;
    this.row = null;
    return existed;
  }
}

/* ─────────────── 首页公告 / 广告位 ─────────────── */

/**
 * 内存实现必须与 Prisma 实现的**排序与过滤口径逐条一致**，
 * 否则「本地联调看到的顺序」和「线上看到的顺序」不一样，
 * 而这种差异只会在上线当天被发现。
 */
class MemoryBannerRepo implements BannerRepo {
  private readonly rows = new Map<string, BannerRecord>();

  /** 排序：sortOrder 升序，同序号按创建时间倒序（新加的排在老的前面更好找） */
  private sorted(rows: BannerRecord[]): BannerRecord[] {
    return rows.sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  async listVisible(slot: BannerSlot | null, nowIsoStr: string): Promise<BannerRecord[]> {
    const now = new Date(nowIsoStr).getTime();
    const out = [...this.rows.values()].filter((row) => {
      if (slot && row.slot !== slot) return false;
      if (!row.enabled) return false;
      if (row.startsAt && new Date(row.startsAt).getTime() > now) return false;
      // endsAt 是闭区间语义：恰好等于结束时刻算「已结束」，与 SQL 的 <= 对齐
      if (row.endsAt && new Date(row.endsAt).getTime() <= now) return false;
      return true;
    });
    return this.sorted(out).map((r) => ({ ...r }));
  }

  async listAll(slot: BannerSlot | null): Promise<BannerRecord[]> {
    const out = [...this.rows.values()].filter((row) => (slot ? row.slot === slot : true));
    return this.sorted(out).map((r) => ({ ...r }));
  }

  async findById(id: string): Promise<BannerRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async create(input: BannerCreateInput): Promise<BannerRecord> {
    const at = nowIso();
    const row: BannerRecord = { ...input, id: uuid(), createdAt: at, updatedAt: at };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async update(id: string, patch: BannerPatch): Promise<BannerRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    /**
     * 只覆盖 patch 里**确实出现过**的键。
     *
     * 不能写成 `{ ...row, ...patch }` 就完事——那样 patch 里的显式 `null`
     * 会被正确写入，看起来没问题；但若调用方用 `undefined` 表示「不动」，
     * 展开运算符也会把它铺上去，把原来的值冲成 undefined。
     * 这里用 in 判断，语义与 Prisma 的「未传字段不更新」严格一致。
     */
    for (const key of Object.keys(patch) as Array<keyof BannerPatch>) {
      const value = patch[key];
      if (value !== undefined) {
        (row as unknown as Record<string, unknown>)[key] = value;
      }
    }
    row.updatedAt = nowIso();
    return { ...row };
  }

  async remove(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
}

class MemoryClientNoticeRepo implements ClientNoticeRepo {
  private readonly rows = new Map<string, ClientNoticeRecord>();

  /** 排序口径与站点公告一致：sortOrder 升序，同序号新加的在前 */
  private sorted(rows: ClientNoticeRecord[]): ClientNoticeRecord[] {
    return rows.sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  async listVisible(nowIsoStr: string): Promise<ClientNoticeRecord[]> {
    const now = new Date(nowIsoStr).getTime();
    const out = [...this.rows.values()].filter((row) => {
      if (!row.enabled) return false;
      if (row.startsAt && new Date(row.startsAt).getTime() > now) return false;
      // endsAt 闭区间：恰好等于结束时刻算「已结束」，与 SQL 的 <= 对齐
      if (row.endsAt && new Date(row.endsAt).getTime() <= now) return false;
      return true;
    });
    return this.sorted(out).map((r) => ({ ...r }));
  }

  async listAll(): Promise<ClientNoticeRecord[]> {
    return this.sorted([...this.rows.values()]).map((r) => ({ ...r }));
  }

  async findById(id: string): Promise<ClientNoticeRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async create(input: ClientNoticeCreateInput): Promise<ClientNoticeRecord> {
    const at = nowIso();
    const row: ClientNoticeRecord = { ...input, id: uuid(), createdAt: at, updatedAt: at };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async update(id: string, patch: ClientNoticePatch): Promise<ClientNoticeRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    // 与 Prisma 语义严格一致：只覆盖真的出现过的键，undefined 不等于「置空」
    for (const key of Object.keys(patch) as Array<keyof ClientNoticePatch>) {
      const value = patch[key];
      if (value !== undefined) {
        (row as unknown as Record<string, unknown>)[key] = value;
      }
    }
    row.updatedAt = nowIso();
    return { ...row };
  }

  async remove(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
}

class MemorySiteAssetRepo implements SiteAssetRepo {
  private readonly rows = new Map<string, { meta: SiteAssetRecord; data: Uint8Array }>();

  async create(input: {
    mime: string;
    filename: string | null;
    data: Uint8Array;
    createdBy: string | null;
  }): Promise<SiteAssetRecord> {
    const meta: SiteAssetRecord = {
      id: uuid(),
      mime: input.mime,
      bytes: input.data.byteLength,
      filename: input.filename,
      createdAt: nowIso(),
      createdBy: input.createdBy,
    };
    this.rows.set(meta.id, { meta, data: input.data });
    return { ...meta };
  }

  async findData(id: string): Promise<{ meta: SiteAssetRecord; data: Uint8Array } | null> {
    const row = this.rows.get(id);
    return row ? { meta: { ...row.meta }, data: row.data } : null;
  }

  async remove(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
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

function isPastExpiry(row: TransferRecord, now: number): boolean {
  return row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;
}

/** 是否仍占着服务器空间：中转 + 未过期 + 未取消/失败 */
function isRelaySpaceHolding(row: TransferRecord, now: number): boolean {
  if (row.mode !== 'relay') return false;
  if (row.status === 'expired' || row.status === 'canceled' || row.status === 'failed') return false;
  /**
   * expiresAt 为空 = 永久保存，**仍然占着空间**。
   * 看板上的「服务器实际要存的量」必须把它算进来，
   * 否则永久文件会在成本视图里彻底隐形——而它恰恰是最该被看见的那一类。
   */
  if (!row.expiresAt) return true;
  return new Date(row.expiresAt).getTime() > now;
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/* ─────────────── 个人访问令牌（B 组：开放 API）─────────────── */

/**
 * 内存版令牌仓储。
 *
 * 语义与 prisma 版逐条对齐，尤其是三处容易走偏的地方：
 * - `touch` 只更新 lastUsedAt，不碰别的列（并发下不会覆盖 revoke）
 * - `revoke` 是幂等覆盖（重复撤销不该报错，界面点两次很常见）
 * - 删账号时令牌随账号消失（由 createMemoryRepos 的调用方保证，这里只管自己这张表）
 */
class MemoryPatRepo implements PatRepo {
  private readonly rows = new Map<string, PatRecord>();

  async create(
    input: Omit<PatRecord, 'id' | 'createdAt' | 'revokedAt' | 'lastUsedAt'>,
  ): Promise<PatRecord> {
    const record: PatRecord = {
      ...input,
      id: uuid(),
      createdAt: nowIso(),
      revokedAt: null,
      lastUsedAt: null,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async findByHash(tokenHash: string): Promise<PatRecord | null> {
    for (const row of this.rows.values()) {
      if (row.tokenHash === tokenHash) return { ...row };
    }
    return null;
  }

  async listForUser(userId: string): Promise<PatRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r }));
  }

  async revoke(id: string, atIso: string): Promise<PatRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    // 幂等：已经撤销过的再撤一次保留原始时刻，不刷新
    if (!row.revokedAt) row.revokedAt = atIso;
    return { ...row };
  }

  async touch(id: string, atIso: string): Promise<void> {
    const row = this.rows.get(id);
    if (!row) return;
    row.lastUsedAt = atIso;
  }

  async revokeAllForUser(userId: string, atIso: string): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.userId !== userId) continue;
      if (row.revokedAt) continue;
      row.revokedAt = atIso;
      count += 1;
    }
    return count;
  }
}

/* ─────────────── 设备在场（B 组：同网设备列表）─────────────── */

class MemoryPresenceRepo implements PresenceRepo {
  private readonly rows = new Map<string, PresenceRecord>();

  /** 复合键：与数据库上的 unique(userId, deviceKey) 对应 */
  private key(userId: string, deviceKey: string): string {
    return `${userId}\u0000${deviceKey}`;
  }

  async touch(input: {
    userId: string;
    deviceKey: string;
    ip: string;
    platform: 'web' | 'cli' | 'unknown';
    deviceName?: string;
    atIso: string;
  }): Promise<PresenceRecord> {
    const k = this.key(input.userId, input.deviceKey);
    const existing = this.rows.get(k);

    if (existing) {
      existing.ip = input.ip;
      existing.platform = input.platform;
      existing.lastSeenAt = input.atIso;
      /*
       * 设备名只在**首次插入**时写。
       *
       * 后续心跳不带名字（客户端不该为了心跳把设置项一起发上来），
       * 而「心跳顺手把名字覆盖成空串」会把用户在设置里改好的名字抹掉。
       * 想改名走 setDeviceName，那是一条显式动作。
       */
      if (input.deviceName !== undefined && !existing.deviceName) {
        existing.deviceName = input.deviceName;
      }
      return { ...existing };
    }

    const record: PresenceRecord = {
      id: uuid(),
      userId: input.userId,
      deviceKey: input.deviceKey,
      deviceName: input.deviceName ?? '',
      ip: input.ip,
      platform: input.platform,
      lastSeenAt: input.atIso,
      createdAt: input.atIso,
    };
    this.rows.set(k, record);
    return { ...record };
  }

  async listOnline(query: {
    sinceIso: string;
    excludeUserId: string | null;
  }): Promise<PresenceRecord[]> {
    const since = new Date(query.sinceIso).getTime();
    return [...this.rows.values()]
      .filter((r) => {
        if (query.excludeUserId && r.userId === query.excludeUserId) return false;
        return new Date(r.lastSeenAt).getTime() >= since;
      })
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((r) => ({ ...r }));
  }

  async purgeStale(beforeIso: string): Promise<number> {
    const before = new Date(beforeIso).getTime();
    let removed = 0;
    for (const [k, row] of this.rows) {
      if (new Date(row.lastSeenAt).getTime() < before) {
        this.rows.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  async setDeviceName(id: string, userId: string, name: string): Promise<PresenceRecord | null> {
    for (const row of this.rows.values()) {
      if (row.id !== id) continue;
      // 只能改自己的设备：越权改名等于替别人发言
      if (row.userId !== userId) return null;
      row.deviceName = name;
      return { ...row };
    }
    return null;
  }
}

/* ─────────────── Web Push 订阅 ─────────────── */

class MemoryPushSubscriptionRepo implements PushSubscriptionRepo {
  /** 用 endpoint 作主键：数据库上有 unique 约束，内存里保持一致 */
  private readonly rows = new Map<string, PushSubscriptionRecord>();

  async upsert(input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    deviceLabel: string;
  }): Promise<PushSubscriptionRecord> {
    const existing = this.rows.get(input.endpoint);
    if (existing) {
      // 同一浏览器重订阅会刷新密钥（revoke 后重新订阅），所以整条覆盖
      const updated: PushSubscriptionRecord = {
        ...existing,
        userId: input.userId,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel: input.deviceLabel,
      };
      this.rows.set(input.endpoint, updated);
      return { ...updated };
    }
    const record: PushSubscriptionRecord = {
      id: uuid(),
      userId: input.userId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      deviceLabel: input.deviceLabel,
      createdAt: nowIso(),
    };
    this.rows.set(input.endpoint, record);
    return { ...record };
  }

  async listByUser(userId: string): Promise<PushSubscriptionRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.userId === userId)
      .map((r) => ({ ...r }));
  }

  async remove(userId: string, endpoint: string): Promise<boolean> {
    const row = this.rows.get(endpoint);
    // 只删本人自己的：endpoint 撞上别人的订阅时不许误删
    if (!row || row.userId !== userId) return false;
    return this.rows.delete(endpoint);
  }

  async removeByEndpoint(endpoint: string): Promise<boolean> {
    return this.rows.delete(endpoint);
  }
}

/* ─────────────── 审计日志外送（C 组：webhook）─────────────── */

class MemoryAuditWebhookRepo implements AuditWebhookRepo {
  private readonly rows = new Map<string, AuditWebhookRecord>();

  async create(
    input: Omit<
      AuditWebhookRecord,
      'id' | 'createdAt' | 'lastDeliveryAt' | 'lastDeliveryOk' | 'lastDeliveryError'
    >,
  ): Promise<AuditWebhookRecord> {
    const record: AuditWebhookRecord = {
      ...input,
      id: uuid(),
      createdAt: nowIso(),
      lastDeliveryAt: null,
      lastDeliveryOk: null,
      lastDeliveryError: null,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async findById(id: string): Promise<AuditWebhookRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async list(): Promise<AuditWebhookRecord[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r }));
  }

  async listEnabledForEvent(eventType: AuditEventType): Promise<AuditWebhookRecord[]> {
    return [...this.rows.values()]
      // 订阅过滤与 Prisma 实现口径一致（那边是 SQL 里做，这里在内存里做）
      .filter((r) => r.enabled && r.events.includes(eventType))
      .map((r) => ({ ...r }));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<AuditWebhookRecord, 'name' | 'url' | 'events' | 'enabled' | 'secret' | 'secretHint'>
    >,
  ): Promise<AuditWebhookRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    Object.assign(row, patch);
    return { ...row };
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async recordDeliveryOutcome(
    id: string,
    atIso: string,
    ok: boolean,
    error: string | null,
  ): Promise<void> {
    const row = this.rows.get(id);
    if (!row) return;
    row.lastDeliveryAt = atIso;
    row.lastDeliveryOk = ok;
    // 成功时把上一条错误清掉：留着它会让后台一直显示「上次失败」，
    // 而那条失败早就被后面的成功覆盖了
    row.lastDeliveryError = ok ? null : error;
  }
}

class MemoryAuditDeliveryRepo implements AuditDeliveryRepo {
  private readonly rows = new Map<string, AuditDeliveryRecord>();

  async enqueue(input: {
    webhookId: string;
    eventId: string;
    eventType: AuditEventType;
    payload: Record<string, unknown>;
  }): Promise<AuditDeliveryRecord | null> {
    /*
     * 幂等：(webhookId, eventId) 已存在就返回 null。
     *
     * 为什么需要这层判重而不是只靠调用方：事件可能因重试路径被再次触发
     * （比如业务重试），而入队本身必须不会制造第二条投递——否则接收方
     * 会被两条 eventId 相同、id 不同的记录攻击，去重逻辑直接失效。
     */
    for (const row of this.rows.values()) {
      if (row.webhookId === input.webhookId && row.eventId === input.eventId) return null;
    }

    const now = nowIso();
    const record: AuditDeliveryRecord = {
      id: uuid(),
      webhookId: input.webhookId,
      eventId: input.eventId,
      eventType: input.eventType,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      responseStatus: null,
      error: null,
      createdAt: now,
      lastAttemptAt: null,
    };
    this.rows.set(record.id, record);
    return { ...record };
  }

  async due(nowIsoStr: string, limit: number): Promise<AuditDeliveryRecord[]> {
    const now = new Date(nowIsoStr).getTime();
    return [...this.rows.values()]
      .filter((r) => r.status === 'pending' && new Date(r.nextAttemptAt).getTime() <= now)
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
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
    const row = this.rows.get(id);
    if (!row) return;
    row.status = patch.status;
    row.attempts = patch.attempts;
    row.nextAttemptAt = patch.nextAttemptAt;
    row.responseStatus = patch.responseStatus;
    row.error = patch.error;
    row.lastAttemptAt = patch.atIso;
  }

  async page(input: {
    webhookId: string | null;
    page: number;
    pageSize: number;
  }): Promise<AuditDeliveryPage> {
    const filtered = [...this.rows.values()]
      .filter((r) => (input.webhookId ? r.webhookId === input.webhookId : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const start = (input.page - 1) * input.pageSize;
    return {
      rows: filtered.slice(start, start + input.pageSize).map((r) => ({ ...r })),
      total: filtered.length,
    };
  }

  async requeue(id: string, nowIsoStr: string): Promise<AuditDeliveryRecord | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    /*
     * 手动重投把 attempts 归零，而不是保留原值。
     *
     * 理由是语义：人工点了「重投」意味着「环境已经修好了，当作一次新尝试」。
     * 保留计数会让它一上来就接近 AUDIT_MAX_ATTEMPTS，一次网络抖动就进死信，
     * 于是运维点了一次按钮却什么都没发生。
     */
    row.status = 'pending';
    row.attempts = 0;
    row.nextAttemptAt = nowIsoStr;
    row.error = null;
    row.responseStatus = null;
    return { ...row };
  }

  async stats(nowIsoStr: string): Promise<AuditOutboxStats> {
    const now = new Date(nowIsoStr).getTime();
    let pending = 0;
    let dead = 0;
    let delivered = 0;
    let oldest: number | null = null;

    for (const row of this.rows.values()) {
      if (row.status === 'pending') {
        pending += 1;
        const age = now - new Date(row.createdAt).getTime();
        if (oldest === null || age > oldest) oldest = age;
      } else if (row.status === 'dead') dead += 1;
      else if (row.status === 'delivered') delivered += 1;
    }

    return { pending, dead, delivered, oldestPendingAgeMs: oldest };
  }
}

/**
 * 本地持久化审计事件（内存版）。
 * append 幂等：同 id（= eventId）重复 append 静默跳过。
 */
class MemoryAuditEventRepo implements AuditEventRepo {
  private readonly rows = new Map<string, AuditEventRecord>();

  async append(input: {
    eventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (this.rows.has(input.eventId)) return;
    this.rows.set(input.eventId, {
      id: input.eventId,
      eventType: input.eventType,
      payload: input.payload,
      createdAt: nowIso(),
    });
  }

  async page(input: {
    eventType: string | null;
    page: number;
    pageSize: number;
  }): Promise<{ rows: AuditEventRecord[]; total: number }> {
    const filtered = [...this.rows.values()]
      .filter((r) => (input.eventType ? r.eventType === input.eventType : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const start = (input.page - 1) * input.pageSize;
    return {
      rows: filtered.slice(start, start + input.pageSize).map((r) => ({ ...r })),
      total: filtered.length,
    };
  }

  async purgeOld(beforeIso: string): Promise<number> {
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (row.createdAt < beforeIso) {
        this.rows.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

/**
 * 组织空间（内存版）。
 * slug 冲突与 prisma 的唯一约束同一语义：抛 Error('slug-taken')，服务层转 409。
 */
class MemoryOrgRepo implements OrgRepo {
  private readonly rows = new Map<string, OrganizationRecord>();
  private readonly members = new Map<string, OrgMemberRecord>(); // key = `${orgId}:${userId}`

  async create(input: {
    name: string;
    slug: string;
    maxRelayBytes: number | null;
    createdBy: string;
  }): Promise<OrganizationRecord> {
    const slug = input.slug.toLowerCase();
    for (const row of this.rows.values()) {
      if (row.slug === slug) throw new Error('slug-taken');
    }
    const row: OrganizationRecord = {
      id: uuid(),
      name: input.name,
      slug,
      maxRelayBytes: input.maxRelayBytes,
      createdAt: nowIso(),
      createdBy: input.createdBy,
    };
    this.rows.set(row.id, row);
    this.members.set(`${row.id}:${input.createdBy}`, {
      id: uuid(),
      orgId: row.id,
      userId: input.createdBy,
      role: 'owner',
      createdAt: nowIso(),
    });
    return { ...row };
  }

  async findById(id: string): Promise<OrganizationRecord | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async findBySlug(slug: string): Promise<OrganizationRecord | null> {
    const wanted = slug.toLowerCase();
    for (const row of this.rows.values()) {
      if (row.slug === wanted) return { ...row };
    }
    return null;
  }

  async listForUser(userId: string): Promise<Array<{ org: OrganizationRecord; role: string }>> {
    const out: Array<{ org: OrganizationRecord; role: string }> = [];
    for (const m of this.members.values()) {
      if (m.userId !== userId) continue;
      const org = this.rows.get(m.orgId);
      if (org) out.push({ org: { ...org }, role: m.role });
    }
    return out.sort((a, b) => a.org.createdAt.localeCompare(b.org.createdAt));
  }

  async list(): Promise<OrganizationRecord[]> {
    return [...this.rows.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ ...r }));
  }

  async listMembers(orgId: string): Promise<OrgMemberRecord[]> {
    return [...this.members.values()]
      .filter((m) => m.orgId === orgId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((m) => ({ ...m }));
  }

  async addMember(orgId: string, userId: string, role: 'owner' | 'member'): Promise<OrgMemberRecord> {
    const key = `${orgId}:${userId}`;
    const existing = this.members.get(key);
    if (existing) return { ...existing };
    const record: OrgMemberRecord = {
      id: uuid(),
      orgId,
      userId,
      role,
      createdAt: nowIso(),
    };
    this.members.set(key, record);
    return { ...record };
  }

  async removeMember(orgId: string, userId: string): Promise<boolean> {
    return this.members.delete(`${orgId}:${userId}`);
  }

  async findMembership(orgId: string, userId: string): Promise<OrgMemberRecord | null> {
    const row = this.members.get(`${orgId}:${userId}`);
    return row ? { ...row } : null;
  }

  async delete(id: string): Promise<boolean> {
    const removed = this.rows.delete(id);
    if (!removed) return false;
    for (const key of [...this.members.keys()]) {
      if (key.startsWith(`${id}:`)) this.members.delete(key);
    }
    return true;
  }
}

export function createMemoryRepos(): Repos {
  const users = new MemoryUserRepo();
  // 激活率的分母：内存模式直接读用户的 Map.size（不额外维护计数器，避免两边不同步）
  const transfers = new MemoryTransferRepo(
    () => (users as unknown as { rows: Map<string, unknown> }).rows.size,
  );

  return {
    users,
    refreshTokens: new MemoryRefreshTokenRepo(),
    transfers,
    resetTokens: new MemoryPasswordResetRepo(),
    invites: new MemoryInviteRepo(),
    reports: new MemoryReportRepo(),
    settings: new MemorySettingsRepo(),
    storageSettings: new MemoryStorageSettingRepo(),
    banners: new MemoryBannerRepo(),
    clientNotices: new MemoryClientNoticeRepo(),
    assets: new MemorySiteAssetRepo(),
    pats: new MemoryPatRepo(),
    presence: new MemoryPresenceRepo(),
    pushSubscriptions: new MemoryPushSubscriptionRepo(),
    auditWebhooks: new MemoryAuditWebhookRepo(),
    auditDeliveries: new MemoryAuditDeliveryRepo(),
    auditEvents: new MemoryAuditEventRepo(),
    orgs: new MemoryOrgRepo(),
    driver: 'memory',
    ping: async () => true,
  };
}
