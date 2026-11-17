/**
 * S3 兼容供应商预设。
 *
 * 取舍：不引入各家原生 SDK（ali-oss / cos-nodejs-sdk-v5 / qiniu）。中转存储只用
 * put / list / head / get / delete 五个原语，OSS / COS / 七牛的 S3 兼容接口全覆盖；
 * 各家的差异集中在「endpoint 怎么拼、寻址用哪种、校验和头部认不认」这类配置面，
 * 用预设描述即可，没必要为每一家抄一遍分片逻辑。
 */
export type S3ProviderId = 'amazon' | 'aliyun-oss' | 'tencent-cos' | 'qiniu' | 's3-compatible';

export interface S3ProviderPreset {
  id: S3ProviderId;
  /** 供应商中文名：启动日志与后台「系统」页展示用 */
  label: string;
  /**
   * region 归一化 + S3 兼容 endpoint 推导。
   * endpoint 返回 null 表示不需要显式 endpoint（亚马逊走 SDK 默认寻址）。
   */
  regionToEndpoint(region: string): { region: string; endpoint: string | null };
  /** 未显式配置 S3_FORCE_PATH_STYLE 时的寻址方式：云上默认虚拟主机式 */
  defaultForcePathStyle: boolean;
  /**
   * 收紧校验和：新版 AWS SDK 默认在 PUT 带 x-amz-checksum-crc32、GET 带
   * x-amz-checksum-mode，部分 S3 兼容后端不认这两个头直接 400。
   * 只有亚马逊（这组头部的原生定义者）维持 SDK 默认。
   */
  checksumsWhenRequired: boolean;
  /** region 缺失时的报错提示 */
  regionHint: string;
}

/** 七牛旧区域代号 → S3 兼容网关的区域名（新写法直接透传） */
const QINIU_REGION_NAMES: Record<string, string> = {
  z0: 'cn-east-1',
  z1: 'cn-north-1',
  z2: 'cn-south-1',
  na0: 'us-north-1',
  as0: 'ap-southeast-2',
};

const PRESETS: Record<S3ProviderId, S3ProviderPreset> = {
  amazon: {
    id: 'amazon',
    label: '亚马逊 S3',
    regionToEndpoint(region) {
      // 不拼 endpoint：SDK 对 AWS 有内置寻址（含 us-east-1 特例）
      return { region, endpoint: null };
    },
    defaultForcePathStyle: false,
    checksumsWhenRequired: false,
    regionHint: '如 us-east-1',
  },
  'aliyun-oss': {
    id: 'aliyun-oss',
    label: '阿里云 OSS',
    regionToEndpoint(region) {
      // 接受 cn-hangzhou / oss-cn-hangzhou 两种写法，统一成 oss-cn-hangzhou
      const name = `oss-${region.toLowerCase().replace(/^oss-/, '')}`;
      return { region: name, endpoint: `https://${name}.aliyuncs.com` };
    },
    defaultForcePathStyle: false,
    checksumsWhenRequired: true,
    regionHint: '如 oss-cn-hangzhou（或 cn-hangzhou）',
  },
  'tencent-cos': {
    id: 'tencent-cos',
    label: '腾讯云 COS',
    regionToEndpoint(region) {
      return { region: region.toLowerCase(), endpoint: `https://cos.${region.toLowerCase()}.myqcloud.com` };
    },
    defaultForcePathStyle: false,
    checksumsWhenRequired: true,
    regionHint: '如 ap-guangzhou',
  },
  qiniu: {
    id: 'qiniu',
    label: '七牛 Kodo',
    regionToEndpoint(region) {
      const name = QINIU_REGION_NAMES[region.toLowerCase()] ?? region.toLowerCase();
      return { region: name, endpoint: `https://s3.${name}.qiniucs.com` };
    },
    defaultForcePathStyle: false,
    checksumsWhenRequired: true,
    regionHint: '如 cn-east-1（旧写法 z0/z1/z2 也认）',
  },
  's3-compatible': {
    id: 's3-compatible',
    label: 'S3 兼容存储',
    regionToEndpoint(region) {
      // 自建后端没有可推导的 endpoint，必须显式给 S3_ENDPOINT
      return { region, endpoint: null };
    },
    defaultForcePathStyle: true,
    checksumsWhenRequired: true,
    regionHint: '如 us-east-1',
  },
};

export function getS3ProviderPreset(id: S3ProviderId): S3ProviderPreset {
  return PRESETS[id];
}

/** 按 endpoint 域名识别供应商；都不匹配视为标准 S3 兼容后端 */
export function detectS3Provider(endpoint: string): S3ProviderId {
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return 's3-compatible';
  }
  if (host.endsWith('.aliyuncs.com')) return 'aliyun-oss';
  if (host.endsWith('.myqcloud.com')) return 'tencent-cos';
  if (host.endsWith('.qiniucs.com')) return 'qiniu';
  if (host.endsWith('.amazonaws.com')) return 'amazon';
  return 's3-compatible';
}

