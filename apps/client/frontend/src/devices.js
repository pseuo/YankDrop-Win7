// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { openInviteModal } from './banners.js';
import { $, ICON, toast } from './helpers.js';
import { getLang, t } from './i18n.js';
import { fpShortCode } from './records.js';
import { updateSendCta } from './send.js';
import { devices, multiMode, picked, selectedAddr, setMultiMode, setSelectedAddr, setSelectedName } from './state.js';
import { errText, esc, hasHost, parseAddr } from './util.js';
import { api } from './wails.js';

export let bookmarks = [];     // 地址簿

export function isPicked(addr) {
  return multiMode ? picked.has(addr) : selectedAddr === addr;
}

// refreshMulti 更新「多选 · 已选 N」标签。勾选设备时也必须调它，
// 否则卡片高亮了、标签还停在「已选 0」（冒烟测试抓到的真实问题）。

export function refreshMulti() {
  if (!$('multiLabel')) return;
  $('multiLabel').textContent = multiMode ? t('send.multi', { n: picked.size }) : t('send.single');
  $('btnMulti').classList.toggle('active', multiMode);
}

export let focusedAddr = '';

// ─── 设备列表：搜索 + 分批渲染 ───
// 办公网、公共 Wi-Fi、宿舍整层楼，mDNS 一次能报回上百台。全量画出来有两个后果：
// 一是 DOM 重绘变慢（每次发现事件都重建一遍），二是投放区被顶到三屏之外。
// 所以：默认只画 24 行，其余按需追加；上面给一个搜索框，按名字/IP/指纹过滤；
// 设备集合没变时直接跳过重绘，滚动位置也一并保住。

export let devQuery = '';

export let devGroupFilter = '';

export let devLimit = 24;

export let devSig = '';

export const DEV_PAGE = 48;

export const DEVICE_GROUPS_KEY = 'yankdrop.device.groups';

export function loadDeviceGroups() {
  try {
    const value = JSON.parse(localStorage.getItem(DEVICE_GROUPS_KEY) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value)
      .filter(([fp, group]) => typeof fp === 'string' && fp && typeof group === 'string' && group.trim())
      .map(([fp, group]) => [fp, group.trim().slice(0, 40)]));
  } catch { return {}; }
}

export function persistDeviceGroups() {
  try { localStorage.setItem(DEVICE_GROUPS_KEY, JSON.stringify(deviceGroups)); } catch { /* 隐私模式忽略 */ }
}

export let deviceGroups = loadDeviceGroups();

export function deviceGroup(d) {
  return d.fingerprint ? (deviceGroups[d.fingerprint] || '') : '';
}

export function renderDeviceGroupFilter() {
  const select = $('devGroupFilter');
  if (!select) return;
  const groups = [...new Set([...Object.values(deviceGroups), ...devices.map(deviceGroup)].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, getLang() === 'zh' ? 'zh-Hans-CN' : 'en'));
  const options = [`<option value="">${esc(t('send.groupAll'))}</option>`, ...groups.map(group =>
    `<option value="${esc(group)}">${esc(group)}</option>`
  )].join('');
  if (select.dataset.options !== options) {
    select.innerHTML = options;
    select.dataset.options = options;
  }
  if ([...select.options].some(option => option.value === devGroupFilter)) select.value = devGroupFilter;
  else { devGroupFilter = ''; select.value = ''; }
}

export function setDeviceGroup(peer) {
  if (!peer?.fingerprint) return;
  const current = deviceGroup(peer);
  const group = window.prompt(t('send.groupPrompt'), current);
  if (group === null) return;
  const normalized = group.trim().slice(0, 40);
  if (normalized) deviceGroups[peer.fingerprint] = normalized;
  else delete deviceGroups[peer.fingerprint];
  persistDeviceGroups();
  devSig = '';
  renderDevices(true);
}

export function devMatches(d, q) {
  if (!q) return true;
  return String(d.name || '').toLowerCase().includes(q)
      || String(d.displayName || '').toLowerCase().includes(q)
      || String(d.alias || '').toLowerCase().includes(q)
      || String(d.id || '').toLowerCase().includes(q)
      || String(d.fingerprint || '').toLowerCase().includes(q)
      || deviceGroup(d).toLowerCase().includes(q);
}

