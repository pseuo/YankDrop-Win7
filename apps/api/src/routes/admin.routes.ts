/**
 * 后台管理接口（/api/admin/*）。
 *
 * 整体策略：
 * - 独立登录（ADMIN_EMAIL / ADMIN_PASSWORD），独立令牌域，与前台账号体系互不相通
 * - 未配置凭证时整组接口返回 503，而不是留一个「空口令可进」的入口
 * - 读接口多、写接口只有两个（封禁用户、作废传输），且都记进日志
 * - 列表/搜索/分页全部下推到仓储层，不在进程里捞全表
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AdminLoginInput,
  AuditDeliveryPage,
  AuditWebhookInput,
  AuditWebhookPatch,
  ADMIN_DEFAULT_PAGE_SIZE,
  BANNER_IMAGE_MAX_BYTES,
  BANNER_IMAGE_MIME_TYPES,
  BannerSlot,
  CreateInviteInput,
  ReportStatus,
  ResolveReportInput,
  TestStorageSettingInput,
  TransferMode,
  TransferStatus,
  UpdateAdminUserInput,
  UpdateSiteSettingsInput,
  UpdateStorageSettingInput,
  UpsertBannerInput,
  UpsertClientNoticeInput,
  type AdminBanner,
  type AdminBannerList,
  type AdminClientNotice,
  type AdminClientNoticeList,
  type AdminReport,
  type AdminReportPage,
  type AdminSession,
  type AdminStorageSetting,
  type AdminStorageView,
  type AdminSystem,
  type AdminTransferPage,
  type AdminUser,
  type AdminUserDetail,
  type AdminUserPage,
  type AdminOverview,
  type AuditDelivery,
  type AuditWebhook,
  type CreatedAuditWebhook,
  type Invite,
  type SiteSettings,
  type StorageTestResult,
  type Transfer,
  type UploadBannerImageResult,
} from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { getStorage } from '../storage/index.js';
import { clientIp } from '../lib/client-ip.js';
import { emitAudit } from '../services/audit-bus.js';
import { AdminService, ADMIN_CSV_HEADER, adminCsvRow } from '../services/admin.service.js';
import { AccountService } from '../services/account.service.js';
import { BannerService } from '../services/banner.service.js';
import { ClientNoticeService } from '../services/client-notice.service.js';
import { SettingsService } from '../services/settings.service.js';
import { StorageSettingsService } from '../services/storage-settings.service.js';
import { getMailService } from '../services/mail.service.js';
import { notifyReportReceipt } from '../services/notifier.js';
import { AuditService } from '../services/audit.service.js';
import { RelayService, type RelayForPurge } from '../services/relay.service.js';
import { getExpiryIndex } from '../services/expiry-index.js';
import {
  assertAdminEnabled,
  isAdminEnabled,
  signAdminToken,
  verifyCredentials,
} from '../services/admin-token.service.js';
import { requireAdmin } from '../lib/admin-guard.js';
import { config } from '../lib/env.js';
import { Errors } from '../lib/errors.js';
import { contentDisposition, csvCell } from '../lib/http-format.js';
import { logger } from '../lib/logger.js';
import { parseBody, parseParams, parseQuery } from '../lib/validate.js';

/** 分页上限：后台列表不靠前端自觉，服务端自己封顶。 */
const MAX_PAGE_SIZE = 100;

const PageQuery = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(MAX_PAGE_SIZE).default(ADMIN_DEFAULT_PAGE_SIZE),
});

const TransferQuery = PageQuery.extend({
  search: z.string().max(120).optional(),
  mode: TransferMode.optional(),
  status: TransferStatus.optional(),
  /** query string 里是 'true'/'false'，这里显式转，不能靠 coerce 把 'false' 当 true */
  lanOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  senderId: z.string().max(64).optional(),
});

const UserQuery = PageQuery.extend({
  search: z.string().max(120).optional(),
  state: z.enum(['active', 'disabled']).optional(),
});

const IdParams = z.object({ id: z.string().min(1).max(64) });
/** 用户状态：两个字段都可选，只改传了的那个（见 UpdateAdminUserInput 的说明） */
const UserStateBody = UpdateAdminUserInput;

