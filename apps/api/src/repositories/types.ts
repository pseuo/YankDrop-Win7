import type {
  AuditEventType,
  BannerFormat,
  BannerSlot,
  BannerTone,
  ClientNoticeDisplay,
  ClientNoticeLevel,
  FileMeta,
  LanNetworkFingerprint,
  PatScope,
  RecentRecipient,
  ReportStatus,
  SiteMode,
  StorageProviderId,
  StorageRefSnapshot,
  TransferKind,
  TransferMode,
  TransferStatus,
  TransferVerifySummary,
} from '@yankdrop/shared';

/**
 * 运行时站点设置（单行记录）。
 *
 * 为什么是单行而不是 key-value：可改的项是**固定集合**，
 * 单行让「现在的完整策略」永远是一次读取就能看到的整体，
 * 而 key-value 会退化成「每次加一项就要处理读不到默认值」。
 */
export interface SiteSettingsRecord {
  mode: SiteMode;
  inviteRequired: boolean;
  anonSendEnabled: boolean;
  updatedAt: string;
  updatedBy: string | null;
}

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  createdAt: string;
  /** 封禁时刻；null = 正常。封禁后禁止登录，已签发的访问令牌最多再活 15 分钟。 */
  disabledAt: string | null;
  /**
   * 是否允许上传「永久保存」的文件（后台逐个授予）。
   *
   * 为什么是账号字段而不是「全局开关」：永久保存等于无限期占用服务器，
   * 一旦做成全局开关，等于给所有人开了这张口子；做成账号字段才能回答
   * 「这台机器上到底谁的字节被允许永远留着」。
   */
  canUploadPermanent: boolean;
  /**
   * 用量周报订阅。默认 true。
   *
   * 为什么放在 UserRecord 而不是单独的订阅表：它就是一个账号级布尔偏好，
   * 与 canUploadPermanent 同一量级。单开一张表会让「读一个用户」变成两次查询，
   * 而这里的全部查询路径都是「按账号取/改一个开关」。
   */
  weeklyDigestEnabled: boolean;
  /** 上次周报发出的时刻；null = 从未发过。用于「本周是否已发」的判重 */
  weeklyDigestSentAt: string | null;
}

/** 密码重置令牌。明文只在邮件里出现一次，库里只有哈希。 */
export interface PasswordResetRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface InviteRecord {
  id: string;
  code: string;
  /** 非空时只有该邮箱可用（一对一邀请） */
  email: string | null;
  /** null = 不限次数（内部通用码） */
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
  revokedAt: string | null;
}

export interface ReportRecord {
  id: string;
  transferId: string;
  transferCode: string;
  /**
   * 票据类型：举报 / 反馈 / 申诉。
   *
   * 存 string 而不是 ReportKind 枚举，是为了让「库里有未知值」不会在
   * 读取时炸掉整个列表——后台只是显示成未知标签，而不是白屏。
   */
  kind: string;
  category: string;
  detail: string | null;
  contactEmail: string | null;
  status: ReportStatus;
  ip: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  /**
   * 处置回执已发出的时刻（A3）。null = 还没发过。
   *
   * 单独一列而不是复用 resolvedAt：同一条举报可能被反复改判
   * （reviewing → resolved → rejected），resolvedAt 会被改写多次，
   * 用它判断「发过没有」会在第二次改判时重复发信。
   */
  receiptNotifiedAt: string | null;
  /** 申诉指向的原举报 id；非申诉为 null */
  appealOfId: string | null;
}

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  revokedAt: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
}

/**
 * 局域网房间专属元数据。
 * 只给 lanOnly 记录用，中转记录为 null。
 */
export interface LanMeta {
  /** 发送方自报的网络指纹（STUN 反射地址 + 内网候选） */
  hostFingerprint?: LanNetworkFingerprint;
  /** 服务端观察到的发送方来源地址——同网判断的主证据 */
  hostServerIp?: string | null;
  /** 访客通过校验时记录的自报指纹 */
  guestFingerprint?: LanNetworkFingerprint;
  /** 服务端观察到的访客来源地址 */
  guestServerIp?: string | null;
  /** 访客通过同网校验的时间；null 表示还没有人通过 */
  guestVerifiedAt?: string | null;
}

export interface TransferRecord {
  id: string;
  code: string;
  senderId: string;
  recipientEmail: string | null;
  recipientUserId: string | null;
  mode: TransferMode;
  status: TransferStatus;
  /**
   * 仅限同网：true 时服务端禁止降级中转。
   * 「同一个局域网」是这类记录的硬约束，不是建议。
   */
  lanOnly: boolean;
  files: FileMeta[];
  totalBytes: number;
  transferredBytes: number;
  counterpartLabel: string;
  createdAt: string;
  /** 仅中转有值；直传为 null。局域网房间有值（房间本身有存活期） */
  expiresAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
  /** 局域网房间的指纹与校验记录，中转/普通直传为 null */
  lanMeta: LanMeta | null;
  /** 取件回执：第一次被下载的时刻 */
  firstDownloadedAt: string | null;
  downloadCount: number;
  /** 打洞失败降级时刻；null = 从未降级 */
  degradedAt: string | null;
  degradeReason: string | null;

  /* ── 配额与归属维度 ── */
  /**
   * 发送方来源地址（服务端观察值，非客户端自报）。
   * 用途：按 IP 的中转日额度与滥用归因。与 presence / reports 存的 IP 同一性质——
   * 都是服务端本来就能看到的连接地址，不构成新的采集。
   */
  senderIp: string | null;
  /** 组织空间（团队传文件）归属；个人传输为 null */
  orgId: string | null;
  /**
   * 创建幂等键（客户端 Idempotency-Key 头）。null = 未提供。
   * 唯一约束保证并发重试只产生一条记录；重试时按它找回已创建的那条。
   */
  idempotencyKey: string | null;

  /**
   * 分片所在存储的无密钥快照（建单时盖戳，见 StorageRefSnapshot）。
   * NULL = 早期记录或尚未落定的直传：按「当前生效存储」路由。
   */
  storageRef: StorageRefSnapshot | null;

