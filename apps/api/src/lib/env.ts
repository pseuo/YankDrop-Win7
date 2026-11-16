import { z } from 'zod';
import { resolve } from 'node:path';
import { DEFAULT_RETENTION_HOURS, RETENTION_OPTION_HOURS } from '@yankdrop/shared';

/**
 * 集中配置：所有环境变量在此校验一次，启动即失败（fail fast）。
 * 禁止在业务代码里直接读 process.env。
 */

// Node >= 20.12 提供 process.loadEnvFile，缺失时静默跳过（生产用真实环境变量注入）
function loadDotEnv() {
  for (const file of ['.env.local', '.env']) {
    try {
      process.loadEnvFile(resolve(process.cwd(), file));
      return file;
    } catch {
      // 文件不存在或当前 Node 不支持，忽略
    }
  }
  return null;
}

const loadedEnvFile = loadDotEnv();

const RawEnv = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  API_PORT: z.coerce.number().int().positive().default(8787),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  /**
   * 对外访问源站（如 https://yank.example.com）。
   * 局域网房间用它拼接收链接；留空则由请求 Host 推导。
   */
  PUBLIC_ORIGIN: z.string().url().optional(),
  /** Web 前端端口：仅用于拼「局域网内其它设备」的可访问地址提示 */
  WEB_PORT: z.coerce.number().int().positive().default(5173),
  /**
   * 是否信任反向代理的 X-Forwarded-For。
   * 局域网房间按来源地址判定同网，这个开关直接决定判定是否可被伪造：
   * - 直连（无代理）必须为 false
   * - Caddy / nginx / vite dev proxy 前置时必须为 true
   *
   * 缺省值跟着 NODE_ENV 走：开发环境默认 true（否则 vite 代理会把所有访客
   * 都变成 127.0.0.1，同网判定直接失效），生产环境默认 false（安全优先，
   * 前置代理时由部署配置显式打开）。
   */
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),

  JWT_ACCESS_SECRET: z
    .string()
    .min(32, 'JWT_ACCESS_SECRET 至少 32 个字符')
    .default('dev-only-access-secret-please-override-me-32'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

  RELAY_TTL_HOURS: z.coerce.number().positive().default(6),
  /**
   * 可选保留档位（小时，逗号分隔）。默认 1/3/6/12/24/36/48/168。
   *
   * 为什么要可配而不是写死：保留时长直接等于服务器要占用多久的磁盘，
   * 小部署可能只想给到 24 小时，大部署才敢放开 7 天。档位是运维决策。
   *
   * 但**不允许随便加**：任何不在 RETENTION_OPTION_HOURS 里的值都会被忽略，
   * 因为档位同时出现在界面、统计与清理逻辑里，多一个野档位就要多解释一遍。
   * 这里只允许「从既定档位里少选几个」。
   */
  RETENTION_OPTIONS: z.string().default('1,3,6,12,24,36,48,168'),
  MAX_FILE_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024 * 1024),
  MAX_FILES_PER_TRANSFER: z.coerce.number().int().positive().max(200).default(50),

  /**
   * 目录传输（浏览器端拖文件夹）时单个传输里允许的「文件总条目数」上限。
   * 与 MAX_FILES_PER_TRANSFER 分开：目录递归后条目数天然比手选多，
   * 但拉高全局上限会让「手选 50 个」的保护形同虚设。
   */
  MAX_ENTRIES_PER_TRANSFER: z.coerce.number().int().positive().max(2000).default(500),

  /**
   * 免注册发送的三个维度（U1）。
   *
   * 三种身份共用一个配额模型——配额永远按「账号」算，匿名/游客也是账号：
   * - member：邮箱+密码注册的正式账号
   * - guest：凭邀请码或域名白名单自助进入，有到期时间，不能改密码
   * - anon：完全没有凭证，按「IP + UA + 自然日」哈希成影子账号，额度每日重置
   *
   * 为什么不给匿名单独一套配额表：那样「配额按账号算」这句承诺就断了，
   * 每加一个通道就要维护一份计数器。影子账号让所有配额路径保持一条。
   */
  ANON_SEND_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** 匿名发送单文件上限（比注册用户严得多，这是防滥用的第一道闸） */
  ANON_MAX_FILE_SIZE: z.coerce.number().int().positive().default(100 * 1024 * 1024),
  /** 匿名发送单次（一次传输）总量上限 */
  ANON_MAX_ROOM_BYTES: z.coerce.number().int().positive().default(200 * 1024 * 1024),
  /** 匿名发送每个影子账号每自然日的累计中转字节上限 */
  ANON_DAILY_BYTES: z.coerce.number().int().positive().default(1024 * 1024 * 1024),

  /**
   * 邀请码（逗号分隔）。配置了才开放 /api/auth/guest。
   * 邀请码本身不是账号：兑换出来的是一次有到期时间的 guest 会话。
   */
  ACCESS_CODES: z.string().default(''),
  /** guest 会话有效期（小时） */
  GUEST_TTL_HOURS: z.coerce.number().int().positive().default(24),

  /**
   * 组织内免邀请码的邮箱域名白名单（逗号分隔，如 corp.example.com）。
   * 命中白名单的邮箱注册时跳过邀请码校验，但仍要走正常注册流程——
   * 「免邀请码」不等于「免注册」，这是两件事。
   */
  ORG_EMAIL_DOMAINS: z.string().default(''),

  /**
   * 到期前提醒的出口：站内提示始终有，这里可额外挂一个 webhook。
   * 不引入 SMTP 是刻意的——邮件通道是多条需求的共同前置，需要单独拍板；
   * webhook 让「提醒」这件事现在就能出站，且不牵扯隐私边界。
   */
  NOTIFY_WEBHOOK_URL: z.string().url().optional(),
  /** 到期前多久发提醒（小时）；0 = 关闭提醒 */
  NOTIFY_BEFORE_HOURS: z.coerce.number().nonnegative().default(1),

  /**
   * 中转配额：服务器资源的硬上限。
   *
   * 为什么需要它：同网直传不花服务器钱，中转要。公司内部与访客混用时，
   * 只要有人把它当网盘，磁盘与带宽就被长期占住（6 小时 TTL 也挡不住量）。
   * 这两条限制在**建房时**校验，让用户在点「拽过去」之前就知道行不行，
   * 而不是传了几个 GB 才在最后一个分片被拒。
   */
  RELAY_MAX_FILE_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024 * 1024),
  RELAY_MAX_ROOM_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024 * 1024),
  /** 单账号同时占用的中转总量上限（含所有未过期房间），0 表示不限制 */
  RELAY_MAX_USER_BYTES: z.coerce.number().int().nonnegative().default(20 * 1024 * 1024 * 1024),

  DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),

  // 中转存储：未配置 S3 时落到本地磁盘（仅适合单机/开发）
  STORAGE_DRIVER: z.enum(['local', 's3']).optional(),
  STORAGE_DIR: z.string().default('.yankdrop-storage'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  /** MinIO 等自建对象存储需要 path-style 寻址 */
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  /** 注册/登录限流：生产默认严格，本地联调可放宽，避免测试互相挤掉 */
  AUTH_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(10),

  /** 全局兜底限流（每 IP 每分钟）：本地联调可放宽，防止自动化测试互相挤掉 */
  GLOBAL_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),

  /**
   * 后台管理端（apps/admin）的独立账号。
   *
   * 刻意不复用 users 表：前台是「谁都能注册」的产品入口，后台是控制面。
   * 若两者共用一个账号体系，「注册一个账号」就成了拿到后台门票的第一步。
   * 因此后台走独立凭证 + 独立令牌域（audience 不同，前台令牌在后台接口一律 401）。
   *
   * 未配置时后台接口整体关闭（/api/admin/* 返回 503），不会留下一个空口令入口。
   */
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().min(12, 'ADMIN_PASSWORD 至少 12 位').optional(),
  /** 后台令牌有效期，比前台的 15 分钟长一些（运维要连着看几分钟的图表） */
  ADMIN_TOKEN_TTL: z.string().default('2h'),

  /**
   * 邮件通道（O2）。
   *
   * 没配 SMTP_HOST 时整条通道关闭：忘记密码、邀请注册、取件通知等入口
   * 在前端**隐藏**而不是点了报错。「入口在那」是一种承诺，做不到就别摆出来。
   *
   * 这一组刻意不做「只要有 host 就认为配置完整」的宽松判断：
   * 缺发件人地址时很多服务器会直接 550，而错误信息看起来像收件人的问题，
   * 足够让人排查半天。所以在启动时就要求齐。
   */
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().max(65535).default(587),
  /** 465 端口用 true（隐式 TLS）；587 用 false（STARTTLS 升级） */
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  /** 发件人地址。多数服务器要求与认证账号同域 */
  SMTP_FROM: z.string().optional(),
  /** 发件人显示名 */
  SMTP_FROM_NAME: z.string().default('拽一下 YankDrop'),
  /**
   * 允许明文投递。只在「内网 SMTP relay 不支持 STARTTLS」时打开。
   * 默认 false：公网上明文投递等于把验证邮件里的重置链接广播出去。
   */
  SMTP_ALLOW_INSECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** 跳过证书校验（自签证书的内网服务器） */
  SMTP_ALLOW_INVALID_CERT: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** 单条 SMTP 命令超时（毫秒） */
  SMTP_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

  /**
   * 中转成本告警阈值（O3）。
   *
   * 0 = 关闭该项告警。之所以允许关：
   * 小规模部署里「占用到 5 GB 就报警」是噪音，而阈值一旦成为噪音，
   * 真出事时没人会看那条告警。
   */
  RELAY_WARN_TOTAL_BYTES: z.coerce.number().int().nonnegative().default(0),
  /** 单账号占用告警阈值：超过就提醒「有人在把服务器当网盘」 */
  RELAY_WARN_USER_BYTES: z.coerce.number().int().nonnegative().default(0),
  /** 告警邮件收件人（多个用逗号分隔）。留空时告警只记日志不发信 */
  ALERT_EMAIL_TO: z.string().default(''),

  /**
   * 注册策略：是否要求邀请码。
   *
   * 公网开放注册前把它打开，等于把「谁能进来」这道门先关上，
   * 而不是等出了事再补。
   *
   * 注意：这里刻意**不带默认值**（保持 undefined），因为它要和 SITE_MODE
   * 一起推导初始值——内部模式默认要求邀请码、公网模式默认不要求。
   * 带一个 default('false') 会让「没配」和「显式配成 false」无法区分，
   * 内部模式就会意外地变成开放注册。
   */
  INVITE_REQUIRED: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),

  /**
   * 站点运行模式的初始值。
   *
   * 只作为「后台还没人改过」时的默认值：真正的当前值存在数据库里，
   * 由后台「系统设置」页修改（见 services/settings.service.ts）。
   * 默认 internal——不知情时保守，不把内网工具直接当公网服务开放。
   */
  SITE_MODE: z.enum(['internal', 'public']).default('internal'),
});

