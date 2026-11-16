/**
 * 个人访问令牌（B 组：开放 API）。
 *
 * 一句话：给脚本 / CI / NAS 一把**可撤销、作用域受限、可审计**的长期钥匙，
 * 而这把钥匙在加密层面就调不动前台接口。
 *
 * 四条设计约束，缺一条这套东西就不该上线：
 *
 * 1. **只存哈希**。明文出现且仅出现一次（创建响应）。之后无法再取回——
 *    任何「让我再看一眼」的需求，答案都是「重新建一把」。
 *    与刷新令牌同一套思路：库泄露时攻击者得到一堆 sha256，而不是一堆可用的钥匙。
 *
 * 2. **独立 audience（`yankdrop-api`）**。令牌域隔离是加密层硬边界。
 *    一条能调 `/api/v1` 的令牌若能拿去调 `/api/auth/me`，
 *    那「给 CI 一把受限令牌」这件事从未成立过——
 *    CI 机器被攻破等于整站账号被接管。
 *
 * 3. **作用域粗粒度、三个值**。细粒度权限位最终会变成
 *    「这个 scope 到底包不包括那个接口」的反复解释，
 *    而使用者只有「自己写脚本的自己」。
 *
 * 4. **可撤销 + 记录 lastUsedAt**。长期令牌必须能被单独掐掉，
 *    而不是「改密码把所有设备踢下线」这种核弹；
 *    而 lastUsedAt 是「这把还在用吗」的唯一线索。
 */
import { createHash } from 'node:crypto';
import type { CreatedPersonalAccessToken, PatScope, PersonalAccessToken } from '@yankdrop/shared';
import {
  PAT_DEFAULT_TTL_DAYS,
  PAT_MAX_TTL_DAYS,
  PAT_PREFIX,
  PAT_AUDIENCE,
} from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { nowIso, randomToken } from '../lib/id.js';
import { logger } from '../lib/logger.js';
import type { PatRecord, Repos } from '../repositories/types.js';

/**
 * 令牌哈希。
 *
 * 用**裸 sha256** 而不是 scrypt：令牌本身是 48 字节的随机串（384 bit 熵），
 * 暴力枚举在数学上不可行，加盐慢哈希只会让每个 /api/v1 请求多花 100ms。
 * 密码必须用 scrypt，是因为人的密码熵低；这两者的前提完全不同。
 */
export function hashPat(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url');
}

/**
 * 明文片段，供界面辨认「这是哪一把」。
 *
 * 取前缀 + 后 4 位：够长到能与另一把区分，又短到不构成泄露——
 * 泄露 8 位前缀 + 4 位后缀，对 384 bit 熵的暴力搜索毫无帮助。
 */
function makeHint(secret: string): string {
  return `${secret.slice(0, PAT_PREFIX.length + 4)}…${secret.slice(-4)}`;
}

export interface PatAuthContext {
  userId: string;
  email: string;
  tokenId: string;
  tokenName: string;
  scopes: PatScope[];
  expiresAt: string | null;
}

export class PatService {
  constructor(private readonly repos: Repos) {}

  /**
   * 创建一把令牌。
   *
   * 返回的 `secret` 是本系统**唯一**一次能看到明文的地方。
   * 调用方（路由层）必须把它原样交给用户，且不要写进任何日志。
   */
  async create(
    userId: string,
    input: { name: string; scopes: PatScope[]; ttlDays: number },
    ctx: { ip: string | null },
  ): Promise<CreatedPersonalAccessToken> {
    const name = input.name.trim();
    if (!name) throw Errors.validation('请给这把令牌起个名字');

    if (input.scopes.length === 0) throw Errors.validation('至少选一个权限');

    /*
     * 有效期换算。
     *
     * ttlDays=0 表示**不过期**，这是给常驻 NAS / CI 用的显式选项。
     * 为什么允许：强制 90 天轮换的最终结果一定是
     * 「把长令牌贴进配置文件，然后忘了它」——那比一个明确标注「永不过期」
     * 且可随时撤销的令牌更糟。
     */
    const ttlDays = Math.min(Math.max(0, Math.trunc(input.ttlDays)), PAT_MAX_TTL_DAYS);
    const expiresAt = ttlDays === 0 ? null : new Date(Date.now() + ttlDays * 86_400_000).toISOString();

    /*
     * 明文形如 `ydp_<48字节 base64url>`。
     *
     * 带前缀的理由有两个：一是「这串东西是什么」能被一眼认出，
     * 二是各种密钥扫描工具（GitHub secret scanning 之类）认得出这个模式。
     */
    const secret = `${PAT_PREFIX}${randomToken(48)}`;

    const record = await this.repos.pats.create({
      userId,
      name,
      tokenHash: hashPat(secret),
      hint: makeHint(secret),
      scopes: input.scopes,
      expiresAt,
      ip: ctx.ip,
    });

    logger.info('personal access token created', {
      patId: record.id,
      userId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
    });

    return { token: toPatDto(record), secret };
  }

