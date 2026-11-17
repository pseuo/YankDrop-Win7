/**
 * 后台业务服务：看板、检索、用户管理、系统状态、审计导出。
 *
 * 三个刻意的边界：
 * 1. **只读为主**。后台能改的只有两件事：封禁用户、作废传输。
 *    其余全是查询——运维需要看，不需要「顺手改一下」。
 * 2. **过滤下推到仓储层**。列表、搜索、分页都走数据库，不在进程里把整表捞回来。
 * 3. **不泄露字节内容**。直传的 transferredBytes 是客户端声称值，
 *    后台展示时必须带这个限定，否则报表会把「声称」当「核实」。
 */
import type {
  AdminCost,
  AdminFunnel,
  AdminOverview,
  AdminReport,
  AdminReportPage,
  AdminSystem,
  AdminTransfer,
  AdminTransferPage,
  AdminUser,
  AdminUserDetail,
  AdminUserPage,
  ReportStatus,
  Transfer,
  TransferMode,
  TransferStatus,
} from '@yankdrop/shared';
import { REPORT_CATEGORY_LABEL, formatBytes, retentionLabel, RENEWAL_HOURS } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { Errors } from '../lib/errors.js';
import { nowIso } from '../lib/id.js';
import { logger } from '../lib/logger.js';
import { emitAudit } from './audit-bus.js';
import type {
  CostAggregate,
  FunnelAggregate,
  ReportRecord,
  Repos,
  TransferListQuery,
  TransferRecord,
  UserListQuery,
  UserRecord,
} from '../repositories/types.js';
import type { RelayForPurge, RelayService } from './relay.service.js';
import type { ExpiryIndex } from './expiry-index.js';
import { toTransferDto } from './transfer.service.js';

export interface AdminListTransfersInput {
  search?: string | null;
  mode?: TransferMode | null;
  status?: TransferStatus | null;
  lanOnly?: boolean | null;
  senderId?: string | null;
  page: number;
  pageSize: number;
}

export interface AdminListUsersInput {
  search?: string | null;
  state?: 'active' | 'disabled' | null;
  page: number;
  pageSize: number;
}

export interface AdminTransitionInput {
  transferId: string;
  userId: string;
}

export class AdminService {
  constructor(
    private readonly repos: Repos,
    private readonly deps: {
      /**
       * 作废记录时删实体的存储解析器（按传输快照路由到原存储）。
       * 返回 null = 存储暂不可用，调用方跳过实体删除。
       */
      relayFor: RelayForPurge;
      expiryIndex: ExpiryIndex | null;
      /**
       * 举报处置回执（A3）的发信函数。
       *
       * 用「注入一个函数」而不是注入 MailService：服务层不该知道邮件的形状，
       * 它只需要知道「这次处置要不要告诉举报人、有没有告诉成」。
       * 不传 = 不发回执（测试与内存模式下通常这样）。
       */
      notifyReportReceipt?: (input: {
        contactEmail: string | null;
        code: string;
        status: 'resolved' | 'rejected' | 'reviewing';
        resolution: string | null;
      }) => Promise<boolean>;
    },
  ) {}

  /* ── 看板 ── */

  async overview(): Promise<AdminOverview> {
    const now = nowIso();

    /**
     * 七组聚合并发取，但**一定要在同一时刻发出**：
     * 分开串行取意味着漏斗的分子和分母来自不同快照，
     * 「成功率 103%」这种数会让人先怀疑代码，再怀疑数据，最后什么都不信。
     */
    const [transfers, users, sessionCount, funnelRaw, costRaw, openReports] = await Promise.all([
      this.repos.transfers.overview(now),
      this.repos.users.overview(),
      this.repos.refreshTokens.countActive(),
      this.repos.transfers.funnel(now),
      this.repos.transfers.cost(now, config.costGuard.userWarnBytes),
      this.repos.reports.countOpen(),
    ]);

    // topRelayUsers 里只有 id 与字节数，补上邮箱/昵称才看得懂
    const topIds = transfers.topRelayUsers.map((u) => u.userId);
    const userRows = await this.repos.users.findByIds(topIds);
    const userMap = new Map(userRows.map((u) => [u.id, u]));

    return {
      generatedAt: now,
      transfers: {
        total: transfers.total,
        last24h: transfers.last24h,
        last7d: transfers.last7d,
        byStatus: transfers.byStatus,
        byMode: transfers.byMode,
        lanRooms: transfers.lanRooms,
      },
      bytes: {
        declaredTotal: transfers.declaredTotal,
        relayInUse: transfers.relayInUse,
        lanClaimed: transfers.lanClaimed,
      },
      users: {
        total: users.total,
        disabled: users.disabled,
        last24h: users.last24h,
        activeSessions: sessionCount,
      },
      quota: {
        maxFileSize: config.relayQuota.maxFileSize,
        maxRoomBytes: config.relayQuota.maxRoomBytes,
        maxUserBytes: config.relayQuota.maxUserBytes,
        topUsers: transfers.topRelayUsers.map((u) => ({
          userId: u.userId,
          email: userMap.get(u.userId)?.email ?? null,
          displayName: userMap.get(u.userId)?.displayName ?? null,
          relayBytes: u.relayBytes,
        })),
      },
      daily: transfers.daily,
      funnel: buildFunnel(funnelRaw),
      cost: buildCost(costRaw),
      channels: {
        email: config.mail.enabled,
      },
      // 待处理举报数：运营每天第一眼看的就是这个，不放在这里就得翻页才知道
      moderation: { openReports },
    };
  }

