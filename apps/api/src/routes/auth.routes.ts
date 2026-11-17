import type { FastifyInstance } from 'fastify';
import {
  ChangePasswordInput,
  CreatePatInput,
  DeleteAccountInput,
  ForgotPasswordInput,
  InviteRegisterInput,
  LoginInput,
  RegisterInput,
  ResetPasswordInput,
  UpdateProfileInput,
  UpdateWeeklyDigestInput,
  RENEWAL_HOURS,
  type AuthResponse,
  type ChannelCapabilities,
  type User,
  type UserDataExport,
  type WeeklyDigestPref,
} from '@yankdrop/shared';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { AuthService } from '../services/auth.service.js';
import { AccountService } from '../services/account.service.js';
import { PatService } from '../services/pat.service.js';
import { getMailService } from '../services/mail.service.js';
import { SettingsService } from '../services/settings.service.js';
import { WeeklyDigestService } from '../services/weekly-digest.js';
import { RelayService } from '../services/relay.service.js';
import { getStorage } from '../storage/index.js';
import { getRepos } from '../repositories/index.js';
import {
  buildAuthorizeUrl,
  consumeState,
  exchangeCode,
  fetchUserInfo,
  ssoEnabled,
} from '../services/sso.service.js';
import { requireAuth } from '../lib/auth-guard.js';
import { clientIp } from '../lib/client-ip.js';
import { clientContext, parseBody, parseParams, pickUserId } from '../lib/validate.js';
import {
  REFRESH_COOKIE,
  REFRESH_COOKIE_PATH,
  refreshCookieOptions,
} from '../services/token.service.js';
import { config } from '../lib/env.js';
import { Errors } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { randomToken } from '../lib/id.js';
import { logger } from '../lib/logger.js';

const SessionIdParams = z.object({ id: z.string().min(1) });