  /* ── 链接第二道保护（U6）── */
  /**
   * 提取码的哈希。**明文永不落库**，与登录密码同一套 scrypt 处理。
   *
   * 为什么不存明文：提取码很短（4–12 位），明文落库等于「看得到表就看得到所有
   * 受保护链接的钥匙」；而它又不能像接收码那样只靠不可猜测，因为它的存在意义
   * 就是「链接被人看到了也打不开」。null = 未设提取码。
   */
  pinHash: string | null;
  /** 下载次数上限；null = 不限 */
  maxDownloads: number | null;
  /** 到期前提醒已发出的时刻；null = 未提醒。用于「只提醒一次」的去重 */
  notifiedAt: string | null;
  /** 发送方主动续期次数：续期延长服务器占用，必须留痕供配额审计 */
  extendedCount: number;
  /**
   * 当初选的保留档（小时）。null = 永久。
   *
   * 与 expiresAt 冗余但语义不同：expiresAt 是「什么时候清」的绝对时刻，
   * 这一列是「用户当初选了哪一档」。续约、后台统计、界面展示都按档位看，
   * 而清理任务只认 expiresAt。
   *
   * 注意它**不能**单独用来判断「是不是永久」：直传记录的它同样是 null
   * （直传本来就没有到期时刻）。要判断永久请用 permanent。
   */
  retentionHours: number | null;
  /**
   * 建单时用户明确选择了「永久保存」。
   *
   * 与 retentionHours === null 的区别在于**意图 vs 空白**：
   * 直传记录的 retentionHours 也是 null，但它不是永久，而是「没有这个维度」。
   * 这个区分在降级时才有实际后果：直传打洞失败要改走中转，
   * 此时必须知道该补上默认档还是保持永不过期。
   */
  permanent: boolean;
  /**
   * 发件备注（A2）：用户自己写的一句话。null = 没留言。
   *
   * 与 counterpartLabel 的区别是「谁写的」——那个是机器生成的对端标签，
   * 是审计字段；这个是自由文本。两者混用会让后台按对端检索失效。
   */
  note: string | null;
  /**
   * 定向链接（A1）：true 时只有指定收件人能取件。
   *
   * 默认 false。这条开关直接决定「链接是不是 bearer」，
   * 而规格的硬承诺是「接收方打开链接就能收」——所以它只能是可选增强。
   */
  recipientOnly: boolean;
  /**
   * 端到端校验汇总（A4）。null = 本次没有校验记录。
   *
   * 存的是**客户端声称的**摘要：直传字节不过服务器，服务端没有核验能力。
   * 展示时必须标明来源，不能让用户以为这是服务端盖章的结果。
   */
  verify: TransferVerifySummary | null;
  /**
   * 载荷类型：'file' | 'text'（B 组：剪贴板快传）。
   *
   * 库存 string 而不是枚举，与 reports.kind 同理：库里出现未知值时，
   * 列表要能照常显示（标成未知），而不是整页白屏。
   */
  kind: TransferKind;
  /** 文本载荷。kind='text' 时才有值，否则 null */
  text: string | null;
}

export interface UserRepo {
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  /**
   * 新建账号。
   *
   * `canUploadPermanent` 不在入参里：新建的账号一律是普通账号（false），
   * 永久保存权限只能由后台事后授予。放进入参会让「注册即拥有特权」
   * 变成一次可选的传参事故（比如某个调用点顺手写了 true）。
   */
  create(
    input: Omit<
      UserRecord,
      'id' | 'createdAt' | 'disabledAt' | 'canUploadPermanent' | 'weeklyDigestEnabled' | 'weeklyDigestSentAt'
    >,
  ): Promise<UserRecord>;
  /** 后台：批量取用户（用于把 senderId 补成邮箱/昵称），不存在的 id 忽略 */
  findByIds(ids: string[]): Promise<UserRecord[]>;
  /** 更新密码哈希（忘记密码 / 修改密码）。用户不存在返回 null */
  setPasswordHash(id: string, hash: string): Promise<UserRecord | null>;
  /**
   * 修改昵称（U7）。
   *
   * 邮箱不允许改：它是登录标识，也是「这条传输是谁发的」在审计里唯一的锚点。
   * 允许改邮箱会让「历史审计」和「当前账号」对不上。
   */
  setDisplayName(id: string, displayName: string): Promise<UserRecord | null>;
  /**
   * 彻底删除账号（U7 注销）。
   *
   * 级联删除是数据库层就配好的（refresh_tokens / transfers 都是 onDelete: Cascade），
   * 所以这一条同时带走了会话与传输记录。返回是否真的删掉了。
   *
   * 这是**不可逆**操作：中转的文件实体必须先由调用方清掉，
   * 否则记录没了、S3 里的字节还在，就再也找不到它们了。
   */
  delete(id: string): Promise<boolean>;

  /* ── 用量周报（C 组）── */

  /**
   * 打开 / 关闭周报订阅。
   *
   * 独立于 setDisabled 之类的方法：这是一个用户自己能改的偏好，
   * 不该混进「后台处置」那一组里。
   */
  setWeeklyDigestEnabled(id: string, enabled: boolean): Promise<UserRecord | null>;

  /**
   * 取「该发本周周报」的账号。
   *
   * **判重必须在数据库里做**，不能捞全表回进程筛：
   * 这条查询每周跑一次、扫全部订阅者，而用户表会一直长。
   * 条件 = 订阅中 AND (从未发过 OR 上次发送早于 sinceIso)。
   */
  listWeeklyDigestTargets(sinceIso: string, limit: number): Promise<UserRecord[]>;

  /** 记一次周报发送时刻。只写这一列，不读改写整行 */
  markWeeklyDigestSent(id: string, atIso: string): Promise<void>;
}

/**
 * 用户查询条件。
 *
 * 注意这里放的是「下推给数据库的过滤条件」，不是查完再在内存里 filter：
 * 后台用户列表要跨全表搜索 + 分页，应用层过滤等于每次都把整表拉回进程。
 */
export interface UserListQuery {
  /** 邮箱 / 昵称的模糊匹配 */
  search: string | null;
  /** 'disabled' = 只看封禁；'active' = 只看正常；null = 全部 */
  state: 'active' | 'disabled' | null;
  page: number;
  pageSize: number;
}

export interface UserRepoPage {
  rows: UserRecord[];
  total: number;
}

/** 后台专用：在基础用户仓储上加检索、封禁与聚合 */
export interface AdminUserRepo extends UserRepo {
  search(query: UserListQuery): Promise<UserRepoPage>;
  /** 封禁 / 解封。返回更新后的记录；用户不存在返回 null */
  setDisabled(id: string, disabledAt: string | null): Promise<UserRecord | null>;
  /**
   * 授予 / 收回「永久保存」上传权限。返回更新后的记录；用户不存在返回 null。
   *
   * 独立于 setDisabled：两件事互不相干，合成一个方法会让
   * 「只想授予权限」的调用点不得不把 disabledAt 也一起传一遍。
   */
  setCanUploadPermanent(id: string, allowed: boolean): Promise<UserRecord | null>;
  overview(): Promise<UserOverviewAggregate>;
}

/**
 * 传输记录查询条件，同上——全部下推到数据库
 */
export interface TransferListQuery {
  /** 接收码 / 对方标签 / 文件名的模糊匹配 */
  search: string | null;
  mode: TransferMode | null;
  status: TransferStatus | null;
  /** 只看局域网房间（lanOnly = true） */
  lanOnly: boolean | null;
  /** 发送方账号 id */
  senderId: string | null;
  page: number;
  pageSize: number;
}

