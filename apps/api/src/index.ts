import { buildApp } from './app.js';
import { config } from './lib/env.js';
import { logger } from './lib/logger.js';
import { startExpirySweeper, stopExpirySweeper } from './services/expiry-sweeper.js';
import { getRepos } from './repositories/index.js';
import { initAudit } from './services/audit-bus.js';

async function main() {
  const app = await buildApp();

  // 提前初始化仓储，让连接/降级在启动阶段暴露，而不是首个请求时
  const repos = await getRepos();
  const ready = await repos.ping().catch(() => false);

  /*
   * 审计外送服务必须在巡检启动前初始化：
   * 巡检的每一轮都会问它「有没有要投递的」。晚一点初始化不会崩，
   * 但会白白丢掉前几轮的投递机会，而日志里只会出现一条 warn。
   */
  initAudit(repos);

  logger.info('startup checks', {
    driver: repos.driver,
    repositoryReady: ready,
    env: config.env,
    envFile: config.loadedEnvFile,
    // 指标开了没有、有没有令牌保护：这两件事必须能从启动日志一眼确认，
    // 否则「为什么 Prometheus 抓不到」要在两个系统之间对半天
    metrics: config.metrics.enabled ? (config.metrics.token ? 'on (token)' : 'on') : 'off',
    instanceId: config.instanceId,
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

  /**
   * 不可恢复错误必须退出进程。
   *
   * uncaughtException 之后进程状态不可信（可能已经写坏一半数据、丢了一个中间态），
   * 只记日志继续跑等于把「未知状态」当成服务正常运行——容器编排器会重启它，
   * 那才是恢复的唯一可靠途径。
   *
   * 注意 unhandledRejection：注册监听器会移除 Node 的默认崩溃行为，
   * 所以这里必须自己补上退出，否则这个处理器反而让进程比没有它时更难死。
   */
  const fatal = (msg: string, detail: Record<string, unknown>) => {
    logger.error(msg, detail);
    // logger 是同步写 stdout/stderr 的；再给事件循环一拍把缓冲落盘，然后退出
    setTimeout(() => process.exit(1), 250).unref();
    process.exitCode = 1;
  };
  process.on('unhandledRejection', (reason) => {
    fatal('unhandled rejection', { reason: String(reason) });
  });
  process.on('uncaughtException', (err) => {
    fatal('uncaught exception', { message: err.message, stack: err.stack });
  });
}

void main();
