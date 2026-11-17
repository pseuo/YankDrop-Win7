/**
 * 桌面客户端「更新通道」的元数据出口 + 「崩溃上报」的落点。
 *
 * ## 为什么更新是纯拉取、且刻意不含任何上报字段
 *
 * 产品承诺：纯局域网模式下，服务端对传输零可见。这条承诺不是缺陷，
 * 是用户选择本地直传的唯一理由。因此更新功能**只能**是客户端主动来问
 * 「现在最新是哪版」，绝不能反过来上报「我是谁 / 我连了谁 / 我传了什么」。
 *
 * ## 崩溃上报（NEW-4）为什么可以落在这里，边界在哪
 *
 * 崩溃上报是**用户显式打开**的（客户端 settings.json: crashReportEnabled，
 * 默认关闭），且只在用户自配的服务地址上工作——纯局域网模式连这个
 * POST 都不会发生。载荷只有元数据（版本 / 系统 / panic 值 / 调用栈），
 * 客户端（internal/crash）在源头就不携带设备名、对端与文件名。
 *
 * 服务端侧的三条纪律：
 * 1. **只落日志，不落库**。崩溃不是合规事件，没必要为它建表——
 *    而日志是天然带保留期的，天然不会变成第二份用户档案。
 * 2. **限流 5/分钟/IP**。这个接口匿名可达，放开限流等于给了一个写日志的口子。
 * 3. **字段全部截断**。调用栈限 8 KB、panic 值限 500 字符（客户端已截，
 *    服务端不信任客户端的克制）。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { clientIp } from '../lib/client-ip.js';

const CrashReportBody = z.object({
  /** 客户端版本号（discovery.AppVersion），32 字符封顶 */
  version: z.string().max(32),
  /** 崩溃发生的组件：cli / gui / update-check / lan-share… */
  component: z.string().max(64),
  /** panic 值的字符串化结果（error / string / JSON），500 字符封顶 */
  panic: z.string().max(500),
  /** runtime.Stack 快照，8 KB 封顶 */
  stack: z.string().max(8192).optional(),
  os: z.string().max(32),
  arch: z.string().max(16),
  /** 崩溃发生时刻（客户端时钟，仅展示参考） */
  occurredAt: z.string().max(40).optional(),
});

export async function clientReleaseRoutes(app: FastifyInstance) {
  app.get('/api/client/release', async (): Promise<{
    version: string;
    downloadUrl: string | null;
    downloadPageUrl: string | null;
    notes: string;
    releasedAt: string | null;
    /** 安装包 sha256 摘要。客户端对自动替换强制校验，缺了它更新会被拒绝 */
    sha256: string | null;
  }> => {
    const r = config.clientRelease;
    // 下载页地址回退：没显式配就用站点源站 + /download，
    // 这样二维码指向的永远是「能长期更新的落地页」而不是某个具体 zip。
    const downloadPageUrl =
      r.downloadPageUrl ??
      (config.http.publicOrigin ? `${config.http.publicOrigin}/download` : null);

    return {
      version: r.version,
      downloadUrl: r.downloadUrl,
      downloadPageUrl,
      notes: r.notes,
      releasedAt: r.releasedAt,
      sha256: r.sha256,
    };
  });

  /** 崩溃上报落点：匿名可达（崩溃常发生在登录之前），限流收得极紧 */
  app.post('/api/client/crash', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = CrashReportBody.parse(req.body ?? {});

    logger.warn('client crash reported', {
      version: body.version,
      component: body.component,
      os: body.os,
      arch: body.arch,
      occurredAt: body.occurredAt ?? null,
      panic: body.panic,
      // 栈只留最里层的一段：排障要的是 panic 点附近的十几帧
      stack: body.stack?.slice(-2000),
      ip: clientIp(req),
    });

    return { ok: true };
  });
}
