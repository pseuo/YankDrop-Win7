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

export function roundUpToMinute(timestamp) {
  return Math.ceil(timestamp / 60000) * 60000;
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

/**
 * buildTransferReport 把一笔成功的发送折成一段可贴给对方的文本凭证。
 *
 * 内容：时间 / 对方 / 文件数与体积 / 耗时 / 校验结论 / 逐文件 sha256。
 * 哈希在发送端本来就为校验算过（Result.Digests / History.Digests），
 * 这里只负责排版。老记录没有 digests（升级前的历史），报告退化成
 * 「清单 + 耗时」，不猜哈希——宁可少一行也不能给一个编造的校验值。
 *
 * 纯函数：只依赖入参与词典，vitest 直接可测。
 *
 * @param {object} rec 兼容两种来源：HistoryDTO（记录页）与
 *   ResultDTO（任务完成事件）。字段：time?, peer?, peerAddr?, peerName?,
 *   fileCount, totalBytes, durationMs, verified, digests?[{name,sha256}]
 * @returns {string}
 */
export function buildTransferReport(rec) {
  const r = rec || {};
  const lang = getLang() === 'zh' ? 'zh' : 'en';
  const L = (zh, en) => (lang === 'zh' ? zh : en);
  const lines = [];
  lines.push(L('YankDrop 传输报告', 'YankDrop transfer report'));
  if (r.time) {
    const d = new Date(r.time * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    lines.push(L(
      `时间：${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      `Time: ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    ));
  }
  const who = r.peer || r.peerName || '';
  const addr = r.peerAddr || '';
  if (who || addr) {
    lines.push(L(
      `对方：${who || addr}${who && addr ? ` (${addr})` : ''}`,
      `Peer: ${who || addr}${who && addr ? ` (${addr})` : ''}`,
    ));
  }
  const dur = r.durationMs > 0 ? `${(r.durationMs / 1000).toFixed(1)}s` : '';
  lines.push(L(
    `结果：${r.fileCount || 0} 个文件 · ${humanBytes(r.totalBytes || 0)}${dur ? ` · ${dur}` : ''} · ${r.verified ? 'sha256 已核对一致' : '本次未完成校验'}`,
    `Result: ${r.fileCount || 0} file(s) · ${humanBytes(r.totalBytes || 0)}${dur ? ` · ${dur}` : ''} · ${r.verified ? 'sha256 verified' : 'not verified'}`,
  ));
  const digests = Array.isArray(r.digests) ? r.digests.filter(d => d && d.name) : [];
  digests.forEach((d, i) => {
    lines.push(`${i + 1}. ${d.name} · sha256:${d.sha256 || '—'}`);
  });
  if (!digests.length) lines.push(L('（无逐文件校验值）', '(no per-file digests)'));
  return lines.join('\n');
}

/**
 * forwardTargets 从设备列表筛出「能接收转寄」的候选。
 *
 * 纯函数（供 vitest）：转寄与发送页的设备卡不同——发送页可以选不兼容设备
 * 看协议差在哪，转寄是点完就发的直达动作，不兼容设备点下去只会收一句
 * 协议错误，不如一开始就不出现。没有 addr（尚未完成发现握手）的条目
 * 同样不算候选。
 *
 * @param {Array<{addr?: string, compatible?: boolean}>} devices PeerDTO[]
 * @returns {Array} 可作为转寄目标的设备
 */
export function forwardTargets(devices) {
  return (devices || []).filter(d => d && d.addr && d.compatible !== false);
}
