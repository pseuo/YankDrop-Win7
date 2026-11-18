/**
 * 传输服务：创建传输、查询、推进状态、过期清理。
 *
 * 选路规则（核心业务）：
 * - 默认尝试局域网直传（lan），打洞失败由客户端上报后降级为中转（relay）
 * - 只有 relay 模式才写 expiresAt；直传不落服务器存储、无过期概念
 *
 * 保留期（本版新增）：
 * - 中转的保留时长来自固定档位（RETENTION_OPTION_HOURS），默认 6 小时
 * - 只有被后台授予 canUploadPermanent 的账号才能选「永久」（expiresAt = null）
 * - 每条记录只能续约一次，且时长固定为 RENEWAL_HOURS（3 小时）
 */
import type {
  CreateTransferInput,
  FileMeta,
  RecentRecipient,
  RouteProbeResult,
  Transfer,
  TransferMode,
  TransferStatus,
  TransferVerifyFile,
  TransferVerifyMismatch,
} from '@yankdrop/shared';
import {
  blockedExtensionListText,
  DEFAULT_RETENTION_HOURS,
  formatBytes,
  isBlockedFileName,
  isRetentionOption,
  MAX_RENEWALS,
  NOTE_MAX_LENGTH,
  RENEWAL_HOURS,
  retentionLabel,
} from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { nowIso, shortCode } from '../lib/id.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { activeStorageRef } from '../storage/index.js';
import type {
  Repos,
  RelayQuotaCheck,
  TransferCreateInput,
  TransferRecord,
} from '../repositories/types.js';
import type { ExpiryIndex } from './expiry-index.js';
import { maskEmailForAudit as maskEmail } from './audit.service.js';
import { emitAudit } from './audit-bus.js';

/**
 * 「这次访问者是谁」。
 *
 * 两个字段都可能缺：
 * - 匿名访客：两个都空（普通 bearer 链接照常能取）
 * - 定向链接的收件人：通常只有 email（他登录了，但可能还没被绑定到这条记录）
 * - 发送方本人：id 有，email 也有（令牌里带）
 *
 * 为什么把 email 也带进来：定向链接的准入按**邮箱**判，而不是按账号 id。
 * 发送方填的是对方的邮箱，而对方可能今天才注册——只看 id 会把人挡在门外。
 */
export interface ReceiveViewer {
  userId?: string;
  email?: string;
}

export interface CreateTransferContext {  userId: string;  senderLabel: string;
  /** 客户端探测结论：是否同网。缺省按直传处理 */
  probe?: RouteProbeResult | null;
  /**
   * 账号来源（U1）。匿名走影子账号，因此在配额上**与其他账号完全同构**，
   * 只是额度更紧。这里的唯一用途是选择哪一套限额去校验。
   */
  senderKind?: 'member' | 'guest' | 'anon';
  /**
   * 发送方是否被授予「永久保存」上传权限（后台逐个授予）。
   *
   * 由路由层从用户记录里读出来传进来，而不是在服务里再查一次库：
   * 服务层不依赖仓储的具体形状（它只需要这一个布尔），
   * 而路由层本来就已经在做身份判定。
   */
  canUploadPermanent?: boolean;
  /**
   * 服务端观察到的发送方来源地址。仅用于按 IP 的中转日额度与滥用归因；
   * 直传（lan）记录同样存（它是「谁从哪来」的事实），但从不参与任何同网判定。
   */
  senderIp?: string | null;
  /**
   * 客户端提供的创建幂等键（Idempotency-Key 头）。
   * 同键重试返回已创建的那条记录，而不是再建一个房间——
   * 网络超时后的自动重试、双击发送按钮都依赖这一条。
   */
  idempotencyKey?: string | null;
  /** 组织空间归属。路由层必须先校验发送方是该组织的成员才能传入 */
  orgId?: string | null;
}

/**
 * 一条配额规则 = 原子校验条件 + 该维度的失败文案。
 * 校验条件交给仓储层原子执行；文案由这里声明（哪个维度越线说什么话）。
 */
interface QuotaRule {
  check: RelayQuotaCheck;
  describe: (used: number, limit: number) => string;
}

const ALLOWED_TRANSITIONS: Record<TransferStatus, TransferStatus[]> = {
  pending: ['connecting', 'transferring', 'canceled', 'failed'],
  connecting: ['transferring', 'failed', 'canceled'],
  transferring: ['completed', 'failed', 'canceled'],
  completed: [],
  expired: [],
  failed: [],
  canceled: [],
};

export class TransferService {
  constructor(
    private readonly repos: Repos,
    /**
     * 过期索引（可选）。不传就退化为全表巡检，行为与引入索引前一致。
     * 索引登记失败绝不影响主流程：记录已经落库，最多下一轮被兜底扫到。
     */
    private readonly expiryIndex?: ExpiryIndex,
  ) {}

