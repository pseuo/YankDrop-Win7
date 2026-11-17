/**
 * WebRTC 信令：只交换 SDP / ICE，绝不碰文件字节。
 * 房间键 = 接收码（code）。发送方与接收方各占一个 slot。
 *
 * 消息协议（JSON）：
 *  client → server: { type: 'join', role: 'sender'|'receiver', code }
 *                   { type: 'signal', payload }        // offer/answer/candidate
 *                   { type: 'peer-info', localIps, label }  // 用于同网判断
 *  server → client: { type: 'peer-joined' | 'peer-left' }
 *                   { type: 'signal', payload, from }
 *                   { type: 'peer-info', localIps, label }
 *                   { type: 'error', message }
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { verifyAccessToken } from '../services/token.service.js';
import { getRepos } from '../repositories/index.js';
import { LanService } from '../services/lan.service.js';
import { clientIp } from '../lib/client-ip.js';
import { logger } from '../lib/logger.js';

const JoinMessage = z.object({
  type: z.literal('join'),
  role: z.enum(['sender', 'receiver']),
  code: z.string().min(4).max(32),
  /**
   * 接收方可以不带 token：零安装收件的底线是「打开链接就能收」，
   * 链接里的接收码本身就是短期凭证。发送方必须带 token（要认人、要能审计）。
   */
  token: z.string().min(10).optional(),
  /**
   * 局域网房间的通行证。房间被标记 lanOnly 时，
   * 访客必须先在 REST 层通过同网校验拿到它，否则进不了房间——
   * 校验只在 REST 做一次，信令层只验证凭据本身。
   */
  lanPass: z.string().min(10).optional(),
});

const SignalMessage = z.object({
  type: z.literal('signal'),
  payload: z.unknown(),
});

const PeerInfoMessage = z.object({
  type: z.literal('peer-info'),
  localIps: z.array(z.string()).max(10).default([]),
  /** STUN 反射地址：双方相同即代表同一 NAT 出口，同网判断的主依据 */
  publicIp: z.string().max(64).nullable().default(null),
  label: z.string().max(64).default('对端'),
});

const ClientMessage = z.discriminatedUnion('type', [
  JoinMessage,
  SignalMessage,
  PeerInfoMessage,
]);

type Socket = import('ws').WebSocket;
type RawData = import('ws').RawData;

interface Peer {
  socket: Socket;
  userId: string;
  role: 'sender' | 'receiver';
  label: string;
  localIps: string[];
  /** STUN 反射地址，随 peer-info 一起透传，服务端不解释只转发 */
  publicIp: string | null;
}

const rooms = new Map<string, Map<'sender' | 'receiver', Peer>>();

function send(socket: Socket, data: unknown) {
  if (socket.readyState === 1) socket.send(JSON.stringify(data));
}

