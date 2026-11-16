import { createPrismaRepos } from './prisma.js';
import { createMemoryRepos } from './memory.js';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Repos } from './types.js';

let cached: Repos | null = null;

export async function getRepos(): Promise<Repos> {
  if (cached) return cached;

  if (config.persistence.driver === 'prisma') {
    try {
      cached = await createPrismaRepos();
      logger.info('repositories ready', { driver: 'prisma' });
    } catch (err) {
      logger.error('prisma 初始化失败，降级为内存仓储（数据不持久）', {
        reason: err instanceof Error ? err.message : String(err),
      });
      cached = createMemoryRepos();
    }
  } else {
    cached = createMemoryRepos();
    logger.info('repositories ready', { driver: 'memory' });
  }

  return cached;
}

export type { Repos };
