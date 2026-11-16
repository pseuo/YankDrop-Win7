/**
 * 首页公告条 + 广告位。
 *
 * 两个组件刻意分开而不是「一个组件按 slot 分支」：
 * 它们在版面上是两种东西（顶部一条细横幅 / 页面下方的卡片区），
 * 密度、可关闭性、失败姿态都不同。合在一起只能写成一堆 if，
 * 而那正是「改横幅时不小心影响了广告」的来源。
 */
import { useMemo } from 'react';
import { ArrowUpRight, Bell, Info, Megaphone, TriangleAlert, X } from 'lucide-react';
import type { Banner, BannerTone } from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useState } from 'react';

/**
 * tone → 具体的类名。
 *
 * 为什么不拼 `bg-${tone}/10`：Tailwind 的类名是**构建期静态扫描**出来的，
 * 动态拼接的类名不会被生成，线上表现为「没有任何背景色」。
 * 这种错在开发环境（有 JIT 全量）和线上（只有扫到的类）表现不一致，
 * 所以这里必须写全。
 */
const TONE_STYLES: Record<
  BannerTone,
  { wrap: string; badge: string; icon: typeof Info; label: string }
> = {
  info: {
    wrap: 'border-yank-400/25 bg-yank-400/[0.07]',
    badge: 'bg-yank-400/15 text-yank-300',
    icon: Info,
    label: '公告',
  },
  success: {
    wrap: 'border-ok/25 bg-ok/[0.07]',
    badge: 'bg-ok/15 text-ok',
    icon: Bell,
    label: '通知',
  },
  warning: {
    wrap: 'border-warn/25 bg-warn/[0.07]',
    badge: 'bg-warn/15 text-warn',
    icon: TriangleAlert,
    label: '注意',
  },
  danger: {
    wrap: 'border-danger/25 bg-danger/[0.07]',
    badge: 'bg-danger/15 text-danger',
    icon: TriangleAlert,
    label: '重要',
  },
  neutral: {
    wrap: 'border-line bg-white/[0.03]',
    badge: 'bg-white/[0.06] text-ink-soft',
    icon: Megaphone,
    label: '公告',
  },
};

/** 关掉一条公告后记住它，同一条不再出现（按 id，改内容后 id 不变所以仍会记着） */
const DISMISS_KEY = 'yd.dismissed-banners';

function readDismissed(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    // 隐私模式 / 手工改坏的值：当作「没有关闭过任何公告」，不影响页面
    return new Set();
  }
}

function writeDismissed(ids: Set<string>) {
  try {
    // 只留最近 50 条：这个集合只是「别再烦我」，无限增长没有意义
    localStorage.setItem(DISMISS_KEY, JSON.stringify([...ids].slice(-50)));
  } catch {
    /* 存不进去就算了，关闭只在本页有效 */
  }
}

/* ── 顶端公告条 ── */

/**
 * 公告可以有多条，但**一次只显示一条**。
 *
 * 为什么不做成堆叠：横幅的位置在首屏最上方，堆三条就等于把
 * 「投放文件」这个主操作挤出首屏。多余的公告会按排序在后面轮换，
 * 而不是全部铺开——这是「公告服务于操作，不能挡住操作」的具体取舍。
 */
