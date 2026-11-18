/**
 * 桌面客户端公告服务。
 *
 * 与站点公告（banner.service）是两套东西，刻意不合并：
 * 站点公告面向浏览器首页，客户端公告面向装了桌面端的人，字段交集只有
 * 「正文 + 排期」。合并的结果一定是「一半字段在另一半场景里恒为 null」。
 *
 * 这个文件负责三件在别处不该做的事：
 * 1. **正文去标签**：客户端是 WebView2，页面能用 window.go.* 调发文件 /
 *    读剪贴板 / 截图。公告正文是后台唯一能远程写进页面的内容，必须纯文本。
 *    服务端在写入时剥一次（客户端再用 textContent 渲染，双保险）。
 * 2. **跨字段校验**：「弹窗公告必须紧急级别」「弹窗必须有结束时间」
 *    「版本区间不能反」这些只有合并成完整对象后才看得出来。
 * 3. **版本区间过滤**：客户端只在区间内才收到，避免给 0.5 版推它看不懂的功能公告。
 */
import type { AdminClientNotice, ClientNotice } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { nowIso } from '../lib/id.js';
import { emitNoticeSignal } from '../realtime/notice-bus.js';
import type { ClientNoticeRecord, Repos } from '../repositories/types.js';

/** 弹窗公告最长挂多久。超过这个时长基本等于「关不掉的广告」 */
const MODAL_MAX_DAYS = 7;

/** 版本号形态：1~4 段数字（0.6.3 / 0.6.3.1）。与客户端 compareVersion 同口径 */
const VERSION_RE = /^\d+(\.\d+){0,3}$/;

/**
 * 比较两个点分版本号，返回 -1 / 0 / 1。
 *
 * 与客户端 internal/desktop/release.go 的 compareVersion 同一套规则：
 * 缺段补 0、逐段比数字、非数字段按字符串兜底、段数取两边最大值。
 * 服务端也要一份是因为过滤发生在服务端——让客户端自己判，
 * 等于把「公告发给谁」这条策略交给每个版本各自实现一遍。
 */
export function compareClientVersion(a: string, b: string): number {
  const parse = (v: string): string[] => v.trim().replace(/^v/i, '').split('.');
  const pa = parse(a);
  const pb = parse(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const sa = pa[i] ?? '0';
    const sb = pb[i] ?? '0';
    const ia = Number.parseInt(sa, 10);
    const ib = Number.parseInt(sb, 10);
    if (Number.isFinite(ia) && Number.isFinite(ib) && /^\d+$/.test(sa) && /^\d+$/.test(sb)) {
      if (ia !== ib) return ia > ib ? 1 : -1;
      continue;
    }
    if (sa !== sb) return sa > sb ? 1 : -1;
  }
  return 0;
}

/** 版本是否落在区间内（含端点）。没有版本号时只发「不限版本」的公告 */
function versionInRange(row: ClientNoticeRecord, version: string | null): boolean {
  if (!row.minVersion && !row.maxVersion) return true;
  if (!version || !VERSION_RE.test(version)) return false;
  if (row.minVersion && compareClientVersion(version, row.minVersion) < 0) return false;
  if (row.maxVersion && compareClientVersion(version, row.maxVersion) > 0) return false;
  return true;
}

/** 库里 → 公开契约。enabled / 排期 / 版本区间 / 审计字段一律不下发 */
function toPublic(row: ClientNoticeRecord): ClientNotice {
  return {
    id: row.id,
    level: row.level,
    display: row.display,
    title: row.title,
    body: row.body,
    actionLabel: row.actionLabel,
    actionUrl: row.actionUrl,
    publishedAt: row.startsAt ?? row.createdAt,
    expiresAt: row.endsAt,
    updatedAt: row.updatedAt,
  };
}

function computeState(row: ClientNoticeRecord, nowMs: number): AdminClientNotice['state'] {
  if (!row.enabled) return 'disabled';
  if (row.startsAt && new Date(row.startsAt).getTime() > nowMs) return 'scheduled';
  if (row.endsAt && new Date(row.endsAt).getTime() <= nowMs) return 'ended';
  return 'live';
}

function toAdmin(row: ClientNoticeRecord, nowMs: number): AdminClientNotice {
  return {
    id: row.id,
    level: row.level,
    display: row.display,
    title: row.title,
    body: row.body,
    actionLabel: row.actionLabel,
    actionUrl: row.actionUrl,
    minVersion: row.minVersion,
    maxVersion: row.maxVersion,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    state: computeState(row, nowMs),
  };
}

/** 纯文本化：剥掉所有标签而不是转义。公告不需要排版，也就不需要标签 */
function toPlainText(input: string): string {
  return input
    .replace(/<[^>]*>/g, '')
    // 全角空格与不间断空格统一成普通空格，避免客户端里出现莫名的缩进
    .replace(/[\u00a0\u3000]/g, ' ')
    .trim();
}

