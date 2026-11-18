import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';

import { config } from './lib/env.js';
import { logger } from './lib/logger.js';
import { registerErrorHandler } from './lib/error-handler.js';
import { clientIp } from './lib/client-ip.js';
import { safeUrl } from './lib/http-format.js';
import { httpRequestsInFlight, observeHttpRequest, registerBuildInfo } from './lib/metrics.js';
import { authRoutes } from './routes/auth.routes.js';
import { transferRoutes } from './routes/transfer.routes.js';
import { relayRoutes } from './routes/relay.routes.js';
import { lanRoutes } from './routes/lan.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { adminRoutes } from './routes/admin.routes.js';
import { orgRoutes } from './routes/org.routes.js';
import { openApiRoutes } from './routes/openapi.routes.js';
import { presenceRoutes } from './routes/presence.routes.js';
import { pushRoutes } from './routes/push.routes.js';
import { siteRoutes } from './routes/site.routes.js';
import { clientReleaseRoutes } from './routes/client-release.routes.js';
import { clientNoticeRoutes } from './routes/client-notice.routes.js';
import { metricsRoutes } from './routes/metrics.routes.js';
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
    /**
     * 限流键必须用 clientIp 而不是 req.ip：
     * trustProxy 打开时 req.ip 取 XFF **最左**项——那正是客户端自己填的头，
     * 伪造 XFF 就能每请求换一个「IP」，限流形同虚设。
     * clientIp 只信「我们自己的代理写进来的最右项」，与局域网同网判定同一口径。
     */
    keyGenerator: (req) => clientIp(req) ?? req.ip ?? 'unknown',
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
    /*
     * 进行中请求数：抓取端拿它算「有没有卡住」。
     * 必须在 onRequest 加、在 onResponse 减，且**两边都要无条件执行**——
     * 用 onResponse 而不是 onError，是因为 onError 之后仍会走 onResponse，
     * 挂在两处会重复减，最后得到负数。
     */
    httpRequestsInFlight.inc();
  });

  app.addHook('onResponse', async (req, reply) => {
    const started = (req as unknown as { startTime?: number }).startTime ?? Date.now();
    const durationMs = Date.now() - started;

    logger.info('http', {
      requestId: req.id,
      method: req.method,
      // 只记路径：query 里带取件通行证 / SSE 令牌，原始 URL 落日志等于凭证明文
      url: safeUrl(req.url),
      status: reply.statusCode,
      ms: durationMs,
      ip: clientIp(req) ?? req.ip,
    });

    httpRequestsInFlight.dec();

    /*
     * 指标不记 `/metrics` 自身。
     *
     * 理由不是「省一条样本」，而是自我指涉会毁掉图表的含义：
     * 抓取频率一变，请求量曲线就跟着变，而那条曲线本来是用来
     * 观察**用户流量**的。更糟的是抓取端在故障恢复时的重试风暴
     * 会在图上表现为「流量突增」，让人误判成业务侧的问题。
     */
    if (req.url.startsWith('/metrics')) return;

    observeHttpRequest({
      method: req.method,
      /*
       * 用路由模板（`/api/transfers/:id`）而不是原始 URL。
       * 原始 URL 里带接收码与任意路径，那是一个**由客户端控制**的标签值——
       * 允许它进指标等于把内存和 Prometheus 的时序数一起交给扫描器。
       * 未匹配路由时 Fastify 不给 routerPath，此时折叠成 unmatched。
       */
      route: req.routeOptions?.url ?? 'unmatched',
      status: reply.statusCode,
      durationMs,
    });
  });

  registerErrorHandler(app);

  /* ── 路由 ── */
  await app.register(healthRoutes);
  await app.register(metricsRoutes);
  await app.register(authRoutes);
  await app.register(orgRoutes);
  await app.register(transferRoutes);
  await app.register(relayRoutes);
  await app.register(lanRoutes);
  await app.register(siteRoutes);
  await app.register(clientReleaseRoutes);
  await app.register(clientNoticeRoutes);
  await app.register(adminRoutes);
  await app.register(realtimeRoutes);
  await app.register(signalingRoutes);
  /* ── B 组：同网设备列表 + 开放 API ── */
  await app.register(presenceRoutes);
  await app.register(pushRoutes);
  await app.register(openApiRoutes);

  app.decorate('app.config', config);

  /*
   * 构建信息进指标：一次注册，之后不变。
   *
   * 放在 buildApp 而不是 index.ts，是为了让「起一个 app 就有完整指标」
   * 对所有入口（生产、测试、脚本）都成立 —— 指标缺了 build_info
   * 时，一张跨发版的曲线图就没法解释突变，而那种缺失只会在事后被发现。
   *
   * 这里取的是**配置意图**而不是运行时探测值：`config.persistence.driver`
   * 就是「配了 DATABASE_URL 即 prisma」，与实际选中的仓储一致；
   * 存储同理。真要探测需要 await，而那会把 buildApp 变成有副作用的初始化。
   */
  registerBuildInfo({
    version: process.env.npm_package_version ?? '0.2.0',
    env: config.env,
    repositoryDriver: config.persistence.driver,
    storageDriver: config.storage.driver,
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: typeof config;
  }
}
