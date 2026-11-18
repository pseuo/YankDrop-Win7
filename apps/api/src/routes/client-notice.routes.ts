/**
 * 桌面客户端公告出口（匿名、只读、无上报）。
 *
 * ## 两个端点，两种时效
 *
 * - `GET /api/client/notices`：常规通道。客户端启动拉一次，之后按
 *   `pollSeconds`（30 分钟）拉一次。带 ETag，内容没变就是 304——空轮询
 *   的成本被压到一次空响应。
 * - `GET /api/client/notices/stream`：紧急通道。SSE 长连接，后台保存
 *   紧急公告时立刻推一个「变了」信号，客户端收到后仍走上面那个拉取接口。
 *
 * ## 为什么不在这两个接口上做身份
 *
 * 与更新通道同一套理由：客户端只在用户自配了服务地址时才会来问，
 * 请求里不带设备名、不带账号、不带传输信息。服务端最多知道
 * 「有个匿名请求来问过公告」，这不足以还原任何人。
 *
 * ## 为什么 SSE 只推信号不推正文
 *
 * 推正文等于给客户端造出第二条渲染路径：校验、版本区间、排期过滤
 * 都得在两条路上各做一遍，而它们迟早会不一致。只推「变了」，
 * 解析规则就只有一处。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CLIENT_NOTICE_POLL_SECONDS } from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { ClientNoticeService } from '../services/client-notice.service.js';
import { onNoticeSignal } from '../realtime/notice-bus.js';
import { nowIso } from '../lib/id.js';
import { parseQuery } from '../lib/validate.js';

const NoticeQuery = z.object({
  /** 客户端版本，用于版本区间过滤。缺省时只下发「不限版本」的公告 */
  ver: z.string().max(32).optional(),
});

/** SSE 心跳间隔。低于 30s 是为了穿过大多数反代的 60s 空闲超时 */
const HEARTBEAT_MS = 25_000;

export async function clientNoticeRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const service = new ClientNoticeService(repos);

  app.get('/api/client/notices', {
    // 客户端 30 分钟才拉一次，120/分钟/IP 足够覆盖同一出口后面的整间办公室
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { ver } = parseQuery(NoticeQuery, req.query);
    const notices = await service.visibleFor(ver ?? null);
    const etag = service.etagFor(notices);

    reply.header('ETag', etag);
    /**
     * 必须是 must-revalidate 而不是长缓存：公告的价值在于「改完立刻生效」，
     * 中间层缓存 5 分钟就等于运营改完还要盯着表等。
     * 真正的带宽节省靠 ETag 的 304，不靠 max-age。
     */
    reply.header('Cache-Control', 'public, max-age=0, must-revalidate');

    if (req.headers['if-none-match'] === etag) {
      reply.code(304);
      return reply.send();
    }

    return {
      notices,
      issuedAt: nowIso(),
      pollSeconds: CLIENT_NOTICE_POLL_SECONDS,
    };
  });

  /**
   * 紧急公告长连接。
   *
   * 这里 `rateLimit: false`：SSE 是一条持续几分钟到几小时的连接，
   * 按「每分钟请求数」计它没有意义，反而会在重连风暴时误伤。
   * 真正的保护是客户端侧的重连退避（见 Go 的 noticeStream）。
   */
  app.get('/api/client/notices/stream', {
    config: { rateLimit: false },
  }, async (req, reply) => {
    reply.hijack();
    const res = reply.raw;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Caddy / Nginx 默认会缓冲响应体，缓冲中的 SSE 等于永远收不到
      'X-Accel-Buffering': 'no',
    });

    const write = (chunk: string): void => {
      try {
        res.write(chunk);
      } catch {
        // 对端已断开：交给 close 事件统一清理
      }
    };

    // retry 交给浏览器/客户端作为重连间隔的兜底建议
    write(`retry: 5000\nevent: ready\ndata: ${JSON.stringify({ pollSeconds: CLIENT_NOTICE_POLL_SECONDS })}\n\n`);

    const off = onNoticeSignal((signal) => {
      write(`event: notice\ndata: ${JSON.stringify(signal)}\n\n`);
    });

    const heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS);

    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      off();
      try {
        res.end();
      } catch {
        // 已经断了，end 会抛，忽略即可
      }
    };

    req.raw.on('close', close);
    req.raw.on('error', close);
    // 主动销毁时也要退订，否则订阅表会随连接数缓慢增长
    res.on('close', close);

    return reply;
  });
}
