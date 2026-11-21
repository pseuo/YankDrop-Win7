// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { selectDevice } from './devices.js';
import { $, ICON, toast } from './helpers.js';
import { getLang, t } from './i18n.js';
import { switchView } from './main.js';
import { openReceivedPreview } from './received-preview.js';
import { mergeQueue, renderQueue } from './send.js';
import { devices, records, setRecords } from './state.js';
import { buildTransferReport, errText, esc, fmtRecordTime, forwardTargets, humanBytes } from './util.js';
import { api } from './wails.js';

export let recQuery = '';      // 记录页搜索词

export let recFilter = 'all';  // all / send / recv / fail

export let recPeerVal = '';    // 按设备筛选（peer 名称）；'' 是全部设备

export let recTimeVal = 'all'; // 记录页时间窗：all / today / 7d / 30d

export let historyRefreshQueued = false;

export function scheduleHistoryRefresh() {
  if (historyRefreshQueued) return;
  historyRefreshQueued = true;
  requestAnimationFrame(() => {
    historyRefreshQueued = false;
    loadHistory();
  });
}

// ─── 记录（本机持久化 JSONL） ───
// fmtRecordTime 已拆到 ./util.js

export async function loadHistory() {
  try {
    setRecords( (await api.listHistory()) || []);
    renderRecords();
  } catch (e) { console.warn('loadHistory', e); }
}
/**
 * filteredRecords 按搜索词与方向过滤。
 *
 * 记录上限 2000 条，「上周那个文件发给谁了」靠肉眼翻不现实；
 * 过滤只在前端做（数据本来就全在内存里），不再往后端要一个查询接口。
 */
/** 按设备筛选下拉：从记录里聚合出所有对端，保持当前选中项。 */

export function syncPeerOptions() {
  const sel = $('recPeer');
  if (!sel) return;
  const peers = [...new Set(records.filter(r => r.peer).map(r => r.peer))];
  // 无变化就不重建，避免打断打开的下拉
  if (sel.options.length === peers.length + 1 &&
      [...sel.options].every((o, i) => i === 0 ? o.value === '' : o.value === peers[i - 1])) {
    return;
  }
  sel.innerHTML = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = t('records.peerAll');
  sel.appendChild(all);
  peers.forEach(p => {
    const o = document.createElement('option');
    o.value = p;
    o.textContent = p;
    sel.appendChild(o);
  });
  sel.value = recPeerVal;
  if (sel.value !== recPeerVal) { recPeerVal = ''; sel.value = ''; }
}
/**
 * currentRecFilter 把记录页当前的筛选状态折成后端 HistoryFilterDTO。
 * 与 filteredRecords 逐条对齐：边界算在这里换算一次，两边共用同一语义
 * （today 的零点、7d/30d 的 86400 步进）。
 */

export function currentRecFilter() {
  const f = { query: (recQuery || '').trim(), peer: recPeerVal || '' };
  if (recFilter === 'send' || recFilter === 'recv') f.direction = recFilter;
  if (recFilter === 'fail') f.failOnly = true;
  if (recTimeVal === 'today') f.since = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
  else if (recTimeVal === '7d') f.since = Math.floor(Date.now() / 1000) - 7 * 86400;
  else if (recTimeVal === '30d') f.since = Math.floor(Date.now() / 1000) - 30 * 86400;
  return f;
}