export interface TransferRepoPage {
  rows: TransferRecord[];
  total: number;
}

/** 看板聚合结果：结构化数据由仓储层用聚合查询算出，服务层只做拼装 */
export interface TransferOverviewAggregate {
  total: number;
  last24h: number;
  last7d: number;
  byStatus: Record<TransferStatus, number>;
  byMode: Record<TransferMode, number>;
  lanRooms: number;
  /** 全部记录声明的字节总和 */
  declaredTotal: number;
  /** 当前未过期中转占用的字节 */
  relayInUse: number;
  /** 直传声称字节（服务端不核验） */
  lanClaimed: number;
  /** 中转占用最高的账号 */
  topRelayUsers: Array<{ userId: string; relayBytes: number }>;
  /** 最近 7 天每天的新建量（UTC 日期切桶） */
  daily: Array<{ date: string; transfers: number; relay: number; lan: number }>;
}

/**
 * 指标快照（见 TransferRepo.metricsSnapshot）。
 *
 * 两个数各有明确用途：
 * - `byStatus` 让「失败率突然升高」「pending 堆住不动」变成一条曲线
 * - `relayInUse` 是服务器上真正的钱，也是成本告警的同一个口径
 */
export interface TransferMetricsSnapshot {
  byStatus: Record<TransferStatus, number>;
  relayInUse: number;
}

/**
 * 漏斗聚合（O1）。
 *
 * 全部分子分母都由仓储层用一条/数条聚合查询算出，服务层只做除法。
 * 为什么不让服务层捞行自己数：传输表会一直长，看板是每天都要刷的页面，
 * 「把 30 天记录读进进程再 filter」这种写法上线三个月就会变成 OOM 来源。
 */
export interface FunnelAggregate {
  /** 注册 → 至少发起过一次 */
  activation: { registeredUsers: number; activatedUsers: number };
  /** 发起 → 完成，按通道拆 */
  successByMode: {
    lan: { started: number; completed: number };
    relay: { started: number; completed: number };
    overall: { started: number; completed: number };
  };
  /** 打洞失败降级率：分母只含「尝试过直连」的记录 */
  degradation: { attemptedDirect: number; degraded: number };
  /** 失败原因分布（已归一化，按次数降序） */
  failureReasons: Array<{ reason: string; count: number }>;
  /** 完成 → 取件 */
  pickup: { completed: number; pickedUp: number };
}

/** 成本趋势（O3）：按天的新增中转字节 */
export interface CostAggregate {
  dailyRelayBytes: Array<{ date: string; relayBytes: number; relayTransfers: number }>;
  /** 当前全局中转占用（与 overview.relayInUse 同口径，独立取一次便于阈值判断） */
  relayInUse: number;
  /** 单账号占用越线的账号数 */
  breachedUsers: number;
}

export interface UserOverviewAggregate {
  total: number;
  disabled: number;
  last24h: number;
}

export interface RefreshTokenRepo {
  create(record: Omit<RefreshTokenRecord, 'id' | 'createdAt'>): Promise<RefreshTokenRecord>;
  findByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  revoke(id: string): Promise<void>;
  revokeAllForUser(userId: string): Promise<void>;
  listActiveForUser(userId: string): Promise<RefreshTokenRecord[]>;
  /** 后台：统计全部未过期的活跃会话数 */
  countActive(): Promise<number>;
  /** 后台：批量统计每个账号的活跃会话数（避免列表页 N+1） */
  countActiveByUser(userIds: string[]): Promise<Record<string, number>>;
}

/**
 * 新建传输的入参形状（create 与 createWithRelayQuota 共用）。
 *
 * 与 TransferRecord 的差别只有「由仓储生成 / 创建后才有」的那批字段，
 * 它们不在入参里，见 TransferRepo.create 的说明。
 */
export type TransferCreateInput = Omit<
  TransferRecord,
  | 'id'
  | 'createdAt'
  | 'completedAt'
  | 'errorMessage'
  | 'firstDownloadedAt'
  | 'downloadCount'
  | 'degradedAt'
  | 'degradeReason'
  | 'notifiedAt'
  | 'extendedCount'
  | 'retentionHours'
  | 'permanent'
  | 'verify'
  | 'kind'
  | 'text'
  | 'senderIp'
  | 'orgId'
  | 'idempotencyKey'
  | 'storageRef'
> & {
  /**
   * 配额与归属维度，皆可省略：
   * - 局域网房间与直传调用点（lan.service 等）不需要它们；
   * - 由 TransferService 在中转建单时显式给出。
   */
  senderIp?: string | null;
  orgId?: string | null;
  /** 创建幂等键（Idempotency-Key）。省略即 null */
  idempotencyKey?: string | null;
  /**
   * 存储快照。可省略：直传 / 局域网房间不落盘，没有这个维度；
   * 中转记录必须盖戳（TransferService 负责），漏盖 = 按「当前生效存储」路由，
   * 切换存储后会失联。
   */
  storageRef?: StorageRefSnapshot | null;
  /**
   * 保留档（小时）。可省略：
   * - 局域网房间与直传本来就没有「保留期」概念，省略即 null；
   * - 中转记录必须显式给出——它是配额与清理的共同依据，
   *   漏给会静默退化成「永久」，那是最危险的一种默认值。
   * 因此由 TransferService 保证必填，仓储层不替它猜。
   */
  retentionHours?: number | null;
  /** 是否「永久保存」。省略即 false（绝大多数记录都不是永久） */
  permanent?: boolean;
  /**
   * 载荷类型与文本。
   *
   * 两者都可省略，缺省是 `kind='file'` + `text=null`：
   * 全部存量记录与所有既有调用点（局域网房间、直传降级…）都是文件，
   * 让它们各自补两个字段只会制造噪音。文本快传是显式路径，
   * 由 TransferService 传值。
   */
  kind?: TransferKind;
  text?: string | null;
};

/**
 * 一条中转配额校验（原子建单时在仓储层执行）。
 *
 * 为什么放仓储层：配额检查与插入必须发生在**同一个**临界区里，
 * 否则就是又一个「读-改-写竞态」——两个并发建单都通过检查、
 * 都插入，总量直接翻倍越线。
 *
 * 各维度的统计口径：
 * - `user` / `org`：**在途占用**（未过期、未取消的中转字节，含永久记录）
 * - `ip`：**当日已发**（今天创建的中转字节——日额度按「今天发过多少」算，
 *   不随过期释放，否则过期文件会悄悄归还额度）
 */
export interface RelayQuotaCheck {
  dimension: 'user' | 'ip' | 'org';
  /** 维度键：账号 id / 来源 IP / 组织 id */
  key: string;
  /** 上限字节；0 = 该维度不设限（跳过检查，但仍参与加锁顺序） */
  limitBytes: number;
  incomingBytes: number;
}

