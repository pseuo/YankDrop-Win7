import type {
  BannerFormat,
  BannerSlot,
  BannerTone,
  FileMeta,
  LanNetworkFingerprint,
  PatScope,
  RecentRecipient,
  ReportStatus,
  SiteMode,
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
  create(input: Omit<UserRecord, 'id' | 'createdAt' | 'disabledAt' | 'canUploadPermanent'>): Promise<UserRecord>;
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
  create(
    record: Omit<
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
    > & {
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
    },
  ): Promise<TransferRecord>;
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
   */
  sumRelayBytesForUser(userId: string, nowIso: string): Promise<number>;

  /* ── 后台：分页检索与聚合（都必须下推到数据库）── */
  /** 后台分页检索，带 total */
  search(query: TransferListQuery, nowIso: string): Promise<TransferRepoPage>;
  /** 看板聚合（一次算完，避免前端拉全表自己统计） */
  overview(nowIso: string): Promise<TransferOverviewAggregate>;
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

export interface Repos {
  users: AdminUserRepo;
  refreshTokens: RefreshTokenRepo;
  transfers: TransferRepo;
  resetTokens: PasswordResetRepo;
  invites: InviteRepo;
  reports: ReportRepo;
  settings: SettingsRepo;
  banners: BannerRepo;
  assets: SiteAssetRepo;
  /** 个人访问令牌（B 组：开放 API） */
  pats: PatRepo;
  /** 设备在场（B 组：网页版同网设备列表） */
  presence: PresenceRepo;
  driver: 'memory' | 'prisma';
  /** 健康检查用：仓储是否可读写 */
  ping(): Promise<boolean>;
}
