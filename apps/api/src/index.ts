import { buildApp } from './app.js';
import { config } from './lib/env.js';
import { logger } from './lib/logger.js';
import { startExpirySweeper, stopExpirySweeper } from './services/expiry-sweeper.js';
import { getRepos } from './repositories/index.js';

async function main() {
  const app = await buildApp();

  // 提前初始化仓储，让连接/降级在启动阶段暴露，而不是首个请求时
  const repos = await getRepos();
  const ready = await repos.ping().catch(() => false);
  logger.info('startup checks', {
    driver: repos.driver,
    repositoryReady: ready,
    env: config.env,
    envFile: config.loadedEnvFile,
  });

  try {
    await app.listen({ port: config.http.port, host: config.http.host });
    logger.info('api listening', {
      url: `http://${config.http.host}:${config.http.port}`,
      corsOrigins: config.http.corsOrigins,
    });
  } catch (err) {
    logger.error('failed to listen', {
      reason: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }

  startExpirySweeper();

  /* ── 优雅停机：先停止接客，再关连接 ── */
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown initiated', { signal });
    stopExpirySweeper();

    const force = setTimeout(() => {
      logger.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 10_000);
    force.unref();

    try {
      await app.close();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error('shutdown error', {
        reason: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { reason: String(reason) });
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { message: err.message, stack: err.stack });
  });
}

void main();