/** 版本字段归一化：空串视为「不限」，非数字形态直接拒（静默丢弃会让定向悄悄失效） */
function normalizeVersion(raw: string | null, label: string): string | null {
  if (raw === null) return null;
  const value = raw.trim().replace(/^v/i, '');
  if (!value) return null;
  if (!VERSION_RE.test(value)) {
    throw Errors.validation(`${label}必须形如 0.6.3（最多四段数字）`);
  }
  return value;
}

/**
 * 行动按钮地址：只允许绝对 http(s)。
 *
 * 不接受站内相对路径——客户端没有「站点页面」这个概念，`/settings`
 * 只能被拼成「服务端地址 + /settings」，而那是个 404。与其让运营
 * 上线后发现点了没反应，不如在保存时就说清楚。
 */
function normalizeActionUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Errors.validation('按钮地址必须是完整的 http(s) 链接');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Errors.validation('按钮地址只允许 http 或 https');
  }
  return url.toString();
}

function normalizeTime(raw: string | null, label: string): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw Errors.validation(`${label}不是合法时间`);
  return date.toISOString();
}

export interface ClientNoticeUpsertFields {
  level?: ClientNoticeRecord['level'];
  display?: ClientNoticeRecord['display'];
  title?: string;
  body?: string;
  actionLabel?: string | null;
  actionUrl?: string | null;
  minVersion?: string | null;
  maxVersion?: string | null;
  enabled?: boolean;
  sortOrder?: number;
  startsAt?: string | null;
  endsAt?: string | null;
}

export class ClientNoticeService {
  constructor(private readonly repos: Repos) {}

  /* ── 客户端（匿名） ── */

  /**
   * 客户端此刻应当看到的公告。
   *
   * 时间窗由仓储过滤（同一时刻裁定），版本区间在这里过滤。
   * 排序与后台一致：sortOrder 小的在前，紧急级别不额外插队——
   * 插队会让「我明明排在第一」变成一句运营永远说不清的话。
   */
  async visibleFor(version: string | null): Promise<ClientNotice[]> {
    const rows = await this.repos.clientNotices.listVisible(nowIso());
    return rows.filter((row) => versionInRange(row, version)).map(toPublic);
  }

  /**
   * ETag：只由「哪些条目 + 它们各自的修改时刻」决定。
   *
   * 用内容哈希而不是自增版本号：进程重启、内存仓储重放都不会让 ETag
   * 无谓地变一次，客户端也就不会因为服务端重启而白拉一次全量。
   */
  etagFor(notices: ClientNotice[]): string {
    const basis = notices.map((n) => `${n.id}:${n.updatedAt}`).join('|');
    let hash = 5381;
    for (let i = 0; i < basis.length; i += 1) {
      hash = ((hash << 5) + hash + basis.charCodeAt(i)) | 0;
    }
    return `W/"n${notices.length}-${(hash >>> 0).toString(36)}"`;
  }

  /* ── 后台 ── */

  async list(): Promise<AdminClientNotice[]> {
    const nowMs = Date.now();
    const rows = await this.repos.clientNotices.listAll();
    return rows.map((r) => toAdmin(r, nowMs));
  }

  async create(fields: ClientNoticeUpsertFields, actor: string | null): Promise<AdminClientNotice> {
    const merged: ClientNoticeUpsertFields = {
      level: 'info',
      display: 'bar',
      title: '',
      body: '',
      actionLabel: null,
      actionUrl: null,
      minVersion: null,
      maxVersion: null,
      enabled: true,
      sortOrder: 0,
      startsAt: null,
      endsAt: null,
      ...fields,
    };
    const normalized = this.normalizeFields(merged);

    const row = await this.repos.clientNotices.create({ ...normalized, createdBy: actor });
    logger.info('client notice created', {
      noticeId: row.id,
      // 字段名不能叫 level：pino 的 level 是日志级别，重名会把这条 info 记成 warning
      noticeLevel: row.level,
      display: row.display,
      by: actor,
    });
    this.signal(row, true);
    return toAdmin(row, Date.now());
  }

