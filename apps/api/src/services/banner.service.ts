/**
 * 首页公告 / 广告位服务。
 *
 * 这个文件承担三件在别处都不该做的事：
 *
 * 1. **HTML 净化**：运营写什么就上什么，等于把首页的 XSS 面交给运营误操作。
 *    净化在**写入时**做一次并把结果落库（不是每次读取都洗），理由见 sanitizeHtml 的注释。
 *
 * 2. **跨字段校验**：`format=image` 却没有图、`startsAt > endsAt` 这类错误，
 *    单看任何一个字段都是合法的，只有合并之后才看得出来。所以校验必须在
 *    「应用完 patch 的完整对象」上做，而不是逐字段做。
 *
 * 3. **展示状态推导**：live / scheduled / ended / disabled 四个标签的判据
 *    只在这里算一次。散到前端各页面去算，迟早出现两个页面说法不一致。
 */
import sanitizeHtml from 'sanitize-html';
import type { AdminBanner, Banner, BannerSlot } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { nowIso } from '../lib/id.js';
import type { BannerRecord, Repos } from '../repositories/types.js';

/**
 * 富文本白名单。
 *
 * 原则是「只放运营真的会用的排版」，不是「尽量多放」：
 * 白名单每多一个标签，就多一条需要单独想清楚的绕过路径
 * （`<style>` 能做整页覆盖，`<iframe>` 能嵌任意第三方页面，
 * `<a target>` 配合 `javascript:` 是经典 XSS 入口）。
 *
 * 这里**没有** `script` / `style` / `iframe` / `form` / `svg` / `object` / `embed`：
 * 公告的定位是「说一句话」，不是「放一个网页」。要放网页请走图片。
 */
const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'del',
    'a', 'ul', 'ol', 'li', 'blockquote', 'code',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'span', 'div', 'small', 'hr',
  ],
  allowedAttributes: {
    a: ['href', 'title'],
    // 只允许语义化的对齐类名之外的一点点内联样式，见下面对 style 的处理
    span: [],
    div: [],
    p: [],
  },
  /**
   * 只允许 http / https / mailto / tel 与站内相对路径。
   *
   * 缺了这条，`<a href="javascript:...">` 会被原样保留——
   * sanitize-html 默认已经过滤 javascript:，但显式写出来是为了让
   * 「为什么这条规则存在」留在代码里，而不是靠「库的默认值恰好对」。
   */
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { a: ['http', 'https', 'mailto', 'tel'] },
  allowProtocolRelative: false,
  /**
   * 不保留 class / id / style：公告是嵌在别人页面里的内容，
   * 带上站点自己的 class 会意外继承或覆盖宿主样式，
   * 而 style 里能写 `position:fixed` 之类的整页级效果。
   * 要换颜色请用 tone（产品定义过的几档），不要各自写 CSS。
   */
  allowedClasses: {},
  disallowedTagsMode: 'discard',
  /** 自闭合标签统一补成标准形式，避免前端插入时被浏览器重新解析成意外结构 */
  selfClosing: ['br', 'hr'],
};

/** 把运营输入的 HTML 洗成可以安全注入 DOM 的结果 */
export function sanitizeBannerHtml(input: string): string {
  return sanitizeHtml(input, SANITIZE_OPTIONS).trim();
}

/**
 * 链接地址校验。
 *
 * 只接受 http / https 与站内相对路径（`/xxx`）。
 *
 * 为什么单独写而不是复用上面的白名单：`linkUrl` 会被拼进 `<a href>`
 * 或 `window.open`，而这两处对 `javascript:` 的处理不一样
 * （后者在部分浏览器里仍会执行）。所以这一层是**入口即拒**，
 * 而不是「洗掉协议头让它变成一个坏链接」——运营填错时应看到报错，
 * 而不是上线后发现点了没反应。
 */
