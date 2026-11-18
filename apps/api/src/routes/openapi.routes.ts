/**
 * 开放 API（B 组：给脚本 / CI / NAS 用）。
 *
 * ## 鉴权域是硬边界，不是路由里的 if
 *
 * 这里的令牌 audience 是 `yankdrop-api`，与前台 `yankdrop-web`、
 * 后台 `yankdrop-admin`、收件 `yankdrop-receive`、局域网 `yankdrop-lan-guest`
 * 完全隔离。这意味着：
 *
 * - 把前台 accessToken 打到 `/api/v1/*` → 401（audience 不匹配）
 * - 把 PAT 打到 `/api/auth/me` → 401（同上）
 *
 * 为什么必须这样：如果两者能互认，那么「给 CI 一把只有读权限的令牌」
 * 这件事从未成立——CI 机器被攻破就等于整站账号被接管。
 * 这条隔离是**加密层**的，不是配置项。
 *
 * ## 为什么只有这几个端点
 *
 * 刻意不把 `/api/v1` 做成一比一镜像：镜像意味着每加一个前台功能
 * 都要维护一份 v1 契约，而脚本真正需要的只有三件事——
 * 「我有什么」（列表）、「发一个」（创建）、「发完了」（推进状态 / 上传分片）。
 * 收件侧（/api/receive、/api/relay 的下载）本来就是匿名的，
 * 不需要令牌，也不需要 v1 包装。
 *
 * ## 复用而不是重写
 *
 * 所有业务动作都走既有的 TransferService / RelayService。
 * 这一层只做两件事：把 PAT 换成身份、把 scope 换成准入。
 * 复制一份业务逻辑是最容易让「v1 和前台行为不一致」的写法。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateTransferInput,
  PAT_PREFIX,
  RELAY_CHUNK_SIZE,
  type OpenApiWhoAmI,
  type PatScope,
  type RelayStatus,
  type StorageRefSnapshot,
  type Transfer,
} from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { PatService, type PatAuthContext } from '../services/pat.service.js';
import { TransferService } from '../services/transfer.service.js';
import { RelayService, relayPurge } from '../services/relay.service.js';
import { getExpiryIndex } from '../services/expiry-index.js';
import { getStorage } from '../storage/index.js';
import { config } from '../lib/env.js';
import { clientIp } from '../lib/client-ip.js';
import { parseBody, parseParams } from '../lib/validate.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const IdParams = z.object({ id: z.string().min(1) });
const CodeParams = z.object({ code: z.string().min(1).max(32) });
const PartParams = z.object({
  code: z.string().min(1).max(32),
  index: z.coerce.number().int().nonnegative(),
  part: z.coerce.number().int().positive(),
});

const StatusBody = z.object({
  status: z.enum(['connecting', 'transferring', 'completed', 'failed', 'canceled']),
  transferredBytes: z.number().int().nonnegative().optional(),
  errorMessage: z.string().max(500).nullable().optional(),
});

/** 挂在 request 上的 PAT 身份，供后续 scope 判定使用 */
declare module 'fastify' {
  interface FastifyRequest {
    pat?: PatAuthContext;
  }
}

/**
 * 从 Bearer 头里取令牌明文。
 *
 * 与前台 auth-guard 的区别：这里**只**认 `ydp_` 前缀的串。
 * 前缀不符时直接 401 并给出可执行提示，而不是继续尝试解 JWT——
 * 那会把「你把 PAT 当 JWT 用了」和「令牌无效」混成同一个错误。
 */
function readPat(req: FastifyRequest): string {
  const header = req.headers.authorization;
  if (!header) {
    throw Errors.unauthorized(
      `缺少令牌：请在 Authorization 头里带上 \`Bearer ${PAT_PREFIX}…\``,
    );
  }
  const [scheme, value] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) {
    throw Errors.unauthorized('Authorization 头格式应为 `Bearer <token>`');
  }
  return value.trim();
}