const parsed = RawEnv.safeParse(process.env);

if (!parsed.success) {
  // 配置错误必须吵到让人无法忽视
  console.error('[config] 环境变量校验失败：');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const raw = parsed.data;

/**
 * 可选保留档位（升序去重）。
 *
 * 过滤规则是「只接受既定档位」而不是「照单全收」：
 * 档位会同时出现在界面选项、后台统计桶与清理逻辑里，
 * 一个野生档位（比如 5 小时）会让「按档位看成本」这件事失去可比性。
 * 配置里出现非法值不报错而是丢弃 + 告警——它不影响数据正确性，
 * 但确实说明有人配错了，值得在启动日志里吵一声。
 */
const retentionOptions = (() => {
  const declared = RETENTION_OPTION_HOURS as readonly number[];
  const parsedOptions = raw.RETENTION_OPTIONS.split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

  const valid = [...new Set(parsedOptions.filter((n) => declared.includes(n)))].sort(
    (a, b) => a - b,
  );
  const dropped = parsedOptions.filter((n) => !declared.includes(n));
  if (dropped.length > 0) {
    console.warn(
      `[config] RETENTION_OPTIONS 中有非既定档位，已忽略：${dropped.join(', ')}` +
        `（可选值：${declared.join(', ')}）`,
    );
  }
  return valid;
})();

export const config = {
  env: raw.NODE_ENV,
  isProd: raw.NODE_ENV === 'production',
  isTest: raw.NODE_ENV === 'test',
  loadedEnvFile,

  http: {
    port: raw.API_PORT,
    host: raw.API_HOST,
    corsOrigins: raw.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    publicOrigin: raw.PUBLIC_ORIGIN ? raw.PUBLIC_ORIGIN.replace(/\/$/, '') : null,
    webPort: raw.WEB_PORT,
    // 开发环境默认信任本地代理（vite），生产默认不信任，由部署显式开启
    trustProxy: raw.TRUST_PROXY ?? raw.NODE_ENV === 'development',
  },

  jwt: {
    accessSecret: raw.JWT_ACCESS_SECRET,
    accessTtl: raw.JWT_ACCESS_TTL,
    refreshTtlDays: raw.REFRESH_TOKEN_TTL_DAYS,
  },

  /**
   * 后台凭证。email + password 都配了才算启用；
   * 只配一半属于部署错误，直接当作未启用（并打日志），不给半开的入口。
   */
  admin: {
    email: raw.ADMIN_EMAIL?.trim().toLowerCase() || null,
    password: raw.ADMIN_PASSWORD ?? null,
    tokenTtl: raw.ADMIN_TOKEN_TTL,
    get enabled(): boolean {
      return Boolean(raw.ADMIN_EMAIL && raw.ADMIN_PASSWORD);
    },
  },

  relay: {
    /**
     * 默认保留档（小时）。RELAY_TTL_HOURS 只允许在既定档位内取值，
     * 且必须落在 RETENTION_OPTIONS 里——否则「默认值不在选项里」会让
     * 前端选不中任何一档（用户开一次就发现默认档神秘缺失）。
     *
     * 历史上这里写死了 `Math.min(raw, 6)`（只允许收紧）。现在档位化之后
     * 这个上限交给 RETENTION_OPTIONS 表达：不放 24 档，就没人能选 24 小时。
     * 因此不再额外夹一个 6 的上限——那会让「配置 7 天档」这件事无法生效。
     */
    ttlHours:
      retentionOptions.includes(raw.RELAY_TTL_HOURS) && raw.RELAY_TTL_HOURS > 0
        ? raw.RELAY_TTL_HOURS
        : DEFAULT_RETENTION_HOURS,
    /** 可选保留档位（升序）。空列表时退回默认档，避免前端一个选项都没有 */
    options: retentionOptions.length > 0 ? retentionOptions : [DEFAULT_RETENTION_HOURS],
  },

  limits: {
    maxFileSize: raw.MAX_FILE_SIZE,
    maxFilesPerTransfer: raw.MAX_FILES_PER_TRANSFER,
    maxEntriesPerTransfer: raw.MAX_ENTRIES_PER_TRANSFER,
    authRateLimitPerMin: raw.AUTH_RATE_LIMIT_PER_MIN,
    globalRateLimitPerMin: raw.GLOBAL_RATE_LIMIT_PER_MIN,
  },

  /** 中转配额：只管走服务器的那条路，同网直传不受影响 */
  relayQuota: {
    maxFileSize: raw.RELAY_MAX_FILE_SIZE,
    maxRoomBytes: raw.RELAY_MAX_ROOM_BYTES,
    maxUserBytes: raw.RELAY_MAX_USER_BYTES,
  },

  /**
   * 匿名发送（U1）。
   *
   * 默认关闭：一旦开放就失去「按账号」这个配额维度的天然约束，
   * 必须先确认部署形态（内部工具 vs 公网服务）再打开。
   * 打开后匿名流量走影子账号，配额模型不变，只是账号来源变得不可验证。
   */
  anon: {
    enabled: raw.ANON_SEND_ENABLED,
    maxFileSize: raw.ANON_MAX_FILE_SIZE,
    maxRoomBytes: raw.ANON_MAX_ROOM_BYTES,
    dailyBytes: raw.ANON_DAILY_BYTES,
  },

  /**
   * 组织内免注册（U1 的另一条路）。
   *
   * 与匿名的区别：这里仍然是一个**有凭证的账号**，只是凭证来自邀请码或域名，
   * 不需要用户自己想一个密码。因此配额、审计、封禁全都照旧成立。
   */
  access: {
    codes: raw.ACCESS_CODES.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    guestTtlHours: raw.GUEST_TTL_HOURS,
    orgDomains: raw.ORG_EMAIL_DOMAINS.split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    get inviteRequired(): boolean {
      return this.codes.length > 0;
    },
  },

  notify: {
    webhookUrl: raw.NOTIFY_WEBHOOK_URL ?? null,
    beforeHours: raw.NOTIFY_BEFORE_HOURS,
  },

  persistence: {
    // 未配置 DATABASE_URL 时退回内存仓储，便于零依赖冒烟
    driver: raw.DATABASE_URL ? ('prisma' as const) : ('memory' as const),
    databaseUrl: raw.DATABASE_URL,
    redisUrl: raw.REDIS_URL,
  },

  storage: {
    // 显式配置优先；配置了 S3_ENDPOINT + S3_BUCKET 就自动走对象存储
    driver:
      raw.STORAGE_DRIVER ??
      (raw.S3_ENDPOINT && raw.S3_BUCKET ? ('s3' as const) : ('local' as const)),
    dir: raw.STORAGE_DIR,
    endpoint: raw.S3_ENDPOINT,
    bucket: raw.S3_BUCKET,
    region: raw.S3_REGION,
    accessKey: raw.S3_ACCESS_KEY,
    secretKey: raw.S3_SECRET_KEY,
    forcePathStyle: raw.S3_FORCE_PATH_STYLE,
  },

  /**
   * 邮件通道。
   *
   * `enabled` 是唯一的开关判据：host + from 齐了才算通。
   * 业务代码一律问 `config.mail.enabled`，不要自己拼 `if (host && user && ...)`——
   * 判据散开之后必然出现「某个入口显示、另一个入口隐藏」的错位。
   */
  mail: {
    enabled: Boolean(raw.SMTP_HOST && raw.SMTP_FROM),
    host: raw.SMTP_HOST ?? null,
    port: raw.SMTP_PORT,
    secure: raw.SMTP_SECURE,
    user: raw.SMTP_USER ?? null,
    pass: raw.SMTP_PASS ?? null,
    from: raw.SMTP_FROM ?? null,
    fromName: raw.SMTP_FROM_NAME,
    allowInsecure: raw.SMTP_ALLOW_INSECURE,
    allowInvalidCert: raw.SMTP_ALLOW_INVALID_CERT,
    timeoutMs: raw.SMTP_TIMEOUT_MS,
  },

  /** 成本告警阈值：0 表示关闭该项 */
  costGuard: {
    totalWarnBytes: raw.RELAY_WARN_TOTAL_BYTES,
    userWarnBytes: raw.RELAY_WARN_USER_BYTES,
    alertTo: raw.ALERT_EMAIL_TO.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  /** 注册策略 */
  signup: {
    /**
     * 显式配置的邀请要求。
     *
     * `null` 表示「没配」——此时由站点模式推导（internal 默认要求，public 默认不要求）。
     * 保留 null 而不是提前折成布尔，是因为推导逻辑属于运营语义，
     * 放在 settings.service 里才能和环境变量之外的因素（库里的记录）一起判断。
     */
    inviteRequiredExplicit: raw.INVITE_REQUIRED ?? null,
  },

  /** 站点运行模式的初始值（库中无记录时使用） */
  site: {
    mode: raw.SITE_MODE,
    inviteRequiredExplicit: raw.INVITE_REQUIRED ?? null,
  },
} as const;

if (config.isProd && config.http.corsOrigins.includes('*')) {
  console.error('[config] 生产环境禁止 CORS 通配符，请显式列出来源');
  process.exit(1);
}

// 后台只配一半凭证是典型的部署失误：静默不启用比报错更难排查
if (Boolean(raw.ADMIN_EMAIL) !== Boolean(raw.ADMIN_PASSWORD)) {
  console.warn(
    '[config] ADMIN_EMAIL 与 ADMIN_PASSWORD 必须同时配置，当前后台管理端不会启用（/api/admin/* 返回 503）',
  );
}

// 邮件通道同理：只配一半等于「以为打开了通知，其实一封都没发出去」
if (Boolean(raw.SMTP_HOST) !== Boolean(raw.SMTP_FROM)) {
  console.warn(
    '[config] SMTP_HOST 与 SMTP_FROM 必须同时配置，当前邮件通道关闭（忘记密码 / 邀请 / 通知入口将隐藏）',
  );
}

// 生产环境明文投递是一次静默的凭据外泄，值得吵一声
if (config.isProd && config.mail.enabled && !config.mail.secure && config.mail.allowInsecure) {
  console.warn(
    '[config] 生产环境已允许明文 SMTP 投递（SMTP_ALLOW_INSECURE=true）——确认它只连内网 relay',
  );
}