export function normalizeLinkUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;

  // 站内相对路径：必须以单个 / 开头，且不能是 //（那是协议相对地址）
  if (value.startsWith('/') && !value.startsWith('//')) return value;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Errors.validation('跳转地址必须是 http(s) 链接或以 / 开头的站内路径');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Errors.validation('跳转地址只允许 http 或 https');
  }
  return url.toString();
}

/** 站内图片地址校验：上传的图由本服务提供，也允许运营填外链图床 */
export function normalizeImageUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;

  if (value.startsWith('/api/site/assets/')) return value;
  // 其它站内路径一律拒绝：能指向任意站内路径意味着可以拿公告去探内网端点
  if (value.startsWith('/')) {
    throw Errors.validation('图片地址只能是 /api/site/assets/ 下的上传图，或完整的 http(s) 链接');
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Errors.validation('图片地址必须是 http(s) 链接，或先在下方上传图片');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Errors.validation('图片地址只允许 http 或 https');
  }
  return url.toString();
}

/** 展示状态：四个标签的判据只在这里出现 */
function computeState(row: BannerRecord, nowMs: number): AdminBanner['state'] {
  if (!row.enabled) return 'disabled';
  if (row.startsAt && new Date(row.startsAt).getTime() > nowMs) return 'scheduled';
  if (row.endsAt && new Date(row.endsAt).getTime() <= nowMs) return 'ended';
  return 'live';
}

/**
 * 库里记录 → 前台契约。
 *
 * 只挑前台需要的字段：createdBy / enabled / 排期都不下发。
 * 特别是 `createdBy`（管理员邮箱）——它出现在首页响应里就是一次信息泄露。
 */
function toPublicBanner(row: BannerRecord): Banner {
  return {
    id: row.id,
    slot: row.slot,
    format: row.format,
    tone: row.tone,
    body: row.body,
    imageUrl: row.imageUrl,
    imageAlt: row.imageAlt,
    linkUrl: row.linkUrl,
    linkExternal: row.linkExternal,
    sortOrder: row.sortOrder,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
  };
}

function toAdminBanner(row: BannerRecord, nowMs: number): AdminBanner {
  return {
    ...toPublicBanner(row),
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    state: computeState(row, nowMs),
  };
}

/**
 * 新建时的完整默认值：一次写清，避免 create 的每个调用点各拼一份。
 *
 * 注意这里**没有** `linkExternal`：它必须保持 undefined 才能让
 * 「外链自动新标签打开」这条推断生效。曾经把它默认成 false 放进这张表，
 * 结果是 normalizeFields 永远看不到 undefined，推断被静默跳过——
 * 外链会在当前标签打开，把用户甩出站点。默认值不能覆盖「留给后续推断」的语义。
 */
const CREATE_DEFAULTS = {
  format: 'text' as const,
  tone: 'info' as const,
  body: '',
  imageUrl: null,
  imageAlt: null,
  linkUrl: null,
  sortOrder: 0,
  enabled: true,
  startsAt: null,
  endsAt: null,
};

export interface BannerUpsertFields {
  slot?: BannerSlot;
  format?: BannerRecord['format'];
  tone?: BannerRecord['tone'];
  body?: string;
  imageUrl?: string | null;
  imageAlt?: string | null;
  linkUrl?: string | null;
  linkExternal?: boolean;
  sortOrder?: number;
  enabled?: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
}

export class BannerService {
  constructor(private readonly repos: Repos) {}

  /* ── 前台 ── */

  /**
   * 首页要展示的公告与广告位。
   *
   * 一次取回两个位置，然后按 slot 分组：首页只发一次请求，
   * 分成两个接口等于把「首屏要等几个往返」翻一倍，而它们本来就在同一屏。
   */
  async visible(): Promise<{ notice: Banner[]; promo: Banner[] }> {
    const now = nowIso();
    const rows = await this.repos.banners.listVisible(null, now);
    return {
      notice: rows.filter((r) => r.slot === 'notice').map(toPublicBanner),
      promo: rows.filter((r) => r.slot === 'promo').map(toPublicBanner),
    };
  }