const ReportQuery = PageQuery.extend({
  status: ReportStatus.optional(),
  /**
   * 票据类型筛选。三类共用一张表，后台「待处理队列」默认看全部——
   * 运维想知道的是「今天有多少条等我处理」，而不是分三条流水线各看一遍。
   * 需要分流时再按类型筛（举报要下架、反馈要修、申诉要复议）。
   */
  kind: z.enum(['report', 'feedback', 'appeal']).optional(),
});

/** 建邀请时可选「直接发邮件」：省一步复制粘贴，收件人也不会抄错 */
const CreateInviteBody = CreateInviteInput.extend({
  /** 指定收件邮箱时直接发邀请信（需要邮件通道已启用） */
  sendTo: z.string().email().optional(),
});

/** 公告列表的筛选：只按位置分，不做分页——公告总量天然是个位数 */
const BannerQuery = z.object({ slot: BannerSlot.optional() });

/**
 * 图片上传的 query。
 *
 * 文件名走 query 而不是 multipart 表单：请求体是**裸二进制**，
 * 走 multipart 就得引入 multipart 解析器，而这里只需要一张图。
 * 裸二进制让「解析」这一步彻底消失，上传路径只剩「校验头部字节 → 落库」。
 */
const UploadQuery = z.object({ filename: z.string().max(200).optional() });

