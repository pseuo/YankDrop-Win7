// 纯工具函数：不读写模块状态，只依赖入参（fmtRecordTime 仅依赖语言）。
// 从 main.js 拆出，降低单文件体积；main.js 顶部 import 后直接使用。

import { getLang } from './i18n.js';

// HTML 转义：所有拼进 innerHTML 的外部数据都必须过这一层。
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

export function normalizeRaw(raw) {
  return String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[：﹕]/g, ':')
    .replace(/[．。]/g, '.')
    .replace(/[［【〔]/g, '[')
    .replace(/[］】〕]/g, ']')
    .trim();
}

export function isPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function isIPv4(h) {
  return h.split('.').every(o => /^\d{1,3}$/.test(o) && Number(o) <= 255);
}

// 从任意文本里捞出第一个合法 host:port；认不出返回空串。
export function parseAddr(raw) {
  const s = normalizeRaw(raw);
  if (!s) return '';
  let m = s.match(/(?:^|[^\d.])(\d{1,3}(?:\.\d{1,3}){3})\s*:\s*(\d{1,5})(?!\d)/);
  if (m && isIPv4(m[1]) && isPort(m[2])) return `${m[1]}:${Number(m[2])}`;
  m = s.match(/\[([0-9a-fA-F:]{2,45})\]\s*:\s*(\d{1,5})(?!\d)/);
  if (m && isPort(m[2])) return `[${m[1]}]:${Number(m[2])}`;
  m = s.match(/([A-Za-z][A-Za-z0-9.-]{0,251})\s*:\s*(\d{1,5})(?!\d)/);
  if (m && isPort(m[2])) return `${m[1]}:${Number(m[2])}`;
  return '';
}

export function hasHost(raw) {
  const s = normalizeRaw(raw);
  return /(\d{1,3}(?:\.\d{1,3}){3})/.test(s) || /\[[0-9a-fA-F:]+\]/.test(s);
}

export function humanBytes(n) {
  if (!n || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const u = ['K', 'M', 'G', 'T'];
  let i = -1, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${u[i]}B`;
}

export function humanEta(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.ceil(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${Math.ceil(sec % 60)}s`;
  return '';
}

export function fmtRecordTime(sec) {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = d.toLocaleTimeString(getLang() === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' });
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