export function NoticeBar({ items }: { items: Banner[] }) {
  /**
   * 关闭状态放 state 而不是每次渲染读 localStorage：
   * 读 localStorage 是同步 IO，放在渲染路径里会让每次按键都卡一下。
   */
  const [dismissed, setDismissed] = useState<Set<string>>(readDismissed);

  const visible = useMemo(
    () => items.filter((b) => !dismissed.has(b.id)).slice(0, 1),
    [items, dismissed],
  );

  if (visible.length === 0) return null;
  const item = visible[0]!;
  const tone = TONE_STYLES[item.tone];
  const Icon = tone.icon;

  const dismiss = () => {
    const next = new Set(dismissed);
    next.add(item.id);
    setDismissed(next);
    writeDismissed(next);
  };

  const content = <BannerContent item={item} inline />;

  return (
    <div
      className={cn(
        'animate-slide-up flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5',
        tone.wrap,
      )}
      role="status"
    >
      <span
        className={cn(
          'mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-sm',
          tone.badge,
        )}
      >
        <Icon className="h-3 w-3" strokeWidth={2} />
      </span>

      <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink-soft">
        {content}
      </div>

      {/*
        关闭按钮：公告是「打扰」，必须能关掉。
        不做「7 天后重新出现」那类复活逻辑——它只会让人觉得按钮是假的。
      */}
      <button
        type="button"
        onClick={dismiss}
        aria-label="关闭这条公告"
        className="-mr-1 mt-0.5 shrink-0 rounded-sm p-0.5 text-ink-faint transition-colors hover:bg-white/[0.06] hover:text-ink-soft"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/* ── 广告卡片区 ── */

/**
 * 广告位。
 *
 * 默认在流内（不是浮层、不是弹窗）：用户来这里是传文件的，
 * 任何遮挡操作的推广都会立刻变成负面印象。流内的卡片可以划走，
 * 决定权在用户手里。
 */
export function PromoCards({ items }: { items: Banner[] }) {
  if (items.length === 0) return null;

  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline justify-between">
        <p className="eyebrow">推广</p>
        {/*
          明确标注这是推广位而不是产品功能。
          把它伪装成功能入口，短期点击率会好看，长期是信任损耗。
        */}
        <span className="text-[11px] text-ink-faint">以下内容由站点运营发布</span>
      </div>

      {/*
        两列网格。奇数张时最后一张会独占一行的左半边 —— 这是网格的正常行为，
        不做「让最后一张横跨两列」的处理：那样的卡片宽度与其它张不同，
        运营看到的效果就取决于「一共挂了几条」，反而更难预期。
      */}
      <div className="grid gap-3 sm:grid-cols-2">
        {items.map((item) => (
          <PromoCard key={item.id} item={item} />
        ))}
      </div>
    </section>
  );
}

function PromoCard({ item }: { item: Banner }) {
  const tone = TONE_STYLES[item.tone];
  const clickable = Boolean(item.linkUrl);

  const inner = (
    <>
      {item.format === 'image' && item.imageUrl ? (
        <img
          src={item.imageUrl}
          /*
            alt 必须有：图片加载失败时它就是画面上唯一的文字，
            而「一张没有说明的空白图」对读屏用户等于什么都没有。
            运营没填就退回到正文，正文也没有就用一句通用说明。
          */
          alt={item.imageAlt ?? item.body ?? '推广图片'}
          loading="lazy"
          decoding="async"
          /**
           * 高度封顶 + object-cover。
           *
           * 不封顶时，一张 960×400 的图在双列网格里会撑到 220px 以上，
           * 而同行的文字卡片只有 80px —— 视觉上像「一个巨图 + 两个小标签」，
           * 且第三张卡片会把第二行拉出一个大空洞。
           * 固定一个 16:9 以内的可视高度，让一行里的卡片高度可比，
           * 是让「广告区」看起来像区域而不是事故的关键。
           */
          className="h-40 w-full rounded-md object-cover"
          // 图片挂了不留一个破图标：直接隐藏，让下面的文字兜住信息
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      ) : null}

      {item.body ? (
        <div
          className={cn(
            'text-[12.5px] leading-relaxed text-ink-soft',
            item.format === 'image' && item.imageUrl ? 'mt-2.5' : '',
          )}
        >
          <BannerContent item={item} />
        </div>
      ) : null}
    </>
  );

  return (
    <div
      className={cn(
        /**
         * h-full：让同一行里的卡片等高。
         * 网格默认 align-items: stretch，但卡片内部的 <a> 是 block，
         * 不给 h-full 的话短内容卡片会「顶上去了但背景没跟上」——
         * 视觉上像卡片高度不齐，实际是背景没铺满。
         */
        'card-surface h-full rounded-xl border p-3.5 transition-colors',
        tone.wrap,
        clickable && 'hover:border-line-strong',
      )}
    >
      {clickable ? (
        <BannerLink item={item}>
          <div className="flex h-full flex-col">
            {inner}
            {/* mt-auto 把「去看看」推到底部：多张卡并排时它会落在同一条线上 */}
            <span className="mt-auto flex items-center gap-1 pt-2 text-[11.5px] text-ink-faint">
              去看看
              <ArrowUpRight className="h-3 w-3" />
            </span>
          </div>
        </BannerLink>
      ) : (
        inner
      )}
    </div>
  );
}

/* ── 内容渲染（三种形态共用） ── */

/**
 * 按 format 渲染正文。
 *
 * 关于 `dangerouslySetInnerHTML`：这里的 HTML **是服务端净化后存下来的**
 * （见 apps/api/src/services/banner.service.ts 的 SANITIZE_OPTIONS），
 * 前端不再做二次净化。理由：
 * 1. 二次净化等于「同一套规则有两个实现」，两边一旦不一致
 *    （比如后端放行了 <u> 前端却洗掉），运营会看到「我加的下划线没了」而查不出原因；
 * 2. 净化发生在写入时，库里存的就是定稿——读路径只需要渲染。
 *
 * 这个信任边界成立的前提是**没有任何别的写入路径**能往 banners.body 里塞 HTML。
 * 新增写入路径时必须同样走 sanitizeBannerHtml，这是这个决定的唯一约束。
 */
function BannerContent({ item, inline = false }: { item: Banner; inline?: boolean }) {
  if (item.format === 'html') {
    return (
      <div
        className={cn(
          'banner-rich',
          // 行内模式（公告条）要压扁段落间距，否则一条横幅会被 <p> 撑成三行高
          inline && 'banner-rich-inline',
        )}
        dangerouslySetInnerHTML={{ __html: item.body }}
      />
    );
  }

  if (item.format === 'image') {
    // 图片形态的 body 只是副标题：单行、截断，不保留换行
    return item.body ? <p className="line-clamp-2">{item.body}</p> : null;
  }

  /**
   * 纯文字：保留换行（whitespace-pre-line），但**不解析任何标签**。
   * 运营在纯文字里打 `<b>` 就应该看到字面的 `<b>`——这正是这个形态的承诺。
   */
  return <p className="whitespace-pre-line">{item.body}</p>;
}

/** 链接包装：站内用 <a>，外链补 rel 防止 window.opener 反向控制 */
function BannerLink({ item, children }: { item: Banner; children: React.ReactNode }) {
  const href = item.linkUrl!;
  // h-full 不能省：卡片靠它把高度传给内部 flex 容器，否则「去看看」推不到底部
  const cls = 'block h-full';

  if (item.linkExternal) {
    return (
      <a
        href={href}
        target="_blank"
        /*
          noopener 不能省：没有它，外链页面能通过 window.opener
          把原页面导航到钓鱼站（经典 tabnabbing）。
          noreferrer 顺带不把来源地址告诉对方。
        */
        rel="noopener noreferrer"
        className={cls}
      >
        {children}
      </a>
    );
  }

  // 站内路径走原生跳转即可：公告的目标通常是登录页/文档页，不需要 SPA 路由接管
  return (
    <a href={href} className={cls}>
      {children}
    </a>
  );
}
