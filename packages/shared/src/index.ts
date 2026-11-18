/**
 * YankDrop 前后端共享契约。
 * 所有跨端类型都从这里出，避免前后端各写一份。
 */
import { z } from 'zod';

/* ─────────────── 枚举 ─────────────── */

export const TransferMode = z.enum(['lan', 'relay']);
export type TransferMode = z.infer<typeof TransferMode>;

export const TransferStatus = z.enum([
  'pending', // 已创建，等待接收方
  'connecting', // 正在打洞 / 建立直连
  'transferring', // 传输中
  'completed', // 完成
  'expired', // 中转过期
  'failed', // 打洞失败且降级失败
  'canceled', // 发送方取消
]);
export type TransferStatus = z.infer<typeof TransferStatus>;

export const TransferDirection = z.enum(['outbound', 'inbound']);
export type TransferDirection = z.infer<typeof TransferDirection>;

/**
 * 账号来源。
 *
 * 三者共用同一套配额 / 审计 / 封禁逻辑，区别只在「凭证从哪来」：
 * - member：邮箱 + 密码自己注册
 * - guest：邀请码或组织域名白名单换来的身份，有到期时间
 * - anon：没有凭证，由「IP + UA + 自然日」哈希成影子账号，额度随日重置
 *
 * 为什么匿名也算账号：配额按账号算是一条硬承诺。给匿名单独造一套计数器，
 * 就等于每加一条通道维护一份额度表，而「谁在用服务器」这件事再也说不清。
 */
export const UserKind = z.enum(['member', 'guest', 'anon']);
export type UserKind = z.infer<typeof UserKind>;

/* ─────────────── 保留期（上传时长限制）─────────────── */

/**
 * 可选的保留时长（小时）。
 *
 * 为什么是**固定档位**而不是「随便填一个数」：
 * 保留时长直接对应服务器要占用多久的磁盘与带宽，是成本决策。
 * 让用户填 0.5 小时或 10000 小时，等于把配额闸门交给使用者自己定；
 * 档位化之后，「谁占用了多久」在后台是一组可比较的桶，而不是一堆噪音数字。
 *
 * 顺序即界面顺序：从短到长，最后才是「永久」（仅特权账号可见）。
 */
export const RETENTION_OPTION_HOURS = [1, 3, 6, 12, 24, 36, 48, 168] as const;
export type RetentionHours = (typeof RETENTION_OPTION_HOURS)[number];

/** 默认保留时长：6 小时。老用户什么都不选时就是它，与引入本功能前一致 */
export const DEFAULT_RETENTION_HOURS = 6;

/**
 * 单次续约的固定时长：3 小时，不可指定。
 *
 * 不可指定的原因：续约是「再给一次机会」，不是「重新选一个保留期」。
 * 一旦允许指定，用户会把续约当成绕过档位限制的入口（选 1 小时再续 168 小时），
 * 档位就白设了。固定 3 小时 + 只能续一次，上限是封死的。
 */
export const RENEWAL_HOURS = 3;

/** 每个传输最多续约次数。1 = 只能续一次 */
export const MAX_RENEWALS = 1;

/** 档位的中文标签（界面直接渲染，避免各处各写一份）*/
export function retentionLabel(hours: number | null): string {
  if (hours === null) return '永久保存';
  /**
   * 24 小时以上一律用「天」，不足一天才用「小时」。
   *
   * 为什么不能一半小时一半天：档位是 1/3/6/12/24/36/48/168，
   * 曾经 24、36、48 显示成「小时」而 168 显示成「7 天」——
   * 同一排按钮里出现两种口径，用户得先心算 36 小时到底是一天半还是两天，
   * 才能和旁边的「7 天」比较。单位统一之后，「哪个更长、长多少」是看一眼的事。
   *
   * 不是整天的一律写成「X 天 Y 小时」（36 → 1 天 12 小时），**不用小数**：
   * 「1.5 天」要心算才知道是 36 小时，而「1 天 12 小时」直接就是答案；
   * 并且一排按钮里混进小数时，会让人以为这一档和别的档不是一个量纲
   * （其他档都是整数，只有它带小数点）。代价只是按钮略宽一点。
   */
  if (hours < 24) return `${hours} 小时`;

  const days = Math.floor(hours / 24);
  const rest = hours - days * 24;
  if (rest === 0) return `${days} 天`;
  return `${days} 天 ${rest} 小时`;
}

/** 保留期是否在允许的档位内（服务端校验用，前端也用它过滤展示）*/
export function isRetentionOption(hours: number): boolean {
  return (RETENTION_OPTION_HOURS as readonly number[]).includes(hours);
}

/* ─────────────── 核心实体 ─────────────── */

export const UserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  displayName: z.string(),
  createdAt: z.string(),
  /** 账号来源，见 UserKind */
  kind: UserKind.default('member'),
  /** guest 账号的失效时刻；member / anon 为 null */
  expiresAt: z.string().nullable().default(null),
  /**
   * 是否允许上传「永久保存」的文件。
   *
   * 后台按账号逐个授予（见 /api/admin/users/:id）。
   * 默认 false —— 普通账号只能在固定档位里选，永久是一条显式的特权。
   */
  canUploadPermanent: z.boolean().default(false),
});
export type User = z.infer<typeof UserSchema>;

/**
 * 文件元数据。
 *
 * `path` 是目录传输（U5）带出来的**相对路径**，例如 `src/lib/api.ts`。
 * 空字符串 = 没有目录结构，与旧数据天然兼容：单文件下载与打包都退化成用 name。
 *
 * 服务端只把它当不透明字符串透传给接收方，绝不拿它拼服务端路径——
 * 真正的落盘发生在浏览器（下载后由用户选目录），越界段在客户端就被清掉了。
 * 但打包下载时会用它做 zip 条目名，所以仍然要在入口处剪掉 `..` 与绝对路径。
 */
/**
 * 端到端加密元数据（E2E）。
 *
 * 只出现在「中转 + 设了提取码」的链接上：字节在**离开浏览器之前**就加密了，
 * 服务器存的是密文，运维看不到文件名以外的内容。
 *
 * salt 与 noncePrefix 是**公开**的（服务器当然看得到）——它们不是秘密：
 * 密钥由「提取码 + salt」派生，服务器没有提取码就算不出密钥。
 * noncePrefix 与分片序号拼成 12 字节 nonce，保证同一密钥下 nonce 不重复。
 */
export const FileEncMetaSchema = z.object({
  alg: z.literal('aes-gcm'),
  /** base64：PBKDF2 的盐（每文件一个） */
  salt: z.string(),
  /** base64：8 字节随机前缀（每文件一个） */
  noncePrefix: z.string(),
  /** 明文分片大小；密文分片 = 12（nonce）+ 本值 + 16（GCM 认证标签） */
  chunkSize: z.number().int().positive(),
  /** 原文件大小（明文）——界面显示的是它，不是密文大小 */
  plainSize: z.number().int().nonnegative(),
});
export type FileEncMeta = z.infer<typeof FileEncMetaSchema>;

export const FileMetaSchema = z.object({
  name: z.string(),
  size: z.number().int().nonnegative(),
  mime: z.string(),
  path: z.string().max(1024).default(''),
  /** 端到端加密元数据；没有它就是明文文件 */
  enc: FileEncMetaSchema.optional(),
});
export type FileMeta = z.infer<typeof FileMetaSchema>;

/**
 * 发件备注的字数上限（A2）。
 *
 * 200 是「一句话」的量级：够写「这是第三版，覆盖上一版，用第 2 页的结论」，
 * 又不足以变成一篇正文——一旦允许长文本，收件页就得设计「展开/收起」，
 * 而这条需求本身只是给机器生成的 counterpartLabel 补上一句人话。
 */
export const NOTE_MAX_LENGTH = 200;

/* ─────────────── 端到端校验结果（A4）─────────────── */

/**
 * 单个文件的摘要记录。
 *
 * `sha256` 是**客户端算出来的**，服务端不参与计算也不核验——
 * 直传的字节根本不经过服务器，这是「不落盘」的必然代价（见规格「已知边界」）。
 * 因此这里存的是「双方各自声称的摘要」，展示时必须标明来源，
 * 不能让用户以为这是服务器盖章认定的事实。
 */
export const TransferVerifyFile = z.object({
  /** 文件在清单里的序号，用于对齐两侧记录 */
  index: z.number().int().nonnegative(),
  name: z.string(),
  size: z.number().int().nonnegative().default(0),
  sha256: z.string().min(32).max(128),
});
export type TransferVerifyFile = z.infer<typeof TransferVerifyFile>;

/**
 * 一侧（发送方或接收方）的校验结论。
 *
 * 两侧分开存而不是只存一个「最终结论」，因为它们在时间上不同步：
 * 接收方算完摘要发过去、发送方比对完才回结论，中间任何一环断了，
 * 真实情况就是「只有一侧有数据」。把它压成一个字段就只能撒谎。
 */
export const TransferVerifySide = z.object({
  /** verified=摘要在两侧一致；failed=不一致；skipped=这一步没做成 */
  outcome: z.enum(['verified', 'failed', 'skipped']),
  files: z.array(TransferVerifyFile).default([]),
  reportedAt: z.string(),
});
export type TransferVerifySide = z.infer<typeof TransferVerifySide>;

export const TransferVerifyMismatch = z.object({
  index: z.number().int().nonnegative(),
  name: z.string(),
  senderDigest: z.string().nullable().default(null),
  receiverDigest: z.string().nullable().default(null),
});
export type TransferVerifyMismatch = z.infer<typeof TransferVerifyMismatch>;

/**
 * 一条传输的校验汇总。
 *
 * 两侧都可以为 null：直传没做校验（skipped）时可能就是空的，
 * 中转根本不走这套（字节经服务器，完整性由分片与大小保证）。
 * 界面必须能渲染「本次未做校验」，而不是把空当成成功——
 * 规格里那句「`skipped` 不等于成功」在数据层就落在这个 null 上。
 */
export const TransferVerifySummary = z.object({
  sender: TransferVerifySide.nullable().default(null),
  receiver: TransferVerifySide.nullable().default(null),
  /** 两侧摘要不一致的明细；只有 failed 时才有内容 */
  mismatches: z.array(TransferVerifyMismatch).default([]),
});
export type TransferVerifySummary = z.infer<typeof TransferVerifySummary>;

/** 客户端上报校验结论的请求体（直传两端都可用） */
export const TransferVerifyInput = z.object({
  outcome: z.enum(['verified', 'failed', 'skipped']),
  files: z.array(TransferVerifyFile).max(500).default([]),
  mismatches: z.array(TransferVerifyMismatch).max(200).default([]),
});
export type TransferVerifyInput = z.infer<typeof TransferVerifyInput>;

/**
 * 常用收件人（A5）。
 *
 * 只从**本人**的历史记录里聚合，不建全局通讯录：
 * 通讯录是社交产品的东西，这里只需要「上次发给谁」这个便利。
 * 也因此它只回邮箱与次数，不回昵称——我们没有对方的昵称，
 * 编一个出来就等于承认存在一个我们其实没有的身份库。
 */
export const RecentRecipient = z.object({
  email: z.string(),
  /** 最近一次投递的时刻，用于排序 */
  lastUsedAt: z.string(),
  /** 投给这个邮箱的次数，界面可据此标「常用」 */
  sendCount: z.number().int().nonnegative(),
});
export type RecentRecipient = z.infer<typeof RecentRecipient>;

/** 常用收件人回填的条数上限：够用了，多了就是一份通讯录 */
export const RECENT_RECIPIENTS_LIMIT = 8;

/* ─────────────── 载荷类型：文件 / 文本（B 组）─────────────── */

/**
 * 一次传输里装的是什么。
 *
 * 为什么不是「再建一个 text 表」：文本快传复用的是**同一条传输链路**——
 * 同一个房间概念、同一套保留档、同一套取件回执、同一套审计与配额。
 * 拆表等于把这些全部复制一份，然后两份迟早走偏（一边支持续约、一边不支持）。
 *
 * 差别只在「字节从哪来」：
 * - file：元数据是文件名 + 大小 + 路径，字节走 WebRTC / 分片上传
 * - text：只有一段字符串，由服务端直接下发（它本来就是落库的）
 */
export const TransferKind = z.enum(['file', 'text']);
export type TransferKind = z.infer<typeof TransferKind>;

export const TRANSFER_KIND_LABEL: Record<TransferKind, string> = {
  file: '文件',
  text: '文本',
};

/**
 * 文本载荷的长度上限（字符数）。
 *
 * 32 KiB 而不是「随便写」：文本走的是 JSON 元数据通道，
 * 而元数据接口的 bodyLimit 是 1 MiB（见 app.ts）。
 * 定在 32 KiB 是给「代码片段 / 报错日志 / 一长串 URL」留足余量，
 * 同时明确它不是「传大段文档」的通道——那种东西应该当文件传。
 */
export const TEXT_MAX_LENGTH = 32 * 1024;

/**
 * 文本载荷的校验。
 *
 * 三条约束：
 * 1. 长度上限（见上）
 * 2. **不允许空串**：空白文本发过去，对方打开只看到一片白，
 *    那是比报错更让人困惑的失败
 * 3. 不做任何内容形态推断（不判断是不是 URL、是不是代码）：
 *    那是展示层的事，存的时候原样保存，才能保证「发什么收到什么」
 */
export const TextPayload = z
  .string()
  .max(TEXT_MAX_LENGTH, `文本最多 ${TEXT_MAX_LENGTH} 个字符`)
  .refine((v) => v.trim().length > 0, { message: '文本不能为空' });

