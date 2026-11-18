import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getRepos } from '../repositories/index.js';
import { verifyAccessToken } from '../services/token.service.js';
import { subscribeTransfer } from './broadcast.js';
import { logger } from '../lib/logger.js';

const Query = z.object({
  token: z.string().optional(),
});

/**
 * 传输进度推送（SSE）。
 * 只用于「服务端中转」进度与状态变化；局域网直传的进度由 WebRTC DataChannel 自己上报，
 * 这里仅接收发送方 PATCH，然后广播给同一传输的其他订阅者。
 *
 * 订阅表在 broadcast.ts（模块级）而不是本文件里：Fastify 的插件封装会让
 * app.decorate 出来的装饰器别的插件看不见，详见 broadcast.ts 的注释。
 */
export async function realtimeRoutes(app: FastifyInstance) {
  const repos = await getRepos();

  app.get('/api/transfers/:id/stream', async (req, reply) => {
    const { token } = Query.parse(req.query ?? {});
    const header = req.headers.authorization?.split(' ')[1];
    const raw = header ?? token;
    if (!raw) {
      reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '请先登录' } });
      return;
    }

    const claims = await verifyAccessToken(raw).catch(() => null);
    if (!claims) {
      reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '登录态已失效' } });
      return;
    }

    const params = z.object({ id: z.string().min(1) }).parse(req.params);
    const transfer = await repos.transfers.findById(params.id);
    if (!transfer) {
      reply.status(404).send({ error: { code: 'NOT_FOUND', message: '传输不存在' } });
      return;
    }
    if (transfer.senderId !== claims.sub && transfer.recipientUserId !== claims.sub) {
      reply.status(403).send({ error: { code: 'FORBIDDEN', message: '无权订阅' } });
      return;
    }

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(': connected\n\n');

    const send = (event: string, data: unknown) => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // 订阅表在模块级（broadcast.ts）：这里只管这条连接的生死。
    const unsubscribe = subscribeTransfer(params.id, send);

    // 立即推一次当前快照
    send('snapshot', transfer);

    const heartbeat = setInterval(() => {
      reply.raw.write(': hb\n\n');
    }, 15_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      logger.debug('sse disconnected', { transferId: params.id, userId: claims.sub });
    };

    req.raw.on('close', cleanup);
    req.raw.on('error', cleanup);
  });
}