  /* ── 后台 ── */

  async list(slot: BannerSlot | null): Promise<AdminBanner[]> {
    const nowMs = Date.now();
    const rows = await this.repos.banners.listAll(slot);
    return rows.map((r) => toAdminBanner(r, nowMs));
  }

  /**
   * 新建。
   *
   * `slot` 必填：一条公告要么是顶部横幅要么是广告卡片，
   * 没有「未指定位置」这种合法状态，默认成 notice 只会让运营
   * 在广告区找不到自己刚建的东西。
   */
  async create(fields: BannerUpsertFields, actor: string | null): Promise<AdminBanner> {
    if (!fields.slot) throw Errors.validation('请选择展示位置（公告条 / 广告位）');

    const merged: BannerUpsertFields = { ...CREATE_DEFAULTS, ...fields };
    const normalized = this.normalizeFields(merged);

    const row = await this.repos.banners.create({
      slot: fields.slot,
      format: normalized.format,
      tone: normalized.tone,
      body: normalized.body,
      imageUrl: normalized.imageUrl,
      imageAlt: normalized.imageAlt,
      linkUrl: normalized.linkUrl,
      linkExternal: normalized.linkExternal,
      sortOrder: normalized.sortOrder,
      enabled: normalized.enabled,
      startsAt: normalized.startsAt,
      endsAt: normalized.endsAt,
      createdBy: actor,
    });

    logger.info('banner created', {
      bannerId: row.id,
      slot: row.slot,
      format: row.format,
      by: actor,
    });
    return toAdminBanner(row, Date.now());
  }

  /**
   * 局部更新。
   *
   * 关键点：**先把 patch 合并到当前记录上，再对合并结果做整体校验**。
   * 只校验 patch 本身是错的——`{ format: 'image' }` 单独看完全合法，
   * 只有和库里现有（可能没有 imageUrl 的）记录合并后才会暴露问题。
   */
  async update(id: string, fields: BannerUpsertFields, actor: string | null): Promise<AdminBanner> {
    const current = await this.repos.banners.findById(id);
    if (!current) throw Errors.notFound('公告不存在或已被删除');

    const merged: BannerUpsertFields = {
      slot: current.slot,
      format: current.format,
      tone: current.tone,
      body: current.body,
      imageUrl: current.imageUrl,
      imageAlt: current.imageAlt,
      linkUrl: current.linkUrl,
      /**
       * linkExternal 只在**链接没被改动**时继承原值。
       *
       * 为什么不能无条件继承：库里存的是「已解析的布尔」，无法区分
       * 「运营明确选了当前标签」还是「上次由站内路径推断出来的」。
       * 若这次把链接从 `/settings` 改成 `https://…` 而仍然继承 false，
       * 外链就会在当前标签打开把用户甩出站点——正是那个推断本该防住的事。
       * 所以链接一变，就重新推断；链接没变，尊重已存的选择。
       */
      linkExternal: fields.linkUrl === undefined ? current.linkExternal : undefined,
      sortOrder: current.sortOrder,
      enabled: current.enabled,
      startsAt: current.startsAt,
      endsAt: current.endsAt,
      ...fields,
    };
    const normalized = this.normalizeFields(merged);

    const updated = await this.repos.banners.update(id, {
      ...normalized,
      // slot 允许改：把一条广告挪到公告条是常见的运营动作
      slot: fields.slot ?? current.slot,
    });
    if (!updated) throw Errors.notFound('公告不存在或已被删除');

    logger.info('banner updated', {
      bannerId: id,
      by: actor,
      // 只记「改了哪些键」，不记正文：公告正文可能含未公开的活动信息
      changed: Object.keys(fields),
    });
    return toAdminBanner(updated, Date.now());
  }