export type CreateTransferWithQuotaResult =
  | { ok: true; record: TransferRecord }
  | { ok: false; dimension: RelayQuotaCheck['dimension']; used: number; limit: number };

export interface TransferRepo {
  /**
   * 新建记录。
   *
   * 取件回执、降级与校验字段不在入参里：它们描述的是「创建之后发生的事」，
   * 由 markDownloaded / update / setVerify 负责写入。放进创建入参只会让每个
   * 调用点都要写一堆 null / 0，而它们必然是这些值。
   *
   * `note` 与 `recipientOnly` 反过来**必须**在创建时给：
   * 它们在建单那一刻就定死（提取码同理），事后不允许改——
   * 链接已经发出去了，突然变成要登录或突然换了收件人，对方只会以为文件坏了。
   */
  create(record: TransferCreateInput): Promise<TransferRecord>;
  /**
   * 按创建幂等键找记录（Idempotency-Key 重试路径）。
   * 找不到返回 null；键未存储过也返回 null。
   */
  findByIdempotencyKey(key: string): Promise<TransferRecord | null>;
  findById(id: string): Promise<TransferRecord | null>;
  findByCode(code: string): Promise<TransferRecord | null>;
  listForUser(userId: string): Promise<TransferRecord[]>;
  update(id: string, patch: Partial<TransferRecord>): Promise<TransferRecord | null>;
  /** 返回所有已过期的中转记录（用于清理任务的全表兜底扫描） */
  findExpired(nowIso: string): Promise<TransferRecord[]>;
  /**
   * 按 id 批量取记录（用于过期索引指出「该清理这几个」的场景）。
   * 不存在的 id 直接忽略，顺序不保证。
   */
  findByIds(ids: string[]): Promise<TransferRecord[]>;
  /**
   * 统计某账号当前占用的中转字节数（只算未过期、未取消的中转记录）。
   *
   * 为什么放在仓储层而不是应用层过滤：
   * 这条查询要扫全部历史记录，放到应用层就等于把整张表读进内存，
   * 而它每次建房都会跑一次。交给数据库用一条聚合 SQL 完成。
   *
   * 注意：它只用于**展示**。配额的强制执行走 createWithRelayQuota（原子），
   * 这里的读出来的数只做参考，不能再拿去做「先查后写」的判断。
   */
  sumRelayBytesForUser(userId: string, nowIso: string): Promise<number>;

  /* ── 原子性（并发正确性）── */

  /**
   * 原子建单（带中转配额守卫）。
   *
   * 「汇总 → 校验 → 插入」三步在仓储层同一个临界区里完成：
   * - prisma：事务内先对各维度键取 pg_advisory_xact_lock（按 key 排序加锁防死锁），
   *   再逐维度聚合求和、校验，任一维度越线即整体不插入；
   * - 内存：单线程同步执行，天然原子。
   *
   * 越线时返回 `{ ok: false, ... }`（值，不抛业务异常——错误语义由服务层拼装）。
   */
  createWithRelayQuota(
    record: TransferCreateInput,
    checks: RelayQuotaCheck[],
  ): Promise<CreateTransferWithQuotaResult>;

  /**
   * 乐观并发更新（compare-and-set）。
   *
   * 只有当 expect 中列出的字段当前值**全部相等**时才应用 patch；否则整条不生效，
   * 返回 null。这是「读-改-写竞态」的标准解法：把「我以为的旧值」写进 WHERE，
   * 数据库保证要么基于它生效、要么失败——绝不允许基于过期快照写入。
   *
   * expect 只收标量列（extendedCount / expiresAt / recipientUserId / status）。
   * null 是合法期望值（表示「当前为空」），undefined 表示不检查该列。
   */
  conditionalUpdate(
    id: string,
    expect: Partial<Pick<TransferRecord, 'extendedCount' | 'expiresAt' | 'recipientUserId' | 'status'>>,
    patch: Partial<TransferRecord>,
  ): Promise<TransferRecord | null>;

  /* ── 后台列表用的批量聚合（替代逐人查询的 N+1）── */

  /** 多个账号各自的在途中转字节。一次聚合查询，替代 N 次 sumRelayBytesForUser */
  sumRelayBytesForUsers(userIds: string[], nowIso: string): Promise<Record<string, number>>;
  /** 多个账号各自的传输总数。一次聚合查询，替代 N 次 countForSender */
  countForSenders(userIds: string[]): Promise<Record<string, number>>;

  /* ── 后台：分页检索与聚合（都必须下推到数据库）── */
  /** 后台分页检索，带 total */
  search(query: TransferListQuery, nowIso: string): Promise<TransferRepoPage>;
  /** 看板聚合（一次算完，避免前端拉全表自己统计） */
  overview(nowIso: string): Promise<TransferOverviewAggregate>;
  /**
   * 指标用的轻量聚合：状态计数 + 当前中转占用。
   *
   * 与 overview() 的差别是**代价**：overview 还算了漏斗、Top 账号、按天切桶
   * （十几条查询），那适合「人打开后台看一次」；而指标端点每分钟被巡检写一次，
   * 长期跑在 overview 上等于把看板的全部聚合开销乘 1440。
   * 这里只要两条聚合查询：按状态计数 + 中转占用求和。
   */
  metricsSnapshot(nowIso: string): Promise<TransferMetricsSnapshot>;
  /** 按发送方分组统计中转占用，降序取前 N */
  topRelayUsers(nowIso: string, limit: number): Promise<Array<{ userId: string; relayBytes: number }>>;
  /** 某账号的传输总数 */
  countForSender(userId: string): Promise<number>;
  /** 某账号最近 N 条传输（后台用户详情用） */
  recentForSender(userId: string, limit: number): Promise<TransferRecord[]>;

  /* ── 取件回执 ── */
  /**
   * 记录一次下载。
   *
   * 语义是「自增」而不是「赋值」：并发下载时两个请求都读到 count=0 再各自写 1，
   * 会把两次下载记成一次。实现必须落在数据库的自增上（Prisma 用 increment，
   * 内存实现用同步块内的读改写）。
   * 返回更新后的记录；记录不存在返回 null。
   */
  markDownloaded(id: string, atIso: string): Promise<TransferRecord | null>;

  /* ── 端到端校验（A4）── */
  /**
   * 写入一侧的校验结果。
   *
   * 为什么按「侧」分开写而不是整份覆盖：发送方与接收方是两个独立请求、
   * 两个独立时刻。若都用「整份覆盖」，后到的那个会把先到的抹掉，
   * 而后到的那个往往是**只有一半信息**的那侧（发送方只知道自己的摘要）。
   * 因此实现要做读改写合并：只替换 side 指定的那一半，其余原样保留。
   */
  setVerifySide(
    id: string,
    side: 'sender' | 'receiver',
    patch: { side: TransferVerifySummary['sender']; mismatches?: TransferVerifySummary['mismatches'] },
  ): Promise<TransferRecord | null>;

