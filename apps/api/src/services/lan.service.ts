/**
 * 局域网房间服务。
 *
 * 一句话：把「同网才能传」这件事做成服务端强制约束，而不是前端提示。
 *
 * 关键设计：
 * - 房间就是一条 `lanOnly` 的 Transfer 记录：接收码即房间号，复用现成的 WebRTC 信令通道，
 *   但 `lanOnly` 一旦为 true，任何路径都不允许降级中转（degradeToRelay 会直接拒绝）。
 * - 同网判断以**服务端观察到的来源地址**为主证据。客户端自报的 STUN / 内网地址只作交叉验证，
 *   因为那是客户端可控的字段，单靠它等于让访客自己给自己发签证。
 * - 通过校验才发短时通行证（pass）。通行证只用于「读元数据 + 进信令房间」，
 *   不含账号身份，过期即失效，不能用它调任何需要登录的接口。
 */
import { SignJWT, jwtVerify } from 'jose';
import type {
  FileMeta,
  LanEndpoint,
  LanJoinResult,
  LanNetworkFingerprint,
  LanRoom,
  LanRoomCreated,
  Transfer,
} from '@yankdrop/shared';
import { judgeLanMatch, LAN_PASS_TTL_MINUTES, LAN_ROOM_TTL_HOURS, RENEWAL_HOURS } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { shortCode } from '../lib/id.js';
import type { LanMeta, Repos, TransferRecord } from '../repositories/types.js';

const secretKey = new TextEncoder().encode(config.jwt.accessSecret);

/** 通行证用独立的 issuer/audience，绝不能被当成登录令牌使用 */
const PASS_ISSUER = 'yankdrop-lan';
const PASS_AUDIENCE = 'yankdrop-lan-guest';

export interface GuestPass {
  code: string;
  kind: 'lan-guest';
}

export interface CreateRoomContext {
  userId: string;
  label: string;
  /** 服务端观察到的发送方来源地址（权威证据） */
  serverIp: string | null;
}

export class LanService {
  constructor(private readonly repos: Repos) {}

  /** 建房：写一条 lanOnly 记录，返回加入链接 */
  async createRoom(
    input: { files: FileMeta[]; label: string; fingerprint: LanNetworkFingerprint },
    ctx: CreateRoomContext,
  ): Promise<LanRoomCreated> {
    if (input.files.length > config.limits.maxFilesPerTransfer) {
      throw Errors.validation(`单次最多 ${config.limits.maxFilesPerTransfer} 个文件`);
    }
    for (const file of input.files) {
      if (!file.name.trim()) throw Errors.validation('文件名不能为空');
      if (file.size > config.limits.maxFileSize) {
        throw Errors.tooLarge(`「${file.name}」超过单文件大小上限`);
      }
    }

    const meta: LanMeta = {
      hostFingerprint: input.fingerprint,
      hostServerIp: ctx.serverIp,
      guestVerifiedAt: null,
    };

    const record = await this.repos.transfers.create({
      code: shortCode(8),
      senderId: ctx.userId,
      recipientEmail: null,
      recipientUserId: null,
      mode: 'lan',
      status: 'pending',
      lanOnly: true,
      files: input.files,
      totalBytes: input.files.reduce((sum, f) => sum + f.size, 0),
      transferredBytes: 0,
      counterpartLabel: `${ctx.label}（局域网房间）`,
      expiresAt: new Date(Date.now() + LAN_ROOM_TTL_HOURS * 3600_000).toISOString(),
      lanMeta: meta,
      /*
       * 局域网房间不带提取码，也不限下载次数。
       *
       * 这不是遗漏：房间的门禁是「你们在不在同一个网」，服务端在加入那一刻
       * 就用来源地址验过了，比任何提取码都强。再叠一层提取码只会让扫码进不来。
       * 次数上限同理——直传不占服务器，限次没有成本理由。
       */
      pinHash: null,
      maxDownloads: null,
      /*
       * 局域网房间不是「一条投递」而是一个「见面凭据」：
       * 没有收件人、没有留言、不做定向、也不做端到端校验汇总
       * （房间不落盘，字节由 QUIC 直传，校验由客户端自己做）。
       * 这里显式写 null / false，而不是靠仓储层兜底——
       * 兜底会让「谁决定了这个值」变得说不清。
       */
      note: null,
      recipientOnly: false,
    });

    logger.info('lan room created', {
      code: record.code,
      senderId: ctx.userId,
      serverIp: ctx.serverIp,
      files: record.files.length,
    });

    return {
      room: toLanRoom(record, ctx.label),
      transferId: record.id,
      // 未配置 PUBLIC_ORIGIN 时只给相对路径，由前端按本机内网地址拼完整链接
      joinUrl: `${config.http.publicOrigin ?? ''}/lan/${record.code}`,
    };
  }

