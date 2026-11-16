/**
 * 同网设备在场（B 组：网页版设备列表）。
 *
 * ## 为什么需要服务端来汇总
 *
 * Go 客户端用 mDNS（`_yankdrop._tcp`）能直接看到「张三的 MacBook」，
 * 而浏览器**根本拿不到 mDNS**：组播 DNS 不是 Web API，
 * 网页里没有任何办法发出或监听 5353 组播。所以网页版要显示设备名，
 * 只有一条路——服务端把「它自己观察到的连接」汇总起来给前端看。
 *
 * ## 关键约束：不许客户端自报
 *
 * 规格原文：「自报字段等于让访客自己给自己发签证」。
 *
 * 因此这张表里**没有一项来自客户端自报**：
 * - `ip` 是服务端从连接里看到的（`clientIp(req)`，走 `lib/client-ip.ts`
 *   那套「只信 socket / 只取 XFF 最右」的规则）
 * - `deviceKey` 是服务端用「账号 + 来源地址 + UA 指纹」算出来的
 * - 「是否同网」**不落库**，每次查询时用 `judgeLanMatch` 现场算
 *
 * 为什么「是否同网」不能落库：同一台设备换个 Wi-Fi 就不是同一个网了，
 * 而库里那条记录还在。把「某个时刻的判断」存成「永恒的事实」，
 * 用户看到的就是一台明明在隔壁却标着「不同网」的设备。
 *
 * ## 设备名从哪来
 *
 * 只有一条来源：**该账号本人在设置里登记过**。也就是说，
 * 你看到的名字是「对方告诉服务端的」，不是「对方告诉你的」。
 * 这一条能成立，靠的仍是「服务端是唯一写入方」——
 * 浏览器没法替别人改名，也没法凭空造一个设备出来。
 *
 * ## 为什么不复用 refresh_tokens
 *
 * 那是会话：Cookie 有效期 30 天。用它当在线状态，
 * 会把「昨天就关掉浏览器的人」显示成在线。在场是**分钟级**概念。
 */
import { createHash } from 'node:crypto';
import type { NearbyDevice, NearbyList } from '@yankdrop/shared';
import { judgeLanMatch, PRESENCE_TTL_SECONDS } from '@yankdrop/shared';
import { nowIso } from '../lib/id.js';
import { logger } from '../lib/logger.js';
import type { PresenceRecord, Repos, TransferRecord } from '../repositories/types.js';

/**
 * 计算设备键（服务端视角的「同一台设备」）。
 *
 * 三项输入全部来自服务端观察或账号身份，**没有一项是客户端声称的**：
 * - userId：登录令牌解出来的
 * - ip：`clientIp(req)` 观察到的来源地址
 * - uaHash：User-Agent 的哈希。取哈希而不是原文，
 *   因为 UA 里可能带版本号等细节，原始值没有存下来的必要。
 *
 * 为什么要把 UA 算进去：同一个 NAT 出口后面可能坐着好几台设备
 * （办公室最常见）。只用 (userId, ip) 会让它们合并成一台，
 * 而用户看到的是「我明明开了两个浏览器，列表里只有一个」。
 */
export function computeDeviceKey(userId: string, ip: string, userAgent: string): string {
  const uaHash = createHash('sha256').update(userAgent).digest('hex').slice(0, 12);
  return createHash('sha256').update(`${userId}|${ip}|${uaHash}`).digest('hex').slice(0, 24);
}

/**
 * 从 User-Agent 粗分客户端类型。
 *
 * 只分「网页 / CLI / 认不出」三类，**不做浏览器型号识别**：
 * 界面用它选一个图标，认错了只是图标不对，认细了要维护一张永远过时的表。
 */
export function detectPlatform(userAgent: string): 'web' | 'cli' | 'unknown' {
  const ua = userAgent.toLowerCase();
  if (!ua) return 'unknown';
  // Go CLI 默认的 UA 就是 "Go-http-client/x.y"
  if (ua.includes('go-http-client') || ua.startsWith('curl/') || ua.includes('yankdrop-cli')) {
    return 'cli';
  }
  if (ua.includes('mozilla') || ua.includes('chrome') || ua.includes('safari')) return 'web';
  return 'unknown';
}