  async create(input: CreateTransferInput, ctx: CreateTransferContext): Promise<Transfer> {
    /**
     * 幂等重试（Idempotency-Key）：同键请求直接返回已创建的记录。
     *
     * 快路径在这里（先查）；并发窗口内两个请求同时通过快路径的情况
     * 由仓储层的唯一约束兜底——后到者拿到先到者的记录，绝不产生第二条。
     * 只认「自己创建的」记录：拿到别人的键等于拿到别人的房间，必须拒绝。
     */
    if (ctx.idempotencyKey) {
      const existing = await this.repos.transfers.findByIdempotencyKey(ctx.idempotencyKey).catch(
        () => null,
      );
      if (existing && existing.senderId === ctx.userId) {
        logger.info('transfer create replayed by idempotency key', {
          transferId: existing.id,
          userId: ctx.userId,
        });
        return toTransferDto(existing, ctx.userId);
      }
    }

    this.assertFilesWithinLimits(input.files);

    /**
     * 载荷类型裁定（B 组：文本快传）。
     *
     * 契约层已经保证「文件 xor 文本」，这里只做归一化：
     * - 有 text → kind='text'，files 归零（不能留一个假的空文件条目：
     *   那会让收件页显示「1 个文件 0 字节」）
     * - 否则 → kind='file'
     *
     * 为什么文本**强制走 relay**：
     * 文本本来就是落库的（它没有「字节不经过服务器」这回事），
     * 而 32 KiB 打洞的开销远高于直接下发。用户也不需要为此理解选路。
     */
    const text = typeof input.text === 'string' && input.text.trim().length > 0 ? input.text : null;
    const kind: 'file' | 'text' = text !== null ? 'text' : 'file';
    const files = kind === 'text' ? [] : input.files;

    // 选路：探测说同网且用户未禁用直传 → lan；否则 relay
    // 文本一律 relay：它落库、极小、没有直传的意义
    const wantsDirect = input.preferDirect !== false;
    const probeSaysLan = ctx.probe?.mode === 'lan';
    const mode: TransferMode =
      kind === 'text' ? 'relay' : wantsDirect && (probeSaysLan || !ctx.probe) ? 'lan' : 'relay';

    const totalBytes =
      kind === 'text' ? Buffer.byteLength(text ?? '', 'utf8') : files.reduce((sum, f) => sum + f.size, 0);

    /**
     * 保留档在**建单时就定死**，不允许事后改。
     *
     * 为什么必须在这里裁定而不是上传完成后：
     * 保留时长决定了这条记录会不会进过期索引、要不要占用配额窗口，
     * 中途改档等于让「已经算过的成本」作废。用户要更长时间只有两条路：
     * 重新选档发一次，或者用掉那唯一的一次续约。
     */
    const retention = this.resolveRetention(input, ctx, mode);

    /**
     * 走服务器的那条路才查配额。
     * 同网直传不落盘、不占带宽，用配额去卡它等于白白牺牲体验。
     *
     * 三条维度规则在这里**组装**、在仓储层**原子执行**：
     * 「先查额度再插入」若发生在两个请求里，就是读-改-写竞态——
     * 两个并发建单都通过检查再双双插入，配额被突破两倍。
     * createWithRelayQuota 把「汇总 → 校验 → 插入」放进同一个临界区。
     */
    const quotaRules = this.buildQuotaRules(input, ctx, mode, files, totalBytes);
    if (mode === 'relay') {
      // 单文件 / 单房间上限是纯输入校验（与并发无关），留在服务层
      this.assertRelayLimits(files, totalBytes, ctx.senderKind === 'anon');
    }

    /**
     * 中转才有 expiresAt。
     *
     * 永久档（retention.hours === null）同样落 expiresAt = null——
     * 这是「不会过期」在数据层的唯一表达，清理任务与过期索引都靠它跳过。
     */
    const expiresAt =
      mode === 'relay' && retention.hours !== null
        ? new Date(Date.now() + retention.hours * 3600_000).toISOString()
        : null;

    /**
     * 提取码只存哈希。明文在这一行之后就不存在了——
     * 连日志都不记（日志里出现一把钥匙，等于它已经泄露了一半）。
     */
    const pinHash = input.pin ? await hashPassword(input.pin) : null;

    /**
     * 发件备注（A2）。
     *
     * 在这里 trim 并落成 null：存空串会让「有没有留言」的判断从 `!= null`
     * 退化成 `!== ''`，多一处能写错的地方，而这两种情况在用户眼里是同一件事。
     * 长度上限已在契约层挡住（超长直接 400），这里只做空值归一化。
     */
    const note = normalizeNote(input.note);

    /**
     * 定向链接（A1）。
     *
     * 三条约束在这里一次裁定（顺序即优先级）：
     * 1. **必须有收件邮箱**：没有指定对象就没有「定向」可言，
     *    静默当成普通链接等于让用户以为自己设了门禁、其实门是开的。
     * 2. **匿名发送不允许**：匿名没有可追责身份，而定向的前提是
     *    「发送方为这条链接的泄露负责」。两者放在一起是自相矛盾的。
     * 3. 与提取码**可叠加**：两者保护的东西不同——提取码防「看到链接的人」，
     *    定向防「不是收件人的人」。同时开就是两道门，语义清楚，不互斥。
     */
    const recipientOnly = input.recipientOnly === true;
    if (recipientOnly) {
      if (!input.recipientEmail) {
        throw Errors.validation('要限定收件人，必须填写对方的邮箱');
      }
      if (ctx.senderKind === 'anon') {
        throw Errors.validation('匿名发送不能指定收件人，请先登录再发定向链接');
      }
      /*
       * 文本 + 定向的组合在契约层已经被拒（见 CreateTransferInput 的 superRefine），
       * 这里再挡一次是因为服务层也被 /api/v1 与将来的 CLI 直接调用，
       * 不能假设每个入口都过了 zod。
       */
      if (kind === 'text') {
        throw Errors.validation('文本快传不支持「只给指定收件人」');
      }
    }

    /**
     * 盖存储戳（仅中转）：这条传输的分片从此固定在「当前生效存储」上。
     * 之后后台切换存储，它的上传 / 下载 / 过期清理仍按这个快照路由回原存储；
     * 直传不落盘，没有这个维度。
     */
    const storageRef = mode === 'relay' ? await activeStorageRef() : null;

    const recordInput: TransferCreateInput = {
      code: shortCode(8),
      senderId: ctx.userId,
      recipientEmail: input.recipientEmail ?? null,
      recipientUserId: null,
      mode,
      status: 'pending',
      // 普通传输不锁定同网：允许降级中转
      lanOnly: false,
      files,
      totalBytes,
      transferredBytes: 0,
      counterpartLabel:
        /*
         * 这里**不因 kind=text 而改写**。
         *
         * counterpartLabel 是「对端是谁」的机器标签（同网 / 外网接收方），
         * 是后台按对端检索的锚点。把文本传输写成「一段文本」会把这个审计字段
         * 变成载荷描述，从此「按对端查」对这类记录全部失效。
         * 载荷类型有专门的 kind 列，不该借用这个字段表达。
         */
        ctx.probe?.mode === 'lan' ? `${ctx.senderLabel}（同网）` : '外网接收方',
      expiresAt,
      lanMeta: null,
      pinHash,
      maxDownloads: input.maxDownloads ?? null,
      // 直传也记下档位：打洞失败降级为中转时直接沿用它，不必再问用户一次
      retentionHours: retention.hours,
      // 永久意图单独落库，见 TransferRecord.permanent 的说明
      permanent: retention.permanent,
      note,
      recipientOnly,
      kind,
      text,
      // 配额与归属维度 / 幂等
      senderIp: ctx.senderIp ?? null,
      orgId: ctx.orgId ?? null,
      idempotencyKey: ctx.idempotencyKey ?? null,
      // 存储快照（中转才有）：见上方「盖存储戳」
      storageRef,
    };

    const record =
      mode === 'relay' && quotaRules.length > 0
        ? await this.createWithinQuota(recordInput, quotaRules)
        : await this.repos.transfers.create(recordInput);

    // 只有真正会过期销毁的中转记录才进索引；永久与直传都不进，登记失败不影响创建
    if (expiresAt) await this.scheduleExpiry(record.id, expiresAt);

    if (retention.permanent) {
      logger.info('transfer created without expiry (permanent)', {
        transferId: record.id,
        userId: ctx.userId,
        mode,
      });
    }

    /*
     * 审计外送。
     *
     * 唯一会带 receiveCode 的事件（见共享契约里的脱敏说明）：
     * 创建是「下游需要知道这条链接存在」的唯一时机，而后续事件用
     * transferId 关联即可——那个 id 不可用于取件，泄露面完全不同。
     *
     * 不 await：审计是旁路，让它在请求路径上等一次数据库查询
     * 会让每次建单多一次往返，而它失败与否都不该影响建单结果。
     */
    void emitAudit('transfer.created', {
      transferId: record.id,
      receiveCode: record.code,
      mode: record.mode,
      kind: record.kind,
      fileCount: record.files.length,
      totalBytes: record.totalBytes,
      retentionHours: record.retentionHours,
      permanent: record.permanent,
      recipientOnly: record.recipientOnly,
      // 收件人与发送人都脱敏：SIEM 要的是「谁和谁在哪个域之间传」，
      // 不需要具体是谁——而具体是谁一旦出境就收不回来
      senderEmail: ctx.senderLabel.includes('@') ? maskEmail(ctx.senderLabel) : null,
      recipientEmail: record.recipientEmail ? maskEmail(record.recipientEmail) : null,
    });

    return toTransferDto(record, ctx.userId);
  }

  /**
   * 裁定本次传输的保留档。
   *
   * 三条规则，顺序即优先级：
   * 1. **永久**：要求账号有 canUploadPermanent 权限，否则 403。
   *    这里必须拒而不是「悄悄降级成最长档」——用户以为文件会一直留着，
   *    结果 7 天后被清掉，那是比一开始就报错严重得多的失败。
   * 2. **显式档位**：必须在服务端当前开放的档位里，否则 400。
   *    不做「就近取整」：静默改写用户的选择比拒绝更难解释。
   * 3. **未指定**：用服务端默认档（RELAY_TTL_HOURS，默认 6）。
   *
   * 局域网直传不受档位影响（字节不落盘），但仍把档位记下来供降级时沿用。
   */
  private resolveRetention(
    input: CreateTransferInput,
    ctx: CreateTransferContext,
    mode: TransferMode,
  ): { hours: number | null; permanent: boolean } {
    const allowed = config.relay.options;

    if (input.permanent) {
      if (!ctx.canUploadPermanent) {
        throw Errors.forbidden(
          '你的账号没有「永久保存」权限。请使用 1 小时 ~ 7 天之间的保留档，' +
            '或联系管理员为账号开通长期保存',
        );
      }
      /*
       * 直传也接受这个意图，并且要**记下来**：
       * 直传此刻不写 expiresAt（本来就不落盘），但如果打洞失败降级为中转，
       * 就得知道用户当初要的是「永久」还是「默认档」。
       * mode 不参与判断，只影响这次要不要写 expiresAt（在 create 里处理）。
       */
      void mode;
      return { hours: null, permanent: true };
    }

    if (input.retentionHours !== undefined) {
      if (!isRetentionOption(input.retentionHours) || !allowed.includes(input.retentionHours)) {
        throw Errors.validation(
          `保留时长只能选 ${allowed.map((h) => retentionLabel(h)).join(' / ')}。` +
            // 报错时也用它自己选的那个说法：他填 48，回「48 小时被拒」
          // 而选项里写的是「2 天」，会让人以为这是两个不同的东西
          `当前提交的是 ${retentionLabel(input.retentionHours)}`,
        );
      }
      return { hours: input.retentionHours, permanent: false };
    }

    /**
     * 默认档：优先用配置里的默认值，且必须落在开放档位内。
     * 兜底到 DEFAULT_RETENTION_HOURS 是为了「配置被改坏」时仍有一个合法值，
     * 否则建单会因为一个可选配置而全挂。
     */
    const fallback = allowed.includes(config.relay.ttlHours)
      ? config.relay.ttlHours
      : (allowed[0] ?? DEFAULT_RETENTION_HOURS);
    return { hours: fallback, permanent: false };
  }