// 排序：版本不兼容的沉底，其余按名字排（中文按拼音）。
// 顺序必须稳定——点一下设备整张列表跳动，比排得不好看更糟。

export function sortDevices(list) {
  return list.slice().sort((a, b) => {
    const ra = a.compatible ? 0 : 1, rb = b.compatible ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
  });
}

export function renderDevices(force) {
  const box = $('devices');
  if (!box) return;
  const active = document.activeElement;
  if (active && active.classList?.contains('device')) focusedAddr = active.dataset.addr;

  // 超过 8 台才启用面板内滚动；小网里 3~5 台就该一眼看全，不该出现内层滚动条
  box.classList.toggle('many', devices.length > 8);

  renderDeviceGroupFilter();
  const q = devQuery.trim().toLowerCase();
  const matched = sortDevices(devices.filter(d => devMatches(d, q)
    && (!devGroupFilter || deviceGroup(d) === devGroupFilter)));
  const shown = matched.slice(0, devLimit);

  // 签名：设备集合 / 搜索词 / 上额 / 选中态，任何一个变了才重绘
  const sig = [
    devices.map(d => `${d.id}|${d.name}|${d.alias || ''}|${deviceGroup(d)}|${d.activity || ''}|${d.transferCount || 0}|${d.compatible ? 1 : 0}|${d.trusted ? 1 : 0}`).join(','),
    q, devGroupFilter, devLimit, selectedAddr, multiMode ? 'm' : 's', [...picked].sort().join('|'),
  ].join('#');
  if (!force && sig === devSig) return;
  devSig = sig;

  // 顶部计数：默认报总数，搜索时变成「匹配 x / 共 y 台」
  const countEl = $('deviceCount');
  if (countEl) {
    if (!devices.length) countEl.textContent = t('send.countWaiting');
    else if (q || devGroupFilter) countEl.textContent = t('send.match', { shown: matched.length, total: devices.length });
    else countEl.textContent = t('send.countShort', { n: devices.length });
  }
  // 「显示更多」只在真的还有没画出来的行时出现
  const more = $('deviceMore');
  if (more) {
    const rest = matched.length - shown.length;
    more.hidden = rest <= 0;
    if (rest > 0) {
      $('devMoreBtn').textContent = t('send.more');
      $('devMoreMeta').textContent = t('send.moreMeta', { n: rest });
    }
  }

  const keepScroll = box.scrollTop;
  if (!devices.length) {
    // 空态：装机后第一次跑最容易卡在「为什么看不到对方」，把排查路径摆出来
    box.innerHTML = `<div class="empty-devices">
      <div class="ed-ic">${ICON.monitor}</div>
      <b>${esc(t('send.emptyTitle'))}</b>
      ${esc(t('send.empty'))}
    </div>`;
    return;
  }
  if (!matched.length) {
    box.innerHTML = `<div class="empty-devices"><b>${esc(t('send.noMatch'))}</b>${esc(t('send.noMatchHint'))}</div>`;
    return;
  }

  box.innerHTML = shown.map(d => {
    // 优先用对端广播的 os：改个设备名就猜错图标，而中文名一律落到「显示器」。
    const iconKey = d.os === 'darwin' ? 'laptop'
                  : d.os === 'linux' ? 'server'
                  : d.os === 'windows' ? 'monitor'
                  : /NAS|storage|存储/i.test(d.name) ? 'server'
                  : /笔记本|Mac|Book|Laptop|PC/i.test(d.name) ? 'laptop' : 'monitor';
    const on = isPicked(d.id);
    const fp = d.fingerprint ? String(d.fingerprint).slice(0, 8) : '';
    const shownName = d.displayName || d.name;
    const aliasTag = d.alias ? `<span class="dev-alias" title="${esc(t('send.aliasTip'))}">${esc(t('send.aliasTag'))}</span>` : '';
    const group = deviceGroup(d);
    const groupTag = group ? `<span class="dev-group-tag">${esc(group)}</span>` : '';
    const act = d.activity || 'cold';
    const actTip = esc(t('send.activity.' + act));
    const actDot = `<span class="dev-activity act-${esc(act)}" title="${actTip}"><span class="dot"></span>${actTip}</span>`;
    const transferTag = (d.transferCount || 0) > 0 ? `<span class="dev-xfer" title="${esc(t('send.transferCountTip', { n: d.transferCount }))}">${esc(t('send.transferCount', { n: d.transferCount }))}</span>` : '';
    const renameBtn = fp ? `<button class="dev-rename" type="button" data-rename="${esc(d.id)}" title="${esc(t('send.renameTip'))}" aria-label="${esc(t('send.renameTip'))}">✎</button>` : '';
    return `<div class="device ${on ? 'selected' : ''}" data-addr="${esc(d.id)}" tabindex="0" role="button" aria-pressed="${on}">
      <div class="dev-icon">${ICON[iconKey]}</div>
      <div class="dev-main">
        <div class="dev-name">${esc(shownName)}${aliasTag}${groupTag}${d.trusted ? `<span class="trusted-dot" title="${esc(t('send.trustedTip'))}">${esc(t('send.trusted'))}</span>` : ''}</div>
        <div class="dev-meta">
          <span class="dev-ip">${esc(d.addr)}${fp ? ` · ${esc(fp)}` : ''}</span>
          <span class="mode-chip mode-lan">${ICON.arrow}${esc(t('send.lanChip'))}</span>
          ${actDot}${transferTag}
          <span class="dev-state"><span class="dot" style="background:${d.compatible ? 'var(--ok)' : 'var(--warn)'}"></span>${d.compatible ? esc(t('send.ready')) : esc(t('send.incompatible'))}</span>
        </div>
      </div>
      ${renameBtn}
      ${d.compatible ? '' : `<button class="dev-upgrade" type="button" data-upgrade="${esc(d.id)}" title="${esc(t('send.sendNewTip'))}">${esc(t('send.sendNew'))}</button>`}
      <div class="dev-check">${ICON.check}</div>
    </div>`;
  }).join('');
  // 重绘会把列表滚回顶部；上百台设备时这等于「刚翻到第 40 行就被弹回开头」
  box.scrollTop = keepScroll;

  box.querySelectorAll('.device').forEach(el => {
    const pick = () => selectDevice(el.dataset.addr);
    el.addEventListener('click', pick);
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  });
  // 「发他新版」必须与「选中设备」互斥：点它只弹提示面板，不改变发送目标。
  // 全量重绘会丢掉键盘焦点：用方向键在设备间移动时，列表一刷新焦点就回到 body。
  // 记下重建前聚焦的是哪一行，重建后按 data-addr 找回来。
  if (focusedAddr) {
    const again = box.querySelector(`.device[data-addr="${focusedAddr}"]`);
    if (again) again.focus({ preventScroll: true });
    focusedAddr = '';
  }
  box.querySelectorAll('.dev-upgrade').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const peer = devices.find(x => x.id === btn.dataset.upgrade);
      if (peer) openInviteModal('upgrade', peer);
    });
  });
  // 设备本机别名：按指纹记住「这是谁的电脑」，显示层覆盖对端自报名。
  box.querySelectorAll('.dev-rename').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const peer = devices.find(x => x.id === btn.dataset.rename);
      if (peer) renamePeer(peer);
    });
  });
}