/**
 * IP 脱敏（展示用）。
 *
 * 为什么不在接口里直接给完整 IP：这个列表是「给同事看局域网里有谁」，
 * 完整内网地址（`192.168.1.37`）足以定位到一台具体机器。
 * 给到网段就够回答「他是不是跟我一个网」，多给的每一位都是没必要的暴露。
 */
export function maskIp(ip: string): string {
  if (!ip) return '未知地址';
  // IPv4：保留前两段
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.x.x`;
    return ip;
  }
  // IPv6：保留前两组（通常就是 /32 前缀）
  const groups = ip.split(':').filter(Boolean);
  if (groups.length >= 2) return `${groups[0]}:${groups[1]}::/32`;
  return ip;
}

export interface NearbyContext {
  /** 当前访问者的账号 id（列表里排除自己） */
  viewerId: string;
  /** 服务端观察到的访问者来源地址 */
  viewerIp: string | null;
}

export class PresenceService {
  constructor(private readonly repos: Repos) {}

  /**
   * 心跳 / 登记在场。
   *
   * 一路只写服务端观察到的值。`deviceName` 是唯一「用户提供」的字段，
   * 而它只用于**给自己**的设备起名——不给别人改名，也不参与同网判定。
   */
  async heartbeat(input: {
    userId: string;
    ip: string | null;
    userAgent: string;
    deviceName?: string;
  }): Promise<PresenceRecord> {
    /*
     * 拿不到来源地址时**不登记**，而不是用一个占位值。
     *
     * 用 'unknown' 当 ip 会让「所有拿不到 IP 的设备」合并成同一台，
     * 而它们的同网判定也会一起变成「未知」。宁可不显示，也不要显示错。
     */
    if (!input.ip) {
      throw new Error('无法确定来源地址，跳过在场登记');
    }

    const deviceKey = computeDeviceKey(input.userId, input.ip, input.userAgent);
    return this.repos.presence.touch({
      userId: input.userId,
      deviceKey,
      ip: input.ip,
      platform: detectPlatform(input.userAgent),
      ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
      atIso: nowIso(),
    });
  }

  /**
   * 列出「此刻在线」的其它设备。
   *
   * 三件事在这里一次做完：
   * 1. 按 TTL 筛掉过期心跳（查询时过滤，不靠巡检——巡检慢一拍就会显示幽灵设备）
   * 2. 把 deviceKey 折到账号显示名（否则界面只有一串哈希）
   * 3. **现场**用 `judgeLanMatch` 算同网，而不是读库里的旧结论
   */
  async listNearby(ctx: NearbyContext): Promise<NearbyList> {
    const now = Date.now();
    const sinceIso = new Date(now - PRESENCE_TTL_SECONDS * 1000).toISOString();
    const observedAt = nowIso();

    const rows = await this.repos.presence.listOnline({
      sinceIso,
      excludeUserId: ctx.viewerId,
    });

    /**
     * 判定口径在**空列表时也要如实给出**。
     *
     * 这里曾经是「列表为空就 `basis: 'none'` 早返回」，后果是：
     * 一个来源地址拿得到、判定完全正常的用户，只要此刻没有别人在线，
     * 界面就会显示「服务端暂时拿不到你的来源地址，无法判定同网」——
     * 那是在向用户说一句假话，而且他会去排查一个根本不存在的问题。
     *
     * 「没有别的设备」和「我判不了」是两件事，必须分开表达。
     */
    const basis: NearbyList['basis'] = ctx.viewerIp ? 'server-ip' : 'none';

    if (rows.length === 0) {
      return { devices: [], basis, observedAt };
    }

    // 一次性把账号信息批量取出来（避免逐行 N+1）
    const userIds = [...new Set(rows.map((r) => r.userId))];
    const users = await this.repos.users.findByIds(userIds);
    const userMap = new Map(users.map((u) => [u.id, u]));

    /*
     * 「当前是否有可加入的房间」：查每个账号最近一条 pending 的局域网房间。
     *
     * 刻意按账号查而不是按设备：房间本来就挂在账号上（建房要登录），
     * 而「哪台机器发的」在房间记录里根本没有——把它编出来就是撒谎。
     */
    const roomByUser = await this.roomCodesByUser(userIds);

    const devices: NearbyDevice[] = rows.map((row) => {
      const owner = userMap.get(row.userId);
      /*
       * 同网判定一律走 judgeLanMatch，且**只用服务端观察到的地址**。
       *
       * 这里刻意不传 publicIp / localIps（那两个是客户端自报的弱证据），
       * 因为在这个场景下我们**有**强证据：双方都连着这台服务器，
       * 它的来源地址就是权威答案。把自报字段递进去只会在
       * 「服务端观察缺失」时给出一个看起来很像结论的东西。
       */
      const verdict = judgeLanMatch(
        { serverIp: row.ip, publicIp: null, localIps: [] },
        { serverIp: ctx.viewerIp, publicIp: null, localIps: [] },
      );

      return {
        id: row.id,
        deviceName: row.deviceName,
        ownerLabel: owner?.displayName || owner?.email || '未知账号',
        ipMasked: maskIp(row.ip),
        sameNetwork: verdict.allowed,
        lastSeenAt: row.lastSeenAt,
        roomCode: roomByUser.get(row.userId) ?? null,
        platform: row.platform,
      };
    });

    /*
     * 排序：同网在前 → 有房间的在前 → 最近活跃在前。
     *
     * 为什么这个顺序：「同网 + 有房间」正是「这个人现在就能收文件」，
     * 而那正是用户打开这个列表想找的东西。按字母序排等于让他自己找。
     */
    devices.sort((a, b) => {
      if (a.sameNetwork !== b.sameNetwork) return a.sameNetwork ? -1 : 1;
      if (Boolean(a.roomCode) !== Boolean(b.roomCode)) return a.roomCode ? -1 : 1;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

    return { devices, basis, observedAt };
  }

  /** 给自己的一台设备起名（只影响显示，不参与任何安全判定） */
  async rename(userId: string, id: string, name: string): Promise<PresenceRecord> {
    const trimmed = name.trim().slice(0, 48);
    const updated = await this.repos.presence.setDeviceName(id, userId, trimmed);
    if (!updated) {
      // 找不到，或者不是自己的设备——两种情况对外都是 404，不区分
      throw new Error('设备不存在');
    }
    return updated;
  }

  /** 清理过期在场记录（巡检用），返回删除行数 */
  async sweep(): Promise<number> {
    const beforeIso = new Date(Date.now() - PRESENCE_TTL_SECONDS * 1000).toISOString();
    const removed = await this.repos.presence.purgeStale(beforeIso);
    if (removed > 0) logger.debug('presence swept', { removed });
    return removed;
  }

  /**
   * 每个账号当前可加入的局域网房间号。
   *
   * 一次查询把全部相关账号的 pending 房间取出来，按账号建索引——
   * 逐个账号查会变成 N+1，而这个列表每次刷新都要跑。
   */
  private async roomCodesByUser(userIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (userIds.length === 0) return out;

    /*
     * 复用 transfers 的批量检索。房间的判据是 lanOnly + pending + 未过期，
     * 这里用 search 一次取一页再在内存里筛：
     * 候选集天然很小（同一时刻在线的账号数 × 每人最多几条房间），
     * 为它单独加一个仓储方法不划算。
     */
    const page = await this.repos.transfers.search(
      {
        search: null,
        mode: 'lan',
        status: 'pending',
        lanOnly: true,
        senderId: null,
        page: 1,
        pageSize: 200,
      },
      nowIso(),
    );

    const wanted = new Set(userIds);
    const now = Date.now();
    for (const row of page.rows) {
      if (!wanted.has(row.senderId)) continue;
      if (!isRoomAlive(row, now)) continue;
      // 同一账号有多条房间时取最新的一条（rows 已按 createdAt 倒序）
      if (!out.has(row.senderId)) out.set(row.senderId, row.code);
    }
    return out;
  }
}

/** 房间是否还能进：有到期时刻且还没到 */
function isRoomAlive(row: TransferRecord, now: number): boolean {
  if (!row.expiresAt) return false;
  return new Date(row.expiresAt).getTime() > now;
}