  async listMine(userId: string, direction: 'outbound' | 'inbound' | 'all'): Promise<Transfer[]> {
    const rows = await this.repos.transfers.listForUser(userId);
    return rows
      .filter((r) => {
        if (direction === 'all') return true;
        if (direction === 'outbound') return r.senderId === userId;
        return r.recipientUserId === userId;
      })
      // 显式传 viewerId：不能直接把 toTransferDto 交给 map（第二参会变成索引）
      .map((r) => toTransferDto(r, userId));
  }

  async getById(id: string, userId: string): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId && row.recipientUserId !== userId) {
      throw Errors.forbidden('无权查看该传输');
    }
    return toTransferDto(row, userId);
  }

  /**
   * 零安装收件：凭接收码取元数据，无需登录。
   *
   * `viewer` 是「这次访问者是谁」的可选信息，包含账号 id 与邮箱——
   * 定向链接（A1）的准入必须看邮箱，只看 id 不够：
   * 发送方填的是对方的邮箱，而对方可能还没注册过。
   */
  async getByCode(code: string, viewer?: ReceiveViewer): Promise<Transfer> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    if (row.status === 'expired' || isExpired(row)) {
      throw Errors.notFound('该文件已过期销毁');
    }
    /**
     * 已取消 / 已作废的记录，元数据也不再下发。
     *
     * 这里必须和 assertDownloadable 的判断保持一致，否则会出现一个很难看的状态：
     * 合规处置（举报下架、管理员作废）之后，收件页仍然完整显示文件名和大小，
     * 只是点了下载失败。对「已下架」这件事来说，文件名本身就是不该继续存在的信息
     * （`裁员名单.xlsx` 被下架后还挂在页面上，等于没下架）。
     *
     * 用 NOT_FOUND 而不是 FORBIDDEN：不告诉访问者「它存在过但被撤了」，
     * 那也是一条不必要的信息泄露。
     */
    if (row.status === 'canceled') {
      throw Errors.notFound('这条传输已被取消或下架');
    }
    /**
     * 定向链接（A1）的准入。
     *
     * **必须返回 NOT_FOUND，不能返回 403、也不能回「请输入收件邮箱」**：
     * 一旦回「你不是收件人」，这个接口就变成一个免费的「这条链接投给了谁」探测器，
     * 而它连登录都不需要。链接是 bearer 的时候这个泄露无所谓（拿到就能取），
     * 一旦成了定向链接，任何区分性响应都会把保护降级成「多试一次」。
     *
     * 准入口径与 assertDownloadable 完全一致（同一个 isReceiveAllowed），
     * 否则会出现「页面打不开但 curl 能下」或者反过来的错位。
     */
    if (!this.isReceiveAllowed(row, viewer)) {
      throw Errors.notFound('接收码无效或已失效');
    }
    /**
     * 设了提取码又没解锁时，**文件名一个都不下发**。
     *
     * 只藏下载按钮是不够的：文件名本身就是信息（`裁员名单.xlsx`、`报价单-终版.pdf`），
     * 而链接会被转发、会被贴进群、会留在浏览器历史里。所以这里返回的是「锁定视图」：
     * 有 fileCount 和 totalBytes（够拼出「有 3 个文件共 12 MB」），但 files 为空。
     */
    return toTransferDto(row, viewer?.userId);
  }

  /**
   * 定向链接的准入判定 —— **唯一口径**。
   *
   * 四个真值来源全部走这一句话，因为它们必须处处一致：
   * 收件页元数据（getByCode）、提取码解锁（unlockByCode）、
   * 单文件/打包下载（assertDownloadable）、取件回执（recordDownload）。
   *
   * 口径本身（顺序即优先级）：
   * 1. 没设定向 → 谁都能取（bearer，规格的默认行为）
   * 2. **发送方本人** → 放行（他点自己的链接看效果，不该被自己的门禁挡住）
   * 3. 账号 id 已被 acceptByCode 绑定且匹配 → 放行
   * 4. 邮箱与记录上的 recipientEmail 一致（忽略大小写）→ 放行
   * 5. 其余一律不放行
   *
   * 为什么第 4 条看邮箱而不只看 id：发送方填的是邮箱，对方可能还没注册；
   * 反过来只看 id 会让「今天才注册的人」被自己昨天的链接挡在门外。
   */
  private isReceiveAllowed(row: TransferRecord, viewer?: ReceiveViewer): boolean {
    if (!row.recipientOnly) return true;
    if (!viewer) return false;
    if (viewer.userId && row.senderId === viewer.userId) return true;
    if (viewer.userId && row.recipientUserId && row.recipientUserId === viewer.userId) return true;

    const target = row.recipientEmail?.trim().toLowerCase();
    const actual = viewer.email?.trim().toLowerCase();
    return Boolean(target && actual && target === actual);
  }

  /**
   * 常用收件人（A5）。
   *
   * 只读**本人**的历史，不建全局通讯录：通讯录是社交产品的东西，
   * 这里只需要「上次发给谁」这个便利。
   */
  async recentRecipients(userId: string, limit: number): Promise<RecentRecipient[]> {
    return this.repos.transfers.recentRecipients(userId, limit);
  }

  /**
   * 写入端到端校验结果（A4）。
   *
   * 只允许两头写：发送方（算自己的摘要）与接收方（算收到的摘要）。
   * 第三方一律 403——校验结论是「这条传输的事实」，不能被路人改写。
   *
   * 落库的是**客户端声称的**摘要，不是服务端核验值：直传字节不过服务器，
   * 这是「不落盘」的必然代价（见规格「已知边界」）。界面必须标明来源。
   */
  async recordVerify(
    code: string,
    side: 'sender' | 'receiver',
    input: {
      outcome: 'verified' | 'failed' | 'skipped';
      files: TransferVerifyFile[];
      mismatches: TransferVerifyMismatch[];
    },
    viewer?: ReceiveViewer,
  ): Promise<Transfer> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');

    const isSender = viewer?.userId && row.senderId === viewer.userId;
    /*
     * 收件人常常没登录（零安装），所以「接收侧」的判定放宽到
     * 「通过准入的访问者」：定向链接要求邮箱匹配，普通链接任何人都是潜在收件人。
     * 这不构成越权：写进来的只是他们自己算出来的摘要，而且只影响展示。
     */
    const allowedAsReceiver = this.isReceiveAllowed(row, viewer);
    if (side === 'sender' ? !isSender : !allowedAsReceiver) {
      throw Errors.forbidden('无权上报这条传输的校验结果');
    }

    const updated = await this.repos.transfers.setVerifySide(row.id, side, {
      side: { outcome: input.outcome, files: input.files, reportedAt: nowIso() },
      // mismatches 只有发送方能给出（它要拿到接收方摘要才比得出来）
      ...(side === 'sender' && input.mismatches.length > 0
        ? { mismatches: input.mismatches }
        : {}),
    });
    if (!updated) throw Errors.notFound('传输记录不存在');

    logger.info('transfer verify recorded', {
      transferId: row.id,
      side,
      outcome: input.outcome,
      files: input.files.length,
    });

    return toTransferDto(updated, viewer?.userId);
  }

  /**
   * 凭提取码解锁。
   *
   * 校验用 scrypt + 定长比较（与登录密码同一套），
   * 失败时**不区分**「没设提取码」与「提取码错」——前者会告诉攻击者
   * 「这条不用猜，直接下」，后者才是他真正想要的信号。
   *
   * 不签发任何令牌：解锁是「拿到文件名清单这一次」的事，
   * 真正的下载动作仍然凭接收码，只是服务端会自己再校验一次上限。
   * 这样即便某人抓到了清单响应，也换不来额外的下载额度。
   */
  async unlockByCode(code: string, pin: string, viewer?: ReceiveViewer): Promise<Transfer> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    if (row.status === 'expired' || isExpired(row)) throw Errors.notFound('该文件已过期销毁');
    /**
     * 定向链接的准入必须**先于**提取码判定。
     *
     * 顺序反了会多出一条侧信道：非收件人输错提取码拿到 403「提取码不对」，
     * 就等于确认「这条链接存在、而且它设了提取码」——而正常路径本该一无所知。
     * 先判准入，非收件人在这里就拿到统一的 404，后面的分支根本走不到。
     */
    if (!this.isReceiveAllowed(row, viewer)) {
      throw Errors.notFound('接收码无效或已失效');
    }
    if (!row.pinHash) throw Errors.conflict('这条链接没有设置提取码，直接下载即可');

    const ok = await verifyPassword(pin, row.pinHash);
    if (!ok) throw Errors.forbidden('提取码不对');

    /*
     * 显式传 unlocked: true。
     *
     * 不能只写 `toTransferDto(row)` 再指望它「因为是解锁接口所以放开」——
     * toTransferDto 的锁定判定是「设了 pin 且不是发送方本人」，
     * 而解锁请求本来就没有身份（收件人不需要登录）。
     * 不显式放开，这个接口会返回一份 files 仍然为空的响应，
     * 也就是「解锁成功了但什么也看不到」——测试里正是这么抓到的。
     */
    return toTransferDto(row, undefined, { unlocked: true });
  }

  /**
   * 续约（改版：固定 3 小时、只能续一次）。
   *
   * 旧版允许调用方指定 hours，且最多能续到「创建起 24 小时」。
   * 那套规则在引入保留档位之后彻底失效了：
   * 既然用户可以在建单时直接选 7 天，那「靠反复续期攒时长」就只剩副作用——
   * 它让「占用多久」这件事在后台变成一串不可比的数字。
   *
   * 现在只有三条规则：
   * 1. 只有发送方本人能续；
   * 2. 每条记录**只能续一次**（extendedCount >= MAX_RENEWALS 直接 409）；
   * 3. 每次固定加 RENEWAL_HOURS（3 小时），不可指定。
   *
   * 为什么还留着「续一次」这条路：文件是 1 小时档也能选，
   * 而真实场景里「对方马上就来取了，能不能再给三小时」完全是合理的。
   * 但它是**一次例外**，不是一条常态通道——所以有次数上限且时长固定。
   *
   * 永久档（expiresAt 为 null）没有续约的概念：它本来就不过期。
   * 续约同样要重新登记过期索引，否则索引里还是旧时刻，巡检会按老时间清掉。
   */
  async extendExpiry(id: string, userId: string): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId) throw Errors.forbidden('只有发送方可以续约');
    if (row.mode !== 'relay') {
      throw Errors.conflict('直传没有过期时间，不需要续约');
    }
    if (row.status === 'expired' || row.status === 'canceled') {
      throw Errors.conflict('这条传输已经结束，无法续约');
    }
    if (!row.expiresAt) {
      throw Errors.conflict('这条传输是永久保存的，不会过期，不需要续约');
    }

    /**
     * CAS 循环：把「读到的旧值」写进条件更新，数据库核对不匹配即失败。
     *
     * 两个并发续约若不做这件事：都读到 extendedCount=0，都通过上限检查，
     * 各自写 1 —— 「只能续一次」变成两次，且过期索引登记的时刻互相覆盖。
     */
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (row.extendedCount >= MAX_RENEWALS) {
        throw Errors.conflict(
          `每条传输只能续约 ${MAX_RENEWALS} 次，这条已经用过了。` +
            `如需更长的保留时间，请重新选择保留时长再发一次`,
        );
      }

      /**
       * 基准取「现在」与「原到期时刻」中较晚的那个。
       *
       * 已经过期但还没被巡检清掉的记录，续约要能救回来——
       * 此时从原到期时刻往后加毫无意义（那是过去），必须从现在起算。
       */
      const baseMs = Math.max(Date.now(), new Date(row.expiresAt).getTime());
      const nextMs = baseMs + RENEWAL_HOURS * 3600_000;

      const updated = await this.repos.transfers.conditionalUpdate(
        id,
        { extendedCount: row.extendedCount, expiresAt: row.expiresAt },
        {
          expiresAt: new Date(nextMs).toISOString(),
          extendedCount: row.extendedCount + 1,
          // 续约后允许重新提醒一次：上一轮的提醒已经发过了
          notifiedAt: null,
        },
      );

      if (updated) {
        // 过期索引必须跟着改，否则巡检会按旧时刻把它清掉
        await this.scheduleExpiry(updated.id, updated.expiresAt!);

        logger.info('transfer renewed', {
          transferId: id,
          hours: RENEWAL_HOURS,
          expiresAt: updated.expiresAt,
          extendedCount: updated.extendedCount,
        });
        return toTransferDto(updated, userId);
      }

      // 条件不匹配：有并发修改。重读后按最新状态重判（上限、状态、过期时刻）
      const fresh = await this.repos.transfers.findById(id);
      if (!fresh) throw Errors.notFound('传输记录不存在');
      if (fresh.senderId !== userId) throw Errors.forbidden('只有发送方可以续约');
      if (fresh.status === 'expired' || fresh.status === 'canceled') {
        throw Errors.conflict('这条传输已经结束，无法续约');
      }
      if (!fresh.expiresAt) {
        throw Errors.conflict('这条传输是永久保存的，不会过期，不需要续约');
      }
      row.extendedCount = fresh.extendedCount;
      row.expiresAt = fresh.expiresAt;
    }

    // 三轮都有并发修改：让调用方重试，而不是带着不断变化的基准硬闯
    throw Errors.conflict('续约请求冲突，请稍后重试');
  }

  /**
   * 发送方提前删除（撤回）一条传输。
   *
   * 与「等它过期」的区别只有一个：**现在就把字节删掉**。
   * 这条路径存在的理由是「我传错了」——发错文件之后，让它在服务器上
   * 再躺满 7 天是完全不可接受的，而用户手上原本没有任何手段。
   *
   * 顺序与过期清理、后台作废完全一致：**先删实体，再改状态**。
   * 反过来的话实体删失败就再也没有重试入口（状态已是 canceled，巡检不再看它），
   * 结果就是「界面说删了、S3 里还占着配额」。
   *
   * 只允许发送方删自己的记录；已过期/已取消的再删一次返回同样的结果
   * （幂等），因为「删除」对用户来说应该是可以重复点而不报错的。
   */
  async deleteMine(
    id: string,
    userId: string,
    purge?: (row: TransferRecord) => Promise<void>,
  ): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId) throw Errors.forbidden('只有发送方可以删除这条传输');

    // 幂等：已经结束的记录直接返回，不重复删实体、不改文案
    if (row.status === 'canceled' || row.status === 'expired') {
      return toTransferDto(row, userId);
    }

    if (row.mode === 'relay' && purge) {
      /**
       * 实体删失败就**不推进状态**，直接抛给调用方。
       *
       * 这里和过期清理不同：清理可以「下一轮再试」，因为巡检一定会再来；
       * 而用户这一次点击必须给出确定的结论——告诉他「删了」但文件还在，
       * 是这条路径上最不能接受的失败。
       */
      await purge(row);
    }

    const updated = await this.repos.transfers.update(id, {
      status: 'canceled',
      errorMessage: '发送方已提前删除，文件实体已销毁',
    });
    if (!updated) throw Errors.notFound('传输记录不存在');

    void emitAudit('transfer.deleted', {
      transferId: updated.id,
      reason: 'sender-deleted',
      mode: updated.mode,
      fileCount: updated.files.length,
      totalBytes: updated.totalBytes,
    });

    // 已取消的记录不该再被巡检扫到，从索引里摘掉省一轮无用的查询
    await this.expiryIndex?.forget([updated.id]);

    logger.info('transfer deleted by sender', {
      transferId: id,
      userId,
      mode: row.mode,
    });

    return toTransferDto(updated, userId);
  }

  /**
   * 取消（不动实体）。
   *
   * 与 deleteMine 的差别：这条只改状态，交给过期清理去删字节。
   * 用在「传输过程中用户点了取消」——那时分片还在写，立刻删实体
   * 会和正在进行的写入打架。
   */
  async cancelMine(id: string, userId: string): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId) throw Errors.forbidden('只有发送方可以取消这条传输');
    if (row.status === 'expired' || row.status === 'canceled') {
      return toTransferDto(row, userId);
    }

    const updated = await this.repos.transfers.update(id, {
      status: 'canceled',
      errorMessage: '发送方已取消',
    });
    if (!updated) throw Errors.notFound('传输记录不存在');

    await this.expiryIndex?.forget([updated.id]);
    return toTransferDto(updated, userId);
  }

  /**
   * 下载前的守卫：过期、次数上限。
   *
   * 这个检查放在**真正下发字节的路径**上（单文件下载、打包下载），
   * 而不是只在收件页渲染时判一次：链接可以被脚本直接打，
   * 页面上的判断对 curl 完全无效。
   */
  async assertDownloadable(code: string, viewer?: ReceiveViewer): Promise<TransferRecord> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    if (row.status === 'expired' || isExpired(row)) {
      throw Errors.notFound('该文件已过期销毁');
    }
    if (row.status === 'canceled') throw Errors.conflict('发送方已取消这次传输');
    /**
     * 定向链接的准入（A1）。
     *
     * 这里才是真正的门：收件页上的判断对 curl 完全无效，
     * 而这条路径直接下发字节。口径与 getByCode 共用 isReceiveAllowed。
     */
    if (!this.isReceiveAllowed(row, viewer)) {
      throw Errors.notFound('接收码无效或已失效');
    }
    if (row.maxDownloads !== null && row.downloadCount >= row.maxDownloads) {
      throw Errors.conflict(
        `这条链接的下载次数已用完（上限 ${row.maxDownloads} 次）。请联系发送方重新发送`,
      );
    }
    return row;
  }

  /**
   * 在线预览的准入 —— 与下载**同一套门禁**，但不产生取件回执。
   *
   * 三条决定，逐条说明理由：
   * 1. 复用 assertDownloadable 的判定（含过期、下架、定向链接、次数上限）。
   *    预览要下发的是**原始字节**（HEIC 要交给浏览器 WASM 解码、动态照片要切尾部视频），
   *    口径一旦比下载松，这个接口就成了一条贴着「预览」标签的免计数下载通道。
   * 2. 不调用 recordDownload：看一眼不等于取件。否则用户点开一张照片，
   *    发送方那边的「已取件」回执就飞出去了，而对方其实还没保存任何东西。
   * 3. 次数上限到了同样不许预览。上限是发送方的意图（「只给看一次」），
   *    预览不是绕开它的合理理由。
   */
  async assertPreviewable(code: string, viewer?: ReceiveViewer): Promise<TransferRecord> {
    return this.assertDownloadable(code, viewer);
  }

  /**
   * 记录一次取件。
   *
   * 为什么要单独一个方法而不是塞进 getByCode：
   * 「看一眼元数据」和「真的开始下载」是两件事。收件页会先查一次元数据
   * （拼标题、算剩余时间），如果把计数放在那里，每个打开页面但没下载的人
   * 都会让「取件率」虚高——那个指标就废了。
   *
   * 因此由**下载动作**触发（中转的单文件/打包下载，直传的完成回执）。
   */
  async recordDownload(code: string, viewer?: ReceiveViewer): Promise<{ firstTime: boolean; count: number }> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    /**
     * 已取消 / 已下架的记录不允许产生取件回执。
     *
     * 不加这一道的话会有个很难解释的结果：内容被处置之后，
     * 仍有人拿着旧链接打这个接口，就会把「取件率」里的分子继续往上推——
     * 而那份文件早就不该存在了。回执本身也是一条业务数据，必须服从同一套状态机。
     */
    if (row.status === 'canceled') {
      throw Errors.notFound('这条传输已被取消或下架');
    }
    /**
     * 定向链接同样在这里挡（A1）。
     * 否则非收件人能靠「不断上报回执」把 downloadCount 刷到上限，
     * 让真正的收件人取不到文件——一条不改状态、但足够烦人的拒绝服务。
     */
    if (!this.isReceiveAllowed(row, viewer)) {
      throw Errors.notFound('接收码无效或已失效');
    }

    const firstTime = row.firstDownloadedAt === null;
    const updated = await this.repos.transfers.markDownloaded(row.id, nowIso());

    /*
     * 只在**第一次**取件时外送。
     *
     * 一个多文件的传输，用户会逐个点下载，每次都发一条会让下游收到
     * 「同一份文件被取了 12 次」的假象——而事实是他点了 12 个文件名。
     * 「第一次被取走」才是 audit 意义上的那个事实；重复计数属于统计口径，
     * 由 downloadCount 列负责，不占用外送通道。
     */
    if (firstTime) {
      void emitAudit('transfer.downloaded', {
        transferId: row.id,
        mode: row.mode,
        fileCount: row.files.length,
        totalBytes: row.totalBytes,
        // 取件人身份一律不外送：那是「谁在看这份文件」，与审计目的无关
      });
    }

    // 计数失败不该让下载失败——文件已经能下，回执是附属动作
    return { firstTime, count: updated?.downloadCount ?? row.downloadCount + 1 };
  }

  /**
   * 接收方凭接收码接入：把记录绑定到接收账号，并推进到 connecting。
   *
   * `viewerEmail` 是定向链接（A1）的关键输入：
   * 发送方填的是对方的邮箱，对方登录后要能证明「我就是那个邮箱」。
   * 准入判定走同一句 isReceiveAllowed，避免出现「收件页能看、绑定这一步却拒」。
   */
  async acceptByCode(
    code: string,
    recipientUserId: string,
    viewerEmail?: string,
  ): Promise<Transfer> {
    const row = await this.repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    if (row.status === 'expired' || isExpired(row)) throw Errors.notFound('该文件已过期销毁');
    if (!this.isReceiveAllowed(row, { userId: recipientUserId, email: viewerEmail })) {
      throw Errors.notFound('接收码无效或已失效');
    }
    if (row.senderId === recipientUserId) throw Errors.conflict('不能给自己的传输当接收方');
    if (row.status !== 'pending' && row.status !== 'connecting') {
      throw Errors.conflict('该传输已不可接收');
    }
    /**
     * 已被别人绑定时不再改写 recipientUserId。
     *
     * 这一条只在定向链接上有意义（普通链接的 acceptByCode 是「谁点谁绑定」），
     * 但两种链接共用同一段代码，所以按「已绑定且不是我 → 拒绝」统一处理：
     * 让前一个取件人的回执归属不会被后来的访问者顶掉。
     */
    if (row.recipientUserId && row.recipientUserId !== recipientUserId) {
      throw Errors.conflict('这条传输已被其他账号接收');
    }

    /**
     * 绑定用 CAS：期望「recipientUserId 仍是读到的那个值」。
     *
     * 两个账号同时点开同一条普通链接、同时 accept：
     * 不加条件的话两个 UPDATE 都会生效，后写者把先写者的归属顶掉——
     * 取件回执（firstDownloadedAt 之外唯一的身份归属）就这么丢了。
     * 条件更新保证只有一个赢家，输家在这里拿到明确的冲突提示。
     */
    const updated = await this.repos.transfers.conditionalUpdate(
      row.id,
      { recipientUserId: row.recipientUserId },
      {
        recipientUserId,
        status: row.status === 'pending' ? 'connecting' : row.status,
        counterpartLabel: `${row.counterpartLabel.split('（')[0]} → 已接收`,
      },
    );
    if (!updated) throw Errors.conflict('这条传输已被其他账号接收');
    return toTransferDto(updated, recipientUserId);
  }

  async updateStatus(
    id: string,
    userId: string,
    status: TransferStatus,
    patch?: { transferredBytes?: number; errorMessage?: string | null; counterpartLabel?: string },
  ): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId && row.recipientUserId !== userId) {
      throw Errors.forbidden('无权修改该传输');
    }

    if (!ALLOWED_TRANSITIONS[row.status].includes(status)) {
      throw Errors.conflict(`状态不允许从 ${row.status} 变更到 ${status}`);
    }

    // 把刚才读到的状态放进 WHERE，避免并发请求绕过状态机后覆盖终态。
    const updated = await this.repos.transfers.conditionalUpdate(id, { status: row.status }, {
      status,
      ...(patch?.transferredBytes !== undefined
        ? { transferredBytes: Math.min(patch.transferredBytes, row.totalBytes) }
        : {}),
      ...(patch?.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch?.counterpartLabel ? { counterpartLabel: patch.counterpartLabel } : {}),
      ...(status === 'completed' ? { completedAt: nowIso() } : {}),
    });

    if (!updated) {
      throw Errors.conflict('传输状态已被其他请求更新，请刷新后重试');
    }

    /*
     * 只有两个状态值得外送：完成与失败。
     *
     * pending / connecting / transferring 都是过程态，变化频繁且不构成
     * 「已发生的事实」——把它们也发出去，下游收到的会是「同一件事的五条记录」，
     * 而 SIEM 要的是可追溯的关键节点，不是进度条。
     */
    if (status === 'completed') {
      void emitAudit('transfer.completed', {
        transferId: updated.id,
        mode: updated.mode,
        kind: updated.kind,
        fileCount: updated.files.length,
        totalBytes: updated.totalBytes,
        // 与创建事件同一口径：脱敏后再外送
        senderEmail: maskEmail(updated.counterpartLabel.includes('@') ? updated.counterpartLabel : ''),
      });
    } else if (status === 'failed') {
      void emitAudit('transfer.failed', {
        transferId: updated.id,
        mode: updated.mode,
        /**
         * 失败原因**原文外送**。
         *
         * 这一条与其它字段相反：它是「为什么失败」的唯一线索，
         * 脱敏后只剩「失败了」三个字，对排障毫无价值。
         * 风险可控是因为 errorMessage 由服务端或客户端的固定文案产生
         * （不含文件名、不含路径、不含收件人身份）。
         */
        reason: updated.errorMessage?.slice(0, 200) ?? null,
      });
    }

    return toTransferDto(updated, userId);
  }

  /**
   * 打洞失败静默降级：把 lan 传输改写为 relay，并按原定保留档补上过期时间。
   *
   * 保留档沿用建房时用户选的那一档（record.retentionHours），不由降级动作重定：
   * 用户选的是 48 小时，那降级之后仍然应该是 48 小时——
   * 在这里改成默认 6 小时，等于让「打洞失败」偷偷缩短了他的保留期。
   * 只有档位缺失（历史记录）时才退回服务端默认档。
   */
  async degradeToRelay(id: string, userId: string, reason: string): Promise<Transfer> {
    const row = await this.repos.transfers.findById(id);
    if (!row) throw Errors.notFound('传输记录不存在');
    if (row.senderId !== userId) throw Errors.forbidden('仅发送方可触发降级');
    /**
     * 局域网房间绝不降级。
     * 「不是同一个局域网就不能传」是这类房间对用户的承诺，
     * 一旦偷偷改走服务器，用户以为数据只在本网流动，实际却上传到了公网。
     */
    if (row.lanOnly) {
      throw Errors.conflict('这是局域网房间，不允许改走服务器中转');
    }
    if (row.mode === 'relay') return toTransferDto(row, userId);

    logger.info('transfer degraded to relay', {
      transferId: id,
      userId,
      reason,
      from: 'lan',
    });

    /**
     * degradedAt / degradeReason 与 mode 一起写。
     *
     * 只改 mode 也能让传输继续走中转，但「它本来是直传、打洞失败了」这件事就丢了——
     * 而那正是「降级率」这个指标唯一的数据来源。丢了它就等于丢掉
     * 「省服务器钱」这个卖点的健康度。
     */
    /**
     * 降级后的到期时刻：看的是**永久意图**，不是 retentionHours 是否为 null。
     *
     * 这里的区分是必须的：直传记录的 retentionHours 天然是 null（没有保留期这个维度），
     * 若用它判断「是不是永久」，那么**每一条直传记录降级后都会变成永久保存**——
     * 一批本该 6 小时后销毁的文件会永远占着磁盘。
     * 反过来若一律按默认档处理，用户明确选了永久的文件会在降级时被悄悄加上期限。
     * 所以只认 permanent 这一个显式标记，缺失（历史记录）时按默认档。
     */
    const retentionHours = row.retentionHours ?? config.relay.ttlHours;
    const expiresAt = row.permanent
      ? null
      : new Date(Date.now() + retentionHours * 3600_000).toISOString();

    const updated = await this.repos.transfers.update(id, {
      mode: 'relay',
      expiresAt,
      // 历史直传记录没有档位：降级时才第一次真正需要它，补上默认档
      retentionHours: row.permanent ? null : retentionHours,
      counterpartLabel: '外网接收方',
      errorMessage: null,
      degradedAt: nowIso(),
      degradeReason: reason.slice(0, 200),
      // 降级后才第一次落盘：此刻盖存储戳（与建单盖戳同一套语义）
      storageRef: await activeStorageRef(),
    });
    if (!updated) throw Errors.notFound('传输记录不存在');

    // 降级后才第一次拥有过期时间，此时才需要进索引
    if (updated.expiresAt) await this.scheduleExpiry(updated.id, updated.expiresAt);

    return toTransferDto(updated, userId);
  }

  /**
   * 过期清理：先删实体（对象存储分片），再把记录标记为 expired。
   * 顺序很重要——先标记会导致实体删除失败后永远重试不到（findExpired 只看非 expired）。
   * 返回已处理完的记录，供调用方记日志。
   *
   * 两条取数路径：
   * 1. 索引可用 → 只捞到期的那几条（O(到期数)），清完从索引摘除
   * 2. 索引不可用 / 索引暂时为空 → 全表扫（与引入索引前一致）
   *
   * 为什么要保留全表兜底：索引可能因为 Redis 重启丢数据、历史上没索引的存量记录、
   * 或登记时 Redis 正好不可用而漏条目。清理停摆的代价是文件超期留存（合规问题），
   * 不能赌索引完整性。
   */
  async sweepExpired(
    purge?: (row: TransferRecord) => Promise<void>,
    opts?: { useIndex?: boolean; limit?: number },
  ): Promise<TransferRecord[]> {
    const limit = opts?.limit ?? 200;
    const now = Date.now();
    const nowIsoStr = new Date(now).toISOString();

    let candidates: TransferRecord[] | null = null;

    if (opts?.useIndex !== false && this.expiryIndex) {
      const ids = await this.expiryIndex.due(now, limit);
      if (ids.length > 0) {
        const rows = await this.repos.transfers.findByIds(ids);
        // 索引里可能有已删除的 id：一并摘掉，避免每轮白查
        const found = new Set(rows.map((r) => r.id));
        const stale = ids.filter((id) => !found.has(id));
        if (stale.length > 0) await this.expiryIndex.forget(stale);
        candidates = rows;
      }
    }

    // 索引没给出东西（未配置 / 不可用 / 暂时为空）→ 退回全表兜底
    if (candidates === null) {
      candidates = await this.repos.transfers.findExpired(nowIsoStr);
    }

    const cleaned: TransferRecord[] = [];
    const toForget: string[] = [];

    for (const row of candidates) {
      if (row.status === 'expired') {
        toForget.push(row.id);
        continue;
      }
      // 索引可能指出一条其实还没到期的记录（时钟偏差），以数据库字段为准
      if (!row.expiresAt || new Date(row.expiresAt).getTime() > now) continue;

      // 只清理中转：直传与局域网房间从来没有服务器实体
      if (purge && row.mode === 'relay') {
        try {
          await purge(row);
        } catch {
          // 实体删失败就保留原状态，下一轮再试，绝不留下「记录说删了、文件还在」。
          // 也不能从索引摘除——否则索引和全表都再也找不到它。
          continue;
        }
      }

      const updated = await this.repos.transfers.update(row.id, {
        status: 'expired',
        /**
         * 文案带上这一条实际用的档位，而不是写死「6 小时」。
         *
         * 档位化之后，「已超过 6 小时保留期」在一堆 48 小时、7 天的记录里
         * 是一句明显的假话——用户会以为系统算错了自己的保留时间。
         * 局域网房间另说：它是「见面凭据」到期，本来就没存过字节，
         * 不能说「文件已销毁」。
         *
         * 档位缺失（引入档位之前的历史行、测试里直接写库的记录）时
         * 退化成一句中性文案，而不是拿 null 拼出「永久保存保留期」这种自相矛盾的话。
         */
        errorMessage: row.lanOnly
          ? '房间已超过有效期，请重新创建'
          : row.retentionHours !== null
            ? `已超过 ${retentionLabel(row.retentionHours)}保留期，文件已销毁`
            : '已超过保留期，文件已销毁',
      });
      if (updated) {
        cleaned.push(updated);
        toForget.push(row.id);

        /*
         * 销毁也外送一条。
         *
         * 这是合规场景里价值最高的一条：客户要能证明「这份文件确实在
         * 6 小时后被销毁了」，而不是只听我们口头承诺。
         *
         * 不会重复：这个循环只处理「当前状态还不是 expired」的记录，
         * 每条记录一生只会在这里被改写成 expired 一次。
         *
         * 局域网房间不报：它从来没存过字节，销毁的是一个见面凭据。
         */
        if (!row.lanOnly) {
          void emitAudit('transfer.deleted', {
            transferId: updated.id,
            reason: 'expired',
            mode: updated.mode,
            fileCount: updated.files.length,
            totalBytes: updated.totalBytes,
            retentionHours: updated.retentionHours,
          });
        }
      }
    }

    if (toForget.length > 0) await this.expiryIndex?.forget(toForget);

    return cleaned;
  }

  /** 索引登记：失败只记日志，绝不影响主流程 */
  private async scheduleExpiry(transferId: string, expiresAt: string): Promise<void> {
    if (!this.expiryIndex) return;
    try {
      await this.expiryIndex.schedule(transferId, expiresAt);
    } catch (err) {
      logger.warn('expiry index schedule failed, 将依赖全表兜底', {
        transferId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private assertFilesWithinLimits(files: FileMeta[]) {
    if (files.length > config.limits.maxFilesPerTransfer) {
      throw Errors.validation(`单次最多 ${config.limits.maxFilesPerTransfer} 个文件`);
    }
    for (const file of files) {
      if (file.size > config.limits.maxFileSize) {
        throw Errors.tooLarge(`「${file.name}」超过单文件大小上限`);
      }
      if (!file.name.trim()) throw Errors.validation('文件名不能为空');
      /**
       * 内容合规（O4）：可执行文件与脚本一律拒绝。
       *
       * 在建房时就拒，而不是等落盘后扫描：这条中转路径是「分片流式写入、
       * 不落临时文件」的，没有「先存下来再扫一遍」的余地。
       * 代价是只覆盖已知类型，但可执行/脚本/宏正是真实风险的全部来源；
       * 未知的二进制文件（.dat、.bin 的自定义格式）误报成本高于收益。
       */
      if (isBlockedFileName(file.name)) {
        throw Errors.validation(
          `「${file.name}」属于不允许传输的文件类型。` +
            `为降低公网传播风险，可执行文件 / 脚本 / 宏文档被统一拦截（${blockedExtensionListText()}）。` +
            `如确需传递，请打包成压缩包并加密码，或改用局域网页面直传。`,
        );
      }
    }
  }

  /**
   * 组装本次建单要执行的配额规则。
   *
   * 规则只在这里「声明」，执行交给 createWithinQuota → createWithRelayQuota
   * （原子临界区）。条目按「越具体越先报」排：账号 → 组织 → IP。
   */
  private buildQuotaRules(
    _input: CreateTransferInput,
    ctx: CreateTransferContext,
    mode: TransferMode,
    files: FileMeta[],
    totalBytes: number,
  ): QuotaRule[] {
    void files;
    if (mode !== 'relay') return [];

    const rules: QuotaRule[] = [];

    /**
     * 账号维度。
     *
     * 匿名账号用另一套更紧的额度——它**仍然是「按账号」**的：影子账号就是账号。
     * 注意匿名日额度按「今天发过多少」算（影子账号每天都是新账号，
     * 在途口径天然等价，见 shadow-account.ts）；这里统一交给仓储层按维度执行。
     */
    if (ctx.senderKind === 'anon') {
      if (config.anon.dailyBytes > 0) {
        rules.push({
          check: {
            dimension: 'user',
            key: ctx.userId,
            limitBytes: config.anon.dailyBytes,
            incomingBytes: totalBytes,
          },
          describe: (used, limit) =>
            `今天的匿名额度不够：已用 ${formatBytes(used)}，剩余 ${formatBytes(Math.max(0, limit - used))}，` +
            `本次需要 ${formatBytes(totalBytes)}。登录后额度更大`,
        });
      }
    } else if (config.relayQuota.maxUserBytes > 0) {
      rules.push({
        check: {
          dimension: 'user',
          key: ctx.userId,
          limitBytes: config.relayQuota.maxUserBytes,
          incomingBytes: totalBytes,
        },
        describe: (used, limit) =>
          `服务器中转额度不够：你还有 ${formatBytes(used)} 未过期，` +
          `剩余额度 ${formatBytes(Math.max(0, limit - used))}，本次需要 ${formatBytes(totalBytes)}。` +
          `同网传输不占额度`,
      });
    }

    /**
     * 组织维度（NEW：按组织算额度）。
     * 团队空间的价值就是「成本由空间承担」——没有这一条，
     * 组织只是个名字，谁来中转都花自己的额度，空间形同虚设。
     */
    if (ctx.orgId && config.org.maxRelayBytes > 0) {
      rules.push({
        check: {
          dimension: 'org',
          key: ctx.orgId,
          limitBytes: config.org.maxRelayBytes,
          incomingBytes: totalBytes,
        },
        describe: (used, limit) =>
          `组织空间的中转额度不够：该空间已占用 ${formatBytes(used)}，剩余 ${formatBytes(Math.max(0, limit - used))}，` +
          `本次需要 ${formatBytes(totalBytes)}。请清理已完成的传输或联系管理员调整`,
      });
    }

    /**
     * IP 维度（NEW：按来源地址算当日额度）。
     *
     * 为什么登录用户也受限：滥用者可以批量注册账号绕过账号额度，
     * 而出口 IP 换不了。默认关闭（0）——办公室 NAT 出口后是几十个正常人，
     * 打开前想清楚你们的网络形态。
     */
    if (config.limits.ipDailyRelayBytes > 0 && ctx.senderIp) {
      rules.push({
        check: {
          dimension: 'ip',
          key: ctx.senderIp,
          limitBytes: config.limits.ipDailyRelayBytes,
          incomingBytes: totalBytes,
        },
        describe: (used, limit) =>
          `当前网络今天的传输额度已用完：已用 ${formatBytes(used)}，剩余 ${formatBytes(Math.max(0, limit - used))}，` +
          `本次需要 ${formatBytes(totalBytes)}。同网直传不受影响`,
      });
    }

    return rules;
  }

  /**
   * 中转的纯输入上限（单文件 / 单房间）。
   *
   * 与并发无关，留在服务层；账号/组织/IP 维度走原子建单。
   * 刻意在建房时就拒，而不是等分片上传到一半：
   * 用户已经等了半小时上传，突然在第 90% 被拒，比一开始就不让点更糟。
   */
  private assertRelayLimits(files: FileMeta[], totalBytes: number, isAnon: boolean): void {
    const maxFile = isAnon ? config.anon.maxFileSize : config.relayQuota.maxFileSize;
    const maxRoom = isAnon ? config.anon.maxRoomBytes : config.relayQuota.maxRoomBytes;

    const tooBig = files.filter((f) => f.size > maxFile);
    if (tooBig.length > 0) {
      throw Errors.tooLarge(
        isAnon
          ? `匿名发送单个文件不能超过 ${formatBytes(maxFile)}。登录后可以传更大的文件，同网传输也不占额度`
          : `「${tooBig[0]!.name}」超过服务器中转单文件上限 ${formatBytes(maxFile)}，` +
              `请改用局域网传输，或压缩后再发`,
      );
    }

    if (totalBytes > maxRoom) {
      throw Errors.tooLarge(
        isAnon
          ? `匿名发送一次最多 ${formatBytes(maxRoom)}，这次是 ${formatBytes(totalBytes)}。请登录后再传`
          : `这批文件共 ${formatBytes(totalBytes)}，超过单次中转上限 ${formatBytes(maxRoom)}`,
      );
    }
  }

  /**
   * 在配额守卫下原子建单。
   *
   * 失败语义在服务层拼装：仓储层只回「哪个维度、用了多少、上限多少」，
   * 面向用户的文案（该去清理、该登录、该联系谁）由规则声明方负责。
   */
  private async createWithinQuota(
    record: TransferCreateInput,
    rules: QuotaRule[],
  ): Promise<TransferRecord> {
    const result = await this.repos.transfers.createWithRelayQuota(
      record,
      rules.map((r) => r.check),
    );
    if (result.ok) return result.record;

    const rule = rules.find((r) => r.check.dimension === result.dimension);
    throw rule
      ? Errors.tooLarge(rule.describe(result.used, result.limit))
      : Errors.tooLarge('服务器中转额度不足');
  }
}

function isExpired(row: TransferRecord): boolean {
  if (!row.expiresAt) return false;
  return new Date(row.expiresAt).getTime() <= Date.now();
}

export interface ToTransferOptions {
  /**
   * 强制放开文件名清单。
   *
   * 只有两条路径会用它：发送方看自己的记录，以及**凭提取码解锁成功**的收件人。
   * 后者没有身份可言（收件不需要登录），因此不能靠 viewerId 判断，
   * 必须由调用方明确声明「这次已经验证过了」。
   */
  unlocked?: boolean;
}

export function toTransferDto(
  row: TransferRecord,
  viewerId?: string,
  opts?: ToTransferOptions,
): Transfer {
  // direction 取决于「谁在看」：发送方看到 outbound，接收方看到 inbound
  const direction: Transfer['direction'] =
    viewerId && row.recipientUserId === viewerId && row.senderId !== viewerId
      ? 'inbound'
      : 'outbound';
  /**
   * 设了提取码 → 默认按「锁定视图」返回，文件清单不下发。
   *
   * 两类例外：
   * 1. 发送方本人——他当然知道自己设了什么，记录页还要展示文件名；
   * 2. 解锁成功的请求——由 opts.unlocked 显式声明，见上。
   */
  const owner = Boolean(viewerId && row.senderId === viewerId);
  const locked = row.pinHash !== null && !owner && !opts?.unlocked;

  return {
    id: row.id,
    code: row.code,
    direction,
    mode: row.mode,
    status: row.status,
    lanOnly: row.lanOnly,
    files: locked ? [] : row.files,
    /** 锁定时仍告诉对方「有几个文件」，否则收件页连标题都拼不出来 */
    fileCount: row.files.length,
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    counterpartLabel: row.counterpartLabel,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    errorMessage: row.errorMessage,
    /**
     * 取件回执。这三个字段是「已完成」和「对方拿到了」之间的唯一区别：
     * completed 只说明字节到位，firstDownloadedAt 才说明有人真的取走了。
     */
    firstDownloadedAt: row.firstDownloadedAt,
    downloadCount: row.downloadCount,
    /*
     * 降级归因：mode 只能说明「现在是中转」，
     * 说不出「它本来是直传、后来打洞失败」，而后者才是降级率唯一的数据来源。
     */
    degradedAt: row.degradedAt,
    degradeReason: row.degradeReason,
    hasPin: row.pinHash !== null,
    locked,
    maxDownloads: row.maxDownloads,
    notifiedAt: row.notifiedAt,
    extendedCount: row.extendedCount,
    /* ── 保留期 ── */
    retentionHours: row.retentionHours,
    /**
     * 永久意图。界面靠它区分「永久保存」与「直传没有这个概念」——
     * 两者的 expiresAt 都是 null，只看 null 会把直传说成永久。
     */
    permanent: row.permanent,
    /**
     * 能否续约，由服务端一次算好。
     *
     * 为什么不让前端自己拼条件（中转 && 未过期 && 续约次数为 0）：
     * 那几个条件里有一个必须跟着服务端规则变——续约次数上限。
     * 前端每处各写一份，改一次上限就要改 N 个地方，还必然漏掉一处，
     * 于是「按钮在那儿但点了报错」。这里算好，界面只负责显示。
     */
    canRenew:
      row.mode === 'relay' &&
      row.expiresAt !== null &&
      row.extendedCount < MAX_RENEWALS &&
      row.status !== 'expired' &&
      row.status !== 'canceled',
    renewalHours: RENEWAL_HOURS,
    /*
     * 账号来源。目前只有 member，但字段先透出去：
     * 界面靠它标注「匿名发送」，也是以后开放匿名通道时唯一要改的地方。
     */
    senderKind: 'member',
    /* ── A2 发件备注 ── */
    note: row.note,
    /* ── A1 定向链接 ── */
    recipientOnly: row.recipientOnly,
    /**
     * 收件邮箱**只对发送方下发**。
     *
     * 对普通（bearer）链接，把收件邮箱回给任何拿到链接的人都算泄露——
     * 链接会被转发、会留在浏览器历史里。定向链接更不必说：
     * 收件人自己知道自己的邮箱，别人不该知道。
     */
    recipientEmail: owner ? row.recipientEmail : null,
    /* ── A4 端到端校验 ── */
    verify: row.verify,
    /* ── B 组：载荷类型 ── */
    /*
     * 文本内容**不参与锁定视图的裁剪**。
     *
     * 提取码存在的意义是「链接被人看到了也打不开」，而文本本身就是内容——
     * 若在锁定时仍然把 text 下发，那把锁对文本快传完全不起作用，
     * 而用户以为自己设了门禁。因此锁定期间 text 一律为 null。
     */
    kind: row.kind,
    text: locked ? null : row.text,
  };
}

/**
 * 备注归一化（A2）。
 *
 * trim 之后为空 → null。为什么不存空串：那会让「有没有留言」的判断
 * 从 `!= null` 退化成 `!== ''`，每处都要记得多写半个条件，而它们
 * 在用户眼里本来就是同一件事。
 *
 * 超长在这里**截断**而不是报错：契约层（zod）已经拦过一次，
 * 能走到这里还在超长的只可能是内部调用，此时让它失败没有任何好处。
 */
function normalizeNote(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, NOTE_MAX_LENGTH);
}