  /* ── 常用收件人（A5）── */
  /**
   * 取某人历史上投过的收件邮箱（去重、按最近一次排序）。
   *
   * **必须下推到数据库**：这条查询要扫该账号的全部历史记录，
   * 在应用层 filter 等于每次打开发送页都把整表读进内存。
   * 只按 senderId 过滤——绝不跨账号，不做全局通讯录。
   */
  recentRecipients(senderId: string, limit: number): Promise<RecentRecipient[]>;

  /* ── 漏斗与成本（O1 / O3）：全部下推给数据库 ── */
  /** 漏斗聚合：激活率 / 按通道成功率 / 降级率 / 失败分布 / 取件率 */
  funnel(nowIso: string): Promise<FunnelAggregate>;
  /** 成本聚合：按天中转字节 + 越线账号数 */
  cost(nowIso: string, userWarnBytes: number): Promise<CostAggregate>;

  /* ── 用量周报（C 组）── */
  /**
   * 单个账号在窗口 [from, to) 内的用量。
   *
   * **必须下推到数据库**：周报要遍历全部订阅者，每人一条聚合查询；
   * 若改成「捞该账号全部记录回进程算」，一个重度用户的周报就会
   * 把他几百条历史记录整个读进内存，而这里只需要六个数。
   */
  usageForSender(senderId: string, fromIso: string, toIso: string): Promise<UserUsageAggregate>;
}

/* ── 密码重置令牌 ── */
export interface PasswordResetRepo {
  create(record: Omit<PasswordResetRecord, 'id' | 'createdAt' | 'usedAt'>): Promise<PasswordResetRecord>;
  findByHash(tokenHash: string): Promise<PasswordResetRecord | null>;
  /** 标记已用；已被用过或不存在返回 false（用于「一次性」的原子保证） */
  consume(id: string, atIso: string): Promise<boolean>;
  /** 作废某用户的全部未用令牌（重新发起 / 改密成功后） */
  revokeAllForUser(userId: string): Promise<void>;
}

/* ── 邀请码 ── */
export interface InviteRepo {
  create(input: Omit<InviteRecord, 'id' | 'createdAt' | 'usedCount' | 'revokedAt'>): Promise<InviteRecord>;
  findByCode(code: string): Promise<InviteRecord | null>;
  /** 原子占用一次；不可用（过期/用尽/撤销/邮箱不匹配）返回 false */
  consume(code: string, email: string, nowIso: string): Promise<boolean>;
  list(limit: number): Promise<InviteRecord[]>;
  revoke(id: string, atIso: string): Promise<InviteRecord | null>;
}

/* ── 内容票据（举报 / 反馈 / 申诉）── */
export interface ReportRepo {
  create(input: Omit<ReportRecord, 'id' | 'createdAt' | 'resolvedAt' | 'resolution' | 'status' | 'receiptNotifiedAt'>): Promise<ReportRecord>;
  findById(id: string): Promise<ReportRecord | null>;
  /**
   * 是否已有人对同一条传输提交过**同类**票据（去重，避免同一人连点刷爆后台）。
   *
   * 必须按 kind 分档：一个人对同一条传输「举报内容违规」之后，
   * 还应该能提交「文件损坏」的反馈——那是两件不同的事，
   * 一刀切去重会让第二条永远提交不上，而用户看到的只是「提交成功」。
   */
  existsForTransfer(transferId: string, kind: string): Promise<boolean>;
  /** 某条传输在某个类型下最近的一条票据；申诉要靠它找到原举报 */
  findLatestForTransfer(transferId: string, kind: string): Promise<ReportRecord | null>;
  list(query: {
    status: ReportStatus | null;
    kind: string | null;
    page: number;
    pageSize: number;
  }): Promise<{ rows: ReportRecord[]; total: number }>;
  countOpen(): Promise<number>;
  /** 按类型统计未处理数：看板要分「多少条举报」和「多少条反馈」 */
  countOpenByKind(): Promise<Record<string, number>>;
  update(
    id: string,
    patch: {
      status: ReportStatus;
      resolution: string | null;
      resolvedAt: string | null;
      /** 标记处置回执已发出（A3）；不传 = 不动这一列 */
      receiptNotifiedAt?: string | null;
    },
  ): Promise<ReportRecord | null>;
}

/* ── 个人访问令牌（B 组：开放 API）── */

/**
 * 一把个人访问令牌（库里的完整形态）。
 *
 * **没有明文字段，也不应该有**：明文只在创建那一次响应里出现，
 * 之后服务端只有 `tokenHash`。任何一处需要「再显示一次」的需求，
 * 答案都是「重新建一把」，而不是「让它可逆」。
 */
export interface PatRecord {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  /** 明文片段，如 `ydp_a1b2…9f3c`，仅用于辨认 */
  hint: string;
  scopes: PatScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  ip: string | null;
  createdAt: string;
}

export interface PatRepo {
  create(input: Omit<PatRecord, 'id' | 'createdAt' | 'revokedAt' | 'lastUsedAt'>): Promise<PatRecord>;
  /**
   * 按哈希查一把令牌。
   *
   * 这是 /api/v1 每个请求都要走一次的路径，必须走唯一索引
   * （实现上 tokenHash 有 unique 约束）。
   * **不在这里过滤「是否有效」**：过没过期、撤没撤销由服务层判，
   * 因为它要给出不同的错误文案（过期 vs 撤销 vs 不存在），
   * 而仓储层只能回 null，那三种就会被压成同一个 401。
   */
  findByHash(tokenHash: string): Promise<PatRecord | null>;
  /** 某账号的全部令牌（含已撤销，界面要显示历史），按创建时间倒序 */
  listForUser(userId: string): Promise<PatRecord[]>;
  /** 撤销。返回更新后的记录；不存在返回 null */
  revoke(id: string, atIso: string): Promise<PatRecord | null>;
  /**
   * 记录一次使用。
   *
   * 刻意**不**用「读出来再写回去」：并发请求下那样会互相覆盖。
   * 实现落在单条 UPDATE 上即可（这一列只是「最近一次」，丢几次无所谓）。
   */
  touch(id: string, atIso: string): Promise<void>;
  /** 撤销某账号的全部令牌（改密码 / 注销时一并清掉） */
  revokeAllForUser(userId: string, atIso: string): Promise<number>;
}

/* ── 用量周报聚合（C 组）── */

/**
 * 某个账号在给定窗口内的用量。
 *
 * 全部由仓储层用聚合查询算出，服务层只做拼装：
 * 周报要跑**全部订阅者**，把记录捞进进程再 filter 的写法会随数据量线性变慢，
 * 而它每周都要跑一遍完整周期。
 *
 * 窗口是**左闭右开** [from, to)：闭区间会让相邻两周重叠一条记录，
 * 于是「本周 12 条、上周 12 条、总数 20 条」这种对不上的数字会出现在同一封信里。
 */
