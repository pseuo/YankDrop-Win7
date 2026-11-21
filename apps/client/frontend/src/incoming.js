// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { picked, receiving, setReceiving } from './state.js';
import { esc, humanBytes } from './util.js';
import { api } from './wails.js';

export let lastReceiveState = null;  // 语言切换时用它重画收件页
// 传输任务表：taskId → {direction, name, peer, percent, done, total, state}。
// 旧版只有一个 activeTransfer，群发时会被「上一台的 done」提前标成完成。

export let currentIncoming = null;   // 正在等待决定的投递

export let incomingTimer = null;

// ─── 主题 / 玻璃 ───
// 主题令牌必须落在 <html> 上，不能只挂 .stage：body 的 color、以及一堆
// 从根继承颜色的文本（标题、品牌、投放区 h3）都按 :root 的令牌解析，
// 只给 .stage 换主题会让这些字停在深色令牌里 —— 白底白字，直接看不见。

export function applyReceiveState(s) {
  s = s || {};
  lastReceiveState = s;
  setReceiving( !!s.active);
  $('recvBadge').style.display = receiving ? '' : 'none';
  $('recvTitle').textContent = receiving ? t('recv.active') : t('recv.waiting');
  // 接收三态徽标：勿扰/隐身在收件页要一眼可见，否则「为什么同事说他发了
  // 我却没收到」得翻设置才知道原因。在线与未开启时都不显示。
  // 定时勿扰共用同一枚徽标：它叠加在「在线」之上，语义一致，无需两枚。
  const modeChip = $('recvModeChip');
  if (modeChip) {
    const mode = s.mode || 'online';
    if (receiving && (mode === 'dnd' || mode === 'invisible' || s.quietActive)) {
      modeChip.textContent = mode === 'dnd' ? t('recv.modeDnd')
        : mode === 'invisible' ? t('recv.modeInvisible')
        : t('recv.quietActive');
      modeChip.style.display = '';
    } else {
      modeChip.style.display = 'none';
    }
  }
  $('recvDesc').innerHTML = receiving
    ? t('recv.activeDesc', { name: esc(s.deviceName || ''), dest: esc(s.dest || '') })
    : t('recv.waitingDesc');
  const btn = $('recvToggle');
  btn.classList.toggle('on', receiving);
  btn.innerHTML = receiving
    ? `<span class="dot pulse"></span>${esc(t('recv.stop'))}`
    : `<span class="dot"></span>${esc(t('recv.start'))}`;
  // 直连地址主区块（替代原先的「局域网 IP / 接收端口」两行）：
  // IP 和端口齐了才拼，别出现「172.16.16.95:」这种半截货
  if ($('riAddr')) $('riAddr').textContent = s.ip && s.port ? `${s.ip}:${s.port}` : '—';
  if (s.dest) $('riDest').textContent = s.dest;
  if ($('riIface')) $('riIface').textContent = s.interfaceName || t('recv.auto');
  if ($('riFp') && s.fingerprint) $('riFp').textContent = s.fingerprint;
  // 状态带右上角的本机地址：对方看不见 mDNS 时，读这一串就能手动直连。
  const addrBox = $('tbAddr');
  if (addrBox) {
    const val = s.ip && s.port ? `${s.ip}:${s.port}` : '';
    addrBox.hidden = !val;
    if (val) $('tbAddrVal').textContent = val;
  }
  $('selfStatus').textContent = receiving ? t('self.receiving') : t('self.online');
}

// ─── 收件确认弹层 ───

export function closeIncoming() {
  $('incomingModal').hidden = true;
  clearInterval(incomingTimer);
  incomingTimer = null;
  currentIncoming = null;
}

// paintIncoming 只负责填文字，不碰倒计时——语言切换时会重调它。

