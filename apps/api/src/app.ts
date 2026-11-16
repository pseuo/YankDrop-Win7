import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';

import { config } from './lib/env.js';
import { logger } from './lib/logger.js';
import { registerErrorHandler } from './lib/error-handler.js';
import { authRoutes } from './routes/auth.routes.js';
import { transferRoutes } from './routes/transfer.routes.js';
import { relayRoutes } from './routes/relay.routes.js';
import { lanRoutes } from './routes/lan.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { adminRoutes } from './routes/admin.routes.js';
import { openApiRoutes } from './routes/openapi.routes.js';
import { presenceRoutes } from './routes/presence.routes.js';
import { siteRoutes } from './routes/site.routes.js';
import { realtimeRoutes } from './realtime/sse.routes.js';
import { signalingRoutes } from './realtime/signaling.routes.js';
import { RELAY_CHUNK_SIZE, LAN_PASS_HEADER, BANNER_IMAGE_MAX_BYTES } from '@yankdrop/shared';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: undefined,
    logger: false,
    // 只有明确配了 TRUST_PROXY 才信任 XFF；局域网房间的同网判定依赖真实来源地址
    trustProxy: config.http.trustProxy,
    genReqId: () => crypto.randomUUID(),
    bodyLimit: 1024 * 1024, // 元数据接口只收 JSON，文件字节走分片上传
  });

  /* ── 安全头 ── */
  await app.register(helmet, {
    contentSecurityPolicy: false, // API 不返回 HTML，CSP 交给前端静态站
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  /* ── CORS：显式来源 + 允许携带 Cookie ── */
  await app.register(cors, {
    origin: (origin, cb) => {
      // 同源请求 / SSR / curl 无 Origin
      if (!origin) return cb(null, true);
      if (config.http.corsOrigins.includes(origin)) return cb(null, true);
      logger.warn('cors rejected', { origin });
      // 用 403 而不是裸 Error（后者会被当成 500 内部错误）
      const err = new Error(`来源未授权：${origin}`) as Error & { statusCode?: number };
      err.statusCode = 403;
      return cb(err, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    // x-lan-pass：局域网房间的短时通行证走自定义头，必须显式放行
    allowedHeaders: ['Content-Type', 'Authorization', LAN_PASS_HEADER],
    maxAge: 86400,
  });

  await app.register(cookie, { secret: config.jwt.accessSecret });
  await app.register(rateLimit, {
    // 全局兜底：单 IP 每分钟请求上限（可配置，本地联调可放宽）
    max: config.limits.globalRateLimitPerMin,
    timeWindow: '1 minute',
    allowList: [],
    keyGenerator: (req) => req.ip,
    // 必须带上 statusCode，否则 Fastify 会把这里的返回值当成 500 响应体
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' },
    }),
  });
  await app.register(websocket, {
    options: { maxPayload: 256 * 1024 }, // 信令只传 SDP/ICE
  });

  /* ── 分片上传：二进制直传，不经 base64，也不进 JSON 解析 ── */
  app.addContentTypeParser(
    ['application/octet-stream', 'application/x-binary'],
    { parseAs: 'buffer', bodyLimit: RELAY_CHUNK_SIZE },
    (_req, body, done) => done(null, body),
  );

  /**
   * 公告图片上传同样走裸二进制。
   *
   * 为什么不复用上面那条：那条的 bodyLimit 是分片大小（8 MB），
   * 而公告图上限只有 2 MB。共用一条会把「接口自己的体积闸门」
   * 变成「由分片大小碰巧决定」，而分片大小是运维可调的——
   * 某天把分片调到 64 MB，上传口也跟着放宽了 32 倍，没人会注意到。
   *
   * 这里只注册**声明了图片类型**的 Content-Type：其余类型的 POST 仍然走 JSON 解析，
   * 不会因为多了一条解析器就把全局 bodyLimit 搅乱。
   */
  app.addContentTypeParser(
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    { parseAs: 'buffer', bodyLimit: BANNER_IMAGE_MAX_BYTES },
    (_req, body, done) => done(null, body),
  );

  /* ── 请求日志（结构化 + requestId 贯穿）── */
  app.addHook('onRequest', async (req) => {
    req.log = app.log;
    (req as unknown as { startTime: number }).startTime = Date.now();
  });

  app.addHook('onResponse', async (req, reply) => {
    const started = (req as unknown as { startTime?: number }).startTime ?? Date.now();
    logger.info('http', {
      requestId: req.id,
      method: req.method,
      url: req.url,
      status: reply.statusCode,
      ms: Date.now() - started,
      ip: req.ip,
    });
  });

  registerErrorHandler(app);

  /* ── 路由 ── */
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(transferRoutes);
  await app.register(relayRoutes);
  await app.register(lanRoutes);
  await app.register(siteRoutes);
  await app.register(adminRoutes);
  await app.register(realtimeRoutes);
  await app.register(signalingRoutes);
  /* ── B 组：同网设备列表 + 开放 API ── */
  await app.register(presenceRoutes);
  await app.register(openApiRoutes);

  app.decorate('app.config', config);

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: typeof config;
  }
}