export interface UserUsageAggregate {
  /** 窗口内新建的传输数 */
  created: number;
  completed: number;
  failed: number;
  /** 中转字节（唯一花服务器钱的部分） */
  relayBytes: number;
  /** 直传声称字节（不过服务器，客户端自报） */
  directBytes: number;
  /** 窗口内完成的传输条数（取件率分母） */
  completedForPickup: number;
  /** 上述里面已被取件的条数（取件率分子） */
  pickedUp: number;
  /** 窗口内投给谁最频繁（按次数降序） */
  topRecipients: Array<{ email: string; count: number }>;
}

/* ── 审计日志外送 / webhook（C 组）── */

/**
 * 一条 webhook 配置（库里的完整形态）。
 *
 * `secret` 是签名密钥明文，**只允许投递器读取**。
 * 任何面向管理员的 DTO 都不得包含它（见 services/audit.service.ts 的 toWebhookDto）。
 */
export interface AuditWebhookRecord {
  id: string;
  name: string;
  url: string;
  events: AuditEventType[];
  enabled: boolean;
  secret: string;
  /** 明文片段，如 `whsec_a1b2…9f3c` */
  secretHint: string;
  lastDeliveryAt: string | null;
  lastDeliveryOk: boolean | null;
  lastDeliveryError: string | null;
  createdAt: string;
  createdBy: string | null;
}

/** 待投递事件（outbox 行） */
export interface AuditDeliveryRecord {
  id: string;
  webhookId: string;
  eventId: string;
  eventType: AuditEventType;
  /** 已脱敏的载荷快照（不可变） */
  payload: Record<string, unknown>;
  status: 'pending' | 'delivered' | 'failed' | 'dead';
  attempts: number;
  nextAttemptAt: string;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
}

export interface AuditDeliveryPage {
  rows: AuditDeliveryRecord[];
  total: number;
}

/* ── 本地持久化审计事件（NEW-3）── */

/**
 * 一条本地留存的审计事件。
 *
 * 与 AuditDeliveryRecord 的区别是**目的**：outbox 为投递服务（投完即历史使命结束，
 * 死信也是「投递史」），而这里是「这个站上发生过什么」的本地一份，
 * 不依赖任何下游 webhook 存在。id 与投递用的 eventId 一致，两边可对账。
 */
export interface AuditEventRecord {
  id: string;
  eventType: string;
  /** 已脱敏的载荷快照（与投递用 payload 完全一致，不可变） */
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AuditEventRepo {
  /** 追加一条。eventId 已存在时静默跳过（emit 的重试语义） */
  append(input: { eventId: string; eventType: string; payload: Record<string, unknown> }): Promise<void>;
  /** 后台分页（可按类型过滤） */
  page(input: { eventType: string | null; page: number; pageSize: number }): Promise<{
    rows: AuditEventRecord[];
    total: number;
  }>;
  /** 清理超过保留期的事件。返回删掉的条数 */
  purgeOld(beforeIso: string): Promise<number>;
}

export interface AuditWebhookRepo {
  create(input: Omit<AuditWebhookRecord, 'id' | 'createdAt' | 'lastDeliveryAt' | 'lastDeliveryOk' | 'lastDeliveryError'>): Promise<AuditWebhookRecord>;
  findById(id: string): Promise<AuditWebhookRecord | null>;
  list(): Promise<AuditWebhookRecord[]>;
  /**
   * 取「订阅了该事件且启用」的全部 webhook。
   *
   * 过滤放在这里而不是服务层：webhook 数量是个位数，
   * 但「哪些订阅了这个事件」是每次事件都要问的问题，
   * 而 events 是逗号分隔字符串，把这层字符串语义放在一处才不会两处各解一次。
   */
  listEnabledForEvent(eventType: AuditEventType): Promise<AuditWebhookRecord[]>;
  update(
    id: string,
    patch: Partial<Pick<AuditWebhookRecord, 'name' | 'url' | 'events' | 'enabled' | 'secret' | 'secretHint'>>,
  ): Promise<AuditWebhookRecord | null>;
  delete(id: string): Promise<boolean>;
  /** 记最近一次投递结果（后台「这条还通不通」的唯一依据） */
  recordDeliveryOutcome(id: string, atIso: string, ok: boolean, error: string | null): Promise<void>;
}

export interface AuditDeliveryRepo {
  /** 入队一条待投递记录（同一事件 + 同一 webhook 只入队一次） */
  enqueue(input: {
    webhookId: string;
    eventId: string;
    eventType: AuditEventType;
    payload: Record<string, unknown>;
  }): Promise<AuditDeliveryRecord | null>;
  /** 调度器取「到点的 pending」 */
  due(nowIso: string, limit: number): Promise<AuditDeliveryRecord[]>;
  /** 记录一次尝试结果，并算出下次尝试时刻 */
  markAttempt(
    id: string,
    patch: {
      status: AuditDeliveryRecord['status'];
      attempts: number;
      nextAttemptAt: string;
      responseStatus: number | null;
      error: string | null;
      atIso: string;
    },
  ): Promise<void>;
  /** 后台分页（可按 webhook 过滤） */
  page(input: { webhookId: string | null; page: number; pageSize: number }): Promise<AuditDeliveryPage>;
  /** 手动重投：把一条 dead/failed 拉回 pending */
  requeue(id: string, nowIso: string): Promise<AuditDeliveryRecord | null>;
  /**
   * outbox 水位（给 /metrics 用）。
   *
   * 为什么单独一个方法而不是复用 page()：page 要排序 + 分页 + 取全字段，
   * 而这里只要四个数。看板接口偶尔被调用，指标端点每分钟被调用——
   * 两者对代价的容忍度差一个量级。
   */
  stats(nowIso: string): Promise<AuditOutboxStats>;
}

/**
 * outbox 水位快照。
 *
 * `oldestPendingAgeMs` 是这里最关键的一个数：pending 数量会抖动
 * （一次批量事件就能把数字推高），而「最老的一条等了多久」不会。
 * 后者持续上涨就是「投递器根本没在跑」或「下游一直拒收」，
 * 前者只是「刚好攒了一批」。
 */
export interface AuditOutboxStats {
  pending: number;
  dead: number;
  delivered: number;
  /** 最老一条 pending 的等待毫秒数；没有 pending 时为 null */
  oldestPendingAgeMs: number | null;
}

/* ── 设备在场（B 组：网页版同网设备列表）── */

/**
 * 一条在场记录。
 *
 * **没有任何一项来自客户端自报的标识**：
 * `deviceKey` 由服务端用「账号 + 来源地址 + UA 指纹」算出来，
 * `ip` 是服务端从连接里看到的地址。
 */
export interface PresenceRecord {
  id: string;
  userId: string;
  deviceKey: string;
  /** 用户登记过的设备名；空串 = 没登记 */
  deviceName: string;
  ip: string;
  platform: 'web' | 'cli' | 'unknown';
  lastSeenAt: string;
  createdAt: string;
}

export interface PresenceRepo {
  /**
   * 心跳：同一 (userId, deviceKey) 覆盖而不是新增。
   *
   * 为什么必须覆盖：一台开着页面的机器每 30 秒一次心跳，
   * 若不覆盖，一天就是 2880 行——而这个表的意义只是「此刻谁在线」。
   */
  touch(input: {
    userId: string;
    deviceKey: string;
    ip: string;
    platform: 'web' | 'cli' | 'unknown';
    /** 设备名：只在**首次**插入时写；后续心跳不覆盖（用户在设置里改过之后不该被心跳改回去） */
    deviceName?: string;
    atIso: string;
  }): Promise<PresenceRecord>;

