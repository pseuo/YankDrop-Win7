/**
 * 影子账号（U1）。
 *
 * 这个文件存在的唯一理由：**配额必须永远按账号算**。
 *
 * 一旦给匿名发送单开一套「按 IP 计数」的额度表，就会变成这样：
 * - 每加一条通道（匿名 / 游客 / 邀请 / SSO）维护一份计数器
 * - 「谁在用服务器」这件事再也说不清，后台只能看到两套互不相干的数
 * - 封禁一个人要封好几处，而且总有一处漏掉
 *
 * 所以匿名发送不是「没有账号」，而是「账号不可验证」：
 * 由 `IP + User-Agent + 自然日` 哈希出一个稳定的影子账号，写进 users 表，
 * kind = 'anon'。配额、审计、封禁、限流全部沿用既有路径，一行都不用改。
 *
 * 两个刻意的设计：
 *
 * 1. **自然日参与哈希 = 额度每天自动清零**。
 *    不这么做就要写「每日定时把 anon 账号的用量归零」的巡检，
 *    而巡检失败的那天，所有人都被卡住。让日期进哈希，重置就变成免费的。
 *    代价是「同一人跨零点会得到新额度」，这是刻意的：每日额度本来就是日粒度。
 *
 * 2. **邮箱是构造出来的、不可投递的**。
 *    `anon+<hash>@anon.invalid` —— `.invalid` 是 RFC 2606 保留的顶级域，
 *    永远不会被真实投递。用户表里因此不会出现能收信的假账号。
 */
import { createHash } from 'node:crypto';
import type { UserRecord } from '../repositories/types.js';
import type { Repos } from '../repositories/types.js';
import { randomToken } from '../lib/id.js';
import { logger } from '../lib/logger.js';

/** 影子账号邮箱的域名：RFC 2606 保留，永不投递 */
const ANON_DOMAIN = 'anon.invalid';
/** 影子账号的展示名前缀，后台列表里一眼能认出来 */
const ANON_LABEL_PREFIX = '匿名访客';

/**
 * 计算影子账号的稳定标识。
 *
 * 用 sha256 而不是直接拼 IP：邮箱是唯一键，明文 IP 会成为可读的隐私数据
 * 长驻在库里；而哈希之后仍然稳定（同一输入 → 同一账号），配额判定不受影响。
 *
 * 日期取自 **UTC**：多实例部署时若各机器用本地时区，跨时区会算出不同的哈希，
 * 于是「同一人」在两个机房被当成两个人，额度凭空翻倍。
 */
export function shadowKey(ip: string, userAgent: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const normalizedIp = ip.trim().toLowerCase() || 'unknown';
  // UA 只取前 128 字符：超长 UA 常来自爬虫，截断既能稳定哈希又能挡掉噪声
  const ua = userAgent.trim().toLowerCase().slice(0, 128) || 'unknown';
  return createHash('sha256').update(`${normalizedIp}|${ua}|${day}`).digest('base64url').slice(0, 22);
}

export interface ShadowAccountInput {
  ip: string;
  userAgent: string;
}

/**
 * 取得（必要时创建）当前请求对应的影子账号。
 *
 * 并发安全：同一个 IP 在同一天并发发起两次发送，可能同时走到 create。
 * 依赖 users.email 的唯一约束——后到的那个会失败，此时**重新查一次**
 * 就能拿到先到者建的记录。这样不必加锁，也不会产生两个影子账号。
 */
export async function ensureShadowAccount(
  repos: Repos,
  input: ShadowAccountInput,
): Promise<UserRecord> {
  const key = shadowKey(input.ip, input.userAgent);
  const email = `anon+${key}@${ANON_DOMAIN}`;

  const existing = await repos.users.findByEmail(email);
  if (existing) return existing;

  try {
    const created = await repos.users.create({
      email,
      displayName: `${ANON_LABEL_PREFIX}-${key.slice(0, 4)}`,
      /*
       * 密码哈希给一个随机不可用值：影子账号不能登录。
       * 用随机串而不是空串，是为了让「有人试图拿这个邮箱登录」必然失败，
       * 而不是撞上某种「空哈希被当合法」的实现细节。
       */
      passwordHash: `anon$${randomToken(24)}`,
    });
    logger.info('shadow account created', { key });
    return created;
  } catch {
    // 唯一键冲突（并发创建）→ 回查
    const raced = await repos.users.findByEmail(email);
    if (raced) return raced;
    throw new Error('创建匿名影子账号失败');
  }
}
