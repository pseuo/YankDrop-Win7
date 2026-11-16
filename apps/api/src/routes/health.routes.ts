import type { FastifyInstance } from 'fastify';
import { config } from '../lib/env.js';
import { getRepos } from '../repositories/index.js';
import { getStorage } from '../storage/index.js';

/** 存活探针：进程在跑就返回 200 */
export async function healthRoutes(app: FastifyInstance) {
  app.get('/health', async () => ({
    status: 'ok',
    service: 'yankdrop-api',
    env: config.env,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  }));

  /** 就绪探针：依赖可用才返回 200，否则 503 */
  app.get('/ready', async (_req, reply) => {
    const repos = await getRepos();
    const dbOk = await repos.ping().catch(() => false);

    // 存储是 relay 通道的硬依赖：初始化失败即便 DB 正常也不该算 ready
    let storageOk = false;
    let storageDriver = config.storage.driver;
    try {
      const storage = await getStorage();
      storageDriver = storage.driver;
      storageOk = true;
    } catch {
      storageOk = false;
    }

    const body = {
      status: dbOk && storageOk ? 'ready' : 'degraded',
      checks: {
        repository: { ok: dbOk, driver: repos.driver },
        storage: { ok: storageOk, driver: storageDriver },
      },
      timestamp: new Date().toISOString(),
    };

    if (!dbOk || !storageOk) {
      reply.status(503).send(body);
      return body;
    }
    return body;
  });
}