  /**
   * 取「此刻在线」的记录。
   *
   * `sinceIso` 由服务层给（now - PRESENCE_TTL_SECONDS），
   * 而不是仓储自己算：同一请求内多条查询必须看到同一个时刻。
   * `excludeUserId` 用于「我不想在列表里看到自己」——那是九成九的情况。
   */
  listOnline(query: {
    sinceIso: string;
    excludeUserId: string | null;
  }): Promise<PresenceRecord[]>;

  /** 清理超过 TTL 的行。返回删掉的行数（供巡检日志） */
  purgeStale(beforeIso: string): Promise<number>;

  /** 设置某台设备的显示名（只能是本人给自己设备起名） */
  setDeviceName(id: string, userId: string, name: string): Promise<PresenceRecord | null>;
}

/* ── Web Push 订阅 ── */
/**
 * 一条浏览器推送订阅。
 *
 * endpoint 是推送服务（FCM / Mozilla / Apple）给的唯一 URL，本身就是幂等键：
 * 同一浏览器重复订阅会拿到相同 endpoint，因此 upsert 而不是 insert。
 * p256dh / auth 是客户端公钥与认证秘密，服务端只存不解读——发消息时 web-push 需要它们加密载荷。
 */
export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** 用户代理摘要，仅用于设置页展示「哪台设备」，不做解析 */
  deviceLabel: string;
  createdAt: string;
}

export interface PushSubscriptionRepo {
  /** 订阅或刷新（按 endpoint 幂等）。deviceLabel 每次订阅都更新 */
  upsert(input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    deviceLabel: string;
  }): Promise<PushSubscriptionRecord>;
  /** 取某用户全部订阅（推送时遍历） */
  listByUser(userId: string): Promise<PushSubscriptionRecord[]>;
  /** 退订：只删本人自己的那一条，endpoint 不匹配不删（防止误删别人的设备） */
  remove(userId: string, endpoint: string): Promise<boolean>;
  /** 清理推送服务返回 410 Gone 的失效订阅 */
  removeByEndpoint(endpoint: string): Promise<boolean>;
}

/* ── 运行时站点设置 ── */
/**
 * 单行设置的读写。
 *
 * `load()` 在库中无记录时必须返回**由环境变量推导的初始值**而不是 null：
 * 「还没人来后台点过」和「设置不存在」是同一件事，
 * 让每个调用点自己处理 null 就会各写一份默认值，最终行为不一致。
 */
export interface SettingsRepo {
  load(defaults: SiteSettingsRecord): Promise<SiteSettingsRecord>;
  save(next: SiteSettingsRecord): Promise<SiteSettingsRecord>;
}

/* ── 中转存储的后台配置 ── */
/**
 * 与 SiteSettingsRecord 同一套分层（env 是初始值，库中记录优先），
 * 但语义不同：这里没有「由 env 推导的默认值」可给——
 * env 的存储配置形态（driver/provider/密钥）与本表完全同构，
 * 所以 `load()` 无记录时返回 **null**，由存储解析层自己决定 env 兜底。
 */
export interface StorageSettingRecord {
  /** 'local' = 服务器本地磁盘（目录仍由部署配置决定）；'s3' = 对象存储 */
  driver: 'local' | 's3';
  provider: StorageProviderId | null;
  endpoint: string | null;
  bucket: string | null;
  region: string | null;
  /** 平台 AccessKey 对。**任何读取接口都不得原样返回**，只允许回显「是否已配置」 */
  accessKey: string | null;
  secretKey: string | null;
  /** null = 按供应商预设默认 */
  forcePathStyle: boolean | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface StorageSettingRepo {
  /** 后台没设置过（无记录）返回 null，而不是默认值 */
  load(): Promise<StorageSettingRecord | null>;
  save(next: StorageSettingRecord): Promise<StorageSettingRecord>;
  /** 恢复「跟随部署配置」：删掉单行。返回是否真的删了 */
  remove(): Promise<boolean>;
}

/* ── 首页公告 / 广告位 ── */

/**
 * 一条公告记录（库里的完整形态）。
 *
 * 与共享契约里的 `AdminBanner` 差别在于 `state` 不在这里：那是**推导值**
 * （由 enabled + 排期 + 当前时刻算出），属于服务层的判断，
 * 落进仓储只会变成「多存一列，然后某天两边对不上」。
 */
export interface BannerRecord {
  id: string;
  slot: BannerSlot;
  format: BannerFormat;
  tone: BannerTone;
  /** format=html 时这里已是被净化过的结果（写入前洗过，见 banner.service） */
  body: string;
  imageUrl: string | null;
  imageAlt: string | null;
  linkUrl: string | null;
  linkExternal: boolean;
  sortOrder: number;
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

/** 新建入参：createdAt/updatedAt 由仓储生成，id 也由仓储生成 */
export type BannerCreateInput = Omit<BannerRecord, 'id' | 'createdAt' | 'updatedAt'>;

/** 更新入参：只传要改的字段（PATCH 语义），没传的列保持原值 */
export type BannerPatch = Partial<Omit<BannerRecord, 'id' | 'createdAt' | 'createdBy'>>;

export interface BannerRepo {
  /**
   * 前台用：取「此刻应当展示」的公告。
   *
   * 时间窗过滤必须下推到数据库：公告会被反复增删（活动上下线），
   * 全表读进进程再过滤，迟早在某个大促当天变成一次慢查询。
   * `nowIso` 由调用方（服务层）传入而不是仓储自己取当前时间——
   * 这样同一请求内多条查询看到的是同一个时刻，不会出现「前一条算过期、
   * 后一条算没过期」的割裂。
   */
  listVisible(slot: BannerSlot | null, nowIso: string): Promise<BannerRecord[]>;

  /** 后台用：全部记录（含停用/未开始/已结束），按位置与排序返回 */
  listAll(slot: BannerSlot | null): Promise<BannerRecord[]>;

