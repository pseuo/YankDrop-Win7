/**
 * 本机网络探测：为「局域网房间」找出可用于拼链接的地址。
 *
 * 为什么不用 window.location：
 * 在 localhost 打开页面时，location.host 是 localhost，手机扫这个二维码必然打不开。
 * 所以必须拿到本机在局域网内的真实 IPv4（192.168.x / 10.x / 172.16-31.x），
 * 用它拼出手机可达的地址。
 */
export interface LocalNetworkInfo {
  /** 本机内网 IPv4，按可用性排序（私网地址优先） */
  localIps: string[];
  /** STUN 反射出来的公网出口地址，仅用于同网判断 */
  publicIp: string | null;
  /** 是否运行在 localhost（此时必须换用内网 IP 才能被其它设备访问） */
  onLocalhost: boolean;
}

const STUN_TIMEOUT_MS = 2500;

const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

function isPrivateV4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function extractIp(candidate: string): string | null {
  const m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(candidate);
  return m?.[1] ?? null;
}

/**
 * 是否正从「本机回环地址」访问。
 *
 * 为什么要在意这件事：用 localhost 打开页面时，WebRTC 拿到的 host candidate
 * 就是 127.0.0.1，拼出来的加入链接手机根本打不开。所以这种情况必须明确告知用户，
 * 而不是给一个看起来正常、实际没人能扫开的二维码。
 *
 * 覆盖：localhost、127.0.0.1、[::1]（IPv6 回环，浏览器里常带方括号）、
 * *.localhost（浏览器保留域，如 myapp.localhost）、以及 127.0.0.0/8 整段。
 * 少判一个，用户就会拿到一个死链而不知道原因。
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  // 浏览器保留域：任意 xxx.localhost 都指向回环
  if (h.endsWith('.localhost')) return true;
  // 127.0.0.0/8 整段都是回环
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/** 用 WebRTC 收集本机 host candidate —— 浏览器不允许 JS 直接读网卡，这是唯一可行的绕法 */
export async function probeLocalNetwork(
  timeoutMs = STUN_TIMEOUT_MS,
): Promise<LocalNetworkInfo> {
  const onLocalhost = isLoopbackHost(window.location.hostname);

  if (typeof RTCPeerConnection === 'undefined') {
    return { localIps: [], publicIp: null, onLocalhost };
  }

  const hostIps = new Set<string>();
  const srflxIps = new Set<string>();

  // 与 route-probe 同理：构造失败要让调用方拿到降级结果，而不是永久挂起
  let pc: RTCPeerConnection;
  try {
    pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  } catch {
    return { localIps: [], publicIp: null, onLocalhost };
  }

  try {
    pc.createDataChannel('probe');

    await new Promise<void>((resolve) => {
      const done = () => resolve();
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          done();
          return;
        }
        const ip = extractIp(ev.candidate.candidate);
        if (!ip || ip.startsWith('0.')) return;
        const type =
          ev.candidate.type || (/ typ (\w+)/.exec(ev.candidate.candidate)?.[1] ?? '');
        if (type === 'srflx') srflxIps.add(ip);
        else if (type === 'host') hostIps.add(ip);
      };
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      setTimeout(done, timeoutMs);
    });

    const publicIp = [...srflxIps].find((ip) => !isPrivateV4(ip)) ?? [...srflxIps][0] ?? null;
    const localIps = [...hostIps].sort((a, b) => {
      // 私网地址排前面，虚拟网卡（如 docker 的 172.17）排后面
      const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : isPrivateV4(ip) ? 1 : 2);
      return rank(a) - rank(b);
    });

    return { localIps, publicIp, onLocalhost };
  } catch {
    return { localIps: [], publicIp: null, onLocalhost };
  } finally {
    pc.close();
  }
}

/**
 * 拼一个「对方真的打得开」的加入链接。
 *
 * 优先级：
 * 1. 非 localhost 访问 → 直接用当前 origin（用户可能已经用域名/内网 IP 打开）
 * 2. localhost → 拿本机内网 IP + 当前端口重拼
 * 3. 都拿不到 → 退回 localhost 并显式告诉用户「这个链接本机才能打开」
 */
export function buildJoinUrl(code: string, net: LocalNetworkInfo | null): {
  url: string;
  /** 链接是否可能被同网其它设备打开 */
  reachable: boolean;
  /** 中性提示（可正常使用但有前提条件） */
  hint: string;
  /** 阻断性提示（链接确实用不了） */
  blocked: string;
} {
  const { protocol, port } = window.location;
  const path = `/lan/${code}`;

  if (!net?.onLocalhost) {
    return { url: `${window.location.origin}${path}`, reachable: true, hint: '', blocked: '' };
  }

  const lanIp = net.localIps.find(isPrivateV4) ?? net.localIps[0];
  if (lanIp) {
    const portPart = port ? `:${port}` : '';
    return {
      url: `${protocol}//${lanIp}${portPart}${path}`,
      reachable: true,
      hint: `你现在是用 localhost 打开的，二维码已自动换成本机内网地址 ${lanIp}`,
      blocked: '',
    };
  }

  return {
    url: `${window.location.origin}${path}`,
    reachable: false,
    hint: '',
    blocked:
      '没探测到本机内网地址，这个链接只有本机能打开。请用内网 IP 访问本页后再建房（例如 http://192.168.x.x:5173/lan），或直接把房间号告诉对方。',
  };
}