export const TransferSchema = z.object({
  id: z.string(),
  code: z.string(), // 接收码，用于零安装收件链接
  direction: TransferDirection,
  mode: TransferMode,
  status: TransferStatus,
  /** 仅限局域网直传：true 时禁止降级中转、禁止跨网接收（局域网房间用） */
  lanOnly: z.boolean().default(false),
  /**
   * 这次装的是文件还是文本（B 组：剪贴板快传）。
   *
   * 默认 'file' 是为了与全部存量记录天然兼容：它们是文件，
   * 而那时还没有「文本」这个概念。
   */
  kind: TransferKind.default('file'),
  /**
   * 文本载荷。kind='text' 时才有值，否则恒为 null。
   *
   * 它**由服务端直接下发**（文本本来就落在库里），所以不需要分片、
   * 不需要上传进度、也不需要「字节是否经过服务器」这套讨论。
   */
  text: z.string().nullable().default(null),
  files: z.array(FileMetaSchema),
  /**
   * 文件条目数。
   *
   * 与 files.length 冗余是刻意的：设了提取码且未解锁时 files 为空，
   * 但这个数字必须照常给出——否则收件页连「有 3 个文件」都说不出来，
   * 对方根本不知道值不值得去要提取码。
   */
  fileCount: z.number().int().nonnegative().default(0),
  totalBytes: z.number().int().nonnegative(),
  transferredBytes: z.number().int().nonnegative(),
  counterpartLabel: z.string(), // 对方展示名，如 "ASUS-ROG(同网)" / "外网用户"
  createdAt: z.string(),
  expiresAt: z.string().nullable(), // 仅中转有值，直传为 null
  completedAt: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  /**
   * 取件回执：第一次被下载的时刻。
   *
   * 「传完了」和「对方拿到了」是两件事。completed 只说明字节到位，
   * 没有这个字段时，发送方只能等到过期才发现对方没取、只能重传一次。
   */
  firstDownloadedAt: z.string().nullable().optional(),
  /** 取件次数。用于识别「同一份文件被反复拉取」这类异常 */
  downloadCount: z.number().int().nonnegative().default(0),
  /** 打洞失败降级到中转的时刻；null = 从未降级 */
  degradedAt: z.string().nullable().optional(),
  /** 降级原因（ice-failed / timeout / dtls-failed 等），供失败归因统计 */
  degradeReason: z.string().nullable().optional(),

  /* ── 链接第二道保护（U6）── */
  /**
   * 是否设了提取码。**提取码本身永不下发**，只回这个布尔。
   * 8 位接收码靠不可猜测，但公网部署后链接会被转发、会被日志留存，
   * 一道「知道链接」之外的额外验证是合规项，不是体验优化。
   */
  hasPin: z.boolean().default(false),
  /** 未解锁时为 true：此时 files 为空，只有 fileCount / totalBytes 可见 */
  locked: z.boolean().default(false),
  /** 下载次数上限；null = 不限。达上限后链接转为不可下载但记录仍可审计 */
  maxDownloads: z.number().int().positive().nullable().default(null),
  /** 到期前提醒已发出的时刻；null = 还没提醒 */
  notifiedAt: z.string().nullable().optional(),
  /** 发送方主动续期过的次数，供配额审计（续期占用服务器资源，必须留痕） */
  extendedCount: z.number().int().nonnegative().default(0),

  /* ── 保留期（上传时长限制）── */
  /**
   * 本传输的保留时长（小时）。null = 永久（仅特权账号可选）。
   *
   * 与 expiresAt 冗余是刻意的：
   * - expiresAt 是一个绝对时刻，界面要显示「还剩几小时」得自己算；
   * - retentionHours 说明「当初选的是哪一档」，续约与后台统计都按档位看。
   * 两者不一致时以 expiresAt 为准（它才是清理任务的真相）。
   */
  retentionHours: z.number().int().positive().nullable().default(null),
  /**
   * 是否明确选了「永久保存」。
   *
   * 不能只看 expiresAt === null 或 retentionHours === null：
   * 直传记录两者都可能是 null，但它不是永久，只是「没有保留期这个维度」。
   * 界面要区分「永久保存」与「不适用」，就必须有这个显式标记。
   */
  permanent: z.boolean().default(false),
  /** 还能否续约：只有中转、未过期、且未用掉续约次数时为 true。服务端算好下发 */
  canRenew: z.boolean().default(false),
  /** 续约一次固定加多少小时（UI 直接显示「再续 N 小时」，不要自己写死数字） */
  renewalHours: z.number().int().positive().default(RENEWAL_HOURS),
  /** 发送方的账号来源：界面据此标注「匿名发送」，也是配额维度的展示入口 */
  senderKind: UserKind.default('member'),

  /* ── 发件备注（A2）── */
  /**
   * 用户自己写的一句话留言。
   *
   * 与 counterpartLabel 的分工：那个是**机器生成**的对端标签
   * （「ASUS-ROG（同网）」/「外网接收方」），用来回答「这条是从哪来的」；
   * note 是**人写的**，用来回答「这是第几版、要不要覆盖上一版」。
   * 两者不能合并：把用户输入塞进 counterpartLabel 会让审计字段变成自由文本，
   * 后台按对端检索时立刻失效。
   */
  note: z.string().nullable().default(null),

  /* ── 定向链接（A1）── */
  /**
   * 只允许指定收件人取件。
   *
   * 默认 false：规格的硬承诺是「零安装接收，打开链接就能收」，
   * 定向是**可选增强**，打开它就意味着对方必须先登录一次。
   * 因此这个开关只能由发送方在建单时显式勾选，服务端不做任何默认推断。
   */
  recipientOnly: z.boolean().default(false),
  /**
   * 收件邮箱。**只对发送方下发**。
   *
   * 对普通（bearer）链接，把收件邮箱回给任何拿到链接的人都是泄露——
   * 链接会被转发、会留在浏览器历史里。所以服务端只在
   * 「查看者就是发送方」时才带这个字段，其余情况恒为 null。
   */
  recipientEmail: z.string().nullable().default(null),

  /* ── 端到端校验（A4）── */
  /**
   * 两侧的 sha256 摘要与结论。null = 本次没有校验记录。
   *
   * 界面必须区分三种情况，不能把 null 当成功：
   * - 有记录且 verified：明确说「已核对一致」
   * - 有记录且 failed：给出不一致的文件与双方摘要
   * - 无记录 / skipped：明确说「本次未做校验」
   */
  verify: TransferVerifySummary.nullable().default(null),
});
export type Transfer = z.infer<typeof TransferSchema>;

/* ─────────────── 请求 / 响应 ─────────────── */

export const RegisterInput = z.object({
  email: z.string().email('请输入有效邮箱'),
  password: z.string().min(8, '密码至少 8 位'),
  displayName: z.string().min(1, '请填写昵称').max(32, '昵称过长'),
});
export type RegisterInput = z.infer<typeof RegisterInput>;

export const LoginInput = z.object({
  email: z.string().email('请输入有效邮箱'),
  password: z.string().min(1, '请输入密码'),
});
export type LoginInput = z.infer<typeof LoginInput>;

const CreateTransferInputBase = z.object({
  /**
   * 文件清单。文本快传时为**空数组**，因此这里不做 min(1)——
   * 「至少有一个文件」这条规则被挪到下面的 superRefine 里，
   * 与「或者有一段文本」一起判定。否则纯文本请求会被
   * 一条与它无关的报错（「至少需要一个文件」）拦下来。
   *
   * `.default([])` 是必需的，不只是方便：纯文本请求不会带 files 字段，
   * 而 zod 的 array 对 undefined 是**报错**而不是空数组——
   * 少了这个默认值，「只发一段文字」这个最基本的用法直接 400。
   */
  files: z.array(FileMetaSchema).max(50, '单次最多 50 个文件').default([]),
  recipientEmail: z.string().email().optional(),
  preferDirect: z.boolean().default(true),
  /**
   * 仅限同网：为 true 时服务端强制 lan 模式，且拒绝降级中转。
   * 语义是「不是同一个局域网就传不了」，绝不允许悄悄改走服务器。
   */
  lanOnly: z.boolean().default(false),

  /* ── 链接第二道保护（U6）── */
  /**
   * 提取码：4–12 位。为 null / 省略表示不设。
   *
   * 为什么不做成「必填」：内部同事互传时多一步验证就是多一步摩擦，
   * 而这条需求的定位是「公网部署后可选的合规项」。默认关闭、按需开启。
   */
  pin: z.string().min(4, '提取码至少 4 位').max(12, '提取码最多 12 位').optional(),
  /** 下载次数上限；null / 省略 = 不限 */
  maxDownloads: z.number().int().positive().max(1000).optional(),

  /* ── 目录传输（U5）── */
  /**
   * 目录条目数上限。与 max(50) 分开：目录递归后条目天然多，
   * 但把 50 这个手选上限一起抬高，会让「手选 50 个」的保护形同虚设。
   * 真正的上限由服务端 MAX_ENTRIES_PER_TRANSFER 裁决，这里只是传输前的形状校验。
   */
  maxEntries: z.number().int().positive().optional(),

  /* ── 保留期（上传时长限制）── */
  /**
   * 期望的保留时长（小时）。省略 = 服务端默认档（6 小时）。
   *
   * 只接受固定档位（RETENTION_OPTION_HOURS）；传别的值服务端直接 400，
   * 而不是「就近取整」——静默改写用户的选择，比拒绝更难解释。
   *
   * 用 `permanent: true` 而不是 `retentionHours: null` 表达永久：
   * 「没填」和「明确要永久」是两件完全不同的事，前者是默认档，
   * 后者需要账号具备 canUploadPermanent 权限，服务端必须能区分。
   */
  retentionHours: z.number().int().positive().optional(),
  /** 要求永久保存（需账号具备权限，否则 403）。与 lanOnly 一样是显式意图 */
  permanent: z.boolean().default(false),

  /* ── 发件备注（A2）── */
  /**
   * 一句话留言。省略 / 空串 = 不留言。
   *
   * 上限 200 字，且服务端会再 trim 一次：前端 maxLength 只是体验，
   * 用 curl 打进来的超长文本必须在边界处就被拒。
   */
  note: z.string().max(NOTE_MAX_LENGTH, `留言最多 ${NOTE_MAX_LENGTH} 字`).optional(),

  /* ── 定向链接（A1，默认关闭）── */
  /**
   * 只允许指定收件人取件。**必须同时给出 recipientEmail**。
   *
   * 为什么绑定邮箱而不是账号 id：发送方只知道对方的邮箱（也可能对方还没注册）。
   * 收件人第一次登录后由 acceptByCode 把 recipientUserId 补上，
   * 两条路（先注册 / 后注册）都能走通。
   */
  recipientOnly: z.boolean().default(false),

  /* ── 文本快传（B 组：剪贴板）── */
  /**
   * 传一段文本而不是文件。
   *
   * **files 与 text 二选一**，由下面的 superRefine 强制：
   * 两者都给会让「这条到底传了什么」在审计里变成两个答案，
   * 而两者都不给等于建了一个空房间。
   *
   * 为什么允许 text 与 lanOnly 同时为 false（即走中转）：
   * 文本极小（≤32 KiB），走服务器比打洞快得多，而它的磁盘成本可忽略。
   * 这里刻意**不**为文本单独放开配额——同一套配额模型，只是用量趋近于零。
   */
  text: TextPayload.optional(),
});

/**
 * 「文件 xor 文本」这道门。
 *
 * 三条规则，顺序即优先级：
 * 1. 两者都有 → 拒。一条记录只有一个 kind，同时给两种载荷会让
 *    「它到底传了什么」在审计里变成两个答案。
 * 2. 两者都没有 → 拒。那是建了一个没有内容的房间，对方打开一片空白。
 * 3. 定向链接（recipientOnly）配文本 → 拒。定向的门禁按邮箱判，
 *    而文本常用来发「一句话 + 一个链接」，对方往往还没注册，
 *    两者叠在一起会让这条通道变得谁也走不通。
 */
export const CreateTransferInput = CreateTransferInputBase.superRefine((value, ctx) => {
  const hasFiles = value.files.length > 0;
  const hasText = typeof value.text === 'string' && value.text.trim().length > 0;

  if (hasFiles && hasText) {
    ctx.addIssue({
      code: 'custom',
      path: ['text'],
      message: '一次只能传「文件」或「文本」中的一种',
    });
    return;
  }
  if (!hasFiles && !hasText) {
    ctx.addIssue({
      code: 'custom',
      path: ['files'],
      message: '请至少提供一个文件，或一段文本',
    });
    return;
  }
  if (hasText && value.recipientOnly) {
    ctx.addIssue({
      code: 'custom',
      path: ['recipientOnly'],
      message: '文本快传不支持「只给指定收件人」：它常用于发一句还没注册的人也能看的话',
    });
  }
});
export type CreateTransferInput = z.infer<typeof CreateTransferInput>;

/* ─────────────── 定向链接的取件通行证（A1）─────────────── */

/**
 * 取件通行证：定向链接（recipientOnly）的收件人，凭它才能下载。
 *
 * 为什么需要它，而不是直接用登录令牌：
 * 中转下载走的是**浏览器原生下载**（`<a download>`），那条路带不上
 * `Authorization` 头——服务端拿不到任何身份，只能从 URL 里读。
 * 所以必须有一个「可以放进 query string」的短时凭证。
 *
 * 三条约束，缺一条这个设计就不成立：
 * 1. **必须有 TTL 且很短**：URL 会进浏览器历史、反代日志、Referer。
 * 2. **必须绑定单条接收码**：拿到 pass 只能取这一条，不能横向取别人的。
 * 3. **不能当登录令牌用**：独立 audience，前台令牌域一律不认它，
 *    与 `lanPass` 是同一种隔离思路（加密层隔离，不是路由里加 if）。
 */
export const RECEIVE_PASS_TTL_MINUTES = 15;
export const RECEIVE_PASS_AUDIENCE = 'yankdrop-receive';
export const RECEIVE_PASS_QUERY = 'pass';

export const ReceivePassIssue = z.object({
  /** 放进下载 URL 的 `?pass=` */
  pass: z.string(),
  expiresAt: z.string(),
});
export type ReceivePassIssue = z.infer<typeof ReceivePassIssue>;

/**
 * 定向链接的准入视图（匿名可读）。
 *
 * 未通过准入的人**只看得到这一条**，连文件名都没有。
 * 为什么需要这个接口而不是让前端自己猜：收件页必须先知道
 * 「这条链接要不要我先登录」，否则只能先弹一个登录框再解释原因——
 * 那种顺序会让「零安装接收」的用户以为产品坏了。
 */
export const ReceiveGate = z.object({
  /** 这条链接是否限定收件人 */
  recipientOnly: z.boolean(),
  /** 当前访问者是否已通过准入（登录且邮箱匹配，或持有有效 pass） */
  allowed: z.boolean(),
  /** 未通过时的原因码，供前端选文案；allowed 时为 null */
  reason: z.enum(['login-required', 'not-recipient']).nullable().default(null),
});
export type ReceiveGate = z.infer<typeof ReceiveGate>;

/* ── 提交提取码解锁（U6）── */
export const UnlockTransferInput = z.object({
  pin: z.string().min(1, '请输入提取码').max(32),
});
export type UnlockTransferInput = z.infer<typeof UnlockTransferInput>;

/* ── 续约（U3 改版：固定 3 小时 + 只能续一次）── */
/**
 * 续约请求体。**刻意是空的**。
 *
 * 旧版允许传 hours，结果续期变成了「重新选一个保留期」的入口：
 * 选 1 小时档再续 24 小时，档位限制就形同虚设。
 * 现在时长由服务端固定（RENEWAL_HOURS），次数也由客户端之外的
 * extendedCount 裁定，调用方只需要说「我要续」这一件事。
 *
 * 仍保留一个可选 hours 字段是**过渡期兼容**：老前端（或脚本）会带
 * `{ hours: 6 }`，直接 400 会让它们从「续期成功」变成「续期坏了」。
 * 该字段被忽略，服务端一律按 RENEWAL_HOURS 计算。
 */
export const ExtendTransferInput = z.object({
  /** @deprecated 已忽略：时长由服务端固定为 RENEWAL_HOURS */
  hours: z.number().int().positive().max(720).optional(),
});
export type ExtendTransferInput = z.infer<typeof ExtendTransferInput>;

export const AuthResponse = z.object({
  user: UserSchema,
  accessToken: z.string(),
  accessTokenExpiresAt: z.string(),
});
export type AuthResponse = z.infer<typeof AuthResponse>;