  findById(id: string): Promise<BannerRecord | null>;
  create(input: BannerCreateInput): Promise<BannerRecord>;
  /** 记录不存在返回 null（而不是抛错）：调用方统一转成 404 */
  update(id: string, patch: BannerPatch): Promise<BannerRecord | null>;
  /** 返回是否真的删掉了。物理删除而不是软删：公告没有审计留存要求，
   *  留着只会让列表越积越长而没人敢清 */
  remove(id: string): Promise<boolean>;
}

/* ── 桌面客户端公告 ── */

/**
 * 一条客户端公告（库里的完整形态）。
 *
 * 与站点公告分开的原因见 prisma/schema.prisma 的 ClientNotice 注释。
 * 这里同样不含 `state`：那是「启用 + 排期 + 当前时刻」推出来的，
 * 落进仓储只会在某天变成两边对不上的第二个真相。
 */
export interface ClientNoticeRecord {
  id: string;
  level: ClientNoticeLevel;
  display: ClientNoticeDisplay;
  title: string;
  body: string;
  actionLabel: string | null;
  actionUrl: string | null;
  minVersion: string | null;
  maxVersion: string | null;
  enabled: boolean;
  sortOrder: number;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

export type ClientNoticeCreateInput = Omit<ClientNoticeRecord, 'id' | 'createdAt' | 'updatedAt'>;
export type ClientNoticePatch = Partial<Omit<ClientNoticeRecord, 'id' | 'createdAt' | 'createdBy'>>;

export interface ClientNoticeRepo {
  /**
   * 公开接口用：取「此刻应当展示」的公告。
   *
   * 时间窗过滤下推到库里，理由与 BannerRepo.listVisible 相同：
   * 公告会被反复上下线，全表读进进程过滤迟早在某个活动当天变成慢查询。
   * 版本区间不在库里过滤——它是字符串比较，规则只应存在 compareVersion 一处。
   */
  listVisible(nowIso: string): Promise<ClientNoticeRecord[]>;

  /** 后台用：全部记录（含停用 / 未开始 / 已结束） */
  listAll(): Promise<ClientNoticeRecord[]>;

  findById(id: string): Promise<ClientNoticeRecord | null>;
  create(input: ClientNoticeCreateInput): Promise<ClientNoticeRecord>;
  update(id: string, patch: ClientNoticePatch): Promise<ClientNoticeRecord | null>;
  /** 物理删除：公告没有留存要求，软删只会让列表越来越长而没人敢清 */
  remove(id: string): Promise<boolean>;
}

/* ── 站内小图片（公告图） ── */

export interface SiteAssetRecord {
  id: string;
  mime: string;
  bytes: number;
  filename: string | null;
  createdAt: string;
  createdBy: string | null;
}

/**
 * 站点小图片。
 *
 * `data` 只在读取时返回（`findData`），列表接口不带二进制：
 * 一个「把图片元数据列表带成几十 MB 响应」的接口是最容易被忽略的性能坑。
 */
export interface SiteAssetRepo {
  create(input: {
    mime: string;
    filename: string | null;
    data: Uint8Array;
    createdBy: string | null;
  }): Promise<SiteAssetRecord>;
  /** 取二进制；不存在返回 null */
  findData(id: string): Promise<{ meta: SiteAssetRecord; data: Uint8Array } | null>;
  remove(id: string): Promise<boolean>;
}

/* ── 组织空间（团队/部门级的传文件边界）── */

export interface OrganizationRecord {
  id: string;
  /** 展示名（如「研发中心」） */
  name: string;
  /** 短标识，唯一，小写 [a-z0-9-] */
  slug: string;
  /** 组织在途中转上限（字节）；null = 不设组织级上限 */
  maxRelayBytes: number | null;
  createdAt: string;
  createdBy: string | null;
}

export interface OrgMemberRecord {
  id: string;
  orgId: string;
  userId: string;
  /** 'owner' | 'member'。库存 string，读取时未知值按 member 处理 */
  role: string;
  createdAt: string;
}

export interface OrgMemberView extends OrgMemberRecord {
  email: string | null;
  displayName: string | null;
}

export interface OrgRepo {
  /**
   * 建组织并写入 owner 成员关系（同一事务/同一同步段内完成）。
   * slug 冲突抛出带 code 的错误由服务层转成用户可读的 409。
   */
  create(input: {
    name: string;
    slug: string;
    maxRelayBytes: number | null;
    createdBy: string;
  }): Promise<OrganizationRecord>;
  findById(id: string): Promise<OrganizationRecord | null>;
  findBySlug(slug: string): Promise<OrganizationRecord | null>;
  /** 某人所在的组织（带角色）。无组织的账号返回空数组——不是错误 */
  listForUser(userId: string): Promise<Array<{ org: OrganizationRecord; role: string }>>;
  /** 全部组织（后台列表用） */
  list(): Promise<OrganizationRecord[]>;
  listMembers(orgId: string): Promise<OrgMemberRecord[]>;
  /** 加成员。已是成员时幂等返回既有关系（不覆盖角色） */
  addMember(orgId: string, userId: string, role: 'owner' | 'member'): Promise<OrgMemberRecord>;
  /** 移除成员。返回是否真的移除了 */
  removeMember(orgId: string, userId: string): Promise<boolean>;
  /** 成员关系查询：单个 (orgId, userId) */
  findMembership(orgId: string, userId: string): Promise<OrgMemberRecord | null>;
  delete(id: string): Promise<boolean>;
}

export interface Repos {
  users: AdminUserRepo;
  refreshTokens: RefreshTokenRepo;
  transfers: TransferRepo;
  resetTokens: PasswordResetRepo;
  invites: InviteRepo;
  reports: ReportRepo;
  settings: SettingsRepo;
  /** 中转存储的后台配置（单行；无记录 = 跟随部署配置） */
  storageSettings: StorageSettingRepo;
  banners: BannerRepo;
  /** 桌面客户端公告（后台 → 客户端，匿名只读拉取） */
  clientNotices: ClientNoticeRepo;
  assets: SiteAssetRepo;
  /** 个人访问令牌（B 组：开放 API） */
  pats: PatRepo;
  /** 设备在场（B 组：网页版同网设备列表） */
  presence: PresenceRepo;
  /** 审计外送配置（C 组） */
  auditWebhooks: AuditWebhookRepo;
  /** 审计外送投递队列（C 组 outbox） */
  auditDeliveries: AuditDeliveryRepo;
  /** 本地持久化审计事件（NEW-3：不依赖下游 webhook 的本地一份） */
  auditEvents: AuditEventRepo;
  /** Web Push 浏览器订阅 */
  pushSubscriptions: PushSubscriptionRepo;
  /** 组织空间（团队传文件） */
  orgs: OrgRepo;
  driver: 'memory' | 'prisma';
  /** 健康检查用：仓储是否可读写 */
  ping(): Promise<boolean>;
}