  /* ── 传输记录 ── */

  async listTransfers(input: AdminListTransfersInput): Promise<AdminTransferPage> {
    const query: TransferListQuery = {
      search: input.search?.trim() || null,
      mode: input.mode ?? null,
      status: input.status ?? null,
      lanOnly: input.lanOnly ?? null,
      senderId: input.senderId ?? null,
      page: input.page,
      pageSize: input.pageSize,
    };

    const { rows, total } = await this.repos.transfers.search(query, nowIso());
    const senderIds = [...new Set(rows.map((r) => r.senderId))];
    const senders = await this.repos.users.findByIds(senderIds);
    const senderMap = new Map(senders.map((u) => [u.id, u]));

    return {
      items: rows.map((r) => toAdminTransfer(r, senderMap.get(r.senderId) ?? null)),
      total,
      page: input.page,
      pageSize: input.pageSize,
    };
  }

  /* ── 用户 ── */

  async listUsers(input: AdminListUsersInput): Promise<AdminUserPage> {
    const query: UserListQuery = {
      search: input.search?.trim() || null,
      state: input.state ?? null,
      page: input.page,
      pageSize: input.pageSize,
    };

    const { rows, total } = await this.repos.users.search(query);
    const items = await this.decorateUsers(rows);

    return { items, total, page: input.page, pageSize: input.pageSize };
  }

  async userDetail(userId: string): Promise<AdminUserDetail> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.notFound('用户不存在');

    const [decorated] = await this.decorateUsers([user]);
    const [sessions, recent] = await Promise.all([
      this.repos.refreshTokens.listActiveForUser(userId),
      this.repos.transfers.recentForSender(userId, 20),
    ]);