export async function signalingRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const lan = new LanService(repos);

  app.get('/ws/signal', { websocket: true }, (socket, req) => {
    // 每个连接只允许 join 一次
    let joined: { code: string; role: 'sender' | 'receiver' } | null = null;

    /**
     * 消息必须**串行**处理：join 里有 await（验签），
     * 若并发处理，紧随 join 之后到达的 peer-info 会在 joined 仍是 null 时被判成「未加入房间」。
     * 用一条 promise 链把处理排成队列，保证顺序语义与 TCP 一致。
     */
    let chain: Promise<void> = Promise.resolve();

    const handle = async (parsed: z.infer<typeof ClientMessage>) => {
      if (parsed.type === 'join') {
        /**
         * 房间记录先取：sender 的房主校验、定向链接准入、lanOnly 通行证
         * 三条判定都要用它。接收码在拿到记录之前只是一个「待验证的钥匙」。
         */
        const record = await repos.transfers.findByCode(parsed.code).catch(() => null);

        // 发送方必须认人；接收方凭接收码进入即可（零安装）
        let userId = '';
        /**
         * 接收方的邮箱：只在「带了令牌」时才有值。
         * 定向链接（A1）的准入按邮箱判，所以这个变量不能省——
         * 只记 userId 会把「登录了但还没被 acceptByCode 绑定」的收件人挡在门外。
         */
        let viewerEmail = '';

        if (parsed.role === 'sender') {
          if (!parsed.token) {
            send(socket, { type: 'error', message: '发送方需要登录' });
            socket.close(4401, 'unauthorized');
            return;
          }
          const claims = await verifyAccessToken(parsed.token).catch(() => null);
          if (!claims) {
            send(socket, { type: 'error', message: '登录态已失效，请刷新后重试' });
            socket.close(4401, 'unauthorized');
            return;
          }
          userId = claims.sub;
          /**
           * 发送方必须是这条记录的房主（**任何**房间，不只 lanOnly）。
           *
           * 只验「令牌有效」等于任何登录者都能拿一个接收码占住发送槽：
           * 同角色重连会把真正的发送方踢掉（见下方 existing 分支），
           * 随后注入的 offer/ICE 就是攻击者的——直传字节从这里流出。
           * 记录不存在同样拒绝：没有记录就无法证明「这个码是你的房间」。
           */
          if (!record || record.senderId !== userId) {
            send(socket, { type: 'error', message: '你不是这个房间的创建者' });
            socket.close(4403, 'not-room-owner');
            return;
          }
        } else if (parsed.token) {
          // 接收方若已登录就顺便认一下，纯属加分项，失败不拦
          const claims = await verifyAccessToken(parsed.token).catch(() => null);
          userId = claims?.sub ?? '';
          viewerEmail = claims?.email ?? '';
        }

        /**
         * 定向链接（A1）：接收方必须通过准入才能进房间。
         *
         * 这一道不能省。REST 层挡住的是「看不到文件名」，
         * 而信令层挡住的是「拿不到字节」——直传的字节根本不经过 REST。
         * 只挡前者等于给了一个「看不到名字但能全量下载」的洞。
         *
         * 准入判定与 REST 完全同一口径（邮箱匹配 / 已绑定 / 发送方本人），
         * 这里只做「有没有资格站在这个房间里」这件事。
         */
        if (record?.recipientOnly && parsed.role === 'receiver') {
          const target = record.recipientEmail?.trim().toLowerCase();
          const actual = viewerEmail.trim().toLowerCase();
          const allowed =
            Boolean(userId && record.senderId === userId) ||
            Boolean(userId && record.recipientUserId === userId) ||
            Boolean(target && actual && target === actual);

          if (!allowed) {
            send(socket, { type: 'error', message: '这条链接只给指定收件人，请用被邀请的邮箱登录' });
            socket.close(4403, 'not-recipient');
            return;
          }
        }

        /* ── 局域网房间：访客必须持有效通行证，否则连 offer 都收不到 ── */
        if (record?.lanOnly) {
          if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
            send(socket, { type: 'error', message: '房间已过期，请让发送方重新创建' });
            socket.close(4404, 'room-expired');
            return;
          }
          if (parsed.role === 'receiver') {
            if (!parsed.lanPass) {
              send(socket, { type: 'error', message: '这个房间只允许同一局域网进入' });
              socket.close(4403, 'lan-pass-required');
              return;
            }
            const ok = await lan.verifyPass(parsed.lanPass, parsed.code).catch(() => null);
            if (!ok) {
              send(socket, { type: 'error', message: '通行证无效或已过期，请重新扫码进入' });
              socket.close(4403, 'lan-pass-invalid');
              return;
            }
          } else if (!userId) {
            send(socket, { type: 'error', message: '发送方需要登录' });
            socket.close(4401, 'unauthorized');
            return;
          } else if (record.senderId !== userId) {
            send(socket, { type: 'error', message: '你不是这个房间的创建者' });
            socket.close(4403, 'not-room-owner');
            return;
          }
        }

        const room = rooms.get(parsed.code) ?? new Map();
        const existing = room.get(parsed.role);
        if (existing && existing.socket !== socket) {
          // 同一角色重连：踢掉旧连接，保持最新
          try {
            existing.socket.close(4000, 'replaced');
          } catch {
            /* ignore */
          }
        }
        room.set(parsed.role, {
          socket,
          userId,
          role: parsed.role,
          label: parsed.role === 'sender' ? '发送方' : '接收方',
          localIps: [],
          publicIp: null,
        });
        rooms.set(parsed.code, room);

        joined = { code: parsed.code, role: parsed.role };

        const peerRole = parsed.role === 'sender' ? 'receiver' : 'sender';
        const peer = room.get(peerRole);
        if (peer) {
          send(socket, { type: 'peer-joined', role: peerRole });
          send(peer.socket, { type: 'peer-joined', role: parsed.role });
          if (peer.localIps.length > 0 || peer.publicIp) {
            send(socket, {
              type: 'peer-info',
              localIps: peer.localIps,
              publicIp: peer.publicIp,
              label: peer.label,
            });
          }
        }

        logger.debug('signaling joined', {
          code: parsed.code,
          role: parsed.role,
          userId: userId || '(anonymous)',
          ip: clientIp(req),
        });
        return;
      }

      if (!joined) {
        send(socket, { type: 'error', message: '请先加入房间' });
        return;
      }

      const room = rooms.get(joined.code);
      const self = room?.get(joined.role);
      if (!room || !self) return;

      const peerRole = joined.role === 'sender' ? 'receiver' : 'sender';
      const peer = room.get(peerRole);

      if (parsed.type === 'signal') {
        if (!peer) {
          send(socket, { type: 'error', message: '对端尚未加入' });
          return;
        }
        send(peer.socket, { type: 'signal', payload: parsed.payload, from: joined.role });
        return;
      }

      if (parsed.type === 'peer-info') {
        self.localIps = parsed.localIps;
        self.publicIp = parsed.publicIp;
        self.label = parsed.label;
        if (peer) {
          send(peer.socket, {
            type: 'peer-info',
            localIps: parsed.localIps,
            publicIp: parsed.publicIp,
            label: parsed.label,
          });
        }
      }
    };

    socket.on('message', (raw: RawData) => {
      let parsed: z.infer<typeof ClientMessage>;
      try {
        parsed = ClientMessage.parse(JSON.parse(raw.toString()));
      } catch {
        send(socket, { type: 'error', message: '信令消息格式不正确' });
        return;
      }

      // 串行排队：保证 join 的验签完成后再处理后续消息
      chain = chain
        .then(() => handle(parsed))
        .catch((err: unknown) => {
          logger.warn('signaling message failed', {
            reason: err instanceof Error ? err.message : String(err),
          });
        });
    });

    socket.on('close', () => {
      if (!joined) return;
      const room = rooms.get(joined.code);
      const self = room?.get(joined.role);
      if (!room || !self || self.socket !== socket) return;

      room.delete(joined.role);
      const peerRole = joined.role === 'sender' ? 'receiver' : 'sender';
      const peer = room.get(peerRole);
      if (peer) send(peer.socket, { type: 'peer-left', role: joined.role });
      if (room.size === 0) rooms.delete(joined.code);

      logger.debug('signaling left', { code: joined.code, role: joined.role });
    });

    socket.on('error', (err: Error) => {
      logger.warn('signaling socket error', { message: err.message });
    });
  });
}