  /** 某账号的全部令牌（含已撤销）。明文永不出现 */
  async list(userId: string): Promise<PersonalAccessToken[]> {
    const rows = await this.repos.pats.listForUser(userId);
    return rows.map(toPatDto);
  }

  /** 撤销。只能撤自己的——越权撤销等于替别人关掉生产脚本 */
  async revoke(userId: string, id: string): Promise<PersonalAccessToken> {
    const rows = await this.repos.pats.listForUser(userId);
    const target = rows.find((r) => r.id === id);
    if (!target) throw Errors.notFound('令牌不存在');

    const updated = await this.repos.pats.revoke(id, nowIso());
    if (!updated) throw Errors.notFound('令牌不存在');

    logger.warn('personal access token revoked', { patId: id, userId });
    return toPatDto(updated);
  }

  /**
   * 校验一把令牌，返回它代表的身份与权限。
   *
   * 三种失败给三种文案，而不是一律 401：
   * 脚本作者需要知道「是过期了（该换一把）」还是「被撤销了（谁动的）」
   * 还是「根本没这把（配置抄错了）」。
   * 对外都映射成 401，但 message 不同——这条路径不会泄露「别人有没有这把令牌」，
   * 因为哈希不匹配本身就已经说明它不属于任何有效令牌。
   */
  async authenticate(secret: string): Promise<PatAuthContext> {
    if (!secret.startsWith(PAT_PREFIX)) {
      throw Errors.unauthorized('令牌格式不正确：应以 ydp_ 开头');
    }

    const record = await this.repos.pats.findByHash(hashPat(secret));
    if (!record) throw Errors.unauthorized('令牌无效：可能已被删除，或复制时缺了几位');

    if (record.revokedAt) {
      throw Errors.unauthorized(`令牌已于 ${record.revokedAt.slice(0, 10)} 被撤销`);
    }
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Errors.unauthorized(`令牌已于 ${record.expiresAt.slice(0, 10)} 过期`);
    }

    /*
     * 账号被停用时令牌一并失效。
     *
     * 这一条不能省：封禁的语义是「这个人不能再动任何东西」，
     * 若他手上的 PAT 还能继续上传文件，那封禁只是关掉了网页，
     * 而生产脚本还在照常跑。
     */
    const user = await this.repos.users.findById(record.userId);
    if (!user) throw Errors.unauthorized('令牌所属账号已不存在');
    if (user.disabledAt) throw Errors.forbidden('账号已被停用，令牌不可用');

    /*
     * 记录使用时刻。不 await 成败：这是附带动作，
     * 让它失败绝不该影响本次请求（一行统计 ≠ 一次业务操作）。
     */
    void this.repos.pats.touch(record.id, nowIso()).catch(() => undefined);

    return {
      userId: record.userId,
      email: user.email,
      tokenId: record.id,
      tokenName: record.name,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
    };
  }

  /** 校验作用域。缺失时给出「该开哪个权限」的具体提示，而不是干巴巴的 403 */
  static assertScope(ctx: PatAuthContext, need: PatScope): void {
    if (ctx.scopes.includes(need)) return;
    throw Errors.forbidden(
      `这把令牌没有「${need}」权限。请在设置页为它勾上对应作用域后重新创建`,
    );
  }
}

/** 记录 → 公开视图。**这里是明文消失的地方**：数据库记录里本来就只有哈希 */
export function toPatDto(row: PatRecord): PersonalAccessToken {
  const expired = row.expiresAt !== null && new Date(row.expiresAt).getTime() <= Date.now();
  return {
    id: row.id,
    name: row.name,
    hint: row.hint,
    scopes: row.scopes,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    /*
     * active 由服务端算好。
     *
     * 不让前端自己拼（!revokedAt && !expired）：那两个条件里
     * 「过期」依赖当前时刻，而客户端的钟可能不准；
     * 更麻烦的是每处各写一份判断，改规则时必然漏掉一处。
     */
    active: row.revokedAt === null && !expired,
  };
}

/** 默认有效期，供路由层在用户没指定时使用（与 shared 常量同源，不各写一份） */
export const PAT_DEFAULT_TTL = PAT_DEFAULT_TTL_DAYS;
/** audience 由 token 校验处统一引用，避免两处写不同的字符串 */
export { PAT_AUDIENCE };