export function filteredRecords() {
  const q = (recQuery || '').trim().toLowerCase();
  // 时间窗下界（Unix 秒）：today 从本地零点算，「天」是人意的边界，
  // 不该被 UTC 挪掉一半。
  let since = 0;
  if (recTimeVal === 'today') since = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
  else if (recTimeVal === '7d') since = Math.floor(Date.now() / 1000) - 7 * 86400;
  else if (recTimeVal === '30d') since = Math.floor(Date.now() / 1000) - 30 * 86400;
  return records.filter(r => {
    if (recFilter === 'send' && r.direction !== 'send') return false;
    if (recFilter === 'recv' && r.direction !== 'recv') return false;
    if (recFilter === 'fail' && r.ok) return false;
    if (recPeerVal && r.peer !== recPeerVal) return false;
    if (since && (r.time || 0) < since) return false;
    if (!q) return true;
    const hay = [r.fileName, r.peer, r.dest, r.error, ...(r.paths || [])].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

export function renderRecords() {
  syncPeerOptions();
  const rows = filteredRecords();
  const done = records.filter(r => r.ok).length;
  /**
   * 统计口径只算成功的传输。
   *
   * 旧版把失败记录的字节也加进「近 7 天送达」和平均速度里：传了一半断开
   * 的 2 GB 会实打实抬高这个数字，而这正是用户唯一会拿去看「到底传了多少」
   * 的地方。既然现在失败也进历史（上一轮修的），口径就必须一起收紧。
   */
  const okRecords = records.filter(r => r.ok);
  const bytes = okRecords.reduce((s, r) => s + (r.totalBytes || 0), 0);
  const durMs = okRecords.reduce((s, r) => s + (r.durationMs || 0), 0);
  const week = Date.now() / 1000 - 7 * 86400;
  const weekBytes = okRecords.filter(r => (r.time || 0) >= week).reduce((s, r) => s + (r.totalBytes || 0), 0);
  const unit = esc(t('unit.records'));

  $('stTotal').innerHTML = `${records.length}<small>${unit}</small>`;
  $('stDone').innerHTML = `${done}<small>${unit}</small>`;
  // 成功率：之前这里算的是「直传占比」，而客户端只做直传，
  // 恒等于 100%——一个永远不动的心电图。换成成功率才有信息量。
  const rate = records.length ? Math.round(done / records.length * 100) : 0;
  $('stLan').innerHTML = `${rate}<small>%</small>`;
  $('stRate').innerHTML = durMs > 0
    ? `${humanBytes(bytes / (durMs / 1000)).split(' ')[0]}<small>${humanBytes(bytes / (durMs / 1000)).split(' ')[1]}/s</small>`
    : `0<small>B/s</small>`;
  $('stBytes').innerHTML = `${humanBytes(weekBytes).split(' ')[0]}<small>${humanBytes(weekBytes).split(' ')[1]}</small>`;

  // 按对端聚合：局域网里真正有用的问题是「这个文件我一般发给谁 / 谁老给我发」。
  const tally = (dir) => {
    const m = new Map();
    records.filter(r => r.direction === dir && r.peer).forEach(r => {
      m.set(r.peer, (m.get(r.peer) || 0) + 1);
    });
    let best = '', n = 0;
    m.forEach((v, k) => { if (v > n) { n = v; best = k; } });
    return best ? `${best} × ${n}` : '—';
  };
  if ($('recTop')) {
    $('recTop').textContent = t('records.topPeers', { send: tally('send'), recv: tally('recv') });
  }

  loadStats30();
  recRows = rows;
  if (!records.length) {
    $('recordsTable').innerHTML = `<div class="empty-state">${t('records.empty')}</div>`;
    recWin = { start: -1, end: -1 };
    return;
  }
  if (!rows.length) {
    $('recordsTable').innerHTML = `<div class="empty-state">${t('records.noMatch')}</div>`;
    recWin = { start: -1, end: -1 };
    return;
  }
  ensureRecShell();
  renderRecWindow(true);
}

/* ───────────────────── 记录列表：虚拟滚动 ───────────────────── */

/**
 * loadStats30 拉取近 30 天的聚合卡片。
 * 数据都在 history.jsonl，后端一次聚合，前端只画数字；失败静默——
 * 统计卡片不是关键路径，不值得为它弹任何提示。
 */

export async function loadStats30() {
  if (!api.stats30d) return;
  try {
    const st = await api.stats30d();
    const panel = $('stats30Panel');
    if (!panel || !st) return;
    panel.hidden = false;
    const [bn, bu] = humanBytes(st.bytes || 0).split(' ');
    $('st30Bytes').innerHTML = `${bn}<small>${bu || 'B'}</small>`;
    $('st30Count').textContent = String(st.count || 0);
    $('st30Fail').textContent = String(st.failCount || 0);
    $('st30Send').textContent = st.topSend || '—';
    $('st30Recv').textContent = st.topRecv || '—';
  } catch { /* 静默 */ }
}

/** fpShortCode 把 64 位指纹压成 4 组短码（与后端 ShortFingerprint 同款展示）。 */

export function fpShortCode(fp) {
  const s = String(fp || '').toLowerCase();
  if (s.length < 16) return '';
  return [0, 4, 8, 12].map(i => s.slice(i, i + 4)).join('-');
}

/**
 * 记录最多 2000 条。整表塞进 DOM 是 2000 行 × 5 个格子 = 一万个节点，
 * 切一次筛选要全部重建，肉眼能看到卡顿；而屏幕上永远只显示十几行。
 *
 * 这里只渲染「视口 + 上下各 5 行」，用两个撑高的占位块补齐滚动条长度。
 * 行高固定（CSS 里写死 56px），所以位置可以纯算术推出来，不需要测量。
 */

export const REC_ROW_H = 56;

export let recRows = [];                        // 过滤后的记录（真实数据）

export let recWin = { start: -1, end: -1 };     // 当前窗口，用于避免重复渲染

export function ensureRecShell() {
  const host = $('recordsTable');
  const head = `<div class="rec-head"><span>${esc(t('records.colFile'))}</span><span>${esc(t('records.colDir'))}</span><span>${esc(t('records.colState'))}</span><span>${esc(t('records.colTime'))}</span><span>${esc(t('records.colAct'))}</span></div>`;
  if (!host.querySelector('#recBody')) {
    host.innerHTML = `${head}<div class="rec-body" id="recBody">
      <div class="rec-pad" id="recPadTop"></div>
      <div id="recRows"></div>
      <div class="rec-pad" id="recPadBottom"></div>
    </div>`;
    bindRecActions();
  } else {
    // 表头文案要跟着语言走，每次重建（成本可忽略）。
    host.querySelector('.rec-head').outerHTML = head;
  }
}

export function recRowHTML(r, idx) {
  const send = r.direction === 'send';
  const stCls = r.ok ? 'st-done' : 'st-fail';
  const stTxt = r.ok ? (r.verified ? t('records.stateDone') : t('records.stateDelivered')) : t('records.stateFailed');
  const dirTxt = send ? esc(t('records.dirSend', { peer: r.peer || t('transfer.peer') })) : esc(t('records.dirRecv'));
  const dirChip = send ? 'mode-lan' : 'mode-pah';
  const sub = (r.fileCount > 1 ? t('records.countFiles', { n: r.fileCount }) : '') + humanBytes(r.totalBytes || 0);
  const first = (r.paths && r.paths[0]) || r.dest || '';
  const preview = !send && r.ok && r.paths?.find(path => /\.(png|jpe?g|gif|webp|pdf|mp4|webm|mp3|wav|ogg)$/i.test(path));
  return `<div class="rec-row" data-idx="${idx}">
    <div class="rec-file"><div class="file-ic">${ICON.file}</div><div><div class="rec-name">${esc(r.fileName || t('records.fileFallback'))}</div><div class="rec-size">${esc(sub)}</div></div></div>
    <div><span class="mode-chip ${dirChip}">${ICON.arrow}${dirTxt}</span></div>
    <div><span class="status-tag ${stCls}"><span class="dot" style="background:currentColor"></span>${esc(stTxt)}</span></div>
    <div class="rec-time">${fmtRecordTime(r.time)}</div>
    <div class="rec-actions">
      ${send && r.ok ? `<button type="button" data-act="report" data-idx="${idx}" title="${esc(t('records.actReportTip'))}">${esc(t('records.actReport'))}</button>` : ''}
      ${preview ? `<button type="button" data-act="preview" data-path="${esc(preview)}">${esc(t('records.preview'))}</button>` : ''}
      ${first ? `<button type="button" data-act="reveal" data-path="${esc(first)}" title="${esc(t('records.actRevealTip'))}">${esc(t('records.actReveal'))}</button>` : ''}
      ${first ? `<button type="button" data-act="copy" data-path="${esc(first)}" title="${esc(t('records.actCopyTip'))}">${esc(t('records.actCopy'))}</button>` : ''}
      ${!send && r.ok && r.paths?.length ? `<button type="button" data-act="forward" data-idx="${idx}" title="${esc(t('records.actForwardTip'))}">${esc(t('records.actForward'))}</button>` : ''}
      ${r.paths?.length ? `<button type="button" data-act="resend" data-idx="${idx}" title="${esc(t('records.actResendTip'))}">${esc(t('records.actResend'))}</button>` : ''}
    </div>
  </div>`;
}

export function renderRecWindow(force) {
  const body = $('recBody');
  if (!body) return;
  const main = $('main');
  const len = recRows.length;
  const listTop = body.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
  const rel = Math.max(0, main.scrollTop - listTop);
  const start = Math.max(0, Math.floor(rel / REC_ROW_H) - 5);
  const count = Math.ceil(main.clientHeight / REC_ROW_H) + 10;
  const end = Math.min(len, start + count);
  if (!force && start === recWin.start && end === recWin.end) return;
  recWin = { start, end };

  $('recPadTop').style.height = `${start * REC_ROW_H}px`;
  $('recPadBottom').style.height = `${Math.max(0, len - end) * REC_ROW_H}px`;
  $('recRows').innerHTML = recRows.slice(start, end).map((r, i) => recRowHTML(r, start + i)).join('');
}

// 行是随时重建的，所以按钮用事件委托，而不是每渲染一次绑一遍。
// 但委托本身挂在 #recordsTable 上（它不会随 innerHTML 重建而消失），
// 空态⇄非空态反复切换会反复建壳、反复走到这里——监听叠加成
// 「点一下、响两下」。标记保证整份文档只绑一次。

export let recActionsBound = false;

export function bindRecActions() {
  if (recActionsBound) return;
  recActionsBound = true;
  $('recordsTable').addEventListener('click', async (e) => {
    const btn = e.target.closest('.rec-actions button');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    if (act === 'preview') {
      btn.disabled = true;
      try {
        await openReceivedPreview({
          api, path: btn.dataset.path, name: btn.dataset.path.split(/[\\/]/).pop(), language: getLang(),
          onClose: () => { btn.disabled = false; },
        });
      } catch (err) { btn.disabled = false; toast(t('records.previewFailed', { msg: errText(err) })); }
      return;
    }
    if (act === 'reveal') {
      try { await api.revealPath(btn.dataset.path); } catch (err) { toast(t('records.revealFailed', { msg: errText(err) })); }
      return;
    }
    if (act === 'copy') {
      try { await api.copyText(btn.dataset.path); toast(t('records.pathCopied')); } catch (err) { toast(t('records.copyFailed', { msg: errText(err) })); }
      return;
    }
    if (act === 'report') {
      // 传输报告一键复制：把「清单 + 逐文件 sha256 + 耗时」贴给对方当凭证。
      // 历史里没有 digests 的老记录也能出报告（退化成清单 + 耗时，见 util.js）。
      const rec = recRows[Number(btn.dataset.idx)];
      if (!rec) return;
      try {
        await api.copyText(buildTransferReport(rec));
        toast(t('records.reportCopied'));
      } catch (err) { toast(t('records.copyFailed', { msg: errText(err) })); }
      return;
    }
    if (act === 'forward') {
      // 转寄：收到的东西一键转给第三个人，不用重新选文件。
      // 与「重发」的分工：重发回到发送页并预填队列（方向可以是原路径），
      // 转寄在这里弹设备单选、点完就发，不动现有队列。
      const rec = recRows[Number(btn.dataset.idx)];
      if (!rec?.paths?.length) return;
      showDeviceForwardPicker(rec.paths);
      return;
    }
    if (act === 'resend') {
      const rec = recRows[Number(btn.dataset.idx)];
      if (!rec?.paths?.length) return;
      try {
        const files = await api.describePaths(rec.paths);
        if (!files?.length) { toast(t('queue.missing')); return; }
        mergeQueue(files);
        renderQueue();
        // 顺手把对方再选上：设备在线就直接对准，省一步。
        // 解析顺序（八期）：指纹（最可靠）→ 上次的直连地址（mDNS 被禁时唯一线索）→ 名字。
        const peer = devices.find(x => rec.peerFingerprint && x.fingerprint === rec.peerFingerprint)
          || devices.find(x => rec.peerAddr && x.addr === rec.peerAddr)
          || devices.find(x => x.addr === rec.peer || x.name === rec.peer || (x.displayName || '') === rec.peer);
        if (peer) { selectDevice(peer.id); }
        else if (rec.peerAddr) {
          // 设备表里没有（mDNS 被禁 / 已关机）：把上次的直连地址先记到地址簿，
          // 设备回来之前用户至少能在发送页看到这条线索。
          try { await api.bookmarkAddr(rec.peerAddr, rec.peer || '', rec.peerFingerprint || ''); } catch { /* 幂等 */ }
        }
        switchView('send');
        toast(t('queue.resend', { n: files.length }));
      } catch (err) { toast(t('queue.prepFailed', { msg: errText(err) })); }
    }
  });
}

// ─── 转寄 ───
// 把一批本地路径直传给另一台设备。转发不走待传清单：它是一个「点完就走」
// 的直达动作，塞进队列反而打断用户正在进行的发送流程。任务行照常由
// transfer:start/done 事件驱动出现，进度与失败提示与普通发送完全一致。

export async function forwardPathsToDevice(dev, paths) {
  const files = await api.describePaths(paths);
  if (!files?.length) { toast(t('queue.missing')); return; }
  await api.sendFiles(dev.addr, files, dev.fingerprint || '', '');
  toast(t('records.forwardStarted', { n: files.length, name: dev.displayName || dev.name || dev.addr }));
}

/**
 * 设备直传选择器（转寄）。候选由 util.forwardTargets 过滤（兼容 + 有地址），
 * 点一台立即转发并关层——不兼容设备点下去只会收一句协议错误，不如不出现。
 */

export function showDeviceForwardPicker(paths) {
  const list = forwardTargets(devices);
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  overlay.innerHTML = `<div class="chat-modal glass">
    <div class="chat-modal-title">${esc(t('records.forwardTitle'))}</div>
    <div class="chat-modal-list">
      ${list.map(d => `<button type="button" class="chat-add-item chat-pick-item" data-addr="${esc(d.addr)}">
        <span class="chat-avatar sm">${esc((d.displayName || d.name || '?').slice(0, 1).toUpperCase())}</span>
        <span>${esc(d.displayName || d.name || d.addr)}</span>
        <span class="chat-pick-sub">${esc(d.addr)}</span>
      </button>`).join('') || `<div class="chat-add-empty">${esc(t('records.forwardNoDevice'))}</div>`}
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelectorAll('[data-addr]').forEach(row => {
    row.addEventListener('click', async () => {
      const dev = devices.find(x => x.addr === row.dataset.addr);
      close();
      if (!dev) return;
      try { await forwardPathsToDevice(dev, paths); }
      catch (err) { toast(t('transfer.sendFailed', { msg: errText(err) })); }
    });
  });
}

// ─── 设置 ───
// 把 settings 同步到所有相关 UI。load 与 save 共用，保证「改了立刻能看到」。

// —— 跨模块写入用的 setter（ES live binding 只允许声明处赋值）——
export function setRecFilter(v) { recFilter = v; }
export function setRecPeerVal(v) { recPeerVal = v; }
export function setRecQuery(v) { recQuery = v; }
export function setRecTimeVal(v) { recTimeVal = v; }
