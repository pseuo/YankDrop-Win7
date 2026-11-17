/**
 * 存储解析与实例缓存。
 *
 * 两层配置，与 site_settings 同一套分层：
 * 1. **后台配置**（storage_settings 单行表）——后台「对象存储」页保存过的配置；
 * 2. **部署配置**（环境变量）——后台没设置过时的兜底（默认本地磁盘）。
 *
 * 关键设计：每条传输在建单时盖上**无密钥快照**（Transfer.storageRef）。
 * 之后后台切换存储，在途与已完成传输的上传 / 下载 / 过期清理仍按快照
 * 路由回原存储——否则切换那一刻所有未过期链接会突然 404。
 * 快照不带密钥：密钥按快照去「当前已知的存储配置」（后台记录 / env）里匹配，
 * 匹配不上给出明确报错，而不是静默 404。
 *
 * 实例按「快照 + 密钥」缓存：同一存储只会 init 一次；旧实例留在缓存里
 * 服务存量传输，不额外占资源（一个 S3Client 的开销可以忽略）。
 */
import { createHash } from 'node:crypto';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { Errors } from '../lib/errors.js';
import { getRepos } from '../repositories/index.js';
import type { StorageSettingRecord, StorageSettingRepo } from '../repositories/types.js';
import { LocalRelayStorage } from './local.js';
import { getS3ProviderPreset, resolveS3Provider } from './providers.js';
import { S3RelayStorage } from './s3.js';
import type { RelayStorage } from './types.js';
import type { StorageProviderId, StorageRefSnapshot } from '@yankdrop/shared';

/** 当前生效存储 = 快照 + 来源。source 供后台页展示「这条配置是谁给的」 */
export interface ActiveStorageDescriptor extends StorageRefSnapshot {
  source: 'backend' | 'env';
}

/* ── 后台配置的读取缓存（30 秒；写路径会主动失效，见 invalidateStorageConfigCache） ── */

const BACKEND_TTL_MS = 30_000;
let backendCache: { value: StorageSettingRecord | null; at: number } | null = null;

async function loadBackendRecord(): Promise<StorageSettingRecord | null> {
  const now = Date.now();
  if (backendCache && now - backendCache.at < BACKEND_TTL_MS) return backendCache.value;
  const repos = await getRepos();
  const value = await (repos.storageSettings as StorageSettingRepo).load();
  backendCache = { value, at: now };
  return value;
}

/** 后台保存 / 重置存储配置后调用：下一个请求立刻看到新配置，不等缓存到期 */
export function invalidateStorageConfigCache(): void {
  backendCache = null;
}

/* ── 描述符归一化：把「原始配置」解析成可路由的快照 ── */

let envRefCache: StorageRefSnapshot | null = null;

function refFromRecord(rec: StorageSettingRecord): StorageRefSnapshot {
  if (rec.driver !== 's3') {
    return { driver: 'local', provider: null, endpoint: null, bucket: null, region: null, forcePathStyle: null };
  }
  try {
    const resolved = resolveS3Provider({
      provider: rec.provider,
      endpoint: rec.endpoint,
      region: rec.region,
      forcePathStyle: rec.forcePathStyle,
    });
    return {
      driver: 's3',
      provider: resolved.provider,
      endpoint: resolved.endpoint,
      bucket: rec.bucket ?? null,
      region: resolved.region,
      forcePathStyle: resolved.forcePathStyle,
    };
  } catch {
    // 配置不完整：保留原样，实例构建时把同样的错误抛出来（/ready 会如实降级）
    return {
      driver: 's3',
      provider: rec.provider,
      endpoint: rec.endpoint,
      bucket: rec.bucket ?? null,
      region: rec.region,
      forcePathStyle: rec.forcePathStyle,
    };
  }
}

function envStorageRef(): StorageRefSnapshot {
  if (envRefCache) return envRefCache;
  const { driver, provider, endpoint, bucket, region, forcePathStyle } = config.storage;
  if (driver !== 's3') {
    envRefCache = { driver: 'local', provider: null, endpoint: null, bucket: null, region: null, forcePathStyle: null };
    return envRefCache;
  }
  envRefCache = refFromRecord({
    driver: 's3',
    provider: (provider as StorageProviderId | null) ?? null,
    endpoint: endpoint ?? null,
    bucket: bucket ?? null,
    region: region ?? null,
    accessKey: null,
    secretKey: null,
    forcePathStyle: forcePathStyle ?? null,
    updatedAt: '',
    updatedBy: null,
  });
  return envRefCache;
}

