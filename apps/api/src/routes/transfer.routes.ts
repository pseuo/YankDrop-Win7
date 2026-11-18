import type { FastifyInstance } from 'fastify';
import {
  availableTicketKinds,
  CreateTransferInput,
  ExtendTransferInput,
  isBlockedFileName,
  RECENT_RECIPIENTS_LIMIT,
  ReportTransferInput,
  RouteProbeResult,
  TransferVerifyInput,
  UnlockTransferInput,
  type ReceivePassIssue,
  type ReceiveGate,
  type RecentRecipient,
  type Transfer,
} from '@yankdrop/shared';
import { z } from 'zod';
import { getRepos } from '../repositories/index.js';
import { broadcastTransfer } from '../realtime/broadcast.js';
import { nowIso } from '../lib/id.js';
import { TransferService, type ReceiveViewer } from '../services/transfer.service.js';
import { relayPurge } from '../services/relay.service.js';
import { getExpiryIndex } from '../services/expiry-index.js';
import { getMailService } from '../services/mail.service.js';
import { getPushService } from '../services/push.service.js';
import { SettingsService } from '../services/settings.service.js';
import { ensureShadowAccount } from '../services/shadow-account.js';
import { notifyPickup, notifyReceipt } from '../services/notifier.js';
import { verifyReceivePass, signReceivePass } from '../services/token.service.js';
import { config } from '../lib/env.js';
import { requireAuth, attachOptionalAuth } from '../lib/auth-guard.js';
import { clientIp } from '../lib/client-ip.js';
import { contentDisposition, csvCell } from '../lib/http-format.js';
import { parseBody, parseParams, parseQuery, pickUserId } from '../lib/validate.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const IdParams = z.object({ id: z.string().min(1) });
const CodeParams = z.object({ code: z.string().min(1).max(32) });

/**
 * 取件通行证的读取顺序：query 优先，其次 header。
 *
 * 原生下载（`<a download>`）只能从 URL 带凭证，所以 query 是主路径；
 * header 那条留给 fetch/XHR 调用者，它们不需要把 pass 写进日志。
 */
const PassQuery = z.object({ pass: z.string().min(10).max(4096).optional() });

const ListQuery = z.object({
  direction: z.enum(['outbound', 'inbound', 'all']).default('all'),
});

const CreateBody = CreateTransferInput.extend({
  probe: RouteProbeResult.optional().nullable(),
  /** 组织空间归属（NEW-6）。必须先通过成员校验才生效，见创建处理函数 */
  orgId: z.string().max(64).optional().nullable(),
});

const StatusBody = z.object({
  status: z.enum(['connecting', 'transferring', 'completed', 'failed', 'canceled']),
  transferredBytes: z.number().int().nonnegative().optional(),
  errorMessage: z.string().max(500).nullable().optional(),
});

const DegradeBody = z.object({
  reason: z.string().min(1).max(300).default('ice-failed'),
});