export function paintIncoming(dto) {
  const entries = Array.isArray(dto.entries) && dto.entries.length
    ? dto.entries
    : (dto.files || []).map((name, index) => ({ index, name, size: 0 }));
  const canPick = dto.pickCapable && entries.length > 0;
  const selected = new Set((dto._picked || entries.map(f => f.index)).map(Number));
  const filters = $('inFilters');
  if (filters) filters.hidden = !canPick;
  $('inTitle').textContent = t('incoming.title');
  $('inDesc').textContent = dto.hasText ? t('incoming.descText') : t('incoming.descFile');
  const note = $('inNote');
  if (note) { note.hidden = !dto.note; note.textContent = dto.note ? `“${dto.note}”` : ''; }
  const selectRow = $('inSelectRow');
  if (selectRow) selectRow.hidden = !canPick;
  const extFilter = $('inExtFilter');
  const priorExt = extFilter?.value || '';
  const extensions = [...new Set(entries.map(f => {
    const name = String(f.name || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    return dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1) : '';
  }).filter(Boolean))].sort();
  if (extFilter && canPick) {
    extFilter.innerHTML = `<option value="">${esc(t('incoming.allTypes'))}</option>${extensions.map(x => `<option value="${esc(x)}">.${esc(x)}</option>`).join('')}`;
    extFilter.value = extensions.includes(priorExt) ? priorExt : '';
  }
  const query = ($('inSearch')?.value || '').trim().toLocaleLowerCase();
  const ext = extFilter?.value || '';
  const visibleEntries = entries.filter(f => {
    const name = String(f.name || '').toLocaleLowerCase();
    const dot = name.lastIndexOf('.');
    return (!query || name.includes(query)) && (!ext || (dot >= 0 && name.slice(dot + 1) === ext));
  });
  const files = visibleEntries.map(f => {
    const checked = selected.has(Number(f.index));
    const label = `${esc(f.name || t('transfer.file'))}${f.size ? ` <span class="in-file-size">${esc(humanBytes(f.size))}</span>` : ''}`;
    return canPick
      ? `<label class="in-file in-file-pick"><input type="checkbox" class="in-pick" data-index="${Number(f.index)}" ${checked ? 'checked' : ''}> <span>${label}</span></label>`
      : `<div class="in-file">${label}</div>`;
  }).join('');
  $('inFiles').innerHTML = files || `<div class="in-file">${esc(t('incoming.noMatches'))}</div>`;
  $('inPeer').textContent = t('incoming.meta', {
    name: dto.peerName || t('transfer.peer'), n: dto.fileCount, size: humanBytes(dto.totalBytes),
  });
  $('inFp').textContent = dto.shortCode || '';
  updateIncomingSelection();
}

export function updateIncomingSpace(dto, total) {
  const free = Number(dto.freeBytes) || 0;
  const space = $('inSpace');
  if (!space) return;
  const insufficient = free > 0 && total > free;
  space.hidden = !insufficient;
  space.textContent = insufficient ? t('incoming.spaceWarning', { free: humanBytes(free), size: humanBytes(total) }) : '';
}

export function incomingPicked() {
  return Array.isArray(currentIncoming?._picked) ? currentIncoming._picked.map(Number) : [];
}

export function updateIncomingSelection() {
  const dto = currentIncoming;
  if (!dto) return;
  const entries = Array.isArray(dto.entries) ? dto.entries : [];
  const canPick = !!dto.pickCapable && entries.length > 0;
  if (!canPick) {
    if ($('inSelection')) $('inSelection').textContent = '';
    $('inAccept').disabled = false;
    updateIncomingSpace(dto, dto.hasText ? 0 : Number(dto.totalBytes) || 0);
    return;
  }
  const picked = incomingPicked();
  const selected = new Set(picked);
  const total = entries.reduce((sum, f) => selected.has(Number(f.index)) ? sum + (Number(f.size) || 0) : sum, 0);
  const diskTotal = entries.reduce((sum, f) => selected.has(Number(f.index)) && !f.text ? sum + (Number(f.size) || 0) : sum, 0);
  updateIncomingSpace(dto, diskTotal);
  if ($('inSelection')) $('inSelection').textContent = t('incoming.selected', { n: picked.length, size: humanBytes(total) });
  const all = $('inSelectAll');
  if (all) {
    const visible = [...document.querySelectorAll('#inFiles .in-pick')].map(el => Number(el.dataset.index));
    const selectedVisible = visible.filter(index => selected.has(index)).length;
    all.checked = visible.length > 0 && selectedVisible === visible.length;
    all.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
  }
  const accept = $('inAccept');
  if (accept) accept.disabled = picked.length === 0;
}

export function showIncoming(dto) {
  currentIncoming = { ...dto, _picked: (dto.entries || []).map(f => f.index) };
  paintIncoming(currentIncoming);
  $('inRemember').checked = true;
  $('incomingModal').hidden = false;

  let left = Number(dto.expiresIn) || 120;
  const tick = () => {
    $('inCountdown').textContent = t('incoming.countdown', { n: left });
    if (left-- <= 0) closeIncoming();
  };
  tick();
  clearInterval(incomingTimer);
  incomingTimer = setInterval(tick, 1000);
}

export async function respondIncoming(accept) {
  const dto = currentIncoming;
  if (!dto) return;
  const remember = !!$('inRemember')?.checked;
  const picked = accept && dto.pickCapable ? incomingPicked() : null;
  if (accept && dto.pickCapable && (!picked || picked.length === 0)) return;
  closeIncoming();
  try { await api.respondIncoming(dto.id, accept, remember, picked); }
  catch (e) { toast(t('incoming.respondFailed', { msg: e?.message || e })); }
}

// ─── 邀请同事 / 发他新版 / 更新 ───
// 弹层有两种场景：
//  - invite：邀请同事装机。有服务地址 → 二维码指向下载页；无 → 引导直传安装包。
//  - upgrade：对方版本/协议不一致。目标设备固定为对方，突出「直传安装包」。
