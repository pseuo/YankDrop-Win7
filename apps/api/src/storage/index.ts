/**
 * 存储单例：按配置选驱动，启动时初始化一次。
 */
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { LocalRelayStorage } from './local.js';
import { S3RelayStorage } from './s3.js';
import type { RelayStorage } from './types.js';

let cached: RelayStorage | null = null;
let initializing: Promise<RelayStorage> | null = null;

export async function getStorage(): Promise<RelayStorage> {
  if (cached) return cached;
  // 并发首访只初始化一次
  if (initializing) return initializing;

  initializing = (async () => {
    const driver = config.storage.driver;

    if (driver === 's3') {
      const { endpoint, bucket, region, accessKey, secretKey, forcePathStyle } = config.storage;
      if (!bucket) throw new Error('S3_BUCKET 未配置，无法使用对象存储');
      const storage = new S3RelayStorage({
        endpoint,
        bucket,
        region,
        accessKey,
        secretKey,
        forcePathStyle,
      });
      await storage.init();
      logger.info('storage ready', { driver: 's3', bucket, endpoint: endpoint ?? 'aws' });
      cached = storage;
      return storage;
    }

    const storage = new LocalRelayStorage(config.storage.dir);
    await storage.init();
    logger.info('storage ready', { driver: 'local', dir: config.storage.dir });
    cached = storage;
    return storage;
  })();

  try {
    return await initializing;
  } finally {
    initializing = null;
  }
}

export type { RelayStorage };