  async remove(id: string, actor: string | null): Promise<void> {
    const ok = await this.repos.banners.remove(id);
    if (!ok) throw Errors.notFound('公告不存在或已被删除');
    logger.info('banner removed', { bannerId: id, by: actor });
  }

  /**
   * 字段归一化 + 跨字段校验。
   *
   * 顺序很重要：先按 format 决定「哪些字段有意义」再校验，
   * 否则一条纯文字公告会因为历史上残留的 imageUrl 被要求必须给图片说明。
   */
  private normalizeFields(fields: BannerUpsertFields): {
    format: BannerRecord['format'];
    tone: BannerRecord['tone'];
    body: string;
    imageUrl: string | null;
    imageAlt: string | null;
    linkUrl: string | null;
    linkExternal: boolean;
    sortOrder: number;
    enabled: boolean;
    startsAt: string | null;
    endsAt: string | null;
  } {
    const format = fields.format ?? 'text';
    const tone = fields.tone ?? 'info';

    /* ── 正文 ── */
    const rawBody = fields.body ?? '';
    let body: string;
    if (format === 'image') {
      /**
       * 图片形态下 body 只当副标题用（图片下方的说明文字）。
       * 即使运营在富文本模式里写过 HTML、后来切成图片，这里也不保留标签：
       * 副标题的位置就那么一行，留着 <p>/<div> 只会撑出一个奇怪的行高。
       */
      body = rawBody.replace(/<[^>]*>/g, '').trim();
    } else if (format === 'html') {
      body = sanitizeBannerHtml(rawBody);
    } else {
      // 纯文字：真的一点标签都不留，连 <b> 也不行——这是「纯文字」的承诺
      body = rawBody.replace(/<[^>]*>/g, '').trim();
    }

    if (format !== 'image' && !body) {
      throw Errors.validation('正文不能为空');
    }

    /* ── 图片 ── */
    const imageUrl = format === 'image' ? normalizeImageUrl(fields.imageUrl ?? null) : null;
    if (format === 'image' && !imageUrl) {
      throw Errors.validation('图片形态必须提供图片（上传或填写图片地址）');
    }
    const imageAlt = format === 'image' ? (fields.imageAlt ?? '').trim() || null : null;

    /* ── 链接 ── */
    const linkUrl = normalizeLinkUrl(fields.linkUrl ?? null);
    /**
     * 外链默认新标签打开，站内路径默认当前标签打开。
     *
     * 这是「用户预期」而不是技术限制：站内跳转打断当前页是正常的，
     * 外链把用户甩出站点则是丢人。运营可以显式覆盖。
     */
    const linkExternal =
      fields.linkExternal ?? (linkUrl !== null && !linkUrl.startsWith('/'));

    /* ── 排期 ── */
    const startsAt = normalizeTime(fields.startsAt ?? null, '开始时间');
    const endsAt = normalizeTime(fields.endsAt ?? null, '结束时间');
    /**
     * 结束时间必须晚于开始时间。
     *
     * 允许「只有开始」和「只有结束」：前者是「到点上线，一直挂着」，
     * 后者是「现在就挂，到点下线」，都是常见需求。
     * 只拒绝两端都有却反了的那种——那不是排期，那是永远不展示。
     */
    if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      throw Errors.validation('结束时间必须晚于开始时间（否则永远不会展示）');
    }

    return {
      format,
      tone,
      body,
      imageUrl,
      imageAlt,
      linkUrl,
      linkExternal,
      sortOrder: fields.sortOrder ?? 0,
      enabled: fields.enabled ?? true,
      startsAt,
      endsAt,
    };
  }
}

/** 时间字段归一化：接受 ISO 字符串，非法值直接拒（静默丢弃会让排期悄悄失效） */
function normalizeTime(raw: string | null, label: string): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw Errors.validation(`${label}不是合法时间`);
  }
  return date.toISOString();
}
