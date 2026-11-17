import type { FastifyInstance } from 'fastify';
import { config } from '../lib/env.js';
import { getRepos } from '../repositories/index.js';
import { getStorage } from '../storage/index.js';
import { getExpiryIndex } from '../services/expiry-index.js';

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
    let storageWriteOk = false;
    let storageDriver = config.storage.driver;
    let storageProvider: string | null = null;
    try {
      const storage = await getStorage();
      storageDriver = storage.driver;
      storageProvider = storage.provider;
      storageOk = true;
      /**
       * 写探测（NEW-1）：init() 成功只说明「资源准备好了」（目录在、bucket 在），
       * 不说明「此刻能写」。权限被运维改掉、磁盘写满这类故障
       * 只有真写一个探针对象才会暴露。put+delete 一个 0 字节对象，代价可忽略。
       */
      try {
        await storage.probe();
        storageWriteOk = true;
      } catch {
        storageWriteOk = false;
      }
    } catch {
      storageOk = false;
    }

    /**
     * Redis 探测（NEW-1）：配置了 REDIS_URL 时过期索引是巡检的快路径。
     * Redis 挂了系统仍可用（退回全表兜底扫描），但「慢」应当被看见——
     * 就绪态里如实反映它，运维才能在流量上来前发现降级。
     * 未配置 Redis 时视为「不适用」而非失败。
     */
    let redisOk: boolean | null = null;
    if (config.persistence.redisUrl) {
      redisOk = await getExpiryIndex(config.persistence.redisUrl).available().catch(() => false);
    }

    const degraded = !dbOk || !storageOk || !storageWriteOk || redisOk === false;

    const body = {
      status: degraded ? 'degraded' : 'ready',
      checks: {
        repository: { ok: dbOk, driver: repos.driver },
        storage: {
          ok: storageOk,
          write: storageWriteOk,
          driver: storageDriver,
          provider: storageProvider,
        },
        redis: redisOk === null ? { applicable: false } : { applicable: true, ok: redisOk },
      },
      timestamp: new Date().toISOString(),
    };

    if (degraded) {
      reply.status(503).send(body);
      return body;
    }
    return body;
  });
}