export async function adminRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const expiryIndex = getExpiryIndex(config.persistence.redisUrl);

  /**
   * 未启用时整组接口返回 503。
   *
   * 为什么不靠 401：401 会让前端以为「密码错了」，让人在登录页反复试，
   * 而真实原因是忘了配环境变量。503 + 明确文案才是可排查的。
   * ping / login 放行：前者用来告诉前端「后台没开」，后者自己会 assert。
   *
   * 必须放在所有路由**之前**：Fastify 的 hook 只作用于注册顺序在其后的路由。
   */
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/admin/')) return;
    if (req.url.startsWith('/api/admin/ping') || req.url.startsWith('/api/admin/login')) return;
    if (isAdminEnabled()) return;

    reply.status(503).send({
      error: {
        code: 'UNAVAILABLE',
        message: '后台管理端未启用：请先配置 ADMIN_EMAIL 与 ADMIN_PASSWORD',
        requestId: req.id,
      },
    });
  });

  // 存储可能初始化失败（S3 配错），后台不能因此起不来：作废时就跳过实体删除并记日志。
  // 返回的是「按传输快照路由」的解析器——存量传输的分片在它建单时的那个存储上
  const relayForPurge = (): RelayForPurge => async (row) => {
    try {
      return new RelayService(await getStorage(row.storageRef));
    } catch {
      return null;
    }
  };

  /* ── 登录（不需要令牌，但需要后台已启用）── */
  app.post('/api/admin/login', {
    config: { rateLimit: { max: 8, timeWindow: '1 minute' } },
  }, async (req) => {
    assertAdminEnabled();
    const input = parseBody(AdminLoginInput, req.body);

    try {
      const claims = verifyCredentials(input.email, input.password);
      const session = await signAdminToken(claims);
      logger.info('admin login ok', { email: claims.email, ip: clientIp(req) });
      return session satisfies AdminSession;
    } catch (err) {
      logger.warn('admin login failed', { email: input.email, ip: clientIp(req) });
      throw err;
    }
  });

  /* ── 自检：前端用它判断「要不要显示登录页」还是「后台没启用」── */
  app.get('/api/admin/ping', async () => ({
    enabled: isAdminEnabled(),
    service: 'yankdrop-admin',
  }));

  /* ── 会话自检（带令牌）：确认令牌还有效，并回显有效期 ── */
  app.get('/api/admin/me', { preHandler: requireAdmin }, async (req) => ({
    email: req.admin?.email ?? '',
  }));

  /* ── 看板 ── */
  app.get('/api/admin/overview', { preHandler: requireAdmin }, async () => {
    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.overview()) satisfies AdminOverview;
  });

  /* ── 站点设置（运行模式切换）── */

  /**
   * 读设置。
   *
   * 与 `/api/auth/capabilities` 的差别：那边只给前端「显示不显示入口」，
   * 这边给运营看完整策略（含 updatedBy / updatedAt），因为改策略要能追责。
   */
  app.get('/api/admin/settings', { preHandler: requireAdmin }, async () => {
    const settings = new SettingsService(repos);
    return (await settings.current()) satisfies SiteSettings;
  });

  /**
   * 改设置。
   *
   * 独立限流（10/分钟）：这条接口会改变全站注册策略，
   * 被脚本循环调用会让「谁能进来」反复抖动。
   *
   * 局部更新语义：只传要改的字段。`undefined` 表示「这次不动它」，
   * 而不是「设成 false」——见 UpdateSiteSettingsInput 的说明。
   */
  app.patch('/api/admin/settings', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = parseBody(UpdateSiteSettingsInput, req.body);
    const settings = new SettingsService(repos);
    const saved = await settings.update(
      {
        mode: body.mode,
        inviteRequired: body.inviteRequired,
        anonSendEnabled: body.anonSendEnabled,
      },
      req.admin?.email ?? 'admin',
    );

    logger.info('admin changed site settings', {
      by: req.admin?.email,
      mode: saved.mode,
      inviteRequired: saved.inviteRequired,
      anonSendEnabled: saved.anonSendEnabled,
      ip: clientIp(req),
    });

    return saved satisfies SiteSettings;
  });

  /* ── 对象存储配置 ── */

  /**
   * 读存储配置。
   *
   * 两份信息：`saved` 是后台保存过的（null = 后台没设置过，跟随部署配置），
   * `active` 是**当前实际生效**的存储（后台记录优先，否则环境变量）。
   * 密钥只回显「是否已配置」，值本身永不离开服务端。
   */
  app.get('/api/admin/storage', { preHandler: requireAdmin }, async () => {
    const storage = new StorageSettingsService(repos);
    return (await storage.view()) satisfies AdminStorageView;
  });

  /**
   * 保存存储配置。
   *
   * 独立限流（6/分钟）：这条接口切换的是「文件落在哪」，
   * 被脚本循环调用会让新传输的落点反复横跳。
   *
   * 生效即新传输立即走新存储；已盖存储快照的传输按快照留在原存储，
   * 上传 / 下载 / 清理不受影响（见 Transfer.storageRef）。
   */
  app.patch('/api/admin/storage', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = parseBody(UpdateStorageSettingInput, req.body);
    const storage = new StorageSettingsService(repos);
    const saved = await storage.update(body, req.admin?.email ?? 'admin');

    logger.info('admin changed storage settings', {
      by: req.admin?.email,
      driver: saved.driver,
      provider: saved.provider,
      bucket: saved.bucket,
      ip: clientIp(req),
    });
    return saved satisfies AdminStorageSetting;
  });

  /**
   * 测试连接：用草稿配置真实探测（建桶 + 写探针），**不落库**。
   * 返回推导出的 endpoint / region，让运维在保存前确认推导结果符合预期。
   */
  app.post('/api/admin/storage/test', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req) => {
    const body = parseBody(TestStorageSettingInput, req.body);
    const storage = new StorageSettingsService(repos);
    return (await storage.test(body)) satisfies StorageTestResult;
  });

  /**
   * 恢复「跟随部署配置」：删掉后台记录。新传输回到环境变量指定的存储。
   * 已盖快照的传输不受影响（它们仍在原存储上，读写清理按快照路由）。
   */
  app.delete('/api/admin/storage', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
  }, async (req) => {
    const storage = new StorageSettingsService(repos);
    await storage.reset(req.admin?.email ?? 'admin');
    logger.info('admin reset storage settings', { by: req.admin?.email, ip: clientIp(req) });
    return { ok: true };
  });

  /* ── 首页公告 / 广告位 ── */

  /**
   * 列表。
   *
   * 不分页：公告/广告是「同时挂着的几条」，总量天然是个位数。
   * 给一个分页接口会让运营误以为这是个会无限增长的表，
   * 而真正的信号是「挂太多了应该下掉几条」。
   */
  app.get('/api/admin/banners', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(BannerQuery, req.query);
    const service = new BannerService(repos);
    return (await service.list(query.slot ?? null)) satisfies AdminBannerList;
  });

  app.post('/api/admin/banners', {
    preHandler: requireAdmin,
    // 独立限流（30/分钟）：公告直接影响首页，被脚本狂建会把首屏刷成一堆垃圾
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = parseBody(UpsertBannerInput, req.body);
    const service = new BannerService(repos);
    const created = await service.create(body, req.admin?.email ?? 'admin');

    logger.info('admin created banner', {
      bannerId: created.id,
      slot: created.slot,
      format: created.format,
      by: req.admin?.email,
      ip: clientIp(req),
    });

    reply.status(201);
    return created satisfies AdminBanner;
  });

  /**
   * 局部更新。
   *
   * 传什么改什么。注意 `enabled: false` 与「排期未到」是两件事：
   * 前者是人的决定（临时下线），后者是时间还没到，后台列表用 state 区分它们。
   */
  app.patch('/api/admin/banners/:id', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(UpsertBannerInput, req.body);
    const service = new BannerService(repos);
    const updated = await service.update(id, body, req.admin?.email ?? 'admin');

    logger.info('admin updated banner', {
      bannerId: id,
      by: req.admin?.email,
      changed: Object.keys(body),
      ip: clientIp(req),
    });

    return updated satisfies AdminBanner;
  });

  /**
   * 删除。
   *
   * 物理删除而不是停用：公告没有留存要求，留着只会让列表越积越长，
   * 而运营面对一个满是历史记录的列表时，就不再认真看它了。
   */
  app.delete('/api/admin/banners/:id', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = parseParams(IdParams, req.params);
    const service = new BannerService(repos);
    await service.remove(id, req.admin?.email ?? 'admin');

    logger.info('admin deleted banner', { bannerId: id, by: req.admin?.email, ip: clientIp(req) });
    reply.status(204);
    return null;
  });

  /**
   * 上传公告图片。
   *
   * 请求体是**裸二进制**（Content-Type: image/png 等），不是 multipart。
   * 为什么不用 multipart：那需要引入一个解析器、一个临时目录策略和一套
   * 「文件名里有什么」的防御；而这里只需要一张图，裸字节让整条路径
   * 只剩「校验 → 落库」两步。
   *
   * 校验分三层，缺一层都不够：
   * 1. Content-Type 白名单（挡住明显不是图片的上传）
   * 2. 体积上限（挡住把数据库当网盘用）
   * 3. **文件头魔数**（Content-Type 是客户端说的，魔数是文件自己说的）
   */
  app.post('/api/admin/banners/upload', {
    preHandler: requireAdmin,
    // 上传是重操作：10/分钟足够一个运营连续换图，又不至于被当成图床
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    // 体积在执行前就挡掉：把 2 MB 读进内存再判断太晚，先由 Fastify 的 bodyLimit 兜住
    bodyLimit: BANNER_IMAGE_MAX_BYTES,
  }, async (req, reply) => {
    const query = parseQuery(UploadQuery, req.query);

    const declared = String(req.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
    if (!(BANNER_IMAGE_MIME_TYPES as readonly string[]).includes(declared)) {
      throw Errors.validation(
        `只支持 ${BANNER_IMAGE_MIME_TYPES.join(' / ')} 格式的图片`,
      );
    }

    if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
      throw Errors.validation('没有收到图片数据');
    }
    if (req.body.byteLength > BANNER_IMAGE_MAX_BYTES) {
      throw Errors.validation(`图片不能超过 ${Math.round(BANNER_IMAGE_MAX_BYTES / 1024)} KB`);
    }

    /**
     * 用文件头确认真实类型，而不是相信 Content-Type。
     *
     * 「声明的 MIME」与「实际字节」不符是最常见的一类绕过：
     * 把一段 HTML 声明成 image/png 上传，如果服务端照单全收，
     * 这个响应再被浏览器按图片以外的类型解析，就是一个 XSS 面。
     * 这里对不上就直接拒，不做「尽力修正」。
     */
    const sniffed = sniffImageMime(req.body);
    if (!sniffed) throw Errors.validation('文件内容不是可识别的图片格式');
    if (sniffed !== declared) {
      throw Errors.validation(
        `图片实际格式是 ${sniffed}，与声明的 ${declared} 不一致`,
      );
    }

    const asset = await repos.assets.create({
      mime: sniffed,
      filename: query.filename ?? null,
      data: req.body,
      createdBy: req.admin?.email ?? null,
    });

    logger.info('admin uploaded banner image', {
      assetId: asset.id,
      bytes: asset.bytes,
      mime: asset.mime,
      by: req.admin?.email,
      ip: clientIp(req),
    });

    reply.status(201);
    return {
      // 站内相对路径：直链会把「谁能看」交给存储桶权限，见 shared 里的说明
      url: `/api/site/assets/${asset.id}`,
      bytes: asset.bytes,
      mime: asset.mime,
    } satisfies UploadBannerImageResult;
  });

  /* ── 桌面客户端公告 ── */

  /**
   * 列表。
   *
   * 与 banners 一样不分页：同时挂着的客户端公告天然是个位数。
   * 分页会让运营误以为这是一张会无限增长的表，而真实信号是「该下掉几条了」。
   */
  app.get('/api/admin/client-notices', { preHandler: requireAdmin }, async () => {
    const service = new ClientNoticeService(repos);
    return (await service.list()) satisfies AdminClientNoticeList;
  });

  app.post('/api/admin/client-notices', {
    preHandler: requireAdmin,
    // 独立限流（30/分钟）：紧急公告会弹窗抢焦点，被脚本刷一遍就是事故
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = parseBody(UpsertClientNoticeInput, req.body);
    const service = new ClientNoticeService(repos);
    const created = await service.create(body, req.admin?.email ?? 'admin');

    logger.info('admin created client notice', {
      noticeId: created.id,
      level: created.level,
      display: created.display,
      by: req.admin?.email,
      ip: clientIp(req),
    });

    reply.status(201);
    return created satisfies AdminClientNotice;
  });

  /**
   * 局部更新。
   *
   * 传什么改什么，但服务端会把 patch 合并到现有记录上再整体校验——
   * 单独把一条 info 改成 modal 是合法的，只有合并后才暴露「非紧急不能弹窗」。
   */
  app.patch('/api/admin/client-notices/:id', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(UpsertClientNoticeInput, req.body);
    const service = new ClientNoticeService(repos);
    const updated = await service.update(id, body, req.admin?.email ?? 'admin');

    logger.info('admin updated client notice', {
      noticeId: id,
      by: req.admin?.email,
      changed: Object.keys(body),
      ip: clientIp(req),
    });

    return updated satisfies AdminClientNotice;
  });

  app.delete('/api/admin/client-notices/:id', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = parseParams(IdParams, req.params);
    const service = new ClientNoticeService(repos);
    await service.remove(id, req.admin?.email ?? 'admin');

    logger.info('admin deleted client notice', {
      noticeId: id,
      by: req.admin?.email,
      ip: clientIp(req),
    });
    reply.status(204);
    return null;
  });

  /* ── 传输记录列表 ── */
  app.get('/api/admin/transfers', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(TransferQuery, req.query);
    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.listTransfers({
      search: query.search ?? null,
      mode: query.mode ?? null,
      status: query.status ?? null,
      lanOnly: query.lanOnly ?? null,
      senderId: query.senderId ?? null,
      page: query.page,
      pageSize: query.pageSize,
    })) satisfies AdminTransferPage;
  });

  /* ── 强制作废 ── */
  app.post('/api/admin/transfers/:id/revoke', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const service = new AdminService(repos, {
      relayFor: relayForPurge(),
      expiryIndex,
    });
    const result = await service.revokeTransfer({ transferId: id, userId: req.admin?.email ?? 'admin' });
    logger.info('admin revoked transfer', { transferId: id, by: req.admin?.email, ip: clientIp(req) });
    return result satisfies Transfer;
  });

  /* ── 用户列表 ── */
  app.get('/api/admin/users', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(UserQuery, req.query);
    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.listUsers({
      search: query.search ?? null,
      state: query.state ?? null,
      page: query.page,
      pageSize: query.pageSize,
    })) satisfies AdminUserPage;
  });

  /* ── 用户详情：会话 + 最近传输 ── */
  app.get('/api/admin/users/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.userDetail(id)) satisfies AdminUserDetail;
  });

  /* ── 封禁 / 解封 / 授予永久权限 ── */
  /**
   * 局部更新用户状态。
   *
   * `disabled` 与 `canUploadPermanent` 都是可选的，只处理传了的那个：
   * 否则「只想授予永久权限」这一次请求会顺手把 disabled 置成 false（解封），
   * 而管理员根本不知道自己解封了谁。
   */
  app.patch('/api/admin/users/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(UserStateBody, req.body);

    if (body.disabled === undefined && body.canUploadPermanent === undefined) {
      throw Errors.validation('请指定要修改的字段（disabled 或 canUploadPermanent）');
    }

    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    // 两个动作互不影响，但都要返回「改完之后」的完整视图；后一次的结果就是最终状态
    let user: AdminUser | null = null;

    if (body.disabled !== undefined) {
      user = await service.setUserDisabled(id, body.disabled);
      logger.info('admin changed user state', {
        userId: id,
        disabled: body.disabled,
        by: req.admin?.email,
        ip: clientIp(req),
      });
    }

    if (body.canUploadPermanent !== undefined) {
      user = await service.setUserCanUploadPermanent(id, body.canUploadPermanent);
      logger.info('admin changed permanent upload permission', {
        userId: id,
        canUploadPermanent: body.canUploadPermanent,
        by: req.admin?.email,
        ip: clientIp(req),
      });
    }

    // 上面至少走了一个分支（前面已经挡掉「两个都没传」），user 必然有值
    if (!user) throw Errors.validation('没有可修改的字段');
    return user satisfies AdminUser;
  });

  /* ── 系统状态 ── */
  app.get('/api/admin/system', { preHandler: requireAdmin }, async () => {
    const reposReady = await repos.ping().catch(() => false);

    let storageReady = false;
    let storageDriver: string = config.storage.driver;
    let storageProvider: string | null = null;
    let storageProviderLabel: string | null = null;
    let storageDetail: string | null = null;
    try {
      const storage = await getStorage();
      storageDriver = storage.driver;
      storageProvider = storage.provider;
      storageProviderLabel = storage.providerLabel;
      storageReady = true;
    } catch (err) {
      storageDetail = err instanceof Error ? err.message : String(err);
    }

    const expiryAvailable = await expiryIndex.available().catch(() => false);
    const expirySize = expiryAvailable ? await expiryIndex.size().catch(() => 0) : 0;

    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.system({
      repositoryReady: reposReady,
      storageReady,
      storageDriver,
      storageProvider,
      storageProviderLabel,
      storageDetail,
      expiryBackend: config.persistence.redisUrl ? 'redis' : 'none',
      expiryAvailable,
      expirySize,
    })) satisfies AdminSystem;
  });
  /**
   * 审计导出。
   *
   * 限流比前台导出更紧（20 → 5/分钟）：后台导出的是全站数据，
   * 单次响应体可能是几千行，被脚本刷起来就是一次自伤。
   */
  app.get('/api/admin/export', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const query = parseQuery(
      TransferQuery.extend({ page: z.coerce.number().int().positive().default(1) }),
      req.query,
    );

    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    const rows = await service.exportRows({
      search: query.search ?? null,
      mode: query.mode ?? null,
      status: query.status ?? null,
      lanOnly: query.lanOnly ?? null,
      senderId: query.senderId ?? null,
    });

    const lines = [
      ADMIN_CSV_HEADER.map(csvCell).join(','),
      ...rows.map((r) => adminCsvRow(r).map(csvCell).join(',')),
    ];
    // BOM 不能省：中文版 Excel 没有它会把 UTF-8 认成 ANSI，整表中文变乱码
    const body = `\ufeff${lines.join('\r\n')}\r\n`;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

    logger.info('admin export', {
      by: req.admin?.email,
      rows: rows.length,
      filters: { mode: query.mode, status: query.status, search: query.search },
    });

    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', contentDisposition(`yankdrop-全站审计-${stamp}.csv`))
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff');

    return reply.send(body);
  });

  /* ── 内容举报（O4）── */

  /**
   * 举报列表。
   *
   * 排序固定为「新的在前」而不提供排序参数：合规处置的判断顺序永远是
   * 「最近被举报的还没处理」，不需要让运维在这里做数据分析。
   */
  app.get('/api/admin/reports', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(ReportQuery, req.query);
    const service = new AdminService(repos, { relayFor: relayForPurge(), expiryIndex });
    return (await service.listReports({
      status: query.status ?? null,
      kind: query.kind ?? null,
      page: query.page,
      pageSize: query.pageSize,
    })) satisfies AdminReportPage;
  });

  /**
   * 处置举报。
   *
   * 单独限流（20/分钟）：这条接口会连带作废传输、封禁账号，
   * 一个脚本循环调用能把整站用户封完，代价远大于一次误点。
   */
  app.post('/api/admin/reports/:id/resolve', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(ResolveReportInput, req.body);
    const mail = getMailService();
    const service = new AdminService(repos, {
      relayFor: relayForPurge(),
      expiryIndex,
      // A3：处置回执。注入的是「发信这个动作」，服务层不需要知道 SMTP 细节
      ...(mail.enabled ? { notifyReportReceipt: (input) => notifyReportReceipt(mail, input) } : {}),
    });
    return (await service.resolveReport({
      reportId: id,
      status: body.status,
      resolution: body.resolution ?? null,
      disableSender: body.disableSender,
      adminId: req.admin?.email ?? 'admin',
    })) satisfies AdminReport;
  });

  /* ── 邀请码（O2：邀请注册）── */

  app.get('/api/admin/invites', { preHandler: requireAdmin }, async () => {
    const account = new AccountService(repos, getMailService());
    return (await account.listInvites(100)) satisfies Invite[];
  });

  app.post('/api/admin/invites', { preHandler: requireAdmin }, async (req, reply) => {
    const body = parseBody(CreateInviteBody, req.body);
    const account = new AccountService(repos, getMailService());

    const invite = await account.createInvite(
      { email: body.email, maxUses: body.maxUses, ttlHours: body.ttlHours },
      req.admin?.email ?? null,
    );

    // 「建码」和「发信」分离：发信失败不影响码可用，运维可以手动复制过去
    let mailed = false;
    if (body.sendTo) {
      mailed = await account.emailInvite(invite, body.sendTo, req.admin?.email ?? '管理员');
    }

    reply.status(201);
    return { invite, mailed } satisfies { invite: Invite; mailed: boolean };
  });

  app.delete('/api/admin/invites/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const account = new AccountService(repos, getMailService());
    const invite = await account.revokeInvite(id);
    logger.info('admin revoked invite', { inviteId: id, by: req.admin?.email });
    return invite satisfies Invite;
  });

  /* ── 审计日志外送（C 组：webhook）── */

  /**
   * 配置与投递记录都在后台，不在前台。
   *
   * 判据很简单：webhook 的接收方是**客户的 SIEM**，它的存在意义是
   * 「组织能证明发生了什么」。这不是终端用户的偏好项，
   * 让使用者自己配一条外送通道等于把「谁在监控」这件事交给被监控的人决定。
   */
  const audit = new AuditService(repos);

  app.get('/api/admin/webhooks', { preHandler: requireAdmin }, async () => {
    return (await audit.list()) satisfies AuditWebhook[];
  });

  /** 建订阅。响应里带一次明文密钥（交付给下游验签用） */
  app.post('/api/admin/webhooks', {
    preHandler: requireAdmin,
    // 限流 20/分钟：每建一条就是一个外送目的地，被脚本刷起来等于把审计数据
    // 广播到一堆未经确认的地址
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = parseBody(AuditWebhookInput, req.body);
    const created = await audit.create(body, req.admin?.email ?? null);
    logger.info('admin created audit webhook', {
      webhookId: created.webhook.id,
      by: req.admin?.email,
    });
    reply.status(201);
    return created satisfies CreatedAuditWebhook;
  });

  app.patch('/api/admin/webhooks/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const body = parseBody(AuditWebhookPatch, req.body);
    const updated = await audit.update(id, body);
    logger.info('admin updated audit webhook', { webhookId: id, by: req.admin?.email });
    return updated satisfies AuditWebhook;
  });

  /**
   * 轮换签名密钥。
   *
   * 独立端点而不是 PATCH 的一个字段：换密钥会让下游**立刻**验签失败，
   * 这是破坏性动作，必须与「改个名字」在界面上分开。
   */
  app.post('/api/admin/webhooks/:id/rotate', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const rotated = await audit.rotateSecret(id);
    logger.warn('admin rotated audit webhook secret', {
      webhookId: id,
      by: req.admin?.email,
    });
    return rotated satisfies CreatedAuditWebhook;
  });

  app.delete('/api/admin/webhooks/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = parseParams(IdParams, req.params);
    await audit.remove(id);
    logger.warn('admin deleted audit webhook', { webhookId: id, by: req.admin?.email });
    reply.status(204);
    return null;
  });

  /** 投递记录（排障用）。可按 webhook 过滤 */
  app.get('/api/admin/webhooks/deliveries', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(
      PageQuery.extend({ webhookId: z.string().max(64).optional() }),
      req.query,
    );
    return (await audit.deliveries({
      webhookId: query.webhookId ?? null,
      page: query.page,
      pageSize: query.pageSize,
    })) satisfies AuditDeliveryPage;
  });

  /** 手动重投（死信救援）。下游修好之后用它补发，不必等下一次重试窗口 */
  app.post('/api/admin/webhooks/deliveries/:id/requeue', {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const row = await audit.requeue(id);
    logger.info('admin requeued audit delivery', { deliveryId: id, by: req.admin?.email });
    return row satisfies AuditDelivery;
  });

  /* ── 本地审计事件（NEW-3：与 webhook 投递无关的本地留存）── */

  /** 本地审计事件分页。与 deliveries 的区别：这份数据「没配 webhook 也存在」 */
  app.get('/api/admin/audit/events', { preHandler: requireAdmin }, async (req) => {
    const query = parseQuery(
      PageQuery.extend({ eventType: z.string().max(64).optional() }),
      req.query,
    );
    return repos.auditEvents.page({
      eventType: query.eventType ?? null,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  /* ── 组织空间（NEW-6：后台只读 + 删除，管理动作不做在后台是刻意的）── */

  /**
   * 组织的日常管理（建空间 / 加减成员）发生在**使用者**侧：
   * 空间是团队自助的东西，让每个动作都来找管理员会把后台变成审批流水线。
   * 后台只保留两件事：看得见有哪些空间、能把出事的空间整个删掉。
   */
  app.get('/api/admin/orgs', { preHandler: requireAdmin }, async () => {
    return { items: await repos.orgs.list() };
  });

  app.delete('/api/admin/orgs/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = parseParams(IdParams, req.params);
    const removed = await repos.orgs.delete(id);
    if (!removed) throw Errors.notFound('组织不存在');
    logger.info('admin deleted org', { orgId: id, by: req.admin?.email });
    void emitAudit('org.deleted', { orgId: id, by: req.admin?.email ?? null });
    return { ok: true };
  });
}

/**
 * 图片魔数嗅探。
 *
 * 只认四种格式，且**每种都要求头部签名完整匹配**——不做「看起来像」的近似判断：
 * 一次错误的放行，代价是这个响应将来被当成别的东西解析。
 *
 * 关于 SVG：这里没有它。SVG 本质是可执行文档（能内嵌 script 与外部引用），
 * 把它和位图混在同一个上传口，等于给前台开一个存储型 XSS 的入口。
 * 要放矢量图，请先转成 PNG。
 */
function sniffImageMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: "GIF87a" 或 "GIF89a"
  if (buf.subarray(0, 6).toString('latin1') === 'GIF87a' || buf.subarray(0, 6).toString('latin1') === 'GIF89a') {
    return 'image/gif';
  }

  // WebP: "RIFF" + 4 字节长度 + "WEBP"
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }

  return null;
}
