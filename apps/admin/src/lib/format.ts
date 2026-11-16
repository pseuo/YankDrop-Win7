/**
 * 展示层格式化。
 *
 * 一律复用 `@yankdrop/shared` 里的 formatBytes / formatRemaining，
 * 后台不再写第二套：字节格式化一旦前后台不一致，
 * 「前台说 2 GB 被拒，后台说 2.15 GB」这种对不上的数字会浪费大量排查时间。
 */
import type { TransferStatus } from '@yankdrop/shared';
import { adminPalette } from '@/lib/theme';

export { formatBytes, formatRelativeTime, formatRemaining } from '@yankdrop/shared';

/** 绝对时间：后台排障要精确到秒，相对时间不够用 */
export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 状态 → antd 语义色。映射写死在这里，避免各页面各挑一种颜色 */
export const STATUS_COLOR: Record<TransferStatus, string> = {
  pending: 'default',
  connecting: 'processing',
  transferring: 'processing',
  completed: 'success',
  expired: 'default',
  failed: 'error',
  canceled: 'warning',
};

/**
 * 通道 → Tag 底色。与前台 v1 的语义保持一致：
 * 直传 = 青蓝，中转 = 暖橙。
 * 注意：不要用 antd 的 'blue' / 'green' 预设色，那是固定色板，不跟随主题。
 */
export const MODE_TAG_COLOR: Record<'lan' | 'relay', string> = {
  lan: adminPalette.primary,
  relay: adminPalette.relay,
};

export const STATUS_LABEL: Record<TransferStatus, string> = {
  pending: '待接收',
  connecting: '正在打通',
  transferring: '传输中',
  completed: '已完成',
  expired: '已过期',
  failed: '失败',
  canceled: '已取消',
};

/** 秒 → 「3 天 4 小时」，用于 uptime */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${Math.floor(seconds % 60)} 秒`;
}

/** 百分比：分母为 0 时返回 0，不返回 NaN */
export function percent(part: number, total: number): number {
  if (!total) return 0;
  return Math.round((part / total) * 1000) / 10;
}