/** 当前生效存储：后台有记录用后台的，否则跟随部署配置（env） */
export async function activeStorageRef(): Promise<ActiveStorageDescriptor> {
  const rec = await loadBackendRecord().catch((err) => {
    // 仓储暂不可用时不硬失败（relay 读操作本来就依赖仓储）：
    // 退回部署配置并记 warn，让 /ready 呈现降级而不是 500
    logger.warn('storage backend config unavailable, falling back to env', {
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  });
  if (rec) return { ...refFromRecord(rec), source: 'backend' };
  return { ...envStorageRef(), source: 'env' };
}

/* ── 密钥匹配：快照不带密钥，按快照去已知配置里找 ── */

interface SecretCandidate {
  ref: StorageRefSnapshot;
  accessKey: string | null;
  secretKey: string | null;
}

async function secretCandidates(): Promise<SecretCandidate[]> {
  const out: SecretCandidate[] = [];
  const rec = await loadBackendRecord().catch(() => null);
  if (rec?.driver === 's3') {
    out.push({ ref: refFromRecord(rec), accessKey: rec.accessKey, secretKey: rec.secretKey });
  }
  if (config.storage.driver === 's3') {
    out.push({
      ref: envStorageRef(),
      accessKey: config.storage.accessKey ?? null,
      secretKey: config.storage.secretKey ?? null,
    });
  }
  return out;
}

/**
 * 供应商 + endpoint + bucket 三元组相同 → 视为同一个存储：
 * 密钥哪怕在后台被轮换过（换了一对新的 AccessKey），只要桶没变，存量传输照样能读。
 */
function sameStorage(a: StorageRefSnapshot, b: StorageRefSnapshot): boolean {
  return (
    a.driver === 's3' &&
    b.driver === 's3' &&
    a.provider === b.provider &&
    a.bucket === b.bucket &&
    (a.endpoint ?? null) === (b.endpoint ?? null)
  );
}

/* ── 实例构建与缓存 ── */

const instances = new Map<string, RelayStorage>();
const pending = new Map<string, Promise<RelayStorage>>();

function instanceKey(ref: StorageRefSnapshot, secrets: { accessKey?: string; secretKey?: string }): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        ...ref,
        accessKey: secrets.accessKey ?? '',
        secretKey: secrets.secretKey ?? '',
        // 本地盘实例的目录来自部署配置，参与区分
        dir: ref.driver === 'local' ? config.storage.dir : undefined,
      }),
    )
    .digest('hex');
}

async function buildStorage(
  effective: StorageRefSnapshot,
  secrets: { accessKey?: string; secretKey?: string; matched?: boolean },
): Promise<RelayStorage> {
  if (effective.driver !== 's3') {
    const storage = new LocalRelayStorage(config.storage.dir);
    await storage.init();
    logger.info('storage ready', { driver: 'local', dir: config.storage.dir });
    return storage;
  }

  if (!effective.bucket) {
    throw Errors.unavailable('存储配置缺少 S3_BUCKET，无法使用对象存储');
  }
  // 再走一次预设解析：env 配错或后台配置缺一半时，这里抛带供应商名的明确报错
  let resolved: ReturnType<typeof resolveS3Provider>;
  try {
    resolved = resolveS3Provider({
      provider: effective.provider,
      endpoint: effective.endpoint,
      region: effective.region,
      forcePathStyle: effective.forcePathStyle,
    });
  } catch (err) {
    // 503 + 原样文案（UNAVAILABLE 例外透出）：下载方 / /ready 都能直接看到缺什么
    throw Errors.unavailable(err instanceof Error ? err.message : String(err));
  }
  const preset = getS3ProviderPreset(resolved.provider);

  // 密钥按快照匹配；匹配不到说明配置被换走了，如实报错而不是让下载 404
  if (!secrets.matched) {
    throw Errors.unavailable(
      `该传输的分片在「${preset.label}」（bucket: ${effective.bucket}）上，` +
        '但这个存储的访问密钥已不在当前配置中：请在后台重新保存该存储配置，或等传输过期',
    );
  }

  const storage = new S3RelayStorage({
    // null endpoint = 走 SDK 默认寻址（仅亚马逊）
    endpoint: resolved.endpoint ?? undefined,
    bucket: effective.bucket,
    region: resolved.region,
    accessKey: secrets.accessKey,
    secretKey: secrets.secretKey,
    forcePathStyle: resolved.forcePathStyle,
    provider: resolved.provider,
    providerLabel: preset.label,
    // 非 AWS 供应商收紧校验和头，避免 S3 兼容后端 400
    checksumsWhenRequired: preset.checksumsWhenRequired,
  });
  await storage.init();
  logger.info('storage ready', {
    driver: 's3',
    provider: resolved.provider,
    bucket: effective.bucket,
    endpoint: resolved.endpoint ?? 'aws-default',
    region: resolved.region,
  });
  return storage;
}

/** 同 key 并发首访只构建一次；构建成功进缓存，失败不缓存（下次调用重试） */
function getOrCreate(
  key: string,
  build: () => Promise<RelayStorage>,
): Promise<RelayStorage> {
  const cached = instances.get(key);
  if (cached) return Promise.resolve(cached);
  const running = pending.get(key);
  if (running) return running;
  const task = build().then((storage) => {
    instances.set(key, storage);
    return storage;
  });
  pending.set(key, task);
  return task.finally(() => pending.delete(key));
}

/**
 * 取一个可用的存储实例。
 *
 * @param ref 传输的存储快照（Transfer.storageRef）。**省略 = 当前生效存储**：
 *            建单盖戳、健康检查、后台测试连接都走这个入口；
 *            分片的读写删必须带上传输自己的快照，否则后台切换存储后会失联。
 */
export async function getStorage(ref?: StorageRefSnapshot | null): Promise<RelayStorage> {
  const effective = ref ?? (await activeStorageRef());

  if (effective.driver !== 's3') {
    return getOrCreate(instanceKey(effective, {}), () => buildStorage(effective, {}));
  }

  // s3：密钥参与实例身份（同一桶换了对密钥 = 不同实例），先按快照匹配密钥
  const candidates = await secretCandidates();
  const match = candidates.find((c) => sameStorage(effective, c.ref));
  const secrets = {
    accessKey: match?.accessKey ?? undefined,
    secretKey: match?.secretKey ?? undefined,
    matched: Boolean(match),
  };
  return getOrCreate(instanceKey(effective, secrets), () => buildStorage(effective, secrets));
}

export type { RelayStorage };