export const RouteProbeResult = z.object({
  mode: TransferMode,
  rttMs: z.number().nullable(),
  reason: z.string(),
  /** 同网判断依据：stun=STUN 反射地址一致；subnet=网段兜底；none=无法判断 */
  basis: z.enum(['stun', 'subnet', 'none']).default('none'),
  /** 探测到的公网出口 IP（STUN 反射地址），仅用于判断是否同一 NAT 出口 */
  publicIp: z.string().nullable().default(null),
});
export type RouteProbeResult = z.infer<typeof RouteProbeResult>;

/* ─────────────── 中转分片上传 ─────────────── */

/** 单个文件的续传状态：客户端据此跳过已上传分片 */
export const RelayFileState = z.object({
  index: z.number().int().nonnegative(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  chunkSize: z.number().int().positive(),
  totalChunks: z.number().int().nonnegative(),
  /** 已落盘的分片序号（从 1 开始），升序 */
  receivedParts: z.array(z.number().int().positive()),
  storedBytes: z.number().int().nonnegative(),
  completed: z.boolean(),
});
export type RelayFileState = z.infer<typeof RelayFileState>;

/** 整个传输的续传快照 */
export const RelayStatus = z.object({
  code: z.string(),
  files: z.array(RelayFileState),
  /** 是否所有文件都已落盘 */
  ready: z.boolean(),
});
export type RelayStatus = z.infer<typeof RelayStatus>;

export const RELAY_CHUNK_SIZE = 8 * 1024 * 1024;
/** 直传 DataChannel 单帧字节数：64 KiB 在全部浏览器上都安全 */
export const DIRECT_CHUNK_SIZE = 64 * 1024;

/* ------------------------------------------------------------------ *
 * 媒体类型与在线预览
 * ------------------------------------------------------------------ */

/**
 * 预览支持的类型 → MIME。**前端与 API 共用这一张表**。
 *
 * 为什么要共用而不是各写一份：前端按它决定「要不要显示预览按钮」，
 * API 按它决定「要不要下发字节 / 用哪个 Content-Type」。
 * 两边一旦不一致，用户会看到按钮点了是 415，或者 Safari 拿到一个
 * 标着 application/octet-stream 的 HEIC 而拒绝渲染——两种都很难自查。
 *
 * 为什么以扩展名为准而不是信客户端的 `File.type`：
 * Chrome 根本不认识 .heic，`File.type` 是空串，落库后 mime 为空，
 * 于是「iPhone 拍的照片」恰好是最容易漏掉预览的那一类。扩展名反而是稳的。
 *
 * 刻意**不含 SVG**：SVG 可内联脚本，而本站是「别人发文件给你」的场景，
 * 以 inline 方式渲染对方的 SVG 等于在自己域名下执行对方的脚本。
 * 也刻意不含 PDF / 文档：那些支持预览就等于绕开「预览不计下载次数」的口径。
 */
export const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  // APNG 是 PNG 的动画扩展，通用 MIME 就是 image/png：浏览器按 PNG 解码器
  // 自然播放动画。写成 image/apng 反而会让部分老浏览器不认而退回下载。
  apng: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
};

export type MediaKind = 'image' | 'video';

/** 取小写扩展名（不含点）；无扩展名返回空串。只看路径最后一段 */
export function mediaExtOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** 推断 MIME：扩展名优先，其次客户端给的 mime，最后 octet-stream */
export function inferMediaMime(name: string, mime?: string | null): string {
  const byExt = MEDIA_MIME_BY_EXT[mediaExtOf(name)];
  if (byExt) return byExt;
  const trimmed = mime?.trim() ?? '';
  return trimmed !== '' ? trimmed : 'application/octet-stream';
}

/** 这个文件能否预览；能则返回按图片还是视频处理 */
export function mediaKindOf(name: string, mime?: string | null): MediaKind | null {
  const byExt = MEDIA_MIME_BY_EXT[mediaExtOf(name)];
  if (byExt) return byExt.startsWith('video/') ? 'video' : 'image';
  // 扩展名不在表里才看 mime；svg 明确排除，理由见 MEDIA_MIME_BY_EXT 的注释
  const t = mime?.toLowerCase() ?? '';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('image/') && !t.includes('svg')) return 'image';
  return null;
}

/** HEIC / HEIF：浏览器基本都解不了，前端要拉 WASM 解码器 */
export function isHeifMedia(name: string, mime?: string | null): boolean {
  const ext = mediaExtOf(name);
  if (ext === 'heic' || ext === 'heif') return true;
  if (ext !== '') return false;
  const t = mime?.toLowerCase() ?? '';
  return t === 'image/heic' || t === 'image/heif' || t === 'image/heic-sequence';
}

/** 仅 JPEG 才有「尾部塞一段 MP4」的动态照片形态 */
export function isJpegMedia(name: string, mime?: string | null): boolean {
  const ext = mediaExtOf(name);
  if (ext === 'jpg' || ext === 'jpeg') return true;
  if (ext !== '') return false;
  return (mime?.toLowerCase() ?? '') === 'image/jpeg';
}

/** 服务端准入：能否为这个文件下发预览字节 */
export function isPreviewableMedia(name: string, mime?: string | null): boolean {
  return mediaKindOf(name, mime) !== null;
}
/** 兼容旧名：默认保留档（6 小时），实际档位见 RETENTION_OPTION_HOURS */
export const RELAY_TTL_HOURS = DEFAULT_RETENTION_HOURS;

/** 统一错误响应体，前端只依赖这个结构 */
export const ApiErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/* ─────────────── 局域网房间 ─────────────── */

/**
 * 一端的网络指纹。
 * - publicIp：STUN 反射地址（客户端自报，可能被伪造，只作为交叉证据）
 * - localIps：内网候选地址（同上）
 * 服务端还会独立观察 req.ip（真实来源地址），那才是主证据。
 */
export const LanNetworkFingerprint = z.object({
  localIps: z.array(z.string().max(64)).max(16).default([]),
  publicIp: z.string().max(64).nullable().default(null),
});
export type LanNetworkFingerprint = z.infer<typeof LanNetworkFingerprint>;

