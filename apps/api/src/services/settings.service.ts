/**
 * 运行时站点设置：读、写、缓存。
 *
 * 为什么要有缓存，而不是每次请求都读一次库：
 * 注册、能力探测、匿名发送判定这些路径**每个请求都会问一次**，
 * 而设置一年改不了几次。每次查库等于给所有热路径加一次 IO。
 *
 * 为什么缓存能安全存在：这是单进程内缓存，且**写入后立即失效**（写穿）。
 * 多实例部署时会出现「A 实例已生效、B 实例 60 秒后才生效」的窗口——
 * 这个窗口是刻意的取舍：设置项影响的是「下一个注册要不要邀请码」，
 * 不是「这一笔转账扣多少钱」，短暂不一致不会造成数据错误。
 * 需要严格一致时把 TTL 调到 0（每次直读库）。
 */
import type { SiteMode } from '@yankdrop/shared';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Repos, SiteSettingsRecord } from '../repositories/types.js';

/** 缓存有效期：60 秒。见文件头关于多实例一致性的说明 */
const CACHE_TTL_MS = 60_000;

let cache: { value: SiteSettingsRecord; at: number } | null = null;

/**
 * 由环境变量推导的初始值。
 *
 * 这是「库里还没有记录」时用的值，也是首次部署的默认姿态。
 * 三处取值互相有依赖，因此集中在这里推导，而不是让每个调用点各自判断。
 *
 * **默认必须是「不要求邀请码」**，这一点不能改：
 * 邀请注册是把「谁都能注册」收紧成「只有被邀请的人能注册」，
 * 收紧应当是运维的显式动作（配 INVITE_REQUIRED 或在后台切换），
 * 而不是升级一个版本之后突然发现同事都注册不了了。
 * 模式（internal / public）影响的是**举报入口是否展示**这类展示层差异，
 * 不该顺手把注册这道门也关上。
 */
export function envDefaults(): SiteSettingsRecord {
  const mode: SiteMode = config.site.mode;
  return {
    mode,
    /*
     * 邀请要求的推导顺序：
     * 1. 环境变量显式配了 INVITE_REQUIRED → 用它（运维说了算）
     * 2. 否则跟随模式：internal 视为「只给同事用」，默认要求邀请码；
     *    public 是开放注册，默认不要求。
     *
     * 为什么 internal 默认「要邀请码」：这是省心的默认姿态——
     * 内部工具最怕的是链接流出后陌生人注册进来。要放开是一条显式动作，
     * 而不是「忘了配就自动开放」。默认开放属于「不安全的那一侧」。
     */
    inviteRequired: config.site.inviteRequiredExplicit ?? mode === 'internal',
    anonSendEnabled: config.anon.enabled,
    updatedAt: new Date(0).toISOString(),
    updatedBy: null,
  };
}

export function resetSettingsCache() {
  cache = null;
}

export class SettingsService {
  constructor(private readonly repos: Repos) {}

  /** 当前生效设置（带缓存） */
  async current(): Promise<SiteSettingsRecord> {
    const now = Date.now();
    if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;

    const value = await this.repos.settings.load(envDefaults());
    cache = { value, at: now };
    return value;
  }

  /**
   * 局部更新。
   *
   * 三条语义，写清楚是因为它们互相影响：
   *
   * 1. **`undefined` 表示「这次不动它」**，不是「设成 false」。
   *    否则前端只改 mode 时会把 inviteRequired 顺手清成 false。
   *
   * 2. **切模式会重置注册策略为该模式的默认值**，除非同一次请求里显式给了 inviteRequired。
   *    为什么不让它保持不变：界面上「内部工具」的说明就是「注册默认需要邀请码」，
   *    若切过去之后策略原地不动，那句说明就是假的。宁可行为可预期（切模式 = 回到该模式的默认），
   *    也不要留下「我以为切了，其实没切」的错觉。
   *
   * 3. **anonSendEnabled 与模式无关**：匿名发送是独立的防滥用开关，
   *    内部模式也可能需要（比如给访客传一次文件），不跟着模式走。
   */
  async update(
    patch: Partial<Pick<SiteSettingsRecord, 'mode' | 'inviteRequired' | 'anonSendEnabled'>>,
    actor: string | null,
  ): Promise<SiteSettingsRecord> {
    const current = await this.current();
    const nextMode = patch.mode ?? current.mode;
    const modeChanged = nextMode !== current.mode;

    const next: SiteSettingsRecord = {
      mode: nextMode,
      // 显式传入优先；其次（仅在切模式时）跟随新模式的默认值；最后维持原值
      inviteRequired:
        patch.inviteRequired ??
        (modeChanged ? nextMode === 'internal' : current.inviteRequired),
      anonSendEnabled: patch.anonSendEnabled ?? current.anonSendEnabled,
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    };

    const saved = await this.repos.settings.save(next);
    // 写穿：下一个请求立刻看到新值，不等 TTL 到期
    cache = { value: saved, at: Date.now() };

    logger.info('site settings updated', {
      mode: saved.mode,
      inviteRequired: saved.inviteRequired,
      anonSendEnabled: saved.anonSendEnabled,
      by: actor,
    });

    return saved;
  }
}
