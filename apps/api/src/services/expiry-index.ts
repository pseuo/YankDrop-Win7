/**
 * 过期索引（Redis ZSET）。
 *
 * 为什么需要它：
 * 第一版靠「每 60 秒全表扫一遍 expires_at <= now」。这在几十条记录时没问题，
 * 但扫描成本随历史记录线性增长——而绝大多数记录早就过期并被标记过了，
 * 每轮都在重复扫一堆不会再变的行。索引的意义是把「找出该清理的」
 * 从 O(全表) 变成 O(到期数量)。
 *
 * 设计取舍：
 * - **索引不是真相**。真相仍然是数据库里的 expires_at。索引丢了、Redis 挂了，
 *   业务结果必须一样：所以任何一步失败都退回全表巡检，而不是让清理停摆。
 * - **score 用到期时刻的毫秒时间戳**，ZRANGEBYSCORE 0 now 即「全部已到期」。
 *   member 用 transfer id，天然去重。
 * - **只索引中转过期**。局域网房间的 expiresAt 是房间存活期，到期不等于要销毁字节
 *   （它本来就没落盘），标记 expired 的语义不同，因此索引里只有 relay 记录。
 */
import { RedisClient } from '../lib/redis.js';
import { logger } from '../lib/logger.js';

/** 索引键：一个 ZSET 装全部待清理记录 */
export const EXPIRY_INDEX_KEY = 'yankdrop:expiry:relay';

export interface ExpiryIndex {
  /** 把一条记录登记到索引（score = 到期毫秒时间戳） */
  schedule(transferId: string, expiresAt: string): Promise<void>;
  /** 取出所有已到期（score <= now）的记录 id，最多 limit 条 */
  due(now: number, limit: number): Promise<string[]>;
  /** 清理成功后从索引摘除 */
  forget(transferIds: string[]): Promise<void>;
  /** 当前索引规模，仅用于日志/健康检查 */
  size(): Promise<number>;
  /** 底层是否可用（用于决定走索引还是退回全表） */
  available(): Promise<boolean>;
  close(): void;
}

/**
 * 无 Redis 时的空实现。
 * 所有方法都「成功但什么也没做」，配合调用方「索引拿不到就全表扫」的逻辑，
 * 行为与完全没有索引一致。
 */
export class NullExpiryIndex implements ExpiryIndex {
  async schedule(): Promise<void> {}
  async due(): Promise<string[]> {
    return [];
  }
  async forget(): Promise<void> {}
  async size(): Promise<number> {
    return 0;
  }
  async available(): Promise<boolean> {
    return false;
  }
  close(): void {}
}

export class RedisExpiryIndex implements ExpiryIndex {
  /**
   * 连续失败次数达到阈值后暂停使用一段时间。
   * 没有这个闸门，Redis 挂掉时每个请求都要等 3 秒连接超时，
   * 会把本来健康的巡检也拖慢。
   */
  private failures = 0;
  private mutedUntil = 0;

  constructor(
    private readonly client: RedisClient,
    private readonly muteAfterFailures = 3,
    private readonly muteMs = 30_000,
  ) {}

  private get muted(): boolean {
    return Date.now() < this.mutedUntil;
  }

  private onFailure(err: unknown) {
    this.failures += 1;
    if (this.failures >= this.muteAfterFailures) {
      this.mutedUntil = Date.now() + this.muteMs;
      // 只在刚进入静默时记一次，避免刷屏
      if (this.failures === this.muteAfterFailures) {
        logger.warn('expiry index muted, falling back to full scan', {
          failures: this.failures,
          muteMs: this.muteMs,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      this.failures = 0;
    }
  }

  private onSuccess() {
    this.failures = 0;
  }

  async schedule(transferId: string, expiresAt: string): Promise<void> {
    if (this.muted) return;
    const score = new Date(expiresAt).getTime();
    if (!Number.isFinite(score)) return;
    try {
      await this.client.zadd(EXPIRY_INDEX_KEY, score, transferId);
      this.onSuccess();
    } catch (err) {
      this.onFailure(err);
    }
  }

  async due(now: number, limit: number): Promise<string[]> {
    try {
      const ids = await this.client.zrangeByScore(EXPIRY_INDEX_KEY, 0, now, limit);
      this.onSuccess();
      return ids;
    } catch (err) {
      this.onFailure(err);
      return [];
    }
  }

  async forget(transferIds: string[]): Promise<void> {
    if (transferIds.length === 0) return;
    try {
      await this.client.zrem(EXPIRY_INDEX_KEY, transferIds);
      this.onSuccess();
    } catch (err) {
      this.onFailure(err);
    }
  }

  async size(): Promise<number> {
    try {
      return await this.client.zcard(EXPIRY_INDEX_KEY);
    } catch (err) {
      this.onFailure(err);
      return 0;
    }
  }

  async available(): Promise<boolean> {
    if (this.muted) return false;
    try {
      const ok = await this.client.ping();
      if (ok) this.onSuccess();
      else this.onFailure(new Error('PING 未返回 PONG'));
      return ok;
    } catch (err) {
      this.onFailure(err);
      return false;
    }
  }

  close(): void {
    this.client.close();
  }
}

/**
 * 建索引实例。REDIS_URL 缺失或格式非法时返回空实现而不是抛错——
 * 单机部署不装 Redis 是合法配置，不该因此起不来。
 */
export function createExpiryIndex(redisUrl: string | undefined): ExpiryIndex {
  if (!redisUrl) return new NullExpiryIndex();
  try {
    const client = new RedisClient({ url: redisUrl });
    logger.info('expiry index enabled', { backend: 'redis' });
    return new RedisExpiryIndex(client);
  } catch (err) {
    logger.warn('expiry index disabled, REDIS_URL 不可用', {
      reason: err instanceof Error ? err.message : String(err),
    });
    return new NullExpiryIndex();
  }
}

/**
 * 进程级单例。
 *
 * 必须共享同一个实例：连接复用是一方面，更重要的是「连续失败后暂时静默」
 * 这个状态得全局一致。如果写记录时用一条连接、清理时用另一条，
 * 一边认为 Redis 挂了、一边还在傻等超时，日志会互相矛盾。
 */
let singleton: ExpiryIndex | null = null;

export function getExpiryIndex(redisUrl: string | undefined): ExpiryIndex {
  if (!singleton) singleton = createExpiryIndex(redisUrl);
  return singleton;
}

export function resetExpiryIndex(): void {
  singleton?.close();
  singleton = null;
}