    return {
      user: decorated!,
      sessions: sessions.map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ip: s.ip,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
      })),
      recentTransfers: recent.map((r) => toAdminTransfer(r, user)),
    };
  }

  /**
   * 封禁 / 解封。
   *
   * 封禁时顺手吊销全部刷新令牌：只改 disabledAt 也能挡住刷新（auth.service 有检查），
   * 但把已签发的会话也一并吊销，运维在界面上看到的效果才是「立刻下线」，
   * 而不是「15 分钟后自然过期」——那会让人以为封禁没生效。
   */
  async setUserDisabled(userId: string, disabled: boolean): Promise<AdminUser> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.notFound('用户不存在');

    const updated = await this.repos.users.setDisabled(userId, disabled ? nowIso() : null);
    if (!updated) throw Errors.notFound('用户不存在');

    if (disabled) await this.repos.refreshTokens.revokeAllForUser(userId);

    const [decorated] = await this.decorateUsers([updated]);
    return decorated!;
  }

  /**
   * 授予 / 收回「永久保存」上传权限。
   *
   * 为什么单独一个方法而不是并进 setUserDisabled：
   * 两者互不相干，合并会让「只想授予权限」的调用点不得不处理
   * 「disabled 传什么」这个问题——而任何答案都是错的（传 undefined 表示不动，
   * 但方法签名没有这个语义；传 current 又有并发覆盖风险）。
   *
   * 收回权限**不删已有文件**：那些永久记录仍然留着。
   * 这是有意的——授权时用户据以行事（他以为文件会一直在），
   * 收回权限时把文件一起清掉，等于用一次后台操作销毁了他以为安全的数据。
   * 要清就单独走「作废传输」，那是一条有明确确认的动作。
   */
  async setUserCanUploadPermanent(userId: string, allowed: boolean): Promise<AdminUser> {
    const user = await this.repos.users.findById(userId);
    if (!user) throw Errors.notFound('用户不存在');

    const updated = await this.repos.users.setCanUploadPermanent(userId, allowed);
    if (!updated) throw Errors.notFound('用户不存在');

    logger.info('admin changed permanent upload permission', {
      userId,
      allowed,
      email: updated.email,
    });

    const [decorated] = await this.decorateUsers([updated]);
    return decorated!;
  }

  /** 用户列表的统一装饰：中转占用 / 传输数 / 活跃会话 */
  private async decorateUsers(rows: UserRecord[]): Promise<AdminUser[]> {
    const ids = rows.map((r) => r.id);
    const now = nowIso();

    /*
     * 三类聚合都走**一次**分组查询（O(pageSize) 条 SQL 变成 3 条）：
     * 之前的写法是「每用户两条查询」——20 行的页面就是 40 条 SQL，
     * 且随页大小线性增长。这正是列表页打开慢的头号原因。
     */
    const [relayBytes, transferCounts, sessionCounts] = await Promise.all([
      this.repos.transfers.sumRelayBytesForUsers(ids, now),
      this.repos.transfers.countForSenders(ids),
      this.repos.refreshTokens.countActiveByUser(ids),
    ]);

    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.displayName,
      createdAt: r.createdAt,
      disabledAt: r.disabledAt,
      relayBytesInUse: relayBytes[r.id] ?? 0,
      transferCount: transferCounts[r.id] ?? 0,
      activeSessionCount: sessionCounts[r.id] ?? 0,
      canUploadPermanent: r.canUploadPermanent,
    }));
  }

  /* ── 作废 ── */

  /**
   * 强制作废一条传输。
   *
   * 顺序与过期清理一致：**先删实体，再改状态**。
   * 反过来的话，实体删失败就再也没有重试入口（状态已经是 canceled，巡检不会再看它），
   * 结果就是「界面上说已作废，S3 里的字节还在继续占用配额」。
   */
  async revokeTransfer(input: AdminTransitionInput): Promise<Transfer> {
    const record = await this.repos.transfers.findById(input.transferId);
    if (!record) throw Errors.notFound('传输记录不存在');
    if (record.status === 'expired') throw Errors.conflict('该传输已过期，无需再作废');

    if (record.mode === 'relay') {
      const relay = await this.deps.relayFor(record);
      if (relay) await relay.purge(record.id);
    }

    const updated = await this.repos.transfers.update(record.id, {
      status: 'canceled',
      errorMessage: `管理员 ${input.userId} 手动作废`,
    });
    if (!updated) throw Errors.notFound('传输记录不存在');

    await this.deps.expiryIndex?.forget([updated.id]);

    return toTransferDto(updated);
  }

  /* ── 内容举报（O4） ── */

  async listReports(input: {
    status: ReportStatus | null;
    /** 票据类型筛选（举报 / 反馈 / 申诉）；null = 全部 */
    kind: string | null;
    page: number;
    pageSize: number;
  }): Promise<AdminReportPage> {
    const { rows, total } = await this.repos.reports.list(input);

    // 举报列表必须带「这条传输是什么」，否则运维要逐条跳去传输页才知道该不该封
    const transferIds = [...new Set(rows.map((r) => r.transferId))];
    const transfers = await this.repos.transfers.findByIds(transferIds);
    const senderIds = [...new Set(transfers.map((t) => t.senderId))];
    const senders = await this.repos.users.findByIds(senderIds);
    const senderMap = new Map(senders.map((u) => [u.id, u]));
    const transferMap = new Map(transfers.map((t) => [t.id, t]));

    return {
      items: rows.map((r) => toAdminReport(r, transferMap.get(r.transferId) ?? null, senderMap)),
      total,
      page: input.page,
      pageSize: input.pageSize,
    };
  }

  /**
   * 处理一条票据（举报 / 反馈 / 申诉）。
   *
   * 「处置」包含三个可选动作，顺序刻意是「先动传输实体，再改票据状态」：
   * 反过来的话，作废失败时票据已经显示「已处置」，实体还在服务器上等着到期。
   * 而这条数据本身就是被投诉的内容——不能让它带着「已处理」的标签继续可下载。
   *
   * **三种票据的处置动作完全不同，不能共用一套**：
   * - report  → 通过即下架并删实体（原逻辑）
   * - feedback → **不动传输**。用户反馈的是「我这边下不下来」，
   *   那是故障不是违规；把传输下架等于用「删掉证据」来回应「下不了」，
   *   连复查的机会都没了。
   * - appeal  → 通过即**恢复**被下架的传输。这是三种里唯一一个「反向」动作：
   *   若沿用下架逻辑，申诉成立反而会把内容再删一次，救济渠道变成第二次处罚。
   */
  async resolveReport(input: {
    reportId: string;
    status: ReportStatus;
    resolution: string | null;
    disableSender: boolean;
    adminId: string;
  }): Promise<AdminReport> {
    const report = await this.repos.reports.findById(input.reportId);
    if (!report) throw Errors.notFound('票据不存在');

    const transfer = await this.repos.transfers.findById(report.transferId);
    const kind = report.kind === 'feedback' || report.kind === 'appeal' ? report.kind : 'report';

    /*
     * 只有「举报」在通过时下架。
     * 判定用 kind 而不是「有没有传输」，因为反馈与申诉同样挂着传输，
     * 但对它们执行下架就是错的动作（见上方文件头）。
     */
    if (kind === 'report' && input.status === 'resolved' && transfer) {
      if (transfer.status !== 'expired' && transfer.status !== 'canceled') {
        if (transfer.mode === 'relay') {
          const relay = await this.deps.relayFor(transfer);
          await (relay ? relay.purge(transfer.id) : Promise.resolve()).catch((err) => {
            // 实体删失败不阻断处置：记录会被置为 canceled，巡检也不会再碰它，
            // 所以必须记 error 让运维手工清，而不是静默放过
            logger.error('purge on report resolve failed', {
              transferId: transfer.id,
              reason: err instanceof Error ? err.message : String(err),
            });
          });
        }
        await this.repos.transfers.update(transfer.id, {
          status: 'canceled',
          errorMessage: `因举报被管理员 ${input.adminId} 下架`,
        });
        await this.deps.expiryIndex?.forget([transfer.id]);
      }
    }

    /**
     * 申诉通过 = 恢复（「已处置」在这里的含义是「申诉成立」）。
     *
     * 只把状态改回 completed，**并清掉下架原因**：
     * 留着「因举报被管理员下架」会让发送方在记录页看到自己明明已经申诉成功、
     * 却仍然顶着一行「已下架」的说明。
     *
     * 文件实体在处置时已被删除，恢复不了——这一点必须在结果里说清，
     * 不能让发送方以为「恢复了」就等于文件又回来了。
     * 状态取 completed 而不是 pending：它的字节确实早就传完了。
     */
    if (kind === 'appeal' && input.status === 'resolved' && transfer) {
      if (transfer.status === 'canceled') {
        await this.repos.transfers.update(transfer.id, {
          status: 'completed',
          errorMessage: null,
        });
        logger.warn('transfer restored via appeal', {
          transferId: transfer.id,
          reportId: report.id,
          by: input.adminId,
        });
      }
    }

    if (input.disableSender && transfer) {
      await this.setUserDisabled(transfer.senderId, true);
      logger.warn('sender disabled via ticket', {
        userId: transfer.senderId,
        reportId: report.id,
        kind,
        by: input.adminId,
      });
    }

    const updated = await this.repos.reports.update(report.id, {
      status: input.status,
      resolution: input.resolution,
      resolvedAt: input.status === 'resolved' || input.status === 'rejected' ? nowIso() : null,
    });
    if (!updated) throw Errors.notFound('举报不存在');

    /**
     * 处置回执（A3）。
     *
     * 四个条件缺一不可，全都不满足时静默跳过——这一整条路径都不能影响处置结果：
     * 1. 举报人留了邮箱（他只说了「可以联系我」，没说「一定要联系我」）
     * 2. 这次是**终态**（resolved / rejected）：reviewing 只是内部状态，
     *    给举报人发「正在核实」既不解决问题，还会让下一次真结论变成第二封信
     * 3. 之前没发过（receiptNotifiedAt 为空）
     * 4. 发信真的成功了
     *
     * 为什么失败就不打时间戳：打上之后「已通知」就变成一句假话，
     * 而运维再也看不到这条本该补发的记录。
     */
    const finalState = input.status === 'resolved' || input.status === 'rejected';
    if (
      finalState &&
      updated.contactEmail &&
      !updated.receiptNotifiedAt &&
      this.deps.notifyReportReceipt
    ) {
      try {
        const sent = await this.deps.notifyReportReceipt({
          contactEmail: updated.contactEmail,
          code: updated.transferCode,
          status: input.status as 'resolved' | 'rejected',
          resolution: updated.resolution,
        });
        if (sent) {
          const stamped = await this.repos.reports.update(updated.id, {
            status: updated.status,
            resolution: updated.resolution,
            resolvedAt: updated.resolvedAt,
            receiptNotifiedAt: nowIso(),
          });
          if (stamped) {
            logger.info('report receipt sent', { reportId: report.id, to: updated.contactEmail });
          }
        }
      } catch (err) {
        // 发信失败绝不能让处置本身失败：内容已经下架了，那才是重点
        logger.warn('report receipt failed', {
          reportId: report.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    /*
     * 审计外送（C 组）：处置是「合规事实」，属于最该被外送的一类。
     *
     * 只送终态。reviewing 是内部流转，外送出去会让下游收到
     * 「同一个工单被处置了三次」——而 SIEM 的处置日志是用来对账的，
     * 不是用来记流水账的。
     */
    if (finalState) {
      void emitAudit('report.resolved', {
        reportId: report.id,
        transferId: report.transferId,
        kind,
        status: input.status,
        // 处置说明里可能含被举报人的描述，但那是管理员写的判定依据，
        // 属于审计必需内容；截断只是防止一坨长文本撑爆下游
        resolution: (input.resolution ?? '').slice(0, 300) || null,
        senderDisabled: input.disableSender,
        by: input.adminId,
      });
    }

    logger.info('ticket resolved', {
      reportId: report.id,
      kind,
      status: input.status,
      disableSender: input.disableSender,
      by: input.adminId,
    });

    /*
     * 重新读一次传输：申诉恢复与举报下架都改写了它，用进来时那份快照会让
     * 返回给后台的行仍显示旧状态（刚恢复却还写着「已下架」）。
     */
    const fresh = transfer ? await this.repos.transfers.findById(transfer.id) : null;
    const senderRows = fresh ? await this.repos.users.findByIds([fresh.senderId]) : [];
    return toAdminReport(updated, fresh, new Map(senderRows.map((u) => [u.id, u])));
  }

  /* ── 系统状态 ── */
  async system(probe: {
    repositoryReady: boolean;
    storageReady: boolean;
    storageDriver: string;
    storageProvider: string | null;
    storageProviderLabel: string | null;
    storageDetail: string | null;
    expiryBackend: string;
    expiryAvailable: boolean;
    expirySize: number;
  }): Promise<AdminSystem> {
    return {
      app: {
        env: config.env,
        uptimeSeconds: Math.round(process.uptime()),
        nodeVersion: process.version,
        now: nowIso(),
      },
      repository: { driver: this.repos.driver, ready: probe.repositoryReady },
      storage: {
        driver: probe.storageDriver,
        provider: probe.storageProvider,
        providerLabel: probe.storageProviderLabel,
        ready: probe.storageReady,
        detail: probe.storageDetail,
      },
      expiryIndex: {
        backend: probe.expiryBackend,
        available: probe.expiryAvailable,
        size: probe.expirySize,
      },
      config: {
        trustProxy: config.http.trustProxy,
        publicOrigin: config.http.publicOrigin,
        corsOrigins: config.http.corsOrigins,
        relayTtlHours: config.relay.ttlHours,
        retentionOptions: [...config.relay.options],
        renewalHours: RENEWAL_HOURS,
        maxFileSize: config.limits.maxFileSize,
        maxFilesPerTransfer: config.limits.maxFilesPerTransfer,
        authRateLimitPerMin: config.limits.authRateLimitPerMin,
        globalRateLimitPerMin: config.limits.globalRateLimitPerMin,
        accessTtl: config.jwt.accessTtl,
        refreshTtlDays: config.jwt.refreshTtlDays,
        redisConfigured: Boolean(config.persistence.redisUrl),
        s3Configured: config.storage.driver === 's3',
      },
    };
  }

  /**
   * 审计导出。
   *
   * 与前台导出的区别只在范围：这里是**全站**。
   * 因此限流更紧（见路由），且导出的是当前筛选条件下的全部记录，
   * 不受分页影响——只导当前页等于给了一份「看起来完整其实残缺」的报表。
   */
  async exportRows(input: Omit<AdminListTransfersInput, 'page' | 'pageSize'>): Promise<AdminTransfer[]> {
    const query: TransferListQuery = {
      search: input.search?.trim() || null,
      mode: input.mode ?? null,
      status: input.status ?? null,
      lanOnly: input.lanOnly ?? null,
      senderId: input.senderId ?? null,
      page: 1,
      // 上限放在这里而不是让前端传：审计导出不该把进程 OOM 掉
      pageSize: 5000,
    };

    const { rows } = await this.repos.transfers.search(query, nowIso());
    const senderIds = [...new Set(rows.map((r) => r.senderId))];
    const senders = await this.repos.users.findByIds(senderIds);
    const senderMap = new Map(senders.map((u) => [u.id, u]));

    return rows.map((r) => toAdminTransfer(r, senderMap.get(r.senderId) ?? null));
  }
}

/** 记录 + 发送方 → 后台视图。fileNameSample 只取前 5 个，避免响应体被文件名撑爆 */
function toAdminTransfer(row: TransferRecord, sender: UserRecord | null): AdminTransfer {
  return {
    id: row.id,
    code: row.code,
    senderId: row.senderId,
    senderEmail: sender?.email ?? null,
    senderName: sender?.displayName ?? null,
    recipientEmail: row.recipientEmail,
    recipientUserId: row.recipientUserId,
    // A1 / A2：后台要能看出「这条不是 bearer 链接」以及用户写了什么留言
    recipientOnly: row.recipientOnly,
    note: row.note,
    mode: row.mode,
    status: row.status,
    lanOnly: row.lanOnly,
    fileCount: row.files.length,
    fileNameSample: row.files.slice(0, 5).map((f) => f.name),
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    counterpartLabel: row.counterpartLabel,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    errorMessage: row.errorMessage,
    firstDownloadedAt: row.firstDownloadedAt,
    downloadCount: row.downloadCount,
    degradedAt: row.degradedAt,
    degradeReason: row.degradeReason,
    retentionHours: row.retentionHours,
    permanent: row.permanent,
  };
}

function toAdminReport(
  row: ReportRecord,
  transfer: TransferRecord | null,
  senders: Map<string, UserRecord>,
): AdminReport {
  const sender = transfer ? (senders.get(transfer.senderId) ?? null) : null;
  return {
    id: row.id,
    transferId: row.transferId,
    transferCode: row.transferCode,
    /*
     * 票据类型与申诉来源。
     *
     * 库里存的是 string（未知值不能让列表炸掉），但后台视图是强类型的：
     * 认不出的值一律按 report 展示——把一条未知票据藏起来，
     * 比标错一个标签糟得多（藏起来就永远不会被处理）。
     */
    kind: (row.kind === 'feedback' || row.kind === 'appeal' ? row.kind : 'report'),
    category: row.category as AdminReport['category'],
    detail: row.detail,
    contactEmail: row.contactEmail,
    status: row.status,
    ip: row.ip,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    resolution: row.resolution,
    appealOfId: row.appealOfId,
    transfer: transfer
      ? {
          senderEmail: sender?.email ?? null,
          senderName: sender?.displayName ?? null,
          status: transfer.status,
          fileCount: transfer.files.length,
          fileNameSample: transfer.files.slice(0, 5).map((f) => f.name),
          totalBytes: transfer.totalBytes,
          createdAt: transfer.createdAt,
        }
      : null,
  };
}

/**
 * 比率工具。
 *
 * 分母为 0 时返回 0 而不是 NaN：看板上一旦出现 NaN，
 * 整块区域的排版都会坏掉，而且它没有任何信息量——「还没有数据」和「0%」
 * 在这个场景下应当显示成同一个东西。
 * 保留一位小数，与后台其它百分比（percent）保持同一精度。
 */
function rate(part: number, total: number): number {
  if (!total) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function buildFunnel(raw: FunnelAggregate): AdminFunnel {
  return {
    activation: {
      registeredUsers: raw.activation.registeredUsers,
      activatedUsers: raw.activation.activatedUsers,
      rate: rate(raw.activation.activatedUsers, raw.activation.registeredUsers),
    },
    successByMode: {
      lan: {
        ...raw.successByMode.lan,
        rate: rate(raw.successByMode.lan.completed, raw.successByMode.lan.started),
      },
      relay: {
        ...raw.successByMode.relay,
        rate: rate(raw.successByMode.relay.completed, raw.successByMode.relay.started),
      },
      overall: {
        ...raw.successByMode.overall,
        rate: rate(raw.successByMode.overall.completed, raw.successByMode.overall.started),
      },
    },
    degradation: {
      ...raw.degradation,
      rate: rate(raw.degradation.degraded, raw.degradation.attemptedDirect),
    },
    failureReasons: raw.failureReasons,
    pickup: {
      ...raw.pickup,
      rate: rate(raw.pickup.pickedUp, raw.pickup.completed),
    },
  };
}

/**
 * 成本视图 + 阈值判定。
 *
 * 阈值分级刻意只有三档（ok / warn / critical），不做四级五级：
 * 告警级别的价值在于「要不要现在起来看」，多于三档就变成了装饰。
 * - critical：达到或超过阈值
 * - warn：达到阈值的 80%
 * - ok：低于 80%
 * - disabled：阈值为 0（未开启）
 */
function buildCost(raw: CostAggregate): AdminCost {
  const warnBytes = config.costGuard.totalWarnBytes;
  const userWarnBytes = config.costGuard.userWarnBytes;

  let status: AdminCost['guard']['status'] = 'disabled';
  let globalUsagePercent: number | null = null;

  if (warnBytes > 0) {
    globalUsagePercent = Math.round((raw.relayInUse / warnBytes) * 1000) / 10;
    if (raw.relayInUse >= warnBytes) status = 'critical';
    else if (raw.relayInUse >= warnBytes * 0.8) status = 'warn';
    else status = 'ok';
  } else if (userWarnBytes > 0) {
    // 只配了单账号阈值时，全局水位未知，但「有账号越线」这件事仍然是 warn
    status = raw.breachedUsers > 0 ? 'warn' : 'ok';
  }

  return {
    dailyRelayBytes: raw.dailyRelayBytes,
    guard: {
      globalWarnBytes: warnBytes,
      userWarnBytes,
      globalUsagePercent,
      breachedUsers: raw.breachedUsers,
      status,
    },
  };
}

/** 审计 CSV 用的一行：字段顺序与表头严格对应，改名要两边一起改 */
export function adminCsvRow(t: AdminTransfer): string[] {
  return [
    t.code,
    t.id,
    t.mode === 'lan' ? '局域网直传' : '服务器中转',
    t.lanOnly ? '是（房间）' : '否',
    t.status,
    t.senderEmail ?? '',
    t.senderName ?? '',
    t.recipientEmail ?? '',
    t.recipientUserId ?? '',
    String(t.fileCount),
    t.fileNameSample.join(' | '),
    String(t.totalBytes),
    formatBytes(t.totalBytes),
    String(t.transferredBytes),
    t.counterpartLabel,
    t.createdAt,
    t.expiresAt ?? '',
    t.completedAt ?? '',
    t.errorMessage ?? '',
    t.firstDownloadedAt ?? '',
    String(t.downloadCount),
    t.degradedAt ?? '',
    t.degradeReason ?? '',
    // 保留档：审计要回答「这份文件当初答应留多久」
    // 用 permanent 而不是 retentionHours === null：直传记录的档位也是 null，
    // 但它不是「永久」，只是「没有保留期这个维度」
    t.permanent ? '永久' : t.retentionHours === null ? '—' : retentionLabel(t.retentionHours),
    // A1：定向链接是合规与追责时最常被问的一句——「这条到底谁能打开」
    t.recipientOnly ? '是' : '否',
    // A2：用户自己写的留言，与上面那列系统文案（errorMessage）语义完全不同
    t.note ?? '',
  ];
}

export const ADMIN_CSV_HEADER = [
  '接收码',
  '记录ID',
  '通道',
  '局域网房间',
  '状态',
  '发送方邮箱',
  '发送方昵称',
  '收件邮箱',
  '接收账号',
  '文件数',
  '文件名（前 5）',
  '总字节',
  '总大小',
  '已传字节',
  '对方标签',
  '创建时间',
  '过期时间',
  '完成时间',
  '备注',
  '首次取件时间',
  '取件次数',
  '降级时刻',
  '降级原因',
  '保留档',
  '定向链接',
  '发件留言',
];