export async function authRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const mail = getMailService();
  const account = new AccountService(repos, mail);
  const service = new AuthService(repos, account);
  /**
   * 运行模式来自**库里的设置**，不是环境变量。
   * 环境变量只在「后台还没人改过」时作为初始值参与推导（见 settings.service）。
   */
  const settings = new SettingsService(repos);

  const setRefreshCookie = (reply: import('fastify').FastifyReply, token: string) => {
    reply.setCookie(REFRESH_COOKIE, token, refreshCookieOptions());
  };
  const clearRefreshCookie = (reply: import('fastify').FastifyReply) => {
    reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
  };

  /**
   * 通道能力探测（匿名可读）。
   *
   * 前端靠它决定「显不显示忘记密码 / 邀请码输入框 / 邀请管理入口」。
   * 为什么要这个接口，而不是让前端读自己的 env：能力是**服务端**的事实
   * （SMTP 配没配、邀请是不是强制），前端 env 和后端 env 是两份独立的文件，
   * 两边不一致时用户看到的是「点了没反应」。
   */
  app.get('/api/auth/capabilities', async (): Promise<ChannelCapabilities> => {
    const current = await settings.current();
    return {
      email: mail.enabled,
      inviteRequired: current.inviteRequired,
      mode: current.mode,
      anonSendEnabled: current.anonSendEnabled,
      /*
       * 保留档位由服务端下发。
       *
       * 前端不该自己写一份档位列表：档位是成本策略（运维可能只想给到 24 小时），
       * 前端写死会让用户选到一个服务端会拒的值——点下去才报错，比不显示更糟。
       */
      retentionOptions: [...config.relay.options],
      defaultRetentionHours: config.relay.ttlHours,
      renewalHours: RENEWAL_HOURS,
      ssoEnabled: ssoEnabled(),
      ssoDisplayName: ssoEnabled() ? config.sso.displayName : '',
    };
  });

  /* ─────────────── 第三方 SSO（OIDC 授权码模式）─────────────── */

  /**
   * 前端落点：SSO 回调统一回 /login?sso=...，由登录页接住。
   *
   * 为什么不能直接用 PUBLIC_ORIGIN：PUBLIC_ORIGIN 是「对外源站」（可能带 CDN/反代），
   * 而前端开发时跑在 localhost:5173——CORS_ORIGINS 的第一项才是「前端自己的家」。
   * 都没有时回退 localhost（开发默认端口）。
   */
  const webOrigin = (): string => {
    if (config.http.publicOrigin) return config.http.publicOrigin;
    const first = config.http.corsOrigins[0];
    return first ?? 'http://localhost:5173';
  };

  const ssoRedirectUri = (req: import('fastify').FastifyRequest): string => {
    // 回调地址与发起请求同源（浏览器看到的是哪个域名，IdP 就回到哪个域名）
    const proto = String(req.headers['x-forwarded-proto'] ?? 'https').split(',')[0]?.trim();
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
    const base = proto && host ? `${proto}://${host}` : webOrigin();
    return `${base}/api/auth/sso/callback`;
  };

  /**
   * 发起 SSO：302 跳到 IdP 的 authorize 页。
   *
   * 为什么走完整跳转而不是前端自己拼 authorize URL：
   * state 的生成与登记必须发生在**服务端**——前端生成的 state 服务端无法验证，
   * CSRF 防护就成了摆设。前端只负责「点按钮」。
   */
  app.get('/api/auth/sso/start', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!ssoEnabled()) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'SSO 未启用', requestId: req.id },
      });
    }
    // ?next= 只接受站内路径（在 consumeState 里再校验一次，双保险）
    const rawNext = typeof req.query === 'object' && req.query !== null
      ? String((req.query as Record<string, unknown>).next ?? '/')
      : '/';
    const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';

    const authorizeUrl = await buildAuthorizeUrl(ssoRedirectUri(req), next);
    return reply.redirect(authorizeUrl, 302);
  });

  /**
   * SSO 回调：IdP 带着 code 与 state 回来。
   *
   * 成功 → 种下与密码登录完全相同的 HttpOnly 刷新 Cookie → 302 回前端 /login?sso=ok
   * （SPA 启动时本来就会用这个 Cookie 刷新会话，登录页不需要任何特殊处理）。
   * 失败 → 302 回 /login?sso=error&reason=...，让登录页给一句人话。
   *
   * 为什么失败也用重定向而不是直接渲染错误页：浏览器此刻停在 IdP 的域名上，
   * 把用户带回我们自己的页面才是「流程没有断」。
   */
  app.get('/api/auth/sso/callback', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const fail = (reason: string) =>
      reply.redirect(`${webOrigin()}/login?sso=error&reason=${encodeURIComponent(reason)}`, 302);

    if (!ssoEnabled()) return fail('sso-disabled');

    const query = (typeof req.query === 'object' && req.query !== null
      ? (req.query as Record<string, unknown>)
      : {}) as { code?: unknown; state?: unknown; error?: unknown };
    if (typeof query.error === 'string') return fail('provider-denied');
    if (typeof query.code !== 'string' || typeof query.state !== 'string') {
      return fail('missing-params');
    }

    const next = consumeState(query.state);
    if (next === null) return fail('state-expired');

    try {
      const { accessToken } = await exchangeCode(query.code, ssoRedirectUri(req));
      const info = await fetchUserInfo(accessToken);

      let user = await repos.users.findByEmail(info.email);
      if (!user) {
        /**
         * 自动建账号：能走到这里，邮箱已经由企业 IdP 鉴定过了——
         * 邀请码在「自己人登录」这条路上没有语义。
         * 密码哈希是随机值：这个账号**不能**被密码登录，只能走 SSO
         * （否则「SSO 首登自动开户」就成了绕过注册策略的后门）。
         */
        const randomPassword = randomToken(24);
        user = await repos.users.create({
          email: info.email,
          displayName: info.name ?? info.email.split('@')[0] ?? 'SSO 用户',
          passwordHash: await hashPassword(randomPassword),
        });
        logger.info('sso account provisioned', { userId: user.id, domain: info.email.split('@')[1] });
      }

      if (user.disabledAt) return fail('account-disabled');

      const result = await service.issueSession(user, clientContext(req));
      setRefreshCookie(reply, result.refreshToken);
      logger.info('sso login ok', { userId: user.id });
      // 回跳路径必须是站内相对路径（buildAuthorizeUrl 已校验过一次）
      return reply.redirect(`${webOrigin()}${next === '/' ? '/login?sso=ok' : `/login?sso=ok&next=${encodeURIComponent(next)}`}`, 302);
    } catch (err) {
      logger.warn('sso callback failed', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return fail('exchange-failed');
    }
  });

  /* ── 注册 ── */
  app.post('/api/auth/register', {
    config: {
      rateLimit: { max: config.limits.authRateLimitPerMin, timeWindow: '1 minute' },
    },
  }, async (req, reply) => {
    /**
     * 强制邀请时用带 inviteCode 的 schema；不强制时用普通 schema 的变体。
     *
     * 关键点：非强制模式**也必须保留 inviteCode 字段**（用 `.optional()`），
     * 不能直接用 RegisterInput —— zod 的 object 默认 strip 未知字段，
     * 会把请求里带的 inviteCode 悄悄丢掉。后果是「不强制邀请、但用户拿着邀请链接来注册」
     * 这条路径完全失效：人能注册成功，邀请码却一次都没被消耗，
     * 后台看到的 usedCount 永远是 0，运营会以为邀请码没被用过。
     *
     * 这个 bug 靠类型检查发现不了（两边都合法），只能靠端到端断言 usedCount 抓到。
     */
    const site = await settings.current();
    const schema = site.inviteRequired
      ? InviteRegisterInput
      : RegisterInput.extend({ inviteCode: z.string().max(64).optional() });
    const raw = parseBody(schema, req.body);
    const inviteCode = (raw as { inviteCode?: string }).inviteCode?.trim() || undefined;

    const result = await service.register(
      { email: raw.email, password: raw.password, displayName: raw.displayName },
      clientContext(req),
      { inviteCode, inviteRequired: site.inviteRequired },
    );
    setRefreshCookie(reply, result.refreshToken);
    reply.status(201);
    return result.response satisfies AuthResponse;
  });

  /* ── 登录 ── */
  app.post('/api/auth/login', {
    config: {
      rateLimit: { max: config.limits.authRateLimitPerMin * 2, timeWindow: '1 minute' },
    },
  }, async (req, reply) => {
    const input = parseBody(LoginInput, req.body);
    const result = await service.login(input, clientContext(req));
    setRefreshCookie(reply, result.refreshToken);
    return result.response satisfies AuthResponse;
  });

  /* ── 刷新（轮转）── */
  app.post('/api/auth/refresh', async (req, reply) => {
    const raw = req.cookies?.[REFRESH_COOKIE];
    const result = await service.refresh(raw, clientContext(req));
    setRefreshCookie(reply, result.refreshToken);
    return result.response satisfies AuthResponse;
  });

  /* ── 登出 ── */
  app.post('/api/auth/logout', async (req, reply) => {
    await service.logout(req.cookies?.[REFRESH_COOKIE]);
    clearRefreshCookie(reply);
    reply.status(204);
    return null;
  });

  /* ── 当前用户 ── */
  app.get('/api/auth/me', { preHandler: requireAuth }, async (req) => {
    return (await service.me(pickUserId(req))) satisfies User;
  });

  /* ── 设备会话 ── */
  app.get('/api/auth/sessions', { preHandler: requireAuth }, async (req) => {
    return service.listSessions(pickUserId(req));
  });

  app.delete('/api/auth/sessions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = parseParams(SessionIdParams, req.params);
    await service.revokeSession(pickUserId(req), id);
    reply.status(204);
    return null;
  });

  /* ── Cookie 策略自检（便于前端调试 CORS/Cookie 是否生效）── */
  app.get('/api/auth/config', async () => ({
    refreshCookiePath: REFRESH_COOKIE_PATH,
    secureCookie: config.isProd,
    accessTtl: config.jwt.accessTtl,
    // 与 /capabilities 冗余一项：老前端读这个接口，多带一个字段不会破坏任何东西
    emailEnabled: mail.enabled,
  }));

  /* ── 忘记密码：发起 ── */

  /**
   * 限流比注册更紧（注册的 1/2）。
   *
   * 这条接口会往任意邮箱发信：放开限流等于提供一个「拿别人邮箱当轰炸目标」
   * 的免费接口，而受害者是收件人，不是我们。
   *
   * 关于「通道未配置时直接 503」与「永远返回成功」的关系：
   * 这两条约束并不冲突。503 表达的是**全站状态**（这台机器没接 SMTP），
   * 它在查库之前就返回，因此对任何邮箱（含不存在的）响应完全一致，
   * 不构成账号枚举。而「永远返回成功」约束的是**逐账号的判定**——
   * 一旦进入查库分支，就必须让「邮箱存在但 SMTP 抽风」与「邮箱不存在」
   * 的响应无法区分，那部分由 account.requestPasswordReset 保证。
   * 前端在 capabilities.email=false 时本来就不显示这个入口，
   * 所以真实用户不会撞到这条 503，它主要是给调接口的人看的。
   */
  app.post('/api/auth/forgot-password', {
    config: { rateLimit: { max: Math.max(3, Math.floor(config.limits.authRateLimitPerMin / 2)), timeWindow: '1 minute' } },
  }, async (req) => {
    if (!mail.enabled) {
      throw Errors.unavailable('邮件通道未配置，无法发送重置链接。请联系管理员');
    }
    const input = parseBody(ForgotPasswordInput, req.body);
    await account.requestPasswordReset(input, { ip: req.ip });

    /**
     * 返回值**必须与账号是否存在完全无关**。
     *
     * 这里刻意不透出「信是否真的发出去了」：
     * 一旦把 `delivered` 返回给调用方，它就是一个免费的账号枚举器——
     * 存在 → true、不存在 → false，两秒钟就能筛出这家公司有哪些邮箱。
     * 而「SMTP 抽风」与「账号不存在」在对外表现上也必须一致，否则攻击者
     * 换个时段重试就能区分「暂时失败」和「根本没有这个账号」。
     *
     * 信到底发没发出去，只进服务端日志（含脱敏收件人与阶段），
     * 那是运维该看的，不是调用方该知道的。
     */
    return {
      ok: true,
      message: '如果这个邮箱在我们的系统里，重置链接已经发出，请查收（含垃圾箱）',
    };
  });

  /* ── 忘记密码：凭令牌设置新密码 ── */
  app.post('/api/auth/reset-password', {
    config: { rateLimit: { max: config.limits.authRateLimitPerMin, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const input = parseBody(ResetPasswordInput, req.body);
    const { email } = await account.resetPassword(input);
    // 重置成功后旧 Cookie 一定已失效，顺手清掉，避免前端拿着它反复刷新失败
    clearRefreshCookie(reply);
    return { ok: true, email };
  });

  /* ── 修改密码（已登录）── */
  app.post('/api/auth/change-password', { preHandler: requireAuth }, async (req, reply) => {
    const input = parseBody(ChangePasswordInput, req.body);
    await account.changePassword(pickUserId(req), input);
    // 全量吊销刷新令牌，所以当前 Cookie 也一并清掉：前端必须重新登录
    clearRefreshCookie(reply);
    return {
      ok: true,
      message: '密码已更新，所有设备需要重新登录',
    };
  });

  /* ── 修改昵称（U7）── */
  app.patch('/api/auth/profile', { preHandler: requireAuth }, async (req) => {
    const input = parseBody(UpdateProfileInput, req.body);
    await account.updateDisplayName(pickUserId(req), input.displayName);
    return service.me(pickUserId(req)) satisfies Promise<User>;
  });

  /**
   * 导出我的数据（U7）。
   *
   * 走 JSON 而不是 CSV：这份数据是给「个人信息合规」用的，
   * 要求是**完整且机器可读**，而不是给财务对账。
   * 限流比普通接口更紧：一次导出会把该用户的全部传输记录拼出来。
   */
  app.get('/api/auth/export', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req) => {
    return account.exportUserData(pickUserId(req)) satisfies Promise<UserDataExport>;
  });

  /**
   * 注销账号（U7）。
   *
   * 用 POST 而不是 DELETE：它需要请求体做二次确认，
   * 而 DELETE 带 body 在部分代理/客户端上会被丢掉，确认就静默失效了。
   * 这是「语义上该用 DELETE」与「确认必须送达」之间的取舍，确认优先。
   */
  app.post('/api/auth/delete', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const input = parseBody(DeleteAccountInput, req.body);
    const userId = pickUserId(req);

    /**
     * 存储可能初始化失败（S3 配错）。这种情况下注销要**拒绝**而不是跳过清理：
     * 跳过意味着留下无主文件，而那正是这条接口存在的合规意义。
     * 预检按当前生效存储判定；每条传输的清理按它自己的存储快照路由
     * （存量传输可能还在后台切换前的那个存储上）。
     */
    try {
      await getStorage();
    } catch {
      throw Errors.unavailable('存储暂不可用，暂时无法注销（需要先清理你的中转文件）。请稍后重试');
    }

    const result = await account.deleteAccount(userId, input.confirmEmail, async (id) => {
      const row = await repos.transfers.findById(id);
      if (!row || row.mode !== 'relay') return;
      await new RelayService(await getStorage(row.storageRef)).purge(id);
    });
    clearRefreshCookie(reply);
    logger.warn('account deleted via api', { userId, ...result });
    return { ok: true, ...result };
  });

  /* ─────────────── 个人访问令牌（B 组：开放 API）─────────────── */

  /**
   * 令牌管理挂在 /api/auth 下，但它**不是**开放 API 的一部分：
   * 这里用前台会话（yankdrop-web）管理令牌，而令牌本身（yankdrop-api）
   * 用来调 /api/v1。两个域互不认账，见 services/pat.service.ts。
   *
   * 为什么不在 /api/v1 下提供「创建令牌」：那意味着「一把令牌能造出新令牌」，
   * 等于任何一次泄露都能自我续命。创建令牌必须是一次**人在场**的动作。
   */
  const pats = new PatService(repos);

  app.get('/api/auth/tokens', { preHandler: requireAuth }, async (req) => {
    return pats.list(pickUserId(req));
  });

  /**
   * 创建令牌。响应里带明文，且**只有这一次**。
   *
   * 限流按**调用者**计（10/分钟），不是按 IP。
   *
   * 为什么不能按 IP：令牌是长期凭证，该防的是「一个账号批量造出一屏没人认得的钥匙」。
   * 按 IP 计会让一个办公室的人共用出口、互相挤掉——而那三个人做的事完全正当。
   *
   * 为什么 key 用令牌指纹而不是 `req.auth.sub`：@fastify/rate-limit 在
   * **onRequest** 阶段执行，早于 preHandler 里的 requireAuth，那时 `req.auth`
   * 还没填好，取到的永远是 undefined，最后又退回 IP（等于没改）。
   * 用 Authorization 头的哈希做 key 不需要验签：
   * 伪造一个头只能让自己换到另一个桶，而攻击者本来就能换 IP——
   * 真正兜底的是鉴权、配额与审计，不是限流这一层。
   */
  app.post('/api/auth/tokens', {
    preHandler: requireAuth,
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
        keyGenerator: (req) => {
          const header = req.headers.authorization;
          if (!header) return `pat:ip:${clientIp(req) ?? req.ip}`;
          const digest = createHash('sha256').update(header).digest('hex').slice(0, 16);
          return `pat:tk:${digest}`;
        },
      },
    },
  }, async (req, reply) => {
    const body = parseBody(CreatePatInput, req.body);
    const result = await pats.create(
      pickUserId(req),
      { name: body.name, scopes: body.scopes, ttlDays: body.ttlDays },
      { ip: clientIp(req) },
    );
    reply.status(201);
    return result;
  });

  /** 撤销。只能撤自己的——越权撤销等于替别人关掉生产脚本 */
  app.delete('/api/auth/tokens/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(SessionIdParams, req.params);
    return pats.revoke(pickUserId(req), id);
  });

  /* ─────────────── 用量周报（C 组）─────────────── */

  app.get('/api/auth/weekly-digest', { preHandler: requireAuth }, async (req) => {
    const user = await repos.users.findById(pickUserId(req));
    if (!user) throw Errors.unauthorized('账号不存在');
    return {
      enabled: user.weeklyDigestEnabled,
      lastSentAt: user.weeklyDigestSentAt,
    } satisfies WeeklyDigestPref;
  });

  /**
   * 订阅 / 退订。
   *
   * 独立于 PATCH /api/auth/profile：那边改的是「别人看得见的昵称」，
   * 这里改的是「我要不要收信」。混在一条接口里会让「只改昵称」的请求
   * 必须把一个邮件偏好也一起带上，于是前后端各猜一次默认值。
   */
  app.patch('/api/auth/weekly-digest', { preHandler: requireAuth }, async (req) => {
    const body = parseBody(UpdateWeeklyDigestInput, req.body);
    const updated = await repos.users.setWeeklyDigestEnabled(pickUserId(req), body.enabled);
    if (!updated) throw Errors.unauthorized('账号不存在');
    logger.info('weekly digest preference changed', {
      userId: updated.id,
      enabled: updated.weeklyDigestEnabled,
    });
    return {
      enabled: updated.weeklyDigestEnabled,
      lastSentAt: updated.weeklyDigestSentAt,
    } satisfies WeeklyDigestPref;
  });

  /**
   * 「发一封给我看看」。
   *
   * 存在理由：周报是**周一才发**的东西，用户改了设置之后没有任何即时反馈。
   * 没有这个按钮，他只能等一周才知道自己开的那个开关到底做了什么——
   * 而那时他早就忘了自己点过。
   *
   * 刻意**不落** lastSentAt：这封是预览，不是本周那封。
   * 落下去会导致「他本周真的收不到周报了」，因为判重会认为已经发过。
   */
  app.post('/api/auth/weekly-digest/preview', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req) => {
    if (!mail.enabled) {
      throw Errors.unavailable('邮件通道未配置，无法发送周报预览');
    }
    const digest = new WeeklyDigestService(repos, mail);
    const result = await digest.run({ onlyUserId: pickUserId(req), force: true });
    return { sent: result.sent, window: result.window };
  });
}