export async function transferRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  // 带上过期索引：新建中转记录时登记到期时刻，巡检就不必全表扫
  const service = new TransferService(repos, getExpiryIndex(config.persistence.redisUrl));
  const mail = getMailService();
  const push = getPushService(repos);

  /**
   * 把状态变化推给订阅这条传输的 SSE 连接。
   *
   * 为什么放在路由层而不是 service：service 只拿到仓储，推送需要进程级的订阅表
   * （realtime/broadcast.ts）。
   *
   * 推失败绝不能影响主流程——状态已经落库了，推不出去只是订阅方晚点自己查。
   */
  const pushTransfer = (id: string, event: string, data: unknown): void => {
    try {
      broadcastTransfer(id, event, data);
    } catch (err) {
      logger.warn('sse broadcast failed', { transferId: id, event, err: String(err) });
    }
  };

  /**
   * 「提前删除」的实体清理：按传输快照路由回原存储。
   * relayPurge 内部处理存储不可用的情况——跳过实体删除并记日志，
   * 状态照常推进（至少用户点下去有结果，而不是一个 500）。
   */
  const purgeFor = relayPurge();

  /**
   * 把「这次访问者是谁」拼成一个 viewer。
   *
   * 三个来源，优先级从可信到弱：
   * 1. 登录令牌（attachOptionalAuth 已经填好 req.auth）——邮箱与 id 都有
   * 2. 取件通行证（?pass= 或 x-receive-pass）——只带 id，**必须回查邮箱**
   * 3. 都没有 → 匿名访客
   *
   * 为什么 pass 那条一定要回查用户：准入判定是「邮箱匹配」，而 pass 里只有 sub。
   * 不回查就会出现一个极其诡异的失败——收件人明明换到了 pass，
   * 访问时却因为「没有邮箱可匹配」被当成陌生人 404。
   *
   * 为什么 pass 只在「令牌不存在」时才用：令牌是更强的证据，
   * 而 pass 是可以放进 URL、会进日志的东西，能不用就不用。
   */
  const resolveViewer = async (
    req: Parameters<typeof attachOptionalAuth>[0],
    code: string,
  ): Promise<ReceiveViewer> => {
    await attachOptionalAuth(req);
    if (req.auth) return { userId: req.auth.sub, email: req.auth.email };

    const headerPass = req.headers['x-receive-pass'];
    const rawPass =
      (typeof headerPass === 'string' ? headerPass : headerPass?.[0]) ??
      (typeof req.query === 'object' && req.query !== null
        ? (req.query as Record<string, unknown>).pass
        : undefined);

    if (typeof rawPass === 'string' && rawPass.length >= 10) {
      const claims = await verifyReceivePass(rawPass, code);
      if (claims) {
        // 回查邮箱：邮箱是定向链接的准入口径，pass 本身不携带它
        const owner = await repos.users.findById(claims.sub).catch(() => null);
        return { userId: claims.sub, email: owner?.email };
      }
    }
    return {};
  };

  /* ── 创建传输（服务端据此决定 lan 直传记录 or relay 中转记录）── */
  /**
   * 不再挂 requireAuth：匿名通道（U1）打开时，未登录也能发。
   *
   * 身份判定顺序（三步，缺一不可）：
   * 1. 带令牌 → 正常账号，走原来的配额
   * 2. 无令牌 + 匿名开关关闭 → 401，与以前完全一致
   * 3. 无令牌 + 匿名开关打开 → 取/建影子账号，走匿名配额
   *
   * 为什么「匿名」必须还是一个账号：见 services/shadow-account.ts 的文件头。
   */
  app.post('/api/transfers', async (req, reply) => {
    const body = parseBody(CreateBody, req.body);
    await attachOptionalAuth(req);

    const settings = new SettingsService(repos);
    const current = await settings.current();

    let userId: string;
    let senderLabel: string;
    let senderKind: 'member' | 'guest' | 'anon';
    /** 是否具备「永久保存」上传权限。匿名影子账号永远没有 */
    let canUploadPermanent = false;

    if (req.auth) {
      userId = req.auth.sub;
      senderLabel = req.auth.name || '本机';
      senderKind = 'member';
      /**
       * 权限现查一次库，不塞进 JWT。
       *
       * 塞进令牌的话，后台刚收回某个人的永久权限之后，
       * 他手上那张还没过期的令牌仍然能传永久文件——最长 15 分钟。
       * 这条权限管的是「服务器磁盘占用多久」，不能有这种窗口。
       */
      const sender = await repos.users.findById(userId);
      canUploadPermanent = sender?.canUploadPermanent ?? false;
    } else {
      if (!current.anonSendEnabled) {
        throw Errors.unauthorized('请先登录');
      }
      const shadow = await ensureShadowAccount(repos, {
        ip: clientIp(req) ?? 'unknown',
        userAgent: String(req.headers['user-agent'] ?? ''),
      });
      userId = shadow.id;
      senderLabel = '匿名访客';
      senderKind = 'anon';
      logger.info('anonymous transfer created', { shadowUserId: shadow.id });
    }

    /**
     * 文件条目数上限（U5）。
     *
     * 与 CreateTransferInput 的 max(50) 分开：目录递归后条目天然多，
     * 但那条 50 的约束是「手选最多 50 个」的保护，两者不该同涨同落。
     */
    if (body.files.length > config.limits.maxEntriesPerTransfer) {
      throw Errors.validation(
        `单次最多 ${config.limits.maxEntriesPerTransfer} 个文件条目（拖文件夹时请分批）`,
      );
    }

    /**
     * 内容策略（O4）：可执行 / 脚本类文件在建房时拦掉。
     *
     * 只做黑名单而不是扫描：分片是流式写入、不落临时文件，
     * 这是「6 小时销毁、不长期留文件」这套前提能成立的原因。
     */
    const blocked = body.files.filter((f) => isBlockedFileName(f.name));
    if (blocked.length > 0) {
      throw Errors.validation(
        `不允许传输可执行 / 脚本类文件：${blocked
          .slice(0, 3)
          .map((f) => f.name)
          .join('、')}。这类文件请改用其他方式传递`,
      );
    }

    /**
     * Idempotency-Key：客户端重试的防重键（网络超时重发、双击发送按钮）。
     * 8~128 字符的任意不透明串，原样落库；同键重试返回已创建的那条记录。
     */
    const idempotencyKey = (() => {
      const raw = req.headers['idempotency-key'];
      const value = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) ? raw[0] : undefined;
      return value && value.length >= 8 && value.length <= 128 ? value : null;
    })();

    /**
     * 组织空间归属（NEW-6）：必须先证明「你是这个空间的成员」才生效。
     * 没有这一道，任何人都能往一个并不属于他的空间里记字节——
     * 组织的额度与审计从此可以被陌生人污染。
     */
    let orgId: string | null = null;
    if (body.orgId) {
      const membership = await repos.orgs.findMembership(body.orgId, userId);
      if (!membership) throw Errors.forbidden('你不在这个组织空间里');
      orgId = body.orgId;
    }

    const transfer = await service.create(body, {
      userId,
      senderLabel,
      probe: body.probe ?? null,
      senderKind,
      canUploadPermanent,
      // 服务端观察到的来源地址（按 IP 日额度与滥用归因），非客户端自报
      senderIp: clientIp(req),
      idempotencyKey,
      orgId,
    });

    /**
     * 填了收件邮箱就顺手发一封取件通知。
     *
     * 放在创建成功之后、且**不 await 成败**：信发不出去不该让「建房」失败——
     * 用户这时候链接已经拿到了，让他因为 SMTP 抽风而重来一次毫无道理。
     * 真正需要知道的失败信息在 notifier 里记日志，后台也能从 channels 看到通道状态。
     *
     * 定向链接（A1）时这封信几乎是**必需**的：对方拿不到链接就等于收不到东西，
     * 而定向链接又不能随便转发。所以它比普通链接更需要这封邮件。
     */
    if (body.recipientEmail && senderKind !== 'anon') {
      void notifyPickup(mail, {
        senderName: senderLabel,
        recipientEmail: body.recipientEmail,
        transfer,
      });
    }

    reply.status(201);
    return transfer;
  });

  /* ── 我的传输列表 ── */
  app.get('/api/transfers', { preHandler: requireAuth }, async (req) => {
    const { direction } = parseQuery(ListQuery, req.query);
    const rows = await service.listMine(pickUserId(req), direction);
    return rows;
  });

  /**
   * 常用收件人（A5）。
   *
   * 只读**本人**的历史，绝不跨账号——这不是通讯录，只是「上次发给谁」。
   * 聚合在仓储层用一条分组查询完成，不把历史记录读进进程。
   */
  app.get('/api/transfers/recipients', { preHandler: requireAuth }, async (req) => {
    const rows = await service.recentRecipients(pickUserId(req), RECENT_RECIPIENTS_LIMIT);
    return rows satisfies RecentRecipient[];
  });

  /* ── 详情 ── */
  app.get('/api/transfers/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    return service.getById(id, pickUserId(req));
  });

  /* ── 状态推进 ── */
  app.patch('/api/transfers/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(StatusBody, req.body);
    const updated = await service.updateStatus(id, pickUserId(req), body.status, {
      transferredBytes: body.transferredBytes,
      errorMessage: body.errorMessage,
    });
    // 状态变了就推给订阅方：发送方页面据此实时显示「对方已接收」这类状态。
    pushTransfer(id, 'status', updated);
    return updated;
  });

  /* ── 打洞失败降级为中转 ── */
  app.post('/api/transfers/:id/degrade', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const { reason } = parseBody(DegradeBody, req.body);
    const degraded = await service.degradeToRelay(id, pickUserId(req), reason);
    // 通道变了，订阅方要知道：否则它会一直按「直传」显示。
    pushTransfer(id, 'status', degraded);
    return degraded;
  });

  /**
   * 续约（改版）。
   *
   * 请求体里的 hours 已**被忽略**（保留字段只为兼容旧前端，见 ExtendTransferInput）。
   * 时长固定为 RENEWAL_HOURS，次数上限由服务端记录在 extendedCount 上裁定。
   *
   * 为什么把「不可指定时长」做在服务端而不是只在前端限制：
   * 续约接口本身是公开契约，用 curl 一样能打。前端约束只是体验，
   * 真正能守住「一次 3 小时」这条规则的只有这里。
   */
  app.post('/api/transfers/:id/extend', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    // 解析一次以保证请求体形状合法（多余字段被忽略），时长不由它决定
    parseBody(ExtendTransferInput, req.body);
    return service.extendExpiry(id, pickUserId(req));
  });

  /**
   * 提前删除（撤回）。
   *
   * 与「取消」合并成同一个端点：对用户来说这两件事都是「我不想要了」，
   * 差别只在于「现在删字节」还是「交给巡检删」。而后者只是实现细节——
   * 让用户去理解「删」和「取消」的区别，只会让他选错。
   *
   * 因此这里一律走 deleteMine（先删实体再改状态）。
   * 传输进行中（分片还在写）时删实体理论上会和写入打架，
   * 但那种情况下用户真正想表达的是「停下」——分片写入本身会因为
   * 记录状态变成 canceled 而在下一次守卫处失败，实体删除随后也会覆盖。
   */
  app.delete('/api/transfers/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    return service.deleteMine(id, pickUserId(req), purgeFor);
  });

  /* ── 零安装收件：凭接收码取元数据，无需登录 ── */
  app.get('/api/receive/:code', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    // 带上可选身份：登录用户看到的方向与匿名用户不同；定向链接要看邮箱
    const viewer = await resolveViewer(req, code);
    return service.getByCode(code, viewer);
  });

  /**
   * 定向链接的准入探测（A1，匿名可读）。
   *
   * 收件页在拿到 404 之前不可能知道「这是因为链接坏了，还是因为我该先登录」。
   * 没有这个接口，唯一的选择是先弹一个登录框再解释——那种顺序会让
   * 「零安装接收」的用户第一反应是产品坏了。所以给它一个只回两个布尔的探针。
   *
   * 信息边界：**只回「这条是不是定向的」「你有没有通过」**，
   * 不回文件名、不回文件数、不回发送方、不回收件邮箱。
   * 定向链接未通过时连「有 3 个文件」都不能说——那本身就是内容信息。
   */
  app.get('/api/receive/:code/gate', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const row = await repos.transfers.findByCode(code);
    if (!row || row.status === 'canceled') {
      // 与未知接收码完全一致：探针不能变成「这条链接是否存在」的探测器
      throw Errors.notFound('接收码无效或已失效');
    }

    if (!row.recipientOnly) {
      return { recipientOnly: false, allowed: true, reason: null } satisfies ReceiveGate;
    }

    const viewer = await resolveViewer(req, code);
    // 发送方本人、已绑定账号、邮箱匹配都算通过；判定交给服务层同一口径
    const allowed = await service
      .getByCode(code, viewer)
      .then(() => true)
      .catch(() => false);

    return {
      recipientOnly: true,
      allowed,
      reason: allowed ? null : viewer.userId ? 'not-recipient' : 'login-required',
    } satisfies ReceiveGate;
  });

  /**
   * 换取件通行证（A1）。
   *
   * 只有通过准入的人能换到，且 pass 绑定这一条接收码。
   * 为什么不让前端自己把令牌塞进下载 URL：那等于把 15 分钟的访问令牌
   * 写进浏览器历史与反代日志，而访问令牌能做的事远不止下载这一个文件。
   */
  app.post('/api/receive/:code/pass', { preHandler: requireAuth }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const userId = pickUserId(req);
    const email = req.auth?.email ?? '';

    // 复用 getByCode 的准入判定：能读元数据就能换 pass，口径只此一处
    await service.getByCode(code, { userId, email });

    const { pass, expiresAt } = await signReceivePass({ code, sub: userId });
    return { pass, expiresAt } satisfies ReceivePassIssue;
  });

  /* ── 收件页确认取件（把接收方绑定到账号，便于审计）── */
  app.post('/api/receive/:code/accept', { preHandler: requireAuth }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    // 带上邮箱：定向链接的准入按邮箱判（对方可能今天才注册）
    const accepted = await service.acceptByCode(code, pickUserId(req), req.auth?.email ?? '');
    // 接收方一接入，发送方就该知道「有人在取了」——这是这条推送最典型的场景。
    pushTransfer(accepted.id, 'status', accepted);
    return accepted;
  });

  /**
   * 凭提取码解锁（U6）。
   *
   * 限流与「取件元数据」同档（30/分钟/IP）。
   * 没有它，一个 4 位数字提取码可以在几分钟内被穷举——
   * 提取码的安全强度远低于接收码，限流是这个设计能成立的前提，
   * 不是「顺手加的保护」。
   */
  app.post('/api/receive/:code/unlock', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const body = parseBody(UnlockTransferInput, req.body);
    const viewer = await resolveViewer(req, code);
    return service.unlockByCode(code, body.pin, viewer);
  });

  /**
   * 取件回执（直传路径）。
   *
   * 中转的下载由服务端在流式响应里自己记；直传的字节根本不经过服务器，
   * 只能由客户端在开始接收时上报一次。所以这个接口是**匿名可达**的——
   * 收件人本来就不需要登录。
   *
   * 幂等性：重复上报只会让 downloadCount 累加，不会产生别的副作用，
   * 因此不需要额外去重（去重的成本高于重复计数的影响）。
   */
  app.post('/api/receive/:code/downloaded', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    // 带可选身份：登录用户上报回执时，回执里能显示「谁取的」；
    // 定向链接还要靠它判准入（否则非收件人能刷高 downloadCount）
    const viewer = await resolveViewer(req, code);
    const { firstTime, count } = await service.recordDownload(code, viewer);

    /**
     * 第一次取件时给发送方发回执。
     * 不 await：回执是附属动作，不能拖慢接收方的下载启动。
     */
    if (firstTime) {
      const record = await repos.transfers.findByCode(code);
      if (record) {
        const recipientLabel = req.auth?.name ?? '对方';
        void notifyReceipt(mail, repos, {
          transferId: record.id,
          recipientLabel,
        });
        // Web Push 并行通道：发送方订阅了就能秒收到，不必等邮件
        void push.notifyPickupReceipt({
          senderId: record.senderId,
          code: record.code,
          recipientLabel,
        });
        // 对方真的取走了：推给订阅中的发送方，让页面不用刷新就知道。
        pushTransfer(record.id, 'picked-up', { recipientLabel, at: nowIso() });
      }
    }

    return { ok: true, firstTime, downloadCount: count };
  });

  /**
   * 上报端到端校验结果（A4）。
   *
   * 允许两条路径写入：发送方（自己算的摘要）与通过准入的接收方。
   * 幂等：同一侧重复上报是覆盖，不是追加——每次重传都会重新算一遍，
   * 留一串历史摘要对用户没有任何价值。
   *
   * 匿名可达（同 downloaded）：收件人零安装，不能为了上报摘要要求他注册。
   */
  app.post('/api/receive/:code/verify', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const body = parseBody(TransferVerifyInput, req.body);
    const viewer = await resolveViewer(req, code);

    /*
     * 侧别由「有没有登录 + 是不是发送方」决定，**不由前端自报**：
     * 让请求体能声称自己是发送方，就等于允许任何人往发送侧写假摘要。
     */
    const row = await repos.transfers.findByCode(code);
    if (!row) throw Errors.notFound('接收码无效或已失效');
    const side: 'sender' | 'receiver' =
      viewer.userId && row.senderId === viewer.userId ? 'sender' : 'receiver';

    return service.recordVerify(code, side, body, viewer);
  });

  /**
   * 举报 / 反馈 / 申诉一条传输（O4 + 票据三分类）。
   *
   * 刻意**不需要登录**：举报人正是打开这条链接的外人，
   * 要求他先注册才能举报，等于把这道门关了。
   *
   * 代价是可能被刷。三道防线：
   * 1. 限流（5/分钟/IP）
   * 2. 同一条传输已有**同类**未处理票据时直接返回成功（幂等，不重复建记录）
   * 3. 记录 IP，后台能看到是不是同一个人在刷
   */
  app.post('/api/receive/:code/report', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const body = parseBody(ReportTransferInput, req.body);

    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');

    /**
     * 服务端必须自己判一遍「这一类票据在这个场景下允不允许」。
     *
     * 前端已经用 shared 的 availableTicketKinds 藏掉了不该出现的入口，
     * 但那只挡住老实用户——直接打接口的人不受它约束。
     * 而这里要挡的不是刷量，是**语义错误**：
     * - 内部模式收下一堆「举报」，后台就多出一条永远没人认领的合规流水线；
     * - 非发送方提交「申诉」，等于让路人替别人喊冤，而那本来就不是他的事。
     *
     * 用 403 而不是静默收下：静默收下会让提交者以为「已经反映了」，
     * 而实际上那条记录在后台的分类里根本对不上任何处置动作。
     */
    const viewer = await resolveViewer(req, code);
    /*
     * 判断「是不是发送方」用 code 查出来的记录比对身份，
     * 而不是信前端传来的 direction：身份只能由服务端解析出的 viewer 决定。
     */
    const isSender = Boolean(viewer.userId && record.senderId === viewer.userId);
    const settings = new SettingsService(repos);
    const allowed = availableTicketKinds({
      mode: (await settings.current()).mode,
      canceled: record.status === 'canceled',
      isSender,
    });
    if (!allowed.includes(body.kind)) {
      throw Errors.forbidden(
        body.kind === 'appeal'
          ? '只有这条传输的发送方可以申诉'
          : '当前部署模式下不接受这类提交',
      );
    }

    // 相同传输已有**同类**待处理票据：直接当成功，不再建一条（后台不需要看十条一样的）
    //
    // 按 kind 分档是刻意的：对同一条传输「举报违规」之后，还应该能再提交
    // 「文件损坏」的反馈——那是两件不同的事。一刀切去重会让第二条永远提交不上，
    // 而用户看到的却是「提交成功」。
    if (await repos.reports.existsForTransfer(record.id, body.kind)) {
      return { ok: true, duplicated: true };
    }

    /**
     * 申诉要挂到「原举报」上。
     *
     * 申诉是「我不同意那次处置」，没有原举报就没有对象。找不到时直接当普通举报收下
     * 更糟：后台看到的是一条没有上下文的申诉，运维得自己翻记录才拼得出来。
     *
     * 找不到原举报说明这条传输不是因举报被下架（可能是管理员直接作废、或发送方自己删的）。
     * 这种情况下 appealOfId 保持 null——后台仍能处理，只是要多看一眼传输状态，
     * 而不是让整个申诉提交失败（那是把「有话说」的门也一并关上）。
     */
    let appealOfId: string | null = null;
    if (body.kind === 'appeal') {
      const origin = await repos.reports.findLatestForTransfer(record.id, 'report');
      appealOfId = origin?.id ?? null;
    }

    const report = await repos.reports.create({
      transferId: record.id,
      transferCode: record.code,
      kind: body.kind,
      category: body.category,
      detail: body.detail ?? null,
      contactEmail: body.contactEmail ?? null,
      ip: clientIp(req),
      appealOfId,
    });

    logger.warn('transfer ticket created', {
      reportId: report.id,
      transferId: record.id,
      kind: body.kind,
      category: body.category,
      ip: clientIp(req),
    });

    return { ok: true, duplicated: false };
  });

  /**
   * 审计导出（CSV）。
   *
   * 为什么是 CSV 而不是 JSON：这份数据的用途是「拿去核对/归档/给审计看」，
   * 而 Excel 是那些人真正会打开的东西。JSON 他们还得找人转一道。
   *
   * 三个必须做对的细节：
   * 1. **BOM**：不加 UTF-8 BOM，Excel 在中文 Windows 上会把中文解成乱码
   * 2. **转义**：逗号、引号、换行、以及开头是 =+-@ 的字段都要按 RFC 4180 处理，
   *    否则一个文件名就能让整张表错列，甚至被 Excel 当公式执行（CSV injection）
   * 3. **不漏行**：导出的是「我以为的全部」，漏掉哪条都会让审计结论失真
   */
  app.get('/api/transfers/export', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = pickUserId(req);
    const rows = await service.listMine(userId, 'all');

    const header = [
      '接收码',
      '方向',
      '选路',
      '状态',
      '文件数',
      '总字节',
      '已传字节',
      '对方',
      '收件邮箱',
      '定向链接',
      '创建时间',
      '过期时间',
      '保留档',
      '续约次数',
      '完成时间',
      '备注',
      '发件留言',
      '端到端校验',
      '文件清单',
    ];

    const lines = [header.map(csvCell).join(',')];
    for (const t of rows) {
      /**
       * 校验结论归一成一个词（A4）。
       *
       * 三态必须能区分，否则导出的表里「没做校验」会被读成「校验通过」——
       * 而这张表是拿去核对归档的，一个含糊的单元格会让整份结论失真。
       */
      const verifyText =
        t.verify === null
          ? '未校验'
          : t.verify.sender?.outcome === 'failed' || t.verify.receiver?.outcome === 'failed'
            ? '不一致'
            : t.verify.sender?.outcome === 'verified' && t.verify.receiver?.outcome === 'verified'
              ? '一致'
              : '未校验';

      lines.push(
        [
          t.code,
          t.direction === 'outbound' ? '发出' : '收到',
          t.mode === 'lan' ? '局域网直传' : '服务器中转',
          t.status,
          String(t.files.length),
          String(t.totalBytes),
          String(t.transferredBytes),
          t.counterpartLabel,
          t.recipientEmail ?? '',
          t.recipientOnly ? '是' : '否',
          t.createdAt,
          t.expiresAt ?? '',
          t.retentionHours === null ? '永久' : String(t.retentionHours),
          String(t.extendedCount),
          t.completedAt ?? '',
          // 系统生成的错误/状态说明，保留原列语义
          t.errorMessage ?? '',
          // A2：用户自己写的留言，独立列——与上面那列系统文案混在一起会让审计读不懂
          t.note ?? '',
          verifyText,
          t.files.map((f) => f.path || f.name).join(' | '),
        ]
          .map(csvCell)
          .join(','),
      );
    }

    const body = `\ufeff${lines.join('\r\n')}\r\n`;
    const stamp = new Date().toISOString().slice(0, 10);

    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', contentDisposition(`yankdrop-审计-${stamp}.csv`))
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff');

    return reply.send(body);
  });
}
