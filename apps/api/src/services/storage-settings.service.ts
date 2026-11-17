/**
 * 后台「对象存储」配置：读、写（合并 + 完整性校验）、测试连接。
 *
 * 分层与 SettingsService 一致：环境变量是**初始值**，后台保存过之后以
 * storage_settings 单行为准（后台没设置过 = 完全跟随部署配置，默认本地磁盘）。
 *
 * 与站点设置的差别（也是这里更严格的原因）：
 * 1. 这里有**密钥**——读取只回显「是否已配置」，任何路径不得原样返回 secretKey；
 * 2. 改的是存储本身——保存前必须通过完整性校验（供应商齐、bucket 齐、
 *    region/endpoint 能按预设推导），否则存进一条必然失败的配置；
 * 3. 切换不迁移数据——已盖快照的传输按快照路由回原存储（见 storage/index.ts），
 *    新传输才走新存储，因此这里不做任何字节搬家。
 */
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { Errors } from '../lib/errors.js';
import type {
  Repos,
  StorageSettingRecord,
  StorageSettingRepo,
} from '../repositories/types.js';
import { activeStorageRef, invalidateStorageConfigCache } from '../storage/index.js';
import { getS3ProviderPreset, resolveS3Provider } from '../storage/providers.js';
import { S3RelayStorage } from '../storage/s3.js';
import { LocalRelayStorage } from '../storage/local.js';
import type {
  AdminStorageSetting,
  AdminStorageView,
  StorageProviderId,
  StorageTestResult,
  UpdateStorageSettingInput,
} from '@yankdrop/shared';

const emptyRecord = (): StorageSettingRecord => ({
  driver: 'local',
  provider: null,
  endpoint: null,
  bucket: null,
  region: null,
  accessKey: null,
  secretKey: null,
  forcePathStyle: null,
  updatedAt: '',
  updatedBy: null,
});

/** 掩码：仓储记录 → 后台可见形态。secretKey 永不出门 */
function toAdminView(
  rec: StorageSettingRecord,
  source: AdminStorageSetting['source'],
): AdminStorageSetting {
  return {
    driver: rec.driver,
    provider: rec.provider,
    endpoint: rec.endpoint,
    bucket: rec.bucket,
    region: rec.region,
    hasAccessKey: Boolean(rec.accessKey),
    hasSecretKey: Boolean(rec.secretKey),
    forcePathStyle: rec.forcePathStyle,
    updatedAt: rec.updatedAt,
    updatedBy: rec.updatedBy,
    source,
  };
}

/**
 * 合并保存补丁。
 *
 * 语义与 UpdateSiteSettingsInput 相同：**省略 = 这次不动它**；
 * 显式 null = 清掉。密钥单独强调：改 endpoint / bucket 不会把密钥顺带清掉。
 * 校验放在合并之后——只有看到「合并后的完整配置」才能判断它能不能用。
 */
function mergePatch(
  patch: UpdateStorageSettingInput,
  current: StorageSettingRecord | null,
): StorageSettingRecord {
  const cur = current ?? emptyRecord();
  // 首次保存没给 driver 时按「填了对象存储字段就是 s3」推断，避免存进一张空 local 行
  const hasCloudField = patch.bucket !== undefined || patch.provider !== undefined || patch.endpoint !== undefined;
  const driver = patch.driver ?? cur.driver ?? (hasCloudField ? 's3' : 'local');

  if (driver === 'local') {
    // 回到本地磁盘：清空全部对象存储字段。想再切回云存储就重新填一遍——
    // 留着旧密钥只会造成「看着像配好了，其实早没用它」的错觉。
    return {
      driver: 'local',
      provider: null,
      endpoint: null,
      bucket: null,
      region: null,
      accessKey: null,
      secretKey: null,
      forcePathStyle: null,
      updatedAt: '',
      updatedBy: cur.updatedBy,
    };
  }

  const merged: StorageSettingRecord = {
    driver: 's3',
    provider: patch.provider !== undefined ? patch.provider : cur.provider,
    endpoint: patch.endpoint !== undefined ? patch.endpoint : cur.endpoint,
    bucket: patch.bucket !== undefined ? patch.bucket : cur.bucket,
    region: patch.region !== undefined ? patch.region : cur.region,
    accessKey: patch.accessKey !== undefined ? patch.accessKey : cur.accessKey,
    secretKey: patch.secretKey !== undefined ? patch.secretKey : cur.secretKey,
    forcePathStyle: patch.forcePathStyle !== undefined ? patch.forcePathStyle : cur.forcePathStyle,
    updatedAt: '',
    updatedBy: cur.updatedBy,
  };
  assertUsableS3(merged);
  return merged;
}