/** 局域网房间的公开视图：不含文件名，没通过校验的人看不到内容 */
export const LanRoom = z.object({
  code: z.string(),
  status: TransferStatus,
  hostLabel: z.string(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  createdAt: z.string(),
  expiresAt: z.string(),
  /** 接收方是否已通过同网校验（发送方据此开始推流） */
  guestVerified: z.boolean(),
  /** 房间一旦建立就强制同网，永远不会有中转分支 */
  lanOnly: z.literal(true),
});
export type LanRoom = z.infer<typeof LanRoom>;

export const LanJoinResult = z.object({
  allowed: z.boolean(),
  /** server-ip = 服务端看到同一出口；stun = STUN 反射地址一致；lan-ip = 内网地址完全相同 */
  basis: z.enum(['server-ip', 'stun', 'lan-ip', 'none']),
  detail: z.string(),
  /** 短时通行证：凭它才能读元数据、进信令房间。被拒绝时为空串 */
  pass: z.string(),
  passExpiresAt: z.string().nullable(),
  room: LanRoom,
  /** 只有 allowed 为 true 时才带文件名；被拒绝时为空数组 */
  files: z.array(FileMetaSchema),
});
export type LanJoinResult = z.infer<typeof LanJoinResult>;

export const CreateLanRoomInput = z.object({
  files: z
    .array(FileMetaSchema)
    .min(1, '至少需要一个文件')
    .max(50, '单次最多 50 个文件'),
  /** 发送方昵称，用于在接收端展示「谁给你的」 */
  label: z.string().max(32).default('本机'),
  /** 发送方自报网络指纹，与服务端观察值一起构成同网证据 */
  fingerprint: LanNetworkFingerprint.default({ localIps: [], publicIp: null }),
});
export type CreateLanRoomInput = z.infer<typeof CreateLanRoomInput>;

export const LanRoomCreated = z.object({
  room: LanRoom,
  /** 传输记录 id，仅返回给建房者（发送方靠它推进状态） */
  transferId: z.string(),
  /** 服务端按 PUBLIC_ORIGIN 拼出的加入链接（跨网可打开，但会被同网校验拦住） */
  joinUrl: z.string(),
});
export type LanRoomCreated = z.infer<typeof LanRoomCreated>;

export const JoinLanRoomInput = z.object({
  fingerprint: LanNetworkFingerprint.default({ localIps: [], publicIp: null }),
});
export type JoinLanRoomInput = z.infer<typeof JoinLanRoomInput>;

/** 通行证有效期：够完成一次握手即可，不做长期凭证 */
export const LAN_PASS_TTL_MINUTES = 30;
/** 房间存活时间：局域网直传不落盘，房间只是「见个面」的凭据 */
export const LAN_ROOM_TTL_HOURS = 2;

export const LAN_PASS_HEADER = 'x-lan-pass';

/* ─────────────── 同网判定（前后端共用同一份实现） ─────────────── */

export interface LanEndpoint {
  /** 服务端观察到的来源地址（权威证据） */
  serverIp: string | null;
  /** 客户端自报的 STUN 反射地址 */
  publicIp: string | null;
  /** 客户端自报的内网候选地址 */
  localIps: string[];
}

export interface LanVerdict {
  allowed: boolean;
  basis: 'server-ip' | 'stun' | 'lan-ip' | 'none';
  detail: string;
}

/** 统一 IP 形态：去掉 IPv6 的 zone 与 IPv4-mapped 前缀，避免同一地址两副面孔 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = raw.trim().toLowerCase();
  const zone = ip.indexOf('%');
  if (zone > 0) ip = ip.slice(0, zone);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // 去掉 IPv4 端口（req.ip 在个别代理下会带端口）
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4) ip = v4[1]!;
  if (ip.startsWith('[') && ip.includes(']')) {
    ip = ip.slice(1, ip.indexOf(']'));
  }
  return ip.length > 0 ? ip : null;
}

export function isIpv6(ip: string): boolean {
  return ip.includes(':');
}

/** 判断私网 IPv4（10/8、172.16/12、192.168/16） */
export function isPrivateV4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** IPv6 的私网语义：链路本地 fe80::/10 与唯一本地 fc00::/7 */
export function isPrivateV6(ip: string): boolean {
  if (!isIpv6(ip)) return false;
  const head = ip.split(':')[0]?.toLowerCase() ?? '';
  if (head === 'fe80' || head === 'fe8' || head === 'fe9' || head === 'fea' || head === 'feb') {
    return true;
  }
  const first = parseInt(head, 16);
  return !Number.isNaN(first) && first >= 0xfc00 && first <= 0xfdff;
}

/**
 * 同一 IPv4 子网判断（按 /24）。
 *
 * 只在**服务端观察到的来源地址**之间使用，这一点很关键：
 * 如果服务端看到两个客户端都是 192.168.1.x，说明它们真的接在服务端所在的那条链路上，
 * 前缀匹配在此语境下是可靠证据。文档里被否掉的前缀匹配，说的是客户端自报的 host candidate
 * ——那才是「两台不相干的机器都恰好是 192.168.1.x」的误判来源。
 */
export function sameSubnetV4(a: string, b: string): boolean {
  if (!isPrivateV4(a) || !isPrivateV4(b)) return false;
  return a.split('.').slice(0, 3).join('.') === b.split('.').slice(0, 3).join('.');
}

/** IPv6 按 /64 比较：一个局域网通常就是一个 /64 前缀 */
export function samePrefixV6(a: string, b: string): boolean {
  if (!isIpv6(a) || !isIpv6(b)) return false;
  const norm = (ip: string) => ip.split(':').filter(Boolean).slice(0, 4).join(':');
  return norm(a) === norm(b);
}

/**
 * 同网判定。
 *
 * 先说清「同网」在两种部署下的真实含义，这决定了判据：
 *
 * A. 服务端自己也在这片局域网里（自建 / 内网部署）
 *    → 服务端看到的来源地址是两台设备的**内网地址**，它们不同，但同一网段。
 *    所以「地址相等」在这里是错的判据，正确判据是「同网段」。
 *
 * B. 服务端在公网，两端都在各自的 NAT 后面
 *    → 同一片局域网的两台设备共用同一个出口，服务端看到的是**相同**的公网地址。
 *    此时「地址相等」正是同网的证据。
 *
 * 两种情形合起来就是：两端来源地址相等（同一出口）**或**都属于服务端可见的同一私网网段。
 * 其余情况一律拒绝——包括「都是公网但地址不同」和「一个私网一个公网」。
 *
 * 只有当服务端完全拿不到来源地址时，才退回客户端自报的 STUN / 内网地址，
 * 并在文案里标注这是弱证据。这样即便有人伪造自报字段，也不会影响正常部署下的判定。
 */
export function judgeLanMatch(host: LanEndpoint, guest: LanEndpoint): LanVerdict {
  const hostServer = normalizeIp(host.serverIp);
  const guestServer = normalizeIp(guest.serverIp);
  const hostStun = normalizeIp(host.publicIp);
  const guestStun = normalizeIp(guest.publicIp);

  const hostLocal = new Set(
    host.localIps.map((ip) => normalizeIp(ip)).filter((ip): ip is string => ip !== null),
  );
  const sharedLocal = guest.localIps
    .map((ip) => normalizeIp(ip))
    .filter((ip): ip is string => ip !== null)
    .filter((ip) => isPrivateV4(ip) && hostLocal.has(ip));

  /* ── 强证据：服务端自己的观察 ── */
  if (hostServer && guestServer) {
    // ① 同一个出口地址：可能是同一台机器，也可能是同一 NAT 后的两台设备
    if (hostServer === guestServer) {
      return {
        allowed: true,
        basis: 'server-ip',
        detail: `服务端看到两端同一个出口 ${hostServer}，确认在同一局域网`,
      };
    }

    // ② 两端都在同一网段 → 同一片局域网
    //    IPv4 用 /24（家用/办公网段惯例）；IPv6 用 /64（一个子网就是一个 /64）
    if (isPrivateV4(hostServer) && isPrivateV4(guestServer) && sameSubnetV4(hostServer, guestServer)) {
      return {
        allowed: true,
        basis: 'server-ip',
        detail: `两端都在同一网段（${hostServer} / ${guestServer}），确认在同一局域网`,
      };
    }
    if (isIpv6(hostServer) && isIpv6(guestServer)) {
      if (samePrefixV6(hostServer, guestServer)) {
        return {
          allowed: true,
          basis: 'server-ip',
          detail: `两端处在同一个 IPv6 前缀（/64），确认在同一局域网`,
        };
      }
      return {
        allowed: false,
        basis: 'none',
        detail: `两端的 IPv6 前缀不同（${hostServer} / ${guestServer}），不是同一个局域网`,
      };
    }

    // ③ 有服务端证据且明确不同 → 直接拒绝，不再拿自报字段翻案
    const mixed = isPrivateV4(hostServer) !== isPrivateV4(guestServer);
    return {
      allowed: false,
      basis: 'none',
      detail: mixed
        ? `一端在服务端所在局域网（${hostServer}），另一端来自外网（${guestServer}），不是同一个局域网`
        : `服务端看到的地址不在同一网段（${hostServer} / ${guestServer}），不是同一个局域网`,
    };
  }

  /* ── 弱证据：服务端信息缺失时退回自报地址 ── */
  if (hostStun && guestStun && hostStun === guestStun) {
    return {
      allowed: true,
      basis: 'stun',
      detail: `两端自报的反射地址一致（${hostStun}），判定同网`,
    };
  }
  if (sharedLocal.length > 0) {
    return {
      allowed: true,
      basis: 'lan-ip',
      detail: `两端存在完全一致的内网地址（${sharedLocal[0]}），判定同网`,
    };
  }
  if (hostStun && guestStun && hostStun !== guestStun) {
    return {
      allowed: false,
      basis: 'none',
      detail: `两端反射地址不同（${hostStun} / ${guestStun}），不是同一个局域网`,
    };
  }

  return {
    allowed: false,
    basis: 'none',
    detail: '拿不到可比对的网络证据，无法确认在同一局域网',
  };
}

/* ─────────────── 常量与工具 ─────────────── */

export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * 中转配额的前端默认值。
 *
 * 权威值在服务端（`RELAY_MAX_*` 环境变量），这里只是给 UI 一个「提前预警」用的
 * 参考量级：与其让用户传到 90% 才被拒，不如在选文件时就提示。
 * 两者不一致时以服务端为准——服务端拒绝的文案才是最终裁决。
 */
export const RELAY_QUOTA_DEFAULTS = {
  /** 单文件中转上限 */
  maxFileSize: 2 * 1024 * 1024 * 1024,
  /** 单房间（一次传输）总量上限 */
  maxRoomBytes: 10 * 1024 * 1024 * 1024,
} as const;

export const TRANSFER_STATUS_LABEL: Record<TransferStatus, string> = {
  pending: '待接收',
  connecting: '正在打通',
  transferring: '传输中',
  completed: '已完成',
  expired: '已过期',
  failed: '失败',
  canceled: '已取消',
};

export const TRANSFER_MODE_LABEL: Record<TransferMode, string> = {
  lan: '局域网直传',
  relay: '服务器中转',
};

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  return `${value.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatRelativeTime(iso: string, now = Date.now()): string {
  const diff = now - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString('zh-CN');
}

export function formatRemaining(expiresAt: string | null, now = Date.now()): string {
  if (!expiresAt) return '直传无期限';
  const left = new Date(expiresAt).getTime() - now;
  if (left <= 0) return '已过期';
  const totalMin = Math.floor(left / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;

  /**
   * 超过一天按「天 + 小时」说，且**先四舍五入到整点**再拆天。
   *
   * 阈值必须和 retentionLabel 对齐（24 小时），否则会自相矛盾：
   * 选了「2 天」档的记录，剩余时间却显示「47 小时 59 分后销毁」——
   * 用户看到两个不同的数，会怀疑自己选错了档。
   *
   * 为什么必须取整而不是直接向下拆：
   * 一条 2 天档的记录刚建好时，剩余其实是 47 小时 59 分（几毫秒已经过去）。
   * 直接向下拆会说成「1 天 23 小时后销毁」，和旁边的「保留档 2 天」依然对不上——
   * 差的那 1 小时会让人以为文件被提前扣了时间。
   * 取整到最近整点后，刚建单正好读作「2 天后销毁」，与档位完全一致。
   *
   * 不足一天时保留分钟：这时候分钟是有用信息（「还剩 2 小时 40 分」
   * 能让人判断要不要现在催对方），而「1 天 23 小时」里的分钟只是噪音。
   */
  const roundedHours = Math.round(totalMin / 60);
  if (roundedHours >= 24) {
    const d = Math.floor(roundedHours / 24);
    const rest = roundedHours % 24;
    return rest > 0 ? `${d} 天 ${rest} 小时后销毁` : `${d} 天后销毁`;
  }
  return h > 0 ? `${h} 小时 ${m} 分后销毁` : `${m} 分后销毁`;
}

/* ─────────────── 后台管理（apps/admin）─────────────── */

/**
 * 后台是**独立登录**，不复用前台账号体系。
 *
 * 为什么：前台是「谁都能注册」的产品入口，后台是「只有运维能进」的控制面。
 * 两者共用一个令牌域，就等于把「注册一个账号」变成「拿到后台门票的第一步」。
 * 因此后台令牌有独立的 audience、独立的密钥派生、独立的有效期，
 * 前台令牌拿到后台接口上一律 401，反之亦然。
 */
export const AdminLoginInput = z.object({
  email: z.string().min(1, '请输入账号'),
  password: z.string().min(1, '请输入密码'),
});
export type AdminLoginInput = z.infer<typeof AdminLoginInput>;

export const AdminIdentity = z.object({
  email: z.string(),
  /** 令牌过期时刻，前端据此提前提示重新登录 */
  expiresAt: z.string(),
});
export type AdminIdentity = z.infer<typeof AdminIdentity>;

export const AdminSession = z.object({
  token: z.string(),
  identity: AdminIdentity,
});
export type AdminSession = z.infer<typeof AdminSession>;

/** 后台传输记录视图：比前台的 Transfer 多出「谁发给谁」与服务端持有的事实 */
export const AdminTransfer = z.object({
  id: z.string(),
  code: z.string(),
  senderId: z.string(),
  senderEmail: z.string().nullable(),
  senderName: z.string().nullable(),
  recipientEmail: z.string().nullable(),
  recipientUserId: z.string().nullable(),
  /** 只允许指定收件人取件（A1）。后台要能看出「这条不是 bearer 链接」 */
  recipientOnly: z.boolean().default(false),
  /** 用户自己写的留言（A2）。后台与导出都要能看，审计才完整 */
  note: z.string().nullable().default(null),
  mode: TransferMode,
  status: TransferStatus,
  lanOnly: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  fileNameSample: z.array(z.string()),
  totalBytes: z.number().int().nonnegative(),
  transferredBytes: z.number().int().nonnegative(),
  counterpartLabel: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** 取件回执（见 TransferSchema 同名字段） */
  firstDownloadedAt: z.string().nullable(),
  downloadCount: z.number().int().nonnegative(),
  /** 打洞失败降级时刻与原因；用于「降级率」与失败归因 */
  degradedAt: z.string().nullable(),
  degradeReason: z.string().nullable(),
  /** 保留档（小时）；null = 永久保存（后台授予特权后上传的） */
  retentionHours: z.number().int().positive().nullable().default(null),
  /** 是否明确选了「永久保存」（区别于直传的「没有保留期这个概念」） */
  permanent: z.boolean().default(false),
});
export type AdminTransfer = z.infer<typeof AdminTransfer>;

export const AdminUser = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  createdAt: z.string(),
  /** 封禁时刻；null = 正常 */
  disabledAt: z.string().nullable(),
  /** 该账号未过期的中转占用字节 */
  relayBytesInUse: z.number().int().nonnegative(),
  transferCount: z.number().int().nonnegative(),
  activeSessionCount: z.number().int().nonnegative(),
  /**
   * 是否允许上传「永久保存」的文件。
   *
   * 后台逐个账号授予。这是**特权**而不是默认能力：
   * 永久保存等于无限期占用服务器，只有明确知道「这个人是自己人」时才开。
   */
  canUploadPermanent: z.boolean().default(false),
});
export type AdminUser = z.infer<typeof AdminUser>;

/**
 * 后台改用户状态。
 *
 * 两个字段都可选、都表示「这次要改成什么」：
 * `disabled` 与 `canUploadPermanent` 互不影响，一次请求只改传了的那个，
 * 避免「授予永久权限时顺手把人解封了」这种不想要的副作用。
 */
export const UpdateAdminUserInput = z.object({
  /** 停用 / 恢复账号 */
  disabled: z.boolean().optional(),
  /** 授予 / 收回「永久保存」权限 */
  canUploadPermanent: z.boolean().optional(),
});
export type UpdateAdminUserInput = z.infer<typeof UpdateAdminUserInput>;

export const AdminSessionRow = z.object({
  id: z.string(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type AdminSessionRow = z.infer<typeof AdminSessionRow>;

export const AdminUserDetail = z.object({
  user: AdminUser,
  sessions: z.array(AdminSessionRow),
  recentTransfers: z.array(AdminTransfer),
});
export type AdminUserDetail = z.infer<typeof AdminUserDetail>;

/** 统一分页外壳：total 是「符合条件的全部条数」，不是当前页长度 */
export const Paged = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    items: z.array(item),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  });

export const AdminTransferPage = Paged(AdminTransfer);
export type AdminTransferPage = z.infer<typeof AdminTransferPage>;

export const AdminUserPage = Paged(AdminUser);
export type AdminUserPage = z.infer<typeof AdminUserPage>;

/**
 * 漏斗与成功率。
 *
 * 这里每一个比率都由服务端一次算完并原样下发，而不是把分子分母丢给前端做除法：
 * - 分母的定义（「发起」算不算被取消的、「成功」算不算已取件）是口径问题，
 *   口径必须只有一份，散到前端就等于每个页面各有一套口径；
 * - 前端拿到 rate 就直接显示，不会出现「这个页面 63%、那个页面 62.4%」。
 */
export const AdminFunnel = z.object({
  /** 注册 → 至少发起过一次传输的账号占比 */
  activation: z.object({
    registeredUsers: z.number().int().nonnegative(),
    activatedUsers: z.number().int().nonnegative(),
    rate: z.number().nonnegative(),
  }),
  /** 发起 → 完成（按通道拆分）：分母是该通道的全部发起量 */
  successByMode: z.object({
    lan: z.object({
      started: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      rate: z.number().nonnegative(),
    }),
    relay: z.object({
      started: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      rate: z.number().nonnegative(),
    }),
    overall: z.object({
      started: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      rate: z.number().nonnegative(),
    }),
  }),
  /**
   * 打洞失败降级率 = 曾降级的记录 / (曾降级 + 一直是直传的记录)。
   *
   * 这是「省服务器钱」这个卖点的健康度：降级率越高，
   * 说明有越多本可以不上服务器的流量最终上了服务器。
   * 分母刻意不含一开始就判为中转的记录——那些根本没尝试打洞，算进来会把指标稀释成噪声。
   */
  degradation: z.object({
    attemptedDirect: z.number().int().nonnegative(),
    degraded: z.number().int().nonnegative(),
    rate: z.number().nonnegative(),
  }),
  /** 失败原因分布：errorMessage 归一化后按次数降序，取前 10 */
  failureReasons: z.array(
    z.object({
      reason: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
  /** 完成 → 实际被取件 */
  pickup: z.object({
    completed: z.number().int().nonnegative(),
    pickedUp: z.number().int().nonnegative(),
    rate: z.number().nonnegative(),
  }),
});
export type AdminFunnel = z.infer<typeof AdminFunnel>;

/** 按天的中转字节趋势（成本视图）与阈值告警 */
export const AdminCost = z.object({
  /** 每天新增中转字节（按创建日切桶），用于看成本是在涨还是在降 */
  dailyRelayBytes: z.array(
    z.object({
      date: z.string(),
      relayBytes: z.number().nonnegative(),
      relayTransfers: z.number().int().nonnegative(),
    }),
  ),
  /** 阈值配置与当前水位 */
  guard: z.object({
    /** 全局中转占用告警阈值（0 = 未开启） */
    globalWarnBytes: z.number().nonnegative(),
    /** 单账号占用告警阈值（0 = 未开启） */
    userWarnBytes: z.number().nonnegative(),
    /** 当前全局占用相对阈值的百分比；阈值为 0 时为 null */
    globalUsagePercent: z.number().nonnegative().nullable(),
    /** 已越线的账号数（按 userWarnBytes 判定） */
    breachedUsers: z.number().int().nonnegative(),
    status: z.enum(['ok', 'warn', 'critical', 'disabled']),
  }),
});
export type AdminCost = z.infer<typeof AdminCost>;

/** 看板数据：一次取全，避免前端拼十几个请求 */
export const AdminOverview = z.object({
  generatedAt: z.string(),
  transfers: z.object({
    total: z.number().int().nonnegative(),
    last24h: z.number().int().nonnegative(),
    last7d: z.number().int().nonnegative(),
    byStatus: z.record(TransferStatus, z.number().int().nonnegative()),
    byMode: z.record(TransferMode, z.number().int().nonnegative()),
    /** 局域网房间（lanOnly）数量，用于区分「房间」与「普通传输」 */
    lanRooms: z.number().int().nonnegative(),
  }),
  bytes: z.object({
    /** 全部记录声明的总字节 */
    declaredTotal: z.number().int().nonnegative(),
    /** 当前未过期中转占用的字节（= 真实磁盘/S3 压力） */
    relayInUse: z.number().int().nonnegative(),
    /** 直传声称字节：服务端不核验，只作展示 */
    lanClaimed: z.number().int().nonnegative(),
  }),
  users: z.object({
    total: z.number().int().nonnegative(),
    disabled: z.number().int().nonnegative(),
    last24h: z.number().int().nonnegative(),
    activeSessions: z.number().int().nonnegative(),
  }),
  quota: z.object({
    maxFileSize: z.number().int().nonnegative(),
    maxRoomBytes: z.number().int().nonnegative(),
    maxUserBytes: z.number().int().nonnegative(),
    /** 中转占用最高的账号，用于发现「谁在把服务器当网盘」 */
    topUsers: z.array(
      z.object({
        userId: z.string(),
        email: z.string().nullable(),
        displayName: z.string().nullable(),
        relayBytes: z.number().int().nonnegative(),
      }),
    ),
  }),
  /** 最近 7 天每天的新建传输数（按本地日期切桶） */
  daily: z.array(
    z.object({
      date: z.string(),
      transfers: z.number().int().nonnegative(),
      relay: z.number().int().nonnegative(),
      lan: z.number().int().nonnegative(),
    }),
  ),
  /** 漏斗与成功率（O1） */
  funnel: AdminFunnel,
  /** 成本趋势与阈值告警（O3） */
  cost: AdminCost,
  /** 触达通道状态：未配置 SMTP 时前端据此隐藏「发通知」相关入口 */
  channels: z.object({
    email: z.boolean(),
  }),
  /** 内容合规：待处理举报数（运营每天第一眼要看的数） */
  moderation: z.object({
    openReports: z.number().int().nonnegative(),
  }),
});
export type AdminOverview = z.infer<typeof AdminOverview>;

/** 系统状态：只读，不接受前端写入任何一项 */
export const AdminSystem = z.object({
  app: z.object({
    env: z.string(),
    uptimeSeconds: z.number(),
    nodeVersion: z.string(),
    now: z.string(),
  }),
  repository: z.object({
    driver: z.string(),
    ready: z.boolean(),
  }),
  storage: z.object({
    driver: z.string(),
    /** 对象存储供应商 id（local 为 null）：amazon / aliyun-oss / tencent-cos / qiniu / s3-compatible */
    provider: z.string().nullable(),
    /** 供应商中文名（local 为 null），健康卡直接展示 */
    providerLabel: z.string().nullable(),
    ready: z.boolean(),
    detail: z.string().nullable(),
  }),
  expiryIndex: z.object({
    backend: z.string(),
    available: z.boolean(),
    size: z.number().int().nonnegative(),
  }),
  config: z.object({
    trustProxy: z.boolean(),
    publicOrigin: z.string().nullable(),
    corsOrigins: z.array(z.string()),
    /** 默认保留档（小时） */
    relayTtlHours: z.number(),
    /** 当前开放的保留档位（小时，升序）：运维据此确认「最长能选到几天」 */
    retentionOptions: z.array(z.number().int().positive()).default([]),
    /** 续约一次固定加多少小时 */
    renewalHours: z.number().int().positive().default(RENEWAL_HOURS),
    maxFileSize: z.number().int().nonnegative(),
    maxFilesPerTransfer: z.number().int().nonnegative(),
    authRateLimitPerMin: z.number().int().nonnegative(),
    globalRateLimitPerMin: z.number().int().nonnegative(),
    accessTtl: z.string(),
    refreshTtlDays: z.number().int().nonnegative(),
    redisConfigured: z.boolean(),
    s3Configured: z.boolean(),
  }),
});
export type AdminSystem = z.infer<typeof AdminSystem>;

/** 后台用的筛选参数：与分页一起走 query string，服务端负责把它下推到 SQL */
export const ADMIN_PAGE_SIZES = [10, 20, 50, 100] as const;
export const ADMIN_DEFAULT_PAGE_SIZE = 20;

/* ─────────────── 账号自助（忘记密码 / 邀请注册）─────────────── */

/**
 * 忘记密码：发起重置。
 *
 * 这个接口**永远返回成功**，无论邮箱是否存在。
 * 返回「该邮箱未注册」等于把接口变成免费的账号枚举器——
 * 而攻击者本来只需要一个邮箱列表就能筛出这家公司有哪些人。
 */
export const ForgotPasswordInput = z.object({
  email: z.string().email('请输入有效邮箱'),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordInput>;

export const ResetPasswordInput = z.object({
  token: z.string().min(16, '重置链接无效'),
  password: z.string().min(8, '密码至少 8 位'),
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordInput>;

/** 重置令牌有效期：够点开邮件、输完新密码即可，不留长期入口 */
export const PASSWORD_RESET_TTL_MINUTES = 30;

/** 修改密码（已登录） */
export const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1, '请输入当前密码'),
  newPassword: z.string().min(8, '密码至少 8 位'),
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordInput>;

/* ─────────────── 账号自助（U7）─────────────── */

/** 修改昵称。邮箱不在可改范围内（见 UserRepo.setDisplayName 的说明） */
export const UpdateProfileInput = z.object({
  displayName: z.string().min(1, '请填写昵称').max(32, '昵称过长'),
});
export type UpdateProfileInput = z.infer<typeof UpdateProfileInput>;

/**
 * 注销账号。
 *
 * 要求二次输入邮箱作为确认：注销会连带删除全部传输记录与会话，
 * 点一下就删掉是不可接受的——手滑与「我确定」之间必须有一道明确的动作。
 */
export const DeleteAccountInput = z.object({
  /** 二次确认：必须与当前账号邮箱完全一致（忽略大小写） */
  confirmEmail: z.string().email('请输入账号邮箱以确认'),
});
export type DeleteAccountInput = z.infer<typeof DeleteAccountInput>;

/**
 * 个人数据导出（U7）。
 *
 * 只有「属于你」的部分：账号信息、你发起的传输、你的登录会话。
 * 不含他人发给你的文件名详情之外的任何第三方信息——
 * 数据导出是「我有权拿到我的数据」，不是「我有权看到别人的数据」。
 */
export const UserDataExport = z.object({
  exportedAt: z.string(),
  account: z.object({
    id: z.string(),
    email: z.string(),
    displayName: z.string(),
    createdAt: z.string(),
  }),
  sessions: z.array(
    z.object({
      id: z.string(),
      userAgent: z.string().nullable(),
      ip: z.string().nullable(),
      createdAt: z.string(),
      expiresAt: z.string(),
    }),
  ),
  transfers: z.array(TransferSchema),
  /** 明确告知导出范围，避免用户以为「没导出就是没有」 */
  note: z.string(),
});
export type UserDataExport = z.infer<typeof UserDataExport>;

/** 邀请注册：带邀请码的注册表单 */
export const InviteRegisterInput = RegisterInput.extend({
  /**
   * 邀请码。这里必须自定义 message：默认的 zod 文案是英文
   * （"expected string, received undefined"），而这是**注册页第一个会撞到的错误**，
   * 让人对着一句英文报错猜发生了什么，是最没必要的摩擦。
   */
  inviteCode: z
    .string('请填写邀请码')
    .min(4, '邀请码至少 4 位')
    .max(64, '邀请码过长'),
});
export type InviteRegisterInput = z.infer<typeof InviteRegisterInput>;

export const Invite = z.object({
  id: z.string(),
  code: z.string(),
  /** 承诺的邮箱：非空时只有这个邮箱能用（一对一邀请） */
  email: z.string().nullable(),
  /** 剩余可用次数；null = 不限（内部通用码） */
  maxUses: z.number().int().nonnegative().nullable(),
  usedCount: z.number().int().nonnegative(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  createdBy: z.string().nullable(),
  revokedAt: z.string().nullable(),
  /** 是否仍然可用：服务端算好，避免前端各自拼条件 */
  usable: z.boolean(),
});
export type Invite = z.infer<typeof Invite>;

export const CreateInviteInput = z.object({
  email: z.string().email().optional(),
  maxUses: z.number().int().positive().max(1000).optional(),
  ttlHours: z.number().int().positive().max(24 * 365).optional(),
});
export type CreateInviteInput = z.infer<typeof CreateInviteInput>;

/* ─────────────── 内容合规（O4）─────────────── */

/**
 * 内容举报 / 问题反馈 / 发送方申诉。
 *
 * 为什么让**接收方**举报，而不是只做后台巡检：
 * 文件是瞬时的（6 小时销毁），后台巡检看到的是元数据，看不到内容；
 * 唯一能判断「这东西不该传」的人是打开它的那个人。
 *
 * 为什么把一张表扩成三种「票据」而不是各建一张表：
 * 三者共享同一批字段（关联传输、分类、说明、联系邮箱、处理状态、处置备注），
 * 差别只在**分诊口径**与**处置动作**：举报要下架、反馈要修、申诉要恢复。
 * 拆成三张表会让「待处理队列」在后台变成三个页面，而运维想知道的是
 * 「今天有多少条要我处理」，不是一个类型一条流水线。
 */

/** 票据类型：举报内容 / 反馈问题 / 申诉处置 */
export const ReportKind = z.enum(['report', 'feedback', 'appeal']);
export type ReportKind = z.infer<typeof ReportKind>;

export const REPORT_KIND_LABEL: Record<ReportKind, string> = {
  report: '内容举报',
  feedback: '问题反馈',
  appeal: '发送方申诉',
};

/** 一句话说明每一类在后台的处置动作，避免运维把「复议」当成「下架」 */
export const REPORT_KIND_ACTION_HINT: Record<ReportKind, string> = {
  report: '核实后下架内容并删除服务器实体',
  feedback: '定位故障，必要时重传或调整配置',
  appeal: '复议原处置：成立则恢复传输，驳回则维持下架',
};

/**
 * 分类枚举。
 *
 * 单独提成枚举而不是从 ReportTransferInput 里 `z.infer<...>['category']` 反推：
 * 反推写法会让「定义」和「引用」耦合在同一个文件的两个位置，
 * 后台类型（AdminReport）需要这个分类时就得依赖前面的声明顺序。
 *
 * 三类共用 `other`：它在库里是历史值（最早的举报只有 5 个分类），
 * 拆成 report-other / feedback-other / appeal-other 会让存量行的标签查不到，
 * 而 kind 已经能消除歧义。
 */
export const ReportCategory = z.enum([
  /* 举报：内容违规 */
  'illegal',
  'malware',
  'phishing',
  'copyright',
  /* 反馈：传输/文件本身有问题 */
  'download-failed',
  'file-corrupt',
  'content-mismatch',
  'expired-early',
  /* 申诉：发送方对被下架有异议 */
  'not-violation',
  'authorized-use',
  'malicious-report',
  /* 三类共用 */
  'other',
]);
export type ReportCategory = z.infer<typeof ReportCategory>;

/**
 * 每一类票据有哪些分类可选。
 *
 * 前端据此渲染分类按钮，后端据同一张表校验「分类与类型是否匹配」——
 * 只有一份定义，就不会出现「前端能选、后端拒收」这种最难排查的组合。
 */
export const REPORT_KIND_CATEGORIES: Record<ReportKind, readonly ReportCategory[]> = {
  report: ['illegal', 'malware', 'phishing', 'copyright', 'other'],
  feedback: ['download-failed', 'file-corrupt', 'content-mismatch', 'expired-early', 'other'],
  appeal: ['not-violation', 'authorized-use', 'malicious-report', 'other'],
};

export function categoriesForKind(kind: ReportKind): readonly ReportCategory[] {
  return REPORT_KIND_CATEGORIES[kind];
}

export const ReportTransferInput = z
  .object({
    /**
     * 票据类型。默认 report 是为了**兼容**：老前端与既有脚本只发 category，
     * 那些请求全部是举报，凭空让它们失败等于拿兼容性换整洁。
     */
    kind: ReportKind.default('report'),
    /** 分类，用于后台分诊 */
    category: ReportCategory,
    /** 补充说明；不强制，但选 other 时应填 */
    detail: z.string().max(500).optional(),
    /** 提交人联系邮箱（可选，用于回复处理结果） */
    contactEmail: z.string().email().optional(),
  })
  .superRefine((value, ctx) => {
    /*
     * 分类必须属于该类型。
     *
     * 不校验的话，客户端可以把 `file-corrupt` 塞进一条「举报」里，
     * 后台就会按举报流程去下架一份只是传输时坏了字节的文件——
     * 用户以为自己在报故障，结果对方的内容被下架了。
     */
    if (!REPORT_KIND_CATEGORIES[value.kind].includes(value.category)) {
      ctx.addIssue({
        code: 'custom',
        path: ['category'],
        message: `该分类不属于「${REPORT_KIND_LABEL[value.kind]}」`,
      });
    }
  });
export type ReportTransferInput = z.infer<typeof ReportTransferInput>;

export const REPORT_CATEGORY_LABEL: Record<ReportCategory, string> = {
  illegal: '违法违规内容',
  malware: '疑似病毒 / 木马',
  phishing: '钓鱼或诈骗',
  copyright: '侵犯版权',
  'download-failed': '下载失败 / 打不开',
  'file-corrupt': '文件损坏或乱码',
  'content-mismatch': '内容和描述不符',
  'expired-early': '还没取就过期了',
  'not-violation': '内容本身不违规',
  'authorized-use': '用途正当 / 已获授权',
  'malicious-report': '被恶意举报',
  other: '其他',
};

export const ReportStatus = z.enum(['open', 'reviewing', 'resolved', 'rejected']);
export type ReportStatus = z.infer<typeof ReportStatus>;

export const REPORT_STATUS_LABEL: Record<ReportStatus, string> = {
  open: '待处理',
  reviewing: '处理中',
  resolved: '已处置',
  rejected: '已驳回',
};

/**
 * 收件页该显示哪些票据入口。
 *
 * 抽成纯函数放在 shared 而不是写在页面里，是因为它同时决定
 * **服务端允不允许**这次提交（见 transfer.routes 的同一判断）。
 * 前端藏起按钮、后端却照收，等于把「内部模式下不该出现举报」变成一条摆设规则。
 *
 * 三条规则各有理由：
 * - **举报只在 public 出现**：内部工具里没有「外部陌生人」这个角色，
 *   投诉走内部渠道更快；摆一个举报按钮反而像在暗示「这里可能有人害你」。
 * - **反馈永远出现**：内部员工也会遇到「下不下来 / 解压报错」，
 *   这些恰恰是最该被收集的场景，和模式无关。
 * - **申诉只给被下架的发送方**：它不是通用入口，而是「我的东西被撤了，我有话说」，
 *   出现在别人的收件页上毫无意义。
 */
export function availableTicketKinds(input: {
  mode: SiteMode;
  /** 该传输当前是否已被下架（canceled） */
  canceled: boolean;
  /** 当前访问者是不是这条传输的发送方 */
  isSender: boolean;
}): readonly ReportKind[] {
  const kinds: ReportKind[] = [];
  if (input.mode === 'public') kinds.push('report');
  kinds.push('feedback');
  /*
   * 申诉在**被下架之后**才出现，且只对发送方出现。
   *
   * 已经下架的记录仍要能被发送方访问到——否则「文件没了、连申诉入口也没了」，
   * 这条救济渠道就等于不存在。服务端 getById 对发送方是放行的，
   * 只有 getByCode 会挡（那是给收件人看的）。
   */
  if (input.canceled && input.isSender) kinds.push('appeal');
  return kinds;
}

/** 后台票据列表的一行（举报 / 反馈 / 申诉共用） */
export const AdminReport = z.object({
  id: z.string(),
  transferId: z.string(),
  transferCode: z.string(),
  /** 票据类型：决定后台显示哪套处置动作 */
  kind: ReportKind,
  category: ReportCategory,
  detail: z.string().nullable(),
  contactEmail: z.string().nullable(),
  status: ReportStatus,
  /** 提交时的来源地址，仅后台可见 */
  ip: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  /** 处置备注：封禁、驳回理由等 */
  resolution: z.string().nullable(),
  /**
   * 申诉指向的原举报 id。仅 kind=appeal 有值。
   *
   * 后台必须能一眼看到「他在为哪一条举报申辩」：
   * 只看申诉正文，运维得自己去翻传输记录才拼得出上下文。
   */
  appealOfId: z.string().nullable(),
  /** 关联传输的简况，后台一眼能判断要不要直接封 */
  transfer: z
    .object({
      senderEmail: z.string().nullable(),
      senderName: z.string().nullable(),
      status: TransferStatus,
      fileCount: z.number().int().nonnegative(),
      fileNameSample: z.array(z.string()),
      totalBytes: z.number().int().nonnegative(),
      createdAt: z.string(),
    })
    .nullable(),
});
export type AdminReport = z.infer<typeof AdminReport>;

export const AdminReportPage = Paged(AdminReport);
export type AdminReportPage = z.infer<typeof AdminReportPage>;

export const ResolveReportInput = z.object({
  status: ReportStatus,
  resolution: z.string().max(300).optional(),
  /** 顺手封禁发送方：一次操作把「这条内容」和「这个人」一起处理掉 */
  disableSender: z.boolean().default(false),
});
export type ResolveReportInput = z.infer<typeof ResolveReportInput>;

/**
 * 内容策略：哪些文件不允许上传。
 *
 * 只做**黑名单**而不是白名单，原因很直接：
 * 这是同事之间传文件的工具，白名单会拦掉一半正当用法（.fig、.sketch、.bak…），
 * 而黑名单只要覆盖住「可执行 + 脚本 + 宏」这几类，就能挡掉绝大多数真实风险。
 *
 * 服务端在**建房时**校验（拿扩展名 + 声明 MIME），不做落盘后扫描：
 * 分片流式写入、不落临时文件，是这套中转的前提。
 */
export const BLOCKED_EXTENSIONS = [
  // Windows 可执行
  '.exe', '.msi', '.msp', '.com', '.pif', '.scr', '.cpl', '.hta', '.msc',
  // 动态库 / 驱动
  '.dll', '.sys', '.drv', '.ocx', '.vxd',
  // 快捷方式与脚本宿主
  '.lnk', '.url', '.js', '.jse', '.vbs', '.vbe', '.wsf', '.wsh', '.ps1', '.psm1',
  '.bat', '.cmd', '.reg', '.inf',
  // 宏文档（Office 会在打开时执行）
  '.docm', '.dotm', '.xlsm', '.xltm', '.pptm', '.potm', '.ppam', '.sldm', '.xlam',
  // 磁盘镜像与虚拟机磁盘（常被用作载荷容器）
  '.iso', '.img', '.vhd', '.vhdx', '.vmdk',
  // Unix 可执行与安装包
  //
  // 这里刻意**不含 .bin**：它是大量正常文件的通用后缀（固件、模型权重、
  // 音色库、老式光盘镜像），拦掉它的误伤远大于收益——而误伤一次，
  // 用户就会开始怀疑「这个工具到底能不能用」，而不是「我传错了东西」。
  '.sh', '.run', '.app', '.deb', '.rpm', '.apk', '.jar',
] as const;

export type BlockedExtension = (typeof BLOCKED_EXTENSIONS)[number];

/** 单次传输里允许出现的可执行文件数量上限：0 表示一律不允许 */
export const MAX_BLOCKED_FILES = 0;

/**
 * 判断一个文件名是否命中黑名单。
 *
 * 只看**最后一段扩展名**，并把双扩展名（`invoice.pdf.exe`）交给最后一段判定——
 * 攻击者常用的正是这种伪装，所以不能因为「它看着像 pdf」就放行。
 */
export function isBlockedFileName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return false; // 没有扩展名：放行，交给其他规则
  const ext = lower.slice(dot);
  return (BLOCKED_EXTENSIONS as readonly string[]).includes(ext);
}

/** 供 UI 提示用的可读清单（太长时截断） */
export function blockedExtensionListText(max = 8): string {
  const head = BLOCKED_EXTENSIONS.slice(0, max).join('、');
  return BLOCKED_EXTENSIONS.length > max ? `${head} 等` : head;
}

/* ─────────────── 邮件通道状态 ─────────────── */

/**
 * 站点运行模式。
 *
 * 「公司内部工具」与「公网可注册服务」不是两套代码，而是同一套代码的两种姿态：
 * 同一个产品既要给内网同事用（免注册/邀请、不必谈合规），也可能要对外开放注册
 * （必须谈合规、必须能举报、必须有内容策略）。差别全部收敛到这一个开关上，
 * 而不是靠部署时改一堆环境变量各拼一份。
 *
 * 具体影响面（服务端据此判断，前端只跟着显示/隐藏入口）：
 * - internal：注册默认要求邀请码；举报入口隐藏（没有外部陌生人，投诉走内部渠道）；
 *   忘记密码仍可用（内网也有 SMTP relay）。
 * - public：注册可不需要邀请码；举报入口显示；内容黑名单与违规处置必须在位。
 *
 * 为什么存库而不是环境变量：这是**运营决策**，不是部署参数。
 * 环境变量改一次要重启加改 compose 文件，而"今天临时收紧注册"这种决定
 * 应该由运营在后台点一下就生效。环境变量保留为**初始值**（见 SITE_MODE），
 * 库里的记录一旦存在就以库为准。
 */
export const SiteMode = z.enum(['internal', 'public']);
export type SiteMode = z.infer<typeof SiteMode>;

export const SITE_MODE_LABEL: Record<SiteMode, string> = {
  internal: '公司内部工具',
  public: '公网可注册服务',
};

export const SITE_MODE_DESCRIPTION: Record<SiteMode, string> = {
  internal:
    '面向组织内部：注册默认需要邀请码，不展示对外举报入口。适合部署在内网或只给同事使用。',
  public:
    '面向公网：允许自助注册，展示内容举报入口。上线前请确认已配置 SMTP 与内容策略。',
};

/**
 * 运行时可改的设置（后台「系统设置」页）。
 *
 * 刻意只有这几项：可改的设置越多，「为什么行为变了」就越难追。
 * 每一项都必须满足两个条件才允许进来——
 * 1. 是运营决策，不是部署参数（端口、密钥这类留在环境变量里）
 * 2. 可以在不停机的情况下安全切换（会破坏进行中会话的选项不进）
 */
export const SiteSettings = z.object({
  mode: SiteMode,
  /** 注册是否需要邀请码（可覆盖模式默认值） */
  inviteRequired: z.boolean(),
  /** 是否允许匿名发送（不登录也能发，配额按影子账号算） */
  anonSendEnabled: z.boolean(),
  /** 最近一次修改时刻与操作人，用于审计「谁在什么时候改了策略」 */
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
});
export type SiteSettings = z.infer<typeof SiteSettings>;

export const UpdateSiteSettingsInput = z.object({
  mode: SiteMode.optional(),
  inviteRequired: z.boolean().optional(),
  anonSendEnabled: z.boolean().optional(),
});
export type UpdateSiteSettingsInput = z.infer<typeof UpdateSiteSettingsInput>;

/* ── 中转存储的后台配置 ─────────────────────────────── */

/** 对象存储供应商。s3-compatible = 标准 S3 协议（MinIO / Ceph 等自建后端） */
export const StorageProviderId = z.enum([
  'amazon',
  'aliyun-oss',
  'tencent-cos',
  'qiniu',
  's3-compatible',
]);
export type StorageProviderId = z.infer<typeof StorageProviderId>;

export const STORAGE_PROVIDER_LABEL: Record<StorageProviderId, string> = {
  amazon: '亚马逊 S3',
  'aliyun-oss': '阿里云 OSS',
  'tencent-cos': '腾讯云 COS',
  qiniu: '七牛 Kodo',
  's3-compatible': 'S3 兼容存储',
};

/**
 * 一条中转分片所在存储的「无密钥快照」。
 *
 * 建单时盖在 Transfer 上（storageRef）：之后后台切换存储，这条传输的
 * 上传 / 续传 / 下载 / 过期清理仍按快照路由到原存储，不会因为切换而失联。
 * 快照**永不携带密钥**——密钥按快照去「当前已知的存储配置」里匹配；
 * 匹配不上时给出明确报错，而不是静默 404。
 */
export const StorageRefSnapshot = z.object({
  driver: z.enum(['local', 's3']),
  provider: StorageProviderId.nullable().default(null),
  endpoint: z.string().nullable().default(null),
  bucket: z.string().nullable().default(null),
  region: z.string().nullable().default(null),
  forcePathStyle: z.boolean().nullable().default(null),
});
export type StorageRefSnapshot = z.infer<typeof StorageRefSnapshot>;

/**
 * 后台「对象存储」页的配置记录。
 *
 * `secretKey` **永不回显**（读取时只给 hasSecret 布尔）；
 * 更新时省略字段 = 保持不变，这由 UpdateStorageSettingInput 的可选性表达。
 * `source` 不落库：它是「当前生效的是后台配置还是部署配置」的推导值。
 */
export const AdminStorageSetting = z.object({
  driver: z.enum(['local', 's3']),
  provider: StorageProviderId.nullable(),
  endpoint: z.string().nullable(),
  bucket: z.string().nullable(),
  region: z.string().nullable(),
  /** 是否已配置 AccessKey（值本身不回显） */
  hasAccessKey: z.boolean(),
  /** 是否已配置 SecretKey（值本身不回显） */
  hasSecretKey: z.boolean(),
  forcePathStyle: z.boolean().nullable(),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
  /** 当前生效配置的来源：backend = 后台已保存并生效；env = 跟随部署环境变量 */
  source: z.enum(['backend', 'env']),
});
export type AdminStorageSetting = z.infer<typeof AdminStorageSetting>;

/** 后台「对象存储」页的完整视图：后台保存的配置 + 当前实际生效的是哪一套 */
export const AdminStorageView = z.object({
  /** 后台保存的配置；null = 后台没设置过（当前生效 = 部署配置） */
  saved: AdminStorageSetting.nullable(),
  /** 当前生效的存储（快照形态，无密钥） */
  active: StorageRefSnapshot.extend({
    source: z.enum(['backend', 'env']),
    /** 供应商中文名（local 为「服务器本地磁盘」），健康卡直接展示 */
    providerLabel: z.string().nullable(),
  }),
});
export type AdminStorageView = z.infer<typeof AdminStorageView>;

/**
 * 后台保存存储配置的入参。全部可选：
 * - 省略 = 这次不动它（尤其密钥：改别的字段不会把密钥清掉）
 * - driver='local' 表示「回到服务器本地磁盘」，其余云字段忽略
 * - driver='s3' 时 bucket 必须有值（含沿用已保存的），云供应商可只给
 *   region（endpoint 按预设推导）——完整性校验在服务层做，那里才拿得到合并后的配置
 */
export const UpdateStorageSettingInput = z.object({
  driver: z.enum(['local', 's3']).optional(),
  provider: StorageProviderId.nullable().optional(),
  endpoint: z.string().url().nullable().optional(),
  bucket: z.string().min(1).max(255).nullable().optional(),
  region: z.string().max(64).nullable().optional(),
  accessKey: z.string().max(256).nullable().optional(),
  secretKey: z.string().max(256).nullable().optional(),
  forcePathStyle: z.boolean().nullable().optional(),
});
export type UpdateStorageSettingInput = z.infer<typeof UpdateStorageSettingInput>;

/** 测试连接的入参：与保存入参同形，但不落库——先验证再保存 */
export const TestStorageSettingInput = UpdateStorageSettingInput;
export type TestStorageSettingInput = z.infer<typeof TestStorageSettingInput>;

/** 测试连接的结果 */
export const StorageTestResult = z.object({
  ok: z.boolean(),
  /** 失败时的人类可读原因（含供应商名与端点，便于定位是哪家的配置错了） */
  detail: z.string().nullable(),
  /** 测试时实际使用的寻址方式 / 推导出的 endpoint（成功时回显给运维确认） */
  resolvedEndpoint: z.string().nullable(),
  resolvedRegion: z.string().nullable(),
});
export type StorageTestResult = z.infer<typeof StorageTestResult>;

/**
 * 通道能力探测（匿名可读）。
 *
 * 前端靠它决定「显示不显示忘记密码」「显示不显示邀请注册」，
 * 而不是让用户点了才发现 503：入口在那就是承诺，隐藏比报错诚实。
 */
export const ChannelCapabilities = z.object({
  email: z.boolean(),
  /** 是否要求邀请码才能注册 */
  inviteRequired: z.boolean(),
  /** 当前运行模式：前端据此决定是否显示举报入口等 */
  mode: SiteMode,
  /** 是否允许匿名发送 */
  anonSendEnabled: z.boolean(),
  /**
   * 保留期档位（小时）。由服务端下发而不是前端写死：
   * 档位是成本策略，运维收紧一档之后前端必须立刻跟着少一个选项，
   * 而不是让用户选了个服务端会拒的值。
   */
  retentionOptions: z.array(z.number().int().positive()).default([]),
  /** 未选择时的默认保留小时数 */
  defaultRetentionHours: z.number().int().positive().default(DEFAULT_RETENTION_HOURS),
  /** 续约一次固定加多少小时 */
  renewalHours: z.number().int().positive().default(RENEWAL_HOURS),
  /** 第三方 SSO（OIDC）是否已启用。登录页据此显示「SSO 登录」按钮 */
  ssoEnabled: z.boolean().default(false),
  /** SSO 按钮文案（运维可配，如「用公司账号登录」）；未启用时为空 */
  ssoDisplayName: z.string().default(''),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilities>;

/* ─────────────── 桌面客户端更新通道 ─────────────── */

/**
 * 最新客户端版本元数据（匿名可读、纯拉取）。
 *
 * 这是「更新通道」的全部数据：版本号 + 下载链接 + 更新说明。
 * 刻意**没有**任何客户端上报字段——没有设备名、IP、对端、文件名、
 * 成功/失败计数。客户端装机后主动 GET 一次这个接口即可判断要不要提示更新；
 * 服务端从头到尾不知道谁来看过，更不知道谁传过什么。
 * 「纯局域网对传输零可见」这条承诺因此不被更新功能破坏。
 */
export const ClientRelease = z.object({
  /** 最新版本号（与本地版本比大小决定提示） */
  version: z.string().min(1),
  /** 便携 zip 的外部下载地址；null = 运营尚未配置托管，页面提示「联系管理员」 */
  downloadUrl: z.string().nullable(),
  /** 下载页地址（二维码指向它而非 zip，链接可长期有效）；null = 未配置 */
  downloadPageUrl: z.string().nullable(),
  /** 更新说明（纯文本） */
  notes: z.string(),
  /** 发布日期 ISO 字符串；null = 未提供 */
  releasedAt: z.string().nullable(),
});
export type ClientRelease = z.infer<typeof ClientRelease>;

/** 桌面客户端当前版本（与 CLI/GUI 本地版本常量保持同步） */
export const CLIENT_APP_VERSION = '0.4.0';

/* ─────────────── 首页公告 / 广告位 ─────────────── */

/**
 * 公告位的作用域：公告条还是广告卡片。
 *
 * 为什么要分成两个枚举值而不是「一个列表按位置字段筛选」：
 * 两者在首页是**两个不同的容器**（顶部一条细横幅 vs 页面下方卡片区），
 * 排版、密度、可关闭性都不同。混成一个列表后，前端不得不按 position
 * 再切一次，两条渲染路径最后还是分开写——那不如在类型上就先分开。
 */
export const BannerSlot = z.enum(['notice', 'promo']);
export type BannerSlot = z.infer<typeof BannerSlot>;

export const BANNER_SLOT_LABEL: Record<BannerSlot, string> = {
  notice: '顶端公告条',
  promo: '广告位',
};

export const BANNER_SLOT_DESCRIPTION: Record<BannerSlot, string> = {
  notice: '首页顶部一条细横幅，适合维护通知、版本说明。用户可关闭，同一条不再打扰。',
  promo: '首页下方的卡片区，适合活动推广、赞助位。可放图片、富文本或纯文字。',
};

/**
 * 内容形态。
 *
 * `text` 与 `html` 的区别不是「有没有标签」，而是**谁来决定排版**：
 * - text：纯文本，前台按正文样式渲染，换行保留。运营不用懂 HTML。
 * - html：富文本，服务端按白名单净化后注入。给需要加粗、链接、列表的场景。
 * - image：图片广告，必须有 imageUrl，可带点击跳转。
 *
 * 为什么不干脆只留 html（纯文本也是 html）：那样「纯文字」的样式
 * 就跟着运营填的标签走，同一条横幅在两次编辑后字号可能就不一样了。
 * 分成独立形态，才能保证纯文字永远用产品定的那一套样式。
 */
export const BannerFormat = z.enum(['text', 'html', 'image']);
export type BannerFormat = z.infer<typeof BannerFormat>;

export const BANNER_FORMAT_LABEL: Record<BannerFormat, string> = {
  text: '纯文字',
  html: '富文本 HTML',
  image: '图片',
};

/** 视觉基调。只影响前台配色，不影响内容本身 */
export const BannerTone = z.enum(['info', 'success', 'warning', 'danger', 'neutral']);
export type BannerTone = z.infer<typeof BannerTone>;

export const BANNER_TONE_LABEL: Record<BannerTone, string> = {
  info: '常规',
  success: '顺利 / 完成',
  warning: '注意',
  danger: '重要 / 故障',
  neutral: '中性',
};

/** 前台可见的一条公告 / 广告位。 */
export const Banner = z.object({
  id: z.string(),
  slot: BannerSlot,
  format: BannerFormat,
  tone: BannerTone,
  /**
   * 纯文字与富文本共用的正文。
   *
   * `format === 'html'` 时这里的值**已被服务端净化**（白名单标签 + 属性），
   * 前端可以放心 dangerouslySetInnerHTML。客户端绝不做「自己净化一遍」的补救，
   * 那会让「净化规则在哪」变成两个地方。
   */
  body: z.string(),
  /** 图片地址。format=image 时必有；上传的图片是站内相对路径 */
  imageUrl: z.string().nullable(),
  /** 图片替代文本：无障碍必填项，也用于图片加载失败时的兜底文案 */
  imageAlt: z.string().nullable(),
  /** 点击跳转地址。null = 不可点 */
  linkUrl: z.string().nullable(),
  /** 是否在新标签打开（外链默认是） */
  linkExternal: z.boolean(),
  /** 排序：小的在前 */
  sortOrder: z.number().int(),
  /**
   * 展示窗口。两端都为 null 表示长期有效。
   *
   * 为什么由服务端过滤而不是把全部记录给前端自己判时间：
   * 过期内容一旦下发，「没展示」就取决于每台机器的本地时钟——
   * 而机器的时钟本来就不可信。服务端按自己的时间裁定，前端只管渲染。
   */
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
});
export type Banner = z.infer<typeof Banner>;

/** 后台看到的一条记录：在前台字段之上多出运营关心的状态与审计信息。 */
export const AdminBanner = Banner.extend({
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().nullable(),
  /**
   * 服务端算好的「此刻是否会展示」。
   *
   * 为什么不让后台自己比时间：界面上「已上线 / 未开始 / 已结束 / 已停用」
   * 是四个不同的标签，推导条件分散到每个页面就会各写一份，
   * 而它们一旦不一致，运营就会看到一个自相矛盾的列表。
   */
  state: z.enum(['live', 'scheduled', 'ended', 'disabled']),
});
export type AdminBanner = z.infer<typeof AdminBanner>;

export const BANNER_STATE_LABEL: Record<AdminBanner['state'], string> = {
  live: '展示中',
  scheduled: '待开始',
  ended: '已结束',
  disabled: '已停用',
};

export const AdminBannerList = z.array(AdminBanner);
export type AdminBannerList = z.infer<typeof AdminBannerList>;

/**
 * 新建 / 编辑公告的入参。
 *
 * 全部字段可省略（PATCH 语义），但服务端会按最终状态做一次整体校验：
 * 「format=image 但没有 imageUrl」这种组合错误只有在合并之后才看得出来，
 * 逐字段校验挡不住它（PATCH { format: 'image' } 单独看是完全合法的）。
 */
export const UpsertBannerInput = z.object({
  slot: BannerSlot.optional(),
  format: BannerFormat.optional(),
  tone: BannerTone.optional(),
  body: z.string().max(4000, '正文最多 4000 字').optional(),
  imageUrl: z.string().max(2048).nullable().optional(),
  imageAlt: z.string().max(200).nullable().optional(),
  linkUrl: z.string().max(2048).nullable().optional(),
  linkExternal: z.boolean().optional(),
  sortOrder: z.number().int().min(-9999).max(9999).optional(),
  enabled: z.boolean().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});
export type UpsertBannerInput = z.infer<typeof UpsertBannerInput>;

/**
 * 图片上传的响应。
 *
 * 返回站内相对路径（`/api/site/assets/<id>`）而不是对象存储的直链：
 * 直链会绕过服务端，等于把「谁能看」这件事交给存储桶的权限配置，
 * 而桶一旦配错（MinIO 默认就常是全公开）就成了一个开放图床。
 */
export const UploadBannerImageResult = z.object({
  url: z.string(),
  bytes: z.number().int().nonnegative(),
  mime: z.string(),
});
export type UploadBannerImageResult = z.infer<typeof UploadBannerImageResult>;

/** 图片上传的体积上限与允许的类型，前后端共用一套，避免两边说法不一致 */
export const BANNER_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const BANNER_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;


/* ─────────────── 桌面客户端公告（后台 → 客户端）─────────────── */

/**
 * 公告级别。级别决定**打扰强度**，不是决定颜色：
 * - info     顶部一条，可关，关掉不再提
 * - warning  顶部一条，语气更重，同样可关
 * - critical 允许用模态弹窗；只在真的会让人白忙一场时使用
 *
 * 为什么把「强度」做成一档枚举而不是让运营自己勾「是否弹窗」：
 * 弹窗的代价不是视觉噪音，是**抢走焦点**（用户可能在等一次传输完成）。
 * 把它绑定到级别上，运营每次想弹窗都得先回答「这事够不够 critical」。
 */
export const ClientNoticeLevel = z.enum(['info', 'warning', 'critical']);
export type ClientNoticeLevel = z.infer<typeof ClientNoticeLevel>;

export const CLIENT_NOTICE_LEVEL_LABEL: Record<ClientNoticeLevel, string> = {
  info: '常规',
  warning: '注意',
  critical: '紧急',
};

export const CLIENT_NOTICE_LEVEL_DESCRIPTION: Record<ClientNoticeLevel, string> = {
  info: '顶部公告条，用户可关闭。适合版本说明、功能上线。',
  warning: '顶部公告条，语气更重。适合服务调整、短期故障提示。',
  critical: '允许弹窗，用于停服、安全通告等「不知道就会白忙」的事。必须设置结束时间。',
};

/**
 * 展示形态。
 *
 * 只保留两种：顶部公告条与模态。不做「独立公告中心」是因为
 * 桌面端没有「首页」这种天然落地页——多一个入口就多一个用户永远不点的地方。
 * 历史公告会按已读状态留在本地，用户想看时从公告条展开即可。
 */
export const ClientNoticeDisplay = z.enum(['bar', 'modal']);
export type ClientNoticeDisplay = z.infer<typeof ClientNoticeDisplay>;

export const CLIENT_NOTICE_DISPLAY_LABEL: Record<ClientNoticeDisplay, string> = {
  bar: '顶部公告条',
  modal: '弹出窗口',
};

/** 正文长度上限。纯文本，不做富文本——见下方 body 的注释 */
export const CLIENT_NOTICE_TITLE_MAX = 80;
export const CLIENT_NOTICE_BODY_MAX = 2000;

/**
 * 客户端多久拉一次。
 *
 * 30 分钟是「运营改完能感知到」与「一天不超过 48 次请求」之间的折中；
 * 紧急公告不走这个周期，走 SSE 长连接（见 /api/client/notices/stream）。
 * 这个值也下发给客户端，避免两端各写一个数字后悄悄漂移。
 */
export const CLIENT_NOTICE_POLL_SECONDS = 1800;

/** 一条客户端公告（下发给客户端的形态）。 */
export const ClientNotice = z.object({
  id: z.string(),
  level: ClientNoticeLevel,
  display: ClientNoticeDisplay,
  title: z.string(),
  /**
   * 正文，**纯文本**，换行用 \n 保留。
   *
   * 这里刻意不提供富文本：客户端是 WebView2，页面里能用 window.go.*
   * 直接调发文件、读剪贴板、截图这些原生能力。一次 XSS 等于把本机交出去，
   * 而公告正文是唯一由运营远程写入页面内容的地方——不能让它成为注入面。
   * 服务端在写入时也会把所有 HTML 标签剥掉（双保险）。
   */
  body: z.string(),
  /** 行动按钮文案；与 actionUrl 同时有值时才渲染 */
  actionLabel: z.string().nullable(),
  /** 行动地址，只会用系统浏览器打开（WebView2 里的 window.open 常被拦） */
  actionUrl: z.string().nullable(),
  /** 生效时刻（ISO）。已过滤掉未生效的条目，这里仅用于排序展示 */
  publishedAt: z.string(),
  /** 结束时刻；null = 长期有效。模态公告必须非空 */
  expiresAt: z.string().nullable(),
  /**
   * 版本戳。客户端用它做「这条我看过了」的键：同一条公告被编辑后
   * updatedAt 变了，等于一条新内容，会重新提示一次。
   */
  updatedAt: z.string(),
});
export type ClientNotice = z.infer<typeof ClientNotice>;

export const ClientNoticeFeed = z.object({
  notices: z.array(ClientNotice),
  /** 服务端裁定时刻。客户端不拿本地时钟判断排期，只用它显示「刚刚更新」 */
  issuedAt: z.string(),
  /** 建议下次拉取间隔（秒），由服务端下发 */
  pollSeconds: z.number().int().positive(),
});
export type ClientNoticeFeed = z.infer<typeof ClientNoticeFeed>;

/** 后台看到的一条记录：多出定向、排期与审计字段 */
export const AdminClientNotice = z.object({
  id: z.string(),
  level: ClientNoticeLevel,
  display: ClientNoticeDisplay,
  title: z.string(),
  body: z.string(),
  actionLabel: z.string().nullable(),
  actionUrl: z.string().nullable(),
  /** 版本区间（含端点）。null = 不限 */
  minVersion: z.string().nullable(),
  maxVersion: z.string().nullable(),
  enabled: z.boolean(),
  sortOrder: z.number().int(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().nullable(),
  /** 服务端算好的展示状态，口径与站点公告一致 */
  state: z.enum(['live', 'scheduled', 'ended', 'disabled']),
});
export type AdminClientNotice = z.infer<typeof AdminClientNotice>;

export const AdminClientNoticeList = z.array(AdminClientNotice);
export type AdminClientNoticeList = z.infer<typeof AdminClientNoticeList>;

export const CLIENT_NOTICE_STATE_LABEL: Record<AdminClientNotice['state'], string> = {
  live: '展示中',
  scheduled: '待开始',
  ended: '已结束',
  disabled: '已停用',
};

/** 新建 / 编辑入参（PATCH 语义，服务端按合并后的完整对象校验） */
export const UpsertClientNoticeInput = z.object({
  level: ClientNoticeLevel.optional(),
  display: ClientNoticeDisplay.optional(),
  title: z.string().max(CLIENT_NOTICE_TITLE_MAX, `标题最多 ${CLIENT_NOTICE_TITLE_MAX} 字`).optional(),
  body: z.string().max(CLIENT_NOTICE_BODY_MAX, `正文最多 ${CLIENT_NOTICE_BODY_MAX} 字`).optional(),
  actionLabel: z.string().max(24, '按钮文案最多 24 字').nullable().optional(),
  actionUrl: z.string().max(2048).nullable().optional(),
  minVersion: z.string().max(32).nullable().optional(),
  maxVersion: z.string().max(32).nullable().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(-9999).max(9999).optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});
export type UpsertClientNoticeInput = z.infer<typeof UpsertClientNoticeInput>;


/* ─────────────── 同网设备在场（B 组：网页版设备列表）─────────────── */

/**
 * 一台「在场设备」的公开视图。
 *
 * **这个列表里没有一项来自客户端自报。** 规格原文：「自报字段等于让访客
 * 自己给自己发签证」。所以：
 *
 * - `ip` 是服务端从 `clientIp(req)` 观察到的来源地址，不是浏览器说的
 * - `sameNetworkAs` 是服务端用 `judgeLanMatch` 算出来的，不是彼此声称的
 * - `deviceName` 只来自**该账号自己**在设置里登记过的设备名——
 *   也就是说，你看到的名字是「对方告诉服务端的」，而不是「对方告诉你的」。
 *   这一条能成立，靠的仍是「服务端是唯一写入方」。
 *
 * 浏览器拿不到 mDNS：`_yankdrop._tcp` 是组播 DNS，只在原生客户端里可用。
 * 网页版要看到设备名，只能让服务端把「它自己观察到的连接」汇总起来。
 */
export const NearbyDevice = z.object({
  /** 稳定标识：同一账号 + 同一来源地址在短时间内视为同一台设备 */
  id: z.string(),
  /** 设备显示名。空串 = 对方没登记，界面显示成「未命名设备」 */
  deviceName: z.string(),
  /** 归属账号的显示名——这是「谁」，与「哪台机器」是两件事 */
  ownerLabel: z.string(),
  /** 服务端观察到的来源地址（脱敏前的完整值只给本人/管理员看，这里是展示用） */
  ipMasked: z.string(),
  /** 是否与当前访问者处在同一网段（服务端判定，不是自报） */
  sameNetwork: z.boolean(),
  /** 最近一次活跃时刻 */
  lastSeenAt: z.string(),
  /** 这台设备当前是否有可加入的房间 */
  roomCode: z.string().nullable(),
  /** 客户端类型：网页 / 原生 CLI。由 User-Agent 粗分，仅供界面区分图标 */
  platform: z.enum(['web', 'cli', 'unknown']),
});
export type NearbyDevice = z.infer<typeof NearbyDevice>;

export const NearbyList = z.object({
  devices: z.array(NearbyDevice),
  /**
   * 判定口径说明。前端直接展示这段文字，让用户知道「同网」是怎么算出来的——
   * 否则「为什么这台显示同网、那台不是」永远是个谜。
   */
  basis: z.enum(['server-ip', 'none']),
  /** 服务端自己的观察时刻，用于界面显示「X 秒前刷新」 */
  observedAt: z.string(),
});
export type NearbyList = z.infer<typeof NearbyList>;

/** 设备在场的有效期：多久没心跳就不再算「在线」。心跳间隔应在它的 1/3 以内 */
export const PRESENCE_TTL_SECONDS = 90;
/** 客户端心跳间隔建议值（下发给前端，避免两边写死不同的数） */
export const PRESENCE_HEARTBEAT_SECONDS = 30;

/* ─────────────── 个人访问令牌（B 组：开放 API）─────────────── */

/**
 * 令牌作用域。
 *
 * 三个值对应三种「脚本会想做的事」，刻意不做细粒度权限位：
 * 细粒度最终会变成「这个 scope 到底包不包括那个接口」的反复解释，
 * 而这里的使用者只有「自己写脚本的自己」。
 *
 * - `transfers:read`  列出/查看自己的传输
 * - `transfers:write` 创建传输、推进状态、删除
 * - `upload:relay`    上传中转分片（大文件脚本必需，与 write 分开
 *                     是因为它是唯一会往服务器塞字节的权限）
 */
export const PatScope = z.enum(['transfers:read', 'transfers:write', 'upload:relay']);
export type PatScope = z.infer<typeof PatScope>;

export const PAT_SCOPE_LABEL: Record<PatScope, string> = {
  'transfers:read': '读取传输记录',
  'transfers:write': '创建与修改传输',
  'upload:relay': '上传文件到服务器',
};

export const PAT_SCOPE_DESCRIPTION: Record<PatScope, string> = {
  'transfers:read': '列出、查看你自己的传输记录与状态',
  'transfers:write': '新建传输、推进状态、撤回。不含上传字节',
  'upload:relay': '把文件分片上传到服务器中转（唯一会让服务器占磁盘的权限）',
};

/**
 * 令牌的最大有效期（天）。0/NULL 表示不过期。
 *
 * 为什么允许「不过期」而刷新令牌不允许：这是给 CI / NAS 用的，
 * 一台常驻机器每 90 天要人工换一次令牌，最后的结果一定是「把长令牌贴进配置文件」。
 * 补偿手段是**可撤销 + 全量审计 + 只在这台机器上可见一次**。
 */
export const PAT_MAX_TTL_DAYS = 365;
export const PAT_DEFAULT_TTL_DAYS = 90;

/** 令牌前缀。写进明文里，便于「这串东西是什么」被一眼认出来，也便于泄露扫描 */
export const PAT_PREFIX = 'ydp_';

/**
 * 令牌的公开视图（列表用）。
 *
 * **绝不含明文**：明文只在创建那一次响应里出现，之后服务端只有哈希。
 * 展示时只给前 8 位 + 后 4 位，让用户能认出「这是哪一把」。
 */
export const PersonalAccessToken = z.object({
  id: z.string(),
  name: z.string(),
  /** 明文前缀片段，如 `ydp_a1b2…9f3c`。仅用于辨认 */
  hint: z.string(),
  scopes: z.array(PatScope),
  createdAt: z.string(),
  /** 最后一次被使用的时刻；null = 从未用过（可能是刚建，也可能是配错了） */
  lastUsedAt: z.string().nullable(),
  /** 过期时刻；null = 不过期 */
  expiresAt: z.string().nullable(),
  /** 撤销时刻；null = 仍有效 */
  revokedAt: z.string().nullable(),
  /** 由服务端算好：是否此刻可用（未撤销 && 未过期）。前端不自己拼条件 */
  active: z.boolean(),
});
export type PersonalAccessToken = z.infer<typeof PersonalAccessToken>;

/** 创建令牌的响应：**唯一**一次能看到明文的地方 */
export const CreatedPersonalAccessToken = z.object({
  token: PersonalAccessToken,
  /** 明文。只在这里出现一次，关掉就再也拿不回来了 */
  secret: z.string(),
});
export type CreatedPersonalAccessToken = z.infer<typeof CreatedPersonalAccessToken>;

export const CreatePatInput = z.object({
  name: z.string().trim().min(1, '请给这把令牌起个名字').max(48, '名字最多 48 字'),
  scopes: z.array(PatScope).min(1, '至少选一个权限').max(3),
  /** 有效期（天）。省略 = 默认 90 天；0 = 不过期 */
  ttlDays: z.number().int().min(0).max(PAT_MAX_TTL_DAYS).default(PAT_DEFAULT_TTL_DAYS),
});
export type CreatePatInput = z.infer<typeof CreatePatInput>;

/* ─────────────── 开放 API（/api/v1）─────────────── */

/**
 * 开放 API 的令牌域。
 *
 * **绝不能复用前台的 `yankdrop-web`**：令牌域隔离是加密层硬边界，
 * 不是「路由里加个 if」。一条能调 /api/v1 的令牌若能拿去调 /api/auth/me，
 * 那么「给 CI 用一把受限令牌」这件事就从未成立过。
 *
 * 与 `yankdrop-admin`、`yankdrop-receive`、`yankdrop-lan-guest` 同理：
 * 四个域互不认账，验证时 audience 不匹配直接拒。
 */
export const PAT_AUDIENCE = 'yankdrop-api';

/** 开放 API 的版本前缀。改它等于换协议，必须与文档一起动 */
export const OPEN_API_PREFIX = '/api/v1';

/** 开放 API 的错误既是标准 ApiErrorBody，也在 401 里带 hint 说明该查哪里 */
export const OpenApiWhoAmI = z.object({
  /** 令牌归属账号 */
  userId: z.string(),
  email: z.string(),
  /** 这把令牌叫什么（便于脚本日志里标注「是哪台机器在跑」） */
  tokenName: z.string(),
  scopes: z.array(PatScope),
  expiresAt: z.string().nullable(),
});
export type OpenApiWhoAmI = z.infer<typeof OpenApiWhoAmI>;

/* ─────────────── 用量周报（C 组）─────────────── */

/**
 * 周报的统计口径。
 *
 * 为什么周报只讲「发送方视角」：
 * 收到的东西不需要提醒（对方已经拿到手了），而「我这周发了多少、有没有人取」
 * 是唯一值得每周重复一遍的信息。收件方向的数据在传输记录页随时能查。
 *
 * 为什么全部按**自然周**（周一 00:00 UTC 起算）：按「最近 7 天」滚动的报表
 * 会让每周同一封邮件里的数字重叠一天，同一件事在两个尺度上永远对不上。
 */
export interface WeeklyUsage {
  /** 统计窗口起止（ISO）。左闭右开 */
  from: string;
  to: string;
  /** 本周新建的传输数（文件 + 文本） */
  created: number;
  /** 其中成功完成的 */
  completed: number;
  /** 其中失败的（含打洞失败且降级失败） */
  failed: number;
  /** 走中转的字节数（这是唯一花服务器钱的部分） */
  relayBytes: number;
  /** 走直传的声称字节数（不过服务器） */
  directBytes: number;
  /**
   * 取件率的分母：本周**完成**的传输条数。
   *
   * 为什么分子分母都下发而不是给一个比例：比率交给前端算，
   * 就会变成「这个页面 63%、那个页面 62.4%」——分母算不算失败、
   * 算不算已取消，每处都会各答一次。原始数交付，比率只在一处算。
   */
  completedForPickup: number;
  /** 上述里面已被取件的条数（取件率的分子） */
  pickedUp: number;
  /** 本周最活跃的收件人（按次数降序，最多 3 个） */
  topRecipients: Array<{ email: string; count: number }>;
}

/** 周报订阅状态（设置页展示 + 后台可读） */
export const WeeklyDigestPref = z.object({
  /** 是否订阅。默认开启——周报是「用得越多越有用」的东西，默认关等于没人会打开 */
  enabled: z.boolean(),
  /** 上次成功发出的时刻；null = 从未发过 */
  lastSentAt: z.string().nullable(),
});
export type WeeklyDigestPref = z.infer<typeof WeeklyDigestPref>;

export const UpdateWeeklyDigestInput = z.object({
  enabled: z.boolean(),
});
export type UpdateWeeklyDigestInput = z.infer<typeof UpdateWeeklyDigestInput>;

/**
 * 周报发送星期与小时。
 *
 * 周一早上 9 点（服务端本地时区）：上一周刚结束，人对「上周我干了什么」
 * 还有记忆；周五下午发等于让人在赶进度时读报表，结果一定是略过。
 */
export const WEEKLY_DIGEST_WEEKDAY = 1;
export const WEEKLY_DIGEST_HOUR = 9;

/* ─────────────── 审计日志外送 / webhook（C 组）─────────────── */

/**
 * 可外送的审计事件类型。
 *
 * **只有六种，且都是「已经发生的事实」**。不做「传输中」这类高频事件：
 * webhook 的使用者是企业客户的 SIEM，它要的是可追溯的关键节点，
 * 而不是把每一次分片上传都复制一份过去（那是日志平台该干的事）。
 */
export const AuditEventType = z.enum([
  'transfer.created',
  'transfer.completed',
  'transfer.failed',
  'transfer.downloaded',
  'transfer.deleted',
  'report.resolved',
  'org.created',
  'org.member.added',
  'org.member.removed',
  'org.deleted',
]);
export type AuditEventType = z.infer<typeof AuditEventType>;

export const AUDIT_EVENT_LABEL: Record<AuditEventType, string> = {
  'transfer.created': '传输已创建',
  'transfer.completed': '传输已完成',
  'transfer.failed': '传输失败',
  'transfer.downloaded': '文件被取件',
  'transfer.deleted': '传输被撤回或销毁',
  'report.resolved': '举报已处置',
  'org.created': '组织空间已创建',
  'org.member.added': '组织成员已加入',
  'org.member.removed': '组织成员已移除',
  'org.deleted': '组织空间已删除',
};

/**
 * 事件信封。
 *
 * 三条设计约束，全部是为了「接收方能安全地把它当成事实使用」：
 *
 * 1. **`id` 是投递幂等键**，不是事件 id。同一个事件重投时 id 不变，
 *    接收方据此去重——网络重试必然带来重复，不给幂等键等于把去重推给每个接收方。
 * 2. **`occurredAt` 是事件发生时刻**，不是投递时刻。重试的邮件里时间是原时刻。
 * 3. **payload 已经脱敏**。详见 `AuditPayload`：不含文件名、不含令牌、不含 IP 全量。
 */
export const AuditEvent = z.object({
  id: z.string(),
  type: AuditEventType,
  occurredAt: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

/**
 * 脱敏口径（写在契约里，而不是交给每个发送点自觉）。
 *
 * 这几条是「企业客户最常问、也最容易做错」的部分：
 * - **文件名不外送**：它经常就是敏感内容本身（「2026 裁员名单.xlsx」）。
 *   只给个数与总字节。
 * - **邮箱只给域**：`a***@corp.com`。SIEM 需要的是「谁和谁在同一个域内传东西」，
 *   不需要知道具体是谁——而具体是谁一旦出境，就再也收不回来了。
 * - **IP 不外送**：既是最容易被当成个人信息的一项，也是接收方已经有的一项
 *   （它自己就在网络边界上，看得见来源）。
 * - **receiveCode 只在创建事件里给**：它是取件凭证，放进 webhook 等于把链接
 *   复制到第三方系统。其余事件用 `transferId` 关联，那个不可用于取件。
 */
export const AUDIT_MASK_NOTE =
  '邮箱已脱敏为「前两字符***@域」；文件名与来源 IP 不外送；接收码仅在创建事件中出现';

export const AuditWebhookInput = z.object({
  /** 展示名，如「SIEM 生产环境」 */
  name: z.string().trim().min(1, '请起个名字').max(48),
  /** 投递地址。必须是 https（除 localhost，供自建测试） */
  url: z.string().url('请填完整地址'),
  /** 订阅哪些事件。空数组 = 不投递任何事件（与「全部」区分开） */
  events: z.array(AuditEventType).max(AuditEventType.options.length),
  /** 是否启用 */
  enabled: z.boolean().default(true),
});
export type AuditWebhookInput = z.infer<typeof AuditWebhookInput>;

export const AuditWebhookPatch = AuditWebhookInput.partial();
export type AuditWebhookPatch = z.infer<typeof AuditWebhookPatch>;

/** webhook 的公开视图。**绝不包含 secret**：明文只在创建时出现一次 */
export const AuditWebhook = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  events: z.array(AuditEventType),
  enabled: z.boolean(),
  /** 明文片段（whsec_a1b2…），用于辨认「这是哪一条」 */
  secretHint: z.string(),
  createdAt: z.string(),
  /** 最近一次投递结果摘要，供后台一眼看出「这条还通不通」 */
  lastDeliveryAt: z.string().nullable(),
  lastDeliveryOk: z.boolean().nullable(),
  lastDeliveryError: z.string().nullable(),
});
export type AuditWebhook = z.infer<typeof AuditWebhook>;

export const CreatedAuditWebhook = z.object({
  webhook: AuditWebhook,
  /** 签名密钥明文。**只在这里出现一次**，用于接收方验签 */
  secret: z.string(),
});
export type CreatedAuditWebhook = z.infer<typeof CreatedAuditWebhook>;

/** 投递记录（后台排障用） */
export const AuditDelivery = z.object({
  id: z.string(),
  webhookId: z.string(),
  eventId: z.string(),
  eventType: AuditEventType,
  status: z.enum(['pending', 'delivered', 'failed', 'dead']),
  attempts: z.number().int(),
  /** HTTP 状态码；网络层失败时为 null */
  responseStatus: z.number().int().nullable(),
  /** 失败原因（已截断）。成功时为 null */
  error: z.string().nullable(),
  createdAt: z.string(),
  lastAttemptAt: z.string().nullable(),
});
export type AuditDelivery = z.infer<typeof AuditDelivery>;

export const AuditDeliveryPage = z.object({
  rows: z.array(AuditDelivery),
  total: z.number().int(),
});
export type AuditDeliveryPage = z.infer<typeof AuditDeliveryPage>;

/** 签名密钥前缀。便于接收方一眼认出「这串是什么」，也便于泄露扫描 */
export const AUDIT_SECRET_PREFIX = 'whsec_';

/** 签名头。接收方据此验签：HMAC-SHA256(secret, `${timestamp}.${rawBody}`) */
export const AUDIT_SIGNATURE_HEADER = 'x-yankdrop-signature';
export const AUDIT_TIMESTAMP_HEADER = 'x-yankdrop-timestamp';
export const AUDIT_EVENT_HEADER = 'x-yankdrop-event';

/** 重试策略：指数退避，最多 6 次（约 1 分钟 → 8 小时），之后进死信 */
export const AUDIT_MAX_ATTEMPTS = 6;
export function auditRetryDelayMs(attempt: number): number {
  // 1min, 5min, 30min, 2h, 6h, 8h
  const table = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 28_800_000];
  return table[Math.min(Math.max(attempt, 1), table.length) - 1] ?? 28_800_000;
}

/** 单个 webhook 的投递超时。SIEM 侧处理慢是常态，但不该无限等 */
export const AUDIT_DELIVERY_TIMEOUT_MS = 10_000;

/* ── 组织空间（NEW-6：团队/部门级的传文件边界）── */

/** 成员角色。库存 string，未知值读取时按 member 处理（与 reports.kind 同理） */
export const ORG_ROLES = ['owner', 'member'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** 组织的完整视图（含成员者可见的一切）。没有秘密字段：组织没有「密钥」这种东西 */
export const Org = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /** 组织在途中转上限（字节）；null = 不设组织级上限 */
  maxRelayBytes: z.number().nullable(),
  createdAt: z.string(),
});
export type Org = z.infer<typeof Org>;

/** 建空间入参。slug 可省略：省略时由服务端从 name 推导并去重 */
export const CreateOrgInput = z.object({
  name: z.string().trim().min(2, '空间名至少 2 个字符').max(48),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{1,47}$/, '标识只能用小写字母、数字与中划线，2~48 位')
    .optional(),
});
export type CreateOrgInput = z.infer<typeof CreateOrgInput>;

/** 成员视图（owner 看到的名单）。邮箱与昵称用于「这个人是谁」的辨认 */
export const OrgMember = z.object({
  userId: z.string(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  role: z.string(),
  createdAt: z.string(),
});
export type OrgMember = z.infer<typeof OrgMember>;

/** 加成员入参：按邮箱邀请（收件人必须已是本站注册账号——组织空间不是注册通道） */
export const AddOrgMemberInput = z.object({
  email: z.string().trim().toLowerCase().email('请填一个邮箱'),
});
export type AddOrgMemberInput = z.infer<typeof AddOrgMemberInput>;