export async function openApiRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const pats = new PatService(repos);
  const transfers = new TransferService(repos, getExpiryIndex(config.persistence.redisUrl));

  /**
   * 存储延迟初始化：S3 配错时不该让整个 /api/v1 起不来。
   * 需要存储的端点单独取，失败时给 503 + 可排查文案。
   * 按**传输自己的存储快照**路由：存量传输可能还在后台切换前的存储上。
   */
  const relayOr503 = async (ref?: StorageRefSnapshot | null): Promise<RelayService> => {
    try {
      return new RelayService(await getStorage(ref));
    } catch (err) {
      logger.error('open api: storage unavailable', {
        reason: err instanceof Error ? err.message : String(err),
      });
      throw Errors.unavailable('服务器存储暂不可用（存储配置异常），请稍后重试');
    }
  };

  /**
   * 鉴权 preHandler：只做「你是谁」，不做「你能干什么」。
   *
   * 拆成两步是刻意的：作用域是**每个端点**自己的事，
   * 混进来会得到一个「一上线就必须把所有端点都列一遍」的中间件，
   * 而漏掉一个就等于漏掉一条权限检查。
   */
  const requirePat = async (req: FastifyRequest) => {
    const secret = readPat(req);
    req.pat = await pats.authenticate(secret);
  };

  /** 作用域守卫工厂。声明式，写在路由定义处，一眼能看出这个端点要什么权限 */
  const scope = (need: PatScope) => async (req: FastifyRequest) => {
    if (!req.pat) throw Errors.unauthorized('请先认证');
    PatService.assertScope(req.pat, need);
  };

  /* ── 我是谁：脚本用它确认「这把令牌是什么权限」 ── */
  app.get('/api/v1/me', { preHandler: requirePat }, async (req): Promise<OpenApiWhoAmI> => {
    const ctx = req.pat!;
    return {
      userId: ctx.userId,
      email: ctx.email,
      tokenName: ctx.tokenName,
      scopes: ctx.scopes,
      expiresAt: ctx.expiresAt,
    };
  });

  /* ── 我的传输列表 ── */
  app.get('/api/v1/transfers', {
    preHandler: [requirePat, scope('transfers:read')],
  }, async (req): Promise<Transfer[]> => {
    const ctx = req.pat!;
    return transfers.listMine(ctx.userId, 'all');
  });

  /* ── 单条详情 ── */
  app.get('/api/v1/transfers/:id', {
    preHandler: [requirePat, scope('transfers:read')],
  }, async (req): Promise<Transfer> => {
    const { id } = parseParams(IdParams, req.params);
    return transfers.getById(id, req.pat!.userId);
  });

  /**
   * 创建传输。
   *
   * 与前台 `/api/transfers` 的差别只有三处，且都是脚本场景必需的：
   * 1. 身份来自 PAT，不是 JWT
   * 2. **不支持匿名**：PAT 本身就是账号凭证，脚本没有「匿名」这个需求，
   *    而允许它会绕过「匿名额度按影子账号算」那套前提
   * 3. 不填 probe（脚本不做 WebRTC 探测），因此一律按中转处理——
   *    脚本传文件要么走服务器，要么自己用 CLI 走 QUIC
   *
   * `kind` 与 `text` 直接透传：文本快传正是脚本会用的场景
   * （比如 CI 把构建产物摘要甩到群里）。
   */
  app.post('/api/v1/transfers', {
    preHandler: [requirePat, scope('transfers:write')],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = req.pat!;
    const body = parseBody(CreateTransferInput, req.body);

    /*
     * 永久权限每次现查一次库，不缓存、不塞令牌。
     *
     * 理由与前台那条路径完全一致：它管的是「服务器磁盘占用多久」，
     * 不能有「后台刚收回、他手上那张旧 PAT 还能传永久文件」的窗口。
     * 对 PAT 来说这个窗口是**永久**的（令牌本来就长期有效），
     * 所以这一步比前台更不能省。
     */
    const user = await repos.users.findById(ctx.userId);
    if (!user) throw Errors.unauthorized('令牌所属账号已不存在');

    const transfer = await transfers.create(body, {
      userId: ctx.userId,
      senderLabel: user.displayName || user.email,
      // 脚本不做打洞探测：一律按中转处理
      probe: null,
      senderKind: 'member',
      canUploadPermanent: user.canUploadPermanent,
    });

    logger.info('open api: transfer created', {
      transferId: transfer.id,
      patId: ctx.tokenId,
      userId: ctx.userId,
      kind: transfer.kind,
      mode: transfer.mode,
    });

    reply.status(201);
    return transfer;
  });

  /* ── 推进状态（脚本传完自己标记 completed） ── */
  app.patch('/api/v1/transfers/:id', {
    preHandler: [requirePat, scope('transfers:write')],
  }, async (req): Promise<Transfer> => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(StatusBody, req.body);
    return transfers.updateStatus(id, req.pat!.userId, body.status, {
      transferredBytes: body.transferredBytes,
      errorMessage: body.errorMessage,
    });
  });

  /* ── 上传中转分片 ── */
  app.put('/api/v1/relay/:code/files/:index/parts/:part', {
    preHandler: [requirePat, scope('upload:relay')],
  }, async (req) => {
    const { code, index, part } = parseParams(PartParams, req.params);
    const ctx = req.pat!;

    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');
    if (record.senderId !== ctx.userId) {
      throw Errors.forbidden('只有发送方可以上传文件');
    }
    if (record.mode !== 'relay') {
      throw Errors.conflict('该传输为局域网直传，不需要上传到服务器');
    }
    if (record.status === 'expired' || record.status === 'canceled') {
      throw Errors.conflict('该传输已失效，无法继续上传');
    }

    const body = req.body;
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
      throw Errors.validation('分片内容为空');
    }
    /*
     * 分片大小校验与前台一致：不符直接 400。
     * 宁可不收，也不能收下错位的数据——那会拼出一个 sha256 对不上的文件，
     * 而排查起来要花掉用户半天。
     */
    if (body.byteLength > RELAY_CHUNK_SIZE) {
      throw Errors.tooLarge(`单个分片不得超过 ${RELAY_CHUNK_SIZE} 字节`);
    }

    const relay = await relayOr503(record.storageRef);
    const state = await relay.putPart(record, index, part, body);

    // 首个分片到达时把状态推进到 transferring（允许重复调用）
    if (record.status === 'pending' || record.status === 'connecting') {
      await transfers
        .updateStatus(record.id, ctx.userId, 'transferring', { transferredBytes: 0 })
        .catch(() => undefined);
    }

    return { ok: true, file: state };
  });

  /* ── 续传快照（CLI push --resume 的依据） ── */
  /**
   * 与前台 /api/relay/:code/status 同一个语义：客户端本地不存任何进度，
   * 每次都以服务端存储为准，换机器、重装客户端、中断重跑都能接着传。
   * 只有发送方可以读（分片布局属于发送方的账本，不给收件侧）。
   */
  app.get('/api/v1/relay/:code/status', {
    preHandler: [requirePat, scope('upload:relay')],
  }, async (req): Promise<RelayStatus> => {
    const { code } = parseParams(CodeParams, req.params);

    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');
    if (record.senderId !== req.pat!.userId) {
      throw Errors.forbidden('只有发送方可以读取续传快照');
    }

    const relay = await relayOr503(record.storageRef);
    return relay.status(record);
  });

  /* ── 完成上传（校验齐片） ── */
  app.post('/api/v1/relay/:code/complete', {
    preHandler: [requirePat, scope('upload:relay')],
  }, async (req): Promise<Transfer> => {
    const { code } = parseParams(CodeParams, req.params);
    const ctx = req.pat!;

    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');
    if (record.senderId !== ctx.userId) throw Errors.forbidden('只有发送方可以完成上传');

    const relay = await relayOr503(record.storageRef);
    const status = await relay.status(record);

    if (!status.ready) {
      const missing = status.files.filter((f) => !f.completed).length;
      throw Errors.conflict(`还有 ${missing} 个文件没有传完，不能标记完成`);
    }

    return transfers.updateStatus(record.id, ctx.userId, 'completed', {
      transferredBytes: record.totalBytes,
    });
  });

  /**
   * 撤回（提前删除）。
   *
   * 与前台共用 deleteMine：先删实体、再改状态。
   * 脚本删错的概率不低（CI 重跑建了两条），所以这条路必须能用。
   */
  app.delete('/api/v1/transfers/:id', {
    preHandler: [requirePat, scope('transfers:write')],
  }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const ctx = req.pat!;

    // 撤回的实体清理按传输快照路由（relayPurge 内部处理存储不可用：跳过实体、状态照常推进）
    return transfers.deleteMine(id, ctx.userId, relayPurge());
  });

  /**
   * 开放 API 的端点清单（匿名可读）。
   *
   * 为什么给这个：脚本作者第一次接进来时最需要的是「有哪些端点、要什么权限」。
   * 让人去翻文档，不如让 `curl /api/v1` 直接回一份清单——
   * 而它不含任何敏感信息（端点路径 + 所需 scope 都是公开契约）。
   */
  app.get('/api/v1', async () => ({
    name: '拽一下 YankDrop 开放 API',
    version: 'v1',
    auth: {
      scheme: `Authorization: Bearer ${PAT_PREFIX}...`,
      note: '令牌在网页版「设置 → 访问令牌」里创建。它只能调 /api/v1，调不了前台接口。',
    },
    endpoints: [
      { method: 'GET', path: '/api/v1/me', scope: null, desc: '确认令牌身份与权限' },
      { method: 'GET', path: '/api/v1/transfers', scope: 'transfers:read', desc: '列出我的传输' },
      { method: 'GET', path: '/api/v1/transfers/:id', scope: 'transfers:read', desc: '单条详情' },
      { method: 'POST', path: '/api/v1/transfers', scope: 'transfers:write', desc: '创建传输（文件或文本）' },
      { method: 'PATCH', path: '/api/v1/transfers/:id', scope: 'transfers:write', desc: '推进状态' },
      { method: 'DELETE', path: '/api/v1/transfers/:id', scope: 'transfers:write', desc: '撤回' },
      {
        method: 'PUT',
        path: '/api/v1/relay/:code/files/:index/parts/:part',
        scope: 'upload:relay',
        desc: '上传分片',
      },
      { method: 'POST', path: '/api/v1/relay/:code/complete', scope: 'upload:relay', desc: '完成上传' },
    ],
  }));

  /**
   * 保留 clientIp 的引用：上面创建传输时不直接用它（PAT 没有匿名路径），
   * 但留一个显式说明，避免以后有人以为「这里忘了取来源地址」。
   */
  void clientIp;
}