/** 对象存储配置的完整性校验：不通过抛 400，错误信息直接给运维看 */
function assertUsableS3(rec: StorageSettingRecord): void {
  if (!rec.bucket) throw Errors.validation('对象存储必须填写 bucket');
  if (!rec.provider) {
    throw Errors.validation(
      '必须选择对象存储供应商：阿里云 OSS / 腾讯云 COS / 七牛 Kodo / 亚马逊 S3 / S3 兼容',
    );
  }
  try {
    resolveS3Provider({
      provider: rec.provider,
      endpoint: rec.endpoint,
      region: rec.region,
      forcePathStyle: rec.forcePathStyle,
    });
  } catch (err) {
    throw Errors.validation(err instanceof Error ? err.message : String(err));
  }
}

export class StorageSettingsService {
  constructor(private readonly repos: Repos) {}

  private repo(): StorageSettingRepo {
    return this.repos.storageSettings as StorageSettingRepo;
  }

  /** 后台页的数据：后台保存过的配置 + 当前实际生效的是哪一套 */
  async view(): Promise<AdminStorageView> {
    const saved = await this.repo().load();
    const active = await activeStorageRef();
    const providerLabel = active.provider
      ? getS3ProviderPreset(active.provider).label
      : active.driver === 'local'
        ? '服务器本地磁盘'
        : null;
    return {
      saved: saved ? toAdminView(saved, 'backend') : null,
      active: { ...active, providerLabel },
    };
  }

  /** 保存（含首次配置）。成功即生效：新传输立即走新存储，无需重启 */
  async update(patch: UpdateStorageSettingInput, actor: string | null): Promise<AdminStorageSetting> {
    const current = await this.repo().load();
    const next = mergePatch(patch, current);
    next.updatedAt = new Date().toISOString();
    next.updatedBy = actor;

    const saved = await this.repo().save(next);
    // 写穿：下一个请求立刻按新配置解析存储，不等 30 秒缓存到期
    invalidateStorageConfigCache();

    logger.info('storage settings updated', {
      driver: saved.driver,
      provider: saved.provider,
      bucket: saved.bucket,
      by: actor,
    });
    return toAdminView(saved, 'backend');
  }

  /** 恢复「跟随部署配置」：删掉后台记录（新传输回到 env 指定的存储） */
  async reset(actor: string | null): Promise<void> {
    await this.repo().remove();
    invalidateStorageConfigCache();
    logger.info('storage settings reset to deployment defaults', { by: actor });
  }

  /**
   * 测试连接：用**草稿配置**（未保存）真实建桶探测 + 写探针。
   * 顺带回显推导结果（endpoint / region），让运维在保存前确认「按我填的 region
   * 推出来的端点」与控制台里看到的一致。
   */
  async test(patch: UpdateStorageSettingInput): Promise<StorageTestResult> {
    const current = await this.repo().load();
    let draft: StorageSettingRecord;
    try {
      draft = mergePatch(patch, current);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err), resolvedEndpoint: null, resolvedRegion: null };
    }

    try {
      if (draft.driver === 'local') {
        const storage = new LocalRelayStorage(config.storage.dir);
        await storage.init();
        await storage.probe();
        return { ok: true, detail: null, resolvedEndpoint: null, resolvedRegion: null };
      }

      const resolved = resolveS3Provider({
        provider: draft.provider,
        endpoint: draft.endpoint,
        region: draft.region,
        forcePathStyle: draft.forcePathStyle,
      });
      const preset = getS3ProviderPreset(resolved.provider);
      const storage = new S3RelayStorage({
        endpoint: resolved.endpoint ?? undefined,
        bucket: draft.bucket ?? '',
        region: resolved.region,
        accessKey: draft.accessKey ?? undefined,
        secretKey: draft.secretKey ?? undefined,
        forcePathStyle: resolved.forcePathStyle,
        provider: resolved.provider,
        providerLabel: preset.label,
        checksumsWhenRequired: preset.checksumsWhenRequired,
      });
      // init（桶探测 / 建 bucket）+ probe（真写一个探针对象再删）：
      // 「桶在」不等于「能写」，权限不对要在保存前暴露
      await storage.init();
      await storage.probe();
      return {
        ok: true,
        detail: null,
        resolvedEndpoint: resolved.endpoint,
        resolvedRegion: resolved.region,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.warn('storage test connection failed', { detail });
      return { ok: false, detail, resolvedEndpoint: null, resolvedRegion: null };
    }
  }
}

/** 类型重导出：路由层不用关心 provider 的具体来源 */
export type { StorageProviderId };