// renamePeer：改设备备注。右键菜单与卡片上的 ✎ 按钮共用同一条路径。

export async function renamePeer(peer) {
  if (!peer || !peer.fingerprint) return;
  const current = peer.alias || '';
  const name = window.prompt(t('send.renamePrompt'), current);
  if (name === null) return; // 用户取消
  try {
    await api.setDeviceAlias(peer.fingerprint, name.trim());
    toast(t('send.renameDone'));
    renderDevices(true);
  } catch (err) {
    toast(t('send.renameFailed', { msg: err?.message || err }));
  }
}

export function selectDevice(addr) {
  const d = devices.find(x => x.id === addr);
  if (multiMode) {
    // 多选：勾/取消勾，不发散到「换目标」逻辑。
    if (picked.has(addr)) picked.delete(addr); else picked.add(addr);
    renderDevices();
    refreshMulti();
    updateSendCta();
    const n = picked.size;
    $('dropHint').textContent = n ? t('send.hintMultiCount', { n }) : t('send.hintMultiNone');
    return;
  }
  setSelectedAddr( addr);
  setSelectedName( d ? d.name : '');
  // 选了自动发现的设备就取消手动直连状态，二者互斥
  $('manualAddr').value = '';
  document.querySelector('.manual-connect')?.classList.remove('manual-active');
  renderDevices();
  updateSendCta();
  if (d) $('dropHint').textContent = t('send.hintSelected', { name: d.name });
}