/** 长得像「标准域名带 region」实际是特殊服务的域名：region 反推不出来，必须显式给 */
const NON_REGION_HOSTS = new Set([
  // OSS 传输加速入口（签名 region 仍是桶所在区域，不能当成 accelerate）
  'oss-accelerate.aliyuncs.com',
  'oss-accelerateoverseas.aliyuncs.com',
  // COS 全球加速域名
  'cos.accelerate.myqcloud.com',
]);

/** 从各家标准域名里反推 region（用户只给了 endpoint 没给 region 的兜底） */
function regionFromEndpoint(provider: S3ProviderId, endpoint: string): string | null {
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (NON_REGION_HOSTS.has(host)) return null;
  const m =
    provider === 'aliyun-oss'
      ? /^oss-([a-z0-9-]+)\.aliyuncs\.com$/.exec(host)
      : provider === 'tencent-cos'
        ? /^cos\.([a-z0-9-]+)\.myqcloud\.com$/.exec(host)
        : provider === 'qiniu'
          ? /^s3\.([a-z0-9-]+)\.qiniucs\.com$/.exec(host)
          : null;
  if (!m?.[1]) return null;
  return provider === 'aliyun-oss' ? `oss-${m[1]}` : m[1];
}

export interface S3ProviderInput {
  /** 显式指定的供应商（S3_PROVIDER）；缺省时按 endpoint 推断 */
  provider?: string | null;
  /** 显式 endpoint（S3_ENDPOINT），永远覆盖预设推导 */
  endpoint?: string | null;
  /** S3_REGION；可为空 */
  region?: string | null;
  /** S3_FORCE_PATH_STYLE；未设置时用预设默认 */
  forcePathStyle?: boolean | null;
}

export interface S3ProviderResolution {
  provider: S3ProviderId;
  preset: S3ProviderPreset;
  /** 解析后的 endpoint；null = 走 SDK 默认寻址（AWS） */
  endpoint: string | null;
  /** 签名用 region */
  region: string;
  forcePathStyle: boolean;
}

/**
 * 把「provider / endpoint / region / 寻址方式」四项配置解析成驱动可用的参数。
 * 配置缺失时抛带供应商名的中文报错：调用方（getStorage）会把它透传给
 * /ready 与后台系统状态，运维第一眼就知道是哪家的配置没给全。
 */
export function resolveS3Provider(input: S3ProviderInput): S3ProviderResolution {
  const explicit = input.provider && input.provider in PRESETS ? (input.provider as S3ProviderId) : null;
  if (input.provider && !explicit) {
    throw new Error(
      `S3_PROVIDER=${input.provider} 不认识，可选值：amazon / aliyun-oss / tencent-cos / qiniu / s3-compatible`,
    );
  }
  const endpoint = input.endpoint?.trim() || null;
  const preset = PRESETS[explicit ?? (endpoint ? detectS3Provider(endpoint) : 'amazon')];

  if (preset.id === 's3-compatible' && !endpoint) {
    throw new Error('S3 兼容存储（MinIO 等）需要显式 S3_ENDPOINT');
  }

  const explicitRegion = input.region?.trim() || null;
  if (endpoint) {
    // 显式 endpoint 说了算（OSS 加速域名、自定义域名、自建后端都走这里）；
    // region 只作签名用，能从标准域名反推就反推，反推不出必须显式给
    const region = explicitRegion ?? regionFromEndpoint(preset.id, endpoint);
    if (!region) {
      throw new Error(`${preset.label} 需要 S3_REGION（${preset.regionHint}）`);
    }
    return assemble(preset, endpoint, region, input.forcePathStyle);
  }

  if (explicitRegion) {
    const { region, endpoint: derived } = preset.regionToEndpoint(explicitRegion);
    return assemble(preset, derived, region, input.forcePathStyle);
  }

  // endpoint 与 region 都缺：只有亚马逊能裸跑（SDK 默认寻址 + 默认凭证链）
  if (preset.id === 'amazon') {
    return assemble(preset, null, 'us-east-1', input.forcePathStyle);
  }
  throw new Error(`${preset.label} 需要 S3_REGION（${preset.regionHint}）或显式 S3_ENDPOINT`);
}

function assemble(
  preset: S3ProviderPreset,
  endpoint: string | null,
  region: string,
  forcePathStyle?: boolean | null,
): S3ProviderResolution {
  return {
    provider: preset.id,
    preset,
    endpoint,
    region,
    forcePathStyle: forcePathStyle ?? preset.defaultForcePathStyle,
  };
}
