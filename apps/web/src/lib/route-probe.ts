/**
 * 选路探测与同网判断。
 *
 * 第二版把「内网网段前缀匹配」换成 **STUN 反射地址比对**：
 *
 * 1. 本机向 STUN 服务器发一次绑定请求，拿回 NAT 映射后的公网 IP（srflx candidate）
 * 2. 双方交换各自的反射地址（走信令的 peer-info）
 * 3. 反射地址相同 → 你们站在同一个 NAT 出口后面（同一个家/同一个办公室），
 *    打洞成功率极高，判定为同网
 * 4. 反射地址不同，但 host candidate 有完全相同的内网地址 → 也算同网
 *
 * 为什么前缀匹配不可靠：192.168.1.x 是全球最常见的家用网段，
 * 两台毫不相干的设备很容易都落在 192.168.1.x，前缀匹配会误判为同网。
 * 而 STUN 反射地址是运营商标注的真实公网出口，相同就意味着物理上很近。
 */
export interface RouteCapability {
  webrtc: boolean;
  /** 本机内网 IP（host candidate），用于提示与兜底判断 */
  localIps: string[];
  /** 本机公网反射地址（srflx candidate），同网判断的主依据 */
  publicIp: string | null;
  reason: string;
  basis: 'stun' | 'subnet' | 'none';
}

const STUN_TIMEOUT_MS = 2500;

const DEFAULT_STUN: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

/** 从 candidate 字符串里挑出 IP（兼容 mDNS 混淆名） */
function extractIp(candidate: string): string | null {
  const m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(candidate);
  return m?.[1] ?? null;
}

function isPrivate(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * 一次性拿齐 host 与 srflx candidate。
 * 拿 srflx 必须显式配 STUN，否则只有内网候选。
 */
export async function probeRouteCapability(
  timeoutMs = STUN_TIMEOUT_MS,
): Promise<RouteCapability> {
  if (typeof RTCPeerConnection === 'undefined') {
    return {
      webrtc: false,
      localIps: [],
      publicIp: null,
      reason: '当前浏览器不支持 WebRTC，将走服务器中转',
      basis: 'none',
    };
  }

  const hostIps = new Set<string>();
  const srflxIps = new Set<string>();

  /**
   * 构造必须放在 try 里。
   * 在某些受限环境（企业策略禁用 WebRTC、被扩展劫持、无痕模式限制）
   * `new RTCPeerConnection()` 会直接抛错。放在 try 外会让整个 Promise 被拒绝，
   * 调用方 `.then` 永远不执行 → 页面卡在「正在探测」，用户看不到任何出路。
   */
  let pc: RTCPeerConnection;
  try {
    pc = new RTCPeerConnection({ iceServers: DEFAULT_STUN });
  } catch {
    return {
      webrtc: false,
      localIps: [],
      publicIp: null,
      reason: '当前环境无法建立 WebRTC 连接（可能被策略或插件拦截），将走服务器中转',
      basis: 'none',
    };
  }

  try {
    pc.createDataChannel('probe');

    const gathered = new Promise<void>((resolve) => {
      const done = () => resolve();

      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          done();
          return;
        }
        const cand = ev.candidate;
        const ip = extractIp(cand.candidate);
        if (!ip || ip.startsWith('0.')) return;

        // candidate 类型决定这是内网地址还是 NAT 反射地址
        const type = cand.type || (/ typ (\w+)/.exec(cand.candidate)?.[1] ?? '');
        if (type === 'srflx') srflxIps.add(ip);
        else if (type === 'host') hostIps.add(ip);
      };

      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') done();
      };

      setTimeout(done, timeoutMs);
    });

    await pc.createOffer().then((offer) => pc.setLocalDescription(offer));
    await gathered;

    // srflx 里优先取真正的公网地址（排除某些网关回显的私有地址）
    const publicIp = [...srflxIps].find((ip) => !isPrivate(ip)) ?? [...srflxIps][0] ?? null;
    const localIps = [...hostIps];

    if (publicIp) {
      return {
        webrtc: true,
        localIps,
        publicIp,
        basis: 'stun',
        reason: `已拿到公网出口地址，可据此判断是否同网（${publicIp}）`,
      };
    }
    if (localIps.length > 0) {
      return {
        webrtc: true,
        localIps,
        publicIp: null,
        basis: 'subnet',
        reason: 'STUN 无响应，改用内网地址粗判同网',
      };
    }
    return {
      webrtc: true,
      localIps: [],
      publicIp: null,
      basis: 'none',
      reason: '未收集到可用候选地址，直连可能失败',
    };
  } catch {
    return {
      webrtc: false,
      localIps: [],
      publicIp: null,
      basis: 'none',
      reason: '环境限制无法建立 WebRTC 连接，走服务器中转',
    };
  } finally {
    pc.close();
  }
}

export interface SameNetworkInput {
  mine: { localIps: string[]; publicIp: string | null };
  theirs: { localIps: string[]; publicIp: string | null };
}

export interface SameNetworkVerdict {
  same: boolean;
  basis: 'stun' | 'subnet' | 'none';
  detail: string;
}

/**
 * 判断双方是否同一网络。
 * 优先级：反射地址一致 > 私网地址完全相同 > 无法判断
 */
export function judgeSameNetwork(input: SameNetworkInput): SameNetworkVerdict {
  const { mine, theirs } = input;

  // ① 同一个 NAT 出口：最可信的同网证据
  if (mine.publicIp && theirs.publicIp) {
    if (mine.publicIp === theirs.publicIp) {
      return {
        same: true,
        basis: 'stun',
        detail: `双方共用同一个公网出口 ${mine.publicIp}，基本可确认在同一局域网`,
      };
    }
    return {
      same: false,
      basis: 'stun',
      detail: `公网出口不同（${mine.publicIp} / ${theirs.publicIp}），判定为跨网`,
    };
  }

  // ② 反射地址缺失时退回内网地址比对（要求完全相等，不用网段前缀）
  const sharedPrivate = mine.localIps
    .filter(isPrivate)
    .some((ip) => theirs.localIps.includes(ip));
  if (sharedPrivate) {
    return {
      same: true,
      basis: 'subnet',
      detail: '检测到两端完全一致的内网地址，可尝试直连',
    };
  }

  return {
    same: false,
    basis: 'none',
    detail: '无法确认是否同网，按跨网处理',
  };
}

/**
 * 兼容第一版的旧签名（仅内网网段前缀比较）。
 * @deprecated 请改用 judgeSameNetwork，它用 STUN 反射地址做判断。
 */
export function sameSubnet(mine: string[], theirs: string[]): boolean {
  const prefix = (ip: string) => ip.split('.').slice(0, 3).join('.');
  const minePrefixes = new Set(mine.map(prefix));
  return theirs.some((ip) => minePrefixes.has(prefix(ip)));
}