  /** 房间公开信息：不校验同网也能看到「有多少文件、什么时候过期」，但看不到文件名 */
  async peek(code: string): Promise<LanRoom> {
    const record = await this.requireRoom(code);
    return toLanRoom(record, senderLabel(record));
  }

  /**
   * 访客申请加入：同网才放行，放行后签发通行证。
   * 不通过时同样返回结构化结果（basis=none + 原因），让页面能解释清楚为什么不让进。
   */
  async join(
    code: string,
    fingerprint: LanNetworkFingerprint,
    guestServerIp: string | null,
  ): Promise<LanJoinResult> {
    const record = await this.requireRoom(code);

    const host: LanEndpoint = {
      serverIp: record.lanMeta?.hostServerIp ?? null,
      publicIp: record.lanMeta?.hostFingerprint?.publicIp ?? null,
      localIps: record.lanMeta?.hostFingerprint?.localIps ?? [],
    };
    const guest: LanEndpoint = {
      serverIp: guestServerIp,
      publicIp: fingerprint.publicIp,
      localIps: fingerprint.localIps,
    };

    const verdict = judgeLanMatch(host, guest);

    if (!verdict.allowed) {
      logger.warn('lan join rejected', {
        code,
        basis: verdict.basis,
        hostServerIp: host.serverIp,
        guestServerIp: guest.serverIp,
      });
      return {
        allowed: false,
        basis: verdict.basis,
        detail: verdict.detail,
        pass: '',
        passExpiresAt: null,
        room: toLanRoom(record, senderLabel(record)),
        files: [],
      };
    }

    // 放行：记录访客指纹与通过时间，签发通行证
    const verifiedAt = new Date().toISOString();
    const updated = await this.repos.transfers.update(record.id, {
      lanMeta: {
        ...(record.lanMeta ?? {}),
        guestFingerprint: fingerprint,
        guestServerIp,
        guestVerifiedAt: verifiedAt,
      },
    });
    if (!updated) throw Errors.notFound('房间不存在');

    const { token, expiresAt } = await this.issuePass(code);

    logger.info('lan join allowed', { code, basis: verdict.basis });

    return {
      allowed: true,
      basis: verdict.basis,
      detail: verdict.detail,
      pass: token,
      passExpiresAt: expiresAt,
      room: toLanRoom(updated, senderLabel(updated)),
      files: updated.files,
    };
  }

  /** 校验通行证是否属于这个房间（信令与元数据读取共用） */
  async verifyPass(pass: string, code: string): Promise<GuestPass> {
    try {
      const { payload } = await jwtVerify(pass, secretKey, {
        issuer: PASS_ISSUER,
        audience: PASS_AUDIENCE,
      });
      const bound = String(payload.code ?? '');
      if (bound !== code) throw new Error('通行证与房间不匹配');
      if (payload.kind !== 'lan-guest') throw new Error('通行证类型不正确');
      return { code: bound, kind: 'lan-guest' };
    } catch (err) {
      throw Errors.forbidden(
        err instanceof Error && err.message.includes('不匹配')
          ? '这张通行证不是给这个房间的'
          : '通行证无效或已过期，请重新扫码进入',
      );
    }
  }