  async update(
    id: string,
    fields: ClientNoticeUpsertFields,
    actor: string | null,
  ): Promise<AdminClientNotice> {
    const current = await this.repos.clientNotices.findById(id);
    if (!current) throw Errors.notFound('公告不存在或已被删除');

    // 先合并成完整对象再校验：PATCH { display: 'modal' } 单独看是合法的，
    // 只有和库里的 level=info 合起来才知道它违规
    const merged: ClientNoticeUpsertFields = {
      level: current.level,
      display: current.display,
      title: current.title,
      body: current.body,
      actionLabel: current.actionLabel,
      actionUrl: current.actionUrl,
      minVersion: current.minVersion,
      maxVersion: current.maxVersion,
      enabled: current.enabled,
      sortOrder: current.sortOrder,
      startsAt: current.startsAt,
      endsAt: current.endsAt,
      ...fields,
    };
    const normalized = this.normalizeFields(merged);

    const updated = await this.repos.clientNotices.update(id, normalized);
    if (!updated) throw Errors.notFound('公告不存在或已被删除');

    logger.info('client notice updated', {
      noticeId: id,
      by: actor,
      // 只记改了哪些键，不记正文：公告可能含未公开的停机安排
      changed: Object.keys(fields),
    });
    this.signal(updated, updated.enabled);
    return toAdmin(updated, Date.now());
  }

  async remove(id: string, actor: string | null): Promise<void> {
    const current = await this.repos.clientNotices.findById(id);
    const ok = await this.repos.clientNotices.remove(id);
    if (!ok) throw Errors.notFound('公告不存在或已被删除');
    logger.info('client notice removed', { noticeId: id, by: actor });
    // 删除也要通知：在线客户端的列表里还挂着这一条
    if (current) this.signal(current, false);
  }

  /**
   * 只对紧急级别发信号。
   *
   * 普通公告发信号等于把 SSE 变成「所有公告的第二条下发路径」，
   * 而它本来的职责只是把停机通知提前几十分钟送到。
   */
  private signal(row: ClientNoticeRecord, alive: boolean): void {
    if (row.level !== 'critical') return;
    emitNoticeSignal({ id: row.id, level: row.level, alive });
  }

  private normalizeFields(fields: ClientNoticeUpsertFields): {
    level: ClientNoticeRecord['level'];
    display: ClientNoticeRecord['display'];
    title: string;
    body: string;
    actionLabel: string | null;
    actionUrl: string | null;
    minVersion: string | null;
    maxVersion: string | null;
    enabled: boolean;
    sortOrder: number;
    startsAt: string | null;
    endsAt: string | null;
  } {
    const level = fields.level ?? 'info';
    const display = fields.display ?? 'bar';

    const title = toPlainText(fields.title ?? '');
    if (!title) throw Errors.validation('标题不能为空');
    if (title.length > 80) throw Errors.validation('标题最多 80 字');

    const body = toPlainText(fields.body ?? '');
    if (!body) throw Errors.validation('正文不能为空');
    if (body.length > 2000) throw Errors.validation('正文最多 2000 字');

    const actionUrl = normalizeActionUrl(fields.actionUrl ?? null);
    const actionLabel = toPlainText(fields.actionLabel ?? '') || null;
    // 有地址没文案 = 一个点不出名字的按钮；有文案没地址 = 一个点了没反应的按钮
    if (actionUrl && !actionLabel) throw Errors.validation('填了按钮地址就要填按钮文案');
    if (actionLabel && !actionUrl) throw Errors.validation('填了按钮文案就要填按钮地址');

    const minVersion = normalizeVersion(fields.minVersion ?? null, '最低版本');
    const maxVersion = normalizeVersion(fields.maxVersion ?? null, '最高版本');
    if (minVersion && maxVersion && compareClientVersion(minVersion, maxVersion) > 0) {
      throw Errors.validation('最低版本不能高于最高版本（否则这条公告永远不会下发）');
    }

    const startsAt = normalizeTime(fields.startsAt ?? null, '开始时间');
    const endsAt = normalizeTime(fields.endsAt ?? null, '结束时间');
    if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      throw Errors.validation('结束时间必须晚于开始时间（否则永远不会展示）');
    }

    if (display === 'modal') {
      /**
       * 两条硬约束，都是为了「弹窗不能变成甩不掉的广告」：
       * 1. 只有 critical 能用——运营想弹窗就得先承认这事够紧急；
       * 2. 必须有结束时间——没有结束时间的弹窗，在用户看来就是 bug。
       */
      if (level !== 'critical') throw Errors.validation('弹窗只允许用于「紧急」级别');
      if (!endsAt) throw Errors.validation('弹窗公告必须设置结束时间，避免长期遮挡界面');
      const from = startsAt ? new Date(startsAt).getTime() : Date.now();
      if (new Date(endsAt).getTime() - from > MODAL_MAX_DAYS * 24 * 3600 * 1000) {
        throw Errors.validation(`弹窗公告最长只能挂 ${MODAL_MAX_DAYS} 天`);
      }
    }

    return {
      level,
      display,
      title,
      body,
      actionLabel,
      actionUrl,
      minVersion,
      maxVersion,
      enabled: fields.enabled ?? true,
      sortOrder: fields.sortOrder ?? 0,
      startsAt,
      endsAt,
    };
  }
}
