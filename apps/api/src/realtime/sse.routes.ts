import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getRepos } from '../repositories/index.js';
import { verifyAccessToken } from '../services/token.service.js';
import { logger } from '../lib/logger.js';

const Query = z.object({
  token: z.string().optional(),
});

/**
 * 传输进度推送（SSE）。
 * 只用于「服务端中转」进度与状态变化；局域网直传的进度由 WebRTC DataChannel 自己上报，
 * 这里仅接收发送方 PATCH，然后广播给同一传输的其他订阅者。
 */
export async function realtimeRoutes(app: FastifyInstance) {
  const repos = await getRepos();

  // transferId -> subscribers
  const channels = new Map<string, Set<(event: string, data: unknown) => void>>();

  function broadcast(transferId: string, event: string, data: unknown) {
    const set = channels.get(transferId);
    if (!set) return;
    for (const send of set) {
      try {
        send(event, data);
      } catch {
        // 单个客户端断开会话，不影响其他人
      }
    }
  }

  /** 供路由层在状态更新后触发广播（通过 app.decorate 暴露） */
  app.decorate('broadcastTransfer', broadcast);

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

    const set = channels.get(params.id) ?? new Set();
    set.add(send);
    channels.set(params.id, set);

    // 立即推一次当前快照
    send('snapshot', transfer);

    const heartbeat = setInterval(() => {
      reply.raw.write(': hb\n\n');
    }, 15_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      set.delete(send);
      if (set.size === 0) channels.delete(params.id);
      logger.debug('sse disconnected', { transferId: params.id, userId: claims.sub });
    };

    req.raw.on('close', cleanup);
    req.raw.on('error', cleanup);
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    broadcastTransfer: (transferId: string, event: string, data: unknown) => void;
  }
}