  private async issuePass(code: string): Promise<{ token: string; expiresAt: string }> {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + LAN_PASS_TTL_MINUTES * 60;
    const token = await new SignJWT({ code, kind: 'lan-guest' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(PASS_ISSUER)
      .setAudience(PASS_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(secretKey);
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  private async requireRoom(code: string): Promise<TransferRecord> {
    const record = await this.repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('房间号无效或已失效');
    if (!record.lanOnly) throw Errors.conflict('这不是局域网房间');
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Errors.notFound('房间已过期，请让发送方重新创建');
    }
    if (record.status === 'completed') throw Errors.conflict('这次传输已经完成了');
    if (record.status === 'canceled' || record.status === 'failed') {
      throw Errors.conflict('发送方已经结束了这个房间');
    }
    return record;
  }
}

function senderLabel(record: TransferRecord): string {
  return record.counterpartLabel.replace('（局域网房间）', '');
}

/** 房间视图：刻意不含文件名——没过同网校验的人不该看到内容 */
export function toLanRoom(record: TransferRecord, hostLabel: string): LanRoom {
  return {
    code: record.code,
    status: record.status,
    hostLabel,
    fileCount: record.files.length,
    totalBytes: record.totalBytes,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt ?? new Date().toISOString(),
    guestVerified: Boolean(record.lanMeta?.guestVerifiedAt),
    lanOnly: true,
  };
}

export function toTransferWithLan(record: TransferRecord, viewerId?: string): Transfer {
  return {
    id: record.id,
    code: record.code,
    direction:
      viewerId && record.recipientUserId === viewerId && record.senderId !== viewerId
        ? 'inbound'
        : 'outbound',
    mode: record.mode,
    status: record.status,
    lanOnly: record.lanOnly,
    files: record.files,
    totalBytes: record.totalBytes,
    transferredBytes: record.transferredBytes,
    counterpartLabel: record.counterpartLabel,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    completedAt: record.completedAt,
    errorMessage: record.errorMessage,
    /** 取件回执与降级归因，语义与 toTransferDto 完全一致 */
    firstDownloadedAt: record.firstDownloadedAt,
    downloadCount: record.downloadCount,
    degradedAt: record.degradedAt,
    degradeReason: record.degradeReason,
    fileCount: record.files.length,
    /* 局域网房间永远不带锁：门禁是「同一个网」，不是提取码 */
    hasPin: false,
    locked: false,
    maxDownloads: null,
    notifiedAt: record.notifiedAt,
    extendedCount: record.extendedCount,
    /*
     * 局域网房间没有「保留期档位」：字节不落盘，房间的存活期是固定常量
     * （LAN_ROOM_TTL_HOURS）。这里透出 null 而不是硬填 2，
     * 是为了让界面能区分「没有这个概念」和「用户选了 2 小时档」。
     */
    retentionHours: null,
    /** 房间从不落盘，没有「永久保存」这个概念 */
    permanent: false,
    /** 房间不可续约：存活期是协议常量，不是用户可调的东西 */
    canRenew: false,
    renewalHours: RENEWAL_HOURS,
    senderKind: 'member',
    /*
     * A1 / A2 / A4 的三个字段在局域网房间里都是「不适用」而不是「没填」：
     * 房间是见面凭据，没有收件人、没有留言、校验由两端 QUIC 自己做。
     * 这里显式给值，语义与 toTransferDto 保持一致（那边有值就透传）。
     */
    note: record.note,
    recipientOnly: record.recipientOnly,
    /** 收件邮箱只对发送方下发——房间根本没有收件邮箱，恒为 null */
    recipientEmail: null,
    verify: record.verify,
    /* B 组：局域网房间只传文件。文本快传没有「打洞」的意义（32 KiB 走服务器更快） */
    kind: 'file',
    text: null,
  };
}