// ─── 手动直连地址解析 ───
// 用户几乎不会只粘「172.16.16.95:49657」——对方点「复制连接信息」拿到的是三行：
//   IP:端口
//   （YankDrop 接收地址 · 设备名：power · 身份码：XXXX）
//   把第一行粘到发送端的「手动输入地址」即可直连，协议 _yankdrop._tcp
// 整段粘进来后单行输入框把它们连成一串，旧的正则按整串锚定校验，必然判「格式不对」。
// 所以这里改成「从任意文本里捞出第一个合法 host:port」，把校验变成提取。
// normalizeRaw / isPort / isIPv4 / parseAddr / hasHost 已拆到 ./util.js

// 手动直连：把对方「复制连接信息」里的 IP:端口 设为发送目标，
// 绕开 mDNS 自动发现（组播被禁 / 跨网段时尤其有用）。手动地址没有指纹可校验。

export function connectManual() {
  const raw = $('manualAddr').value.trim();
  const addr = parseAddr(raw);
  if (!addr) {
    toast(hasHost(raw) ? t('send.addrNoPort') : t('send.addrInvalid'));
    return;
  }
  if (multiMode) {
    setMultiMode( false); picked.clear(); renderDevices();
    window.updateMultiUI?.();
  }
  // 把粘进来的一大段回填成干净地址：用户能立刻看见「到底用的是哪个地址」。
  $('manualAddr').value = addr;
  setSelectedAddr( addr);
  setSelectedName( addr);
  renderDevices(); // 清除设备卡片上的选中态
  updateSendCta();
  $('dropHint').textContent = t('send.hintManual', { addr });
  document.querySelector('.manual-connect')?.classList.add('manual-active');
  toast(raw === addr ? t('send.addrSet', { addr }) : t('send.addrTrimmed', { addr }));
  // 后端在第一次成功发送后会把这台设备的指纹记下来（TOFU），
  // 这里顺手刷新地址簿，用户下次就能一键连。
  loadBookmarks();
}

// ─── 文件队列 ───
// humanBytes 已拆到 ./util.js

// mergeQueue 追加而不是替换：分几次拖进来的文件应该越攒越多。

export async function loadBookmarks() {
  try {
    bookmarks = (await api.listBookmarks()) || [];
  } catch (e) { bookmarks = []; }
  renderBookmarks();
}

export function renderBookmarks() {
  const box = $('bookmarks');
  const list = $('bmList');
  if (!box || !list) return;
  if (!bookmarks.length) { box.hidden = true; list.innerHTML = ''; return; }
  box.hidden = false;
  list.innerHTML = bookmarks.map(b => {
    // 指纹短码直接摆在卡片上：TOFU 记下的「这台设备是谁」要能被肉眼核对，
    // 藏在 JSON 里的指纹等于没有核对过。
    const fp = b.shortCode || fpShortCode(b.fingerprint);
    return `<span class="bm-chip" data-addr="${esc(b.addr)}" role="button" tabindex="0" title="${esc(fp ? `${b.addr} · ${fp}` : b.addr)}">
      ${b.pinned ? '<b class="bm-pin">★</b>' : ''}${esc(b.name || b.addr)}
      ${fp ? `<span class="mono bm-fp">${esc(fp)}</span>` : ''}
      <button type="button" class="bm-x" data-remove="${esc(b.addr)}" aria-label="${esc(t('send.bmRemoveAria'))}">×</button>
    </span>`;
  }).join('');
  list.querySelectorAll('.bm-chip').forEach(el => {
    const go = () => {
      $('manualAddr').value = el.dataset.addr;
      connectManual();
    };
    el.addEventListener('click', e => {
      if (e.target.closest('.bm-x')) return;
      go();
    });
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  });
  list.querySelectorAll('.bm-x').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      try { await api.removeBookmark(btn.dataset.remove); await loadBookmarks(); }
      catch (err) { toast(t('send.bmRemoveFailed', { msg: errText(err) })); }
    });
  });
}

// ─── 手机互传 ───

// —— 跨模块写入用的 setter（ES live binding 只允许声明处赋值）——
export function setDevGroupFilter(v) { devGroupFilter = v; }
export function setDevLimit(v) { devLimit = v; }
export function setDevQuery(v) { devQuery = v; }
