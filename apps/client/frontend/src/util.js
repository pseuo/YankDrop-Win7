// 纯工具函数：不读写模块状态，只依赖入参（fmtRecordTime 仅依赖语言）。
// 从 main.js 拆出，降低单文件体积；main.js 顶部 import 后直接使用。

import { getLang, t } from './i18n.js';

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

/**
 * errText 把后端错误翻成当前语言。
 *
 * 后端约定：Error() 返回 "yd:<code>" 或 "yd:<code>|<detail>"。
 * 校验类错误只给码（前端翻译），传输层的技术细节（对端原话、系统调用）
 * 放在 detail 里原样附上——那句话本来就该给排障的人看，硬翻反而丢信息。
 *
 * 纯函数：只依赖入参与词典，vitest 直接可测（原先长在 main.js 里，
 * 想测它就得先拉起整个应用的 DOM）。
 */
export function errText(err) {
  const raw = String(err?.message ?? err ?? '');
  const m = raw.match(/yd:([a-z0-9-]+)(?:\|([\s\S]*))?/);
  if (!m) return raw;
  const base = t('err.' + m[1]);
  const detail = m[2] ? m[2].trim() : '';
  // 未翻译时 t() 会回落成 key 本身，此时宁可显示原始错误。
  const head = base === 'err.' + m[1] ? raw : base;
  return detail ? `${head} · ${detail}` : head;
}
