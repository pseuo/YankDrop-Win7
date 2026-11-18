import { api, events, isWails, waitForRuntime, onFileDrop } from './wails.js';
import * as Runtime from '@wailsio/runtime';
import { t, applyI18n, getLang, setLang } from './i18n.js';
import { esc, normalizeRaw, isPort, isIPv4, parseAddr, hasHost, humanBytes, humanEta, fmtRecordTime } from './util.js';
import QRCode from 'qrcode';

const $ = (id) => document.getElementById(id);
const ICON = {
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  laptop:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/></svg>',
  server:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
  check:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  arrow:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  file:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>',
};

// ─── 运行态 ───
let devices = [];
let selectedAddr = '';
let selectedName = ''; // 当前目标的显示名；手动直连时就是 IP:端口
let multiMode = false;        // 多选模式：点设备是「勾选」而不是「换目标」
let picked = new Set();       // 多选模式下已勾选的 addr
// 待传清单持久化：崩溃 / 重启后仍能恢复上次选好的文件（复用本地存储，
// 文件本身不落库，只记 name/path/size——路径失效时发送会给出明确错误）。
const QUEUE_STORE_KEY = 'yankdrop.preview.queue';
function loadQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_STORE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(f => f && typeof f.path === 'string') : [];
  } catch { return []; }
}
function persistQueue() {
  try { localStorage.setItem(QUEUE_STORE_KEY, JSON.stringify(queued)); } catch { /* 隐私模式忽略 */ }
}
let queued = loadQueue();
let recQuery = '';      // 记录页搜索词
let recFilter = 'all';  // all / send / recv / fail
let bookmarks = [];     // 地址簿
let shareState = null;  // 手机互传状态
let settings = {
  deviceName: '', destDir: '', theme: 'auto', glass: 'full', autostart: false,
  preferredInterface: '', conflictPolicy: 'rename', minimizeToTray: true,
  notifyOnReceive: true, serverUrl: '', listenPort: 0, requireConfirm: false,
  maxReceiveMB: 0, cleanupDays: 7, language: 'zh',
  trustedOnly: false, dailyQuotaMB: 0, speedLimitMBps: 0, lanShareEnabled: false,
  hotkeyEnabled: false, autoUpdate: false, perDeviceDir: false, dedupOnReceive: false,
  openFolderOnReceive: false, maxConcurrentRecv: 1, transferPassphrase: '',
};
let appInfo = { version: '', protocol: '1', shortCode: '', fingerprint: '' };
let records = []; // HistoryDTO[]，来自后端持久化
let interfaces = [];
let receiving = false;
let lastReceiveState = null;  // 语言切换时用它重画收件页
// 传输任务表：taskId → {direction, name, peer, percent, done, total, state}。
// 旧版只有一个 activeTransfer，群发时会被「上一台的 done」提前标成完成。
const tasks = new Map();
let batchFailed = 0;    // 本批次失败数，用于决定要不要清空待传清单
let batchTargets = 0;   // 本批次目标台数，用于决定要不要逐台弹提示

/**
 * runningSends 直接从任务表算「还有几台在发」。
 *
 * 旧版用一个计数器 +1/-1。问题在于它完全依赖 done 事件必达：只要丢一条
 * （后端提前 return、窗口重载、某一台卡住），计数器就永远大于 0，发送按钮
 * 从此变灰、点不动，而界面上没有任何「正在传输」的迹象可以解释这件事。
 * 从状态派生就不会漂移——状态没了，计数自然归零。
 */
function runningSends() {
  let n = 0;
  tasks.forEach(x => {
    if (x.direction !== 'recv' && x.state === 'running') n++;
  });
  return n;
}
let currentIncoming = null;   // 正在等待决定的投递
let incomingTimer = null;

// ─── 主题 / 玻璃 ───
// 主题令牌必须落在 <html> 上，不能只挂 .stage：body 的 color、以及一堆
// 从根继承颜色的文本（标题、品牌、投放区 h3）都按 :root 的令牌解析，
// 只给 .stage 换主题会让这些字停在深色令牌里 —— 白底白字，直接看不见。
function applyTheme(theme) {
  const real = theme === 'auto'
    ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : theme;
  document.documentElement.dataset.theme = real;
  const stage = $('stage');
  if (stage) stage.dataset.theme = real; // 兼容只在 .stage 上取值的旧选择器
}
function applyPlatform() {
  const p = (navigator.platform || navigator.userAgent).toLowerCase();
  document.body.dataset.platform = p.includes('mac') ? 'darwin' : p.includes('win') ? 'windows' : 'linux';
}

// ─── 设备 ───
function isPicked(addr) {
  return multiMode ? picked.has(addr) : selectedAddr === addr;
}

// refreshMulti 更新「多选 · 已选 N」标签。勾选设备时也必须调它，
// 否则卡片高亮了、标签还停在「已选 0」（冒烟测试抓到的真实问题）。
function refreshMulti() {
  if (!$('multiLabel')) return;
  $('multiLabel').textContent = multiMode ? t('send.multi', { n: picked.size }) : t('send.single');
  $('btnMulti').classList.toggle('active', multiMode);
}

let focusedAddr = '';

// ─── 设备列表：搜索 + 分批渲染 ───
// 办公网、公共 Wi-Fi、宿舍整层楼，mDNS 一次能报回上百台。全量画出来有两个后果：
// 一是 DOM 重绘变慢（每次发现事件都重建一遍），二是投放区被顶到三屏之外。
// 所以：默认只画 24 行，其余按需追加；上面给一个搜索框，按名字/IP/指纹过滤；
// 设备集合没变时直接跳过重绘，滚动位置也一并保住。
let devQuery = '';
let devLimit = 24;
let devSig = '';
const DEV_PAGE = 48;

function devMatches(d, q) {
  if (!q) return true;
  return String(d.name || '').toLowerCase().includes(q)
      || String(d.id || '').toLowerCase().includes(q)
      || String(d.fingerprint || '').toLowerCase().includes(q);
}

// 排序：版本不兼容的沉底，其余按名字排（中文按拼音）。
// 顺序必须稳定——点一下设备整张列表跳动，比排得不好看更糟。
function sortDevices(list) {
  return list.slice().sort((a, b) => {
    const ra = a.compatible ? 0 : 1, rb = b.compatible ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
  });
}

function renderDevices(force) {
  const box = $('devices');
  if (!box) return;
  const active = document.activeElement;
  if (active && active.classList?.contains('device')) focusedAddr = active.dataset.addr;

  // 超过 8 台才启用面板内滚动；小网里 3~5 台就该一眼看全，不该出现内层滚动条
  box.classList.toggle('many', devices.length > 8);

  const q = devQuery.trim().toLowerCase();
  const matched = sortDevices(devices.filter(d => devMatches(d, q)));
  const shown = matched.slice(0, devLimit);

  // 签名：设备集合 / 搜索词 / 上额 / 选中态，任何一个变了才重绘
  const sig = [
    devices.map(d => `${d.id}|${d.name}|${d.alias || ''}|${d.activity || ''}|${d.transferCount || 0}|${d.compatible ? 1 : 0}|${d.trusted ? 1 : 0}`).join(','),
    q, devLimit, selectedAddr, multiMode ? 'm' : 's', [...picked].sort().join('|'),
  ].join('#');
  if (!force && sig === devSig) return;
  devSig = sig;

  // 顶部计数：默认报总数，搜索时变成「匹配 x / 共 y 台」
  const countEl = $('deviceCount');
  if (countEl) {
    if (!devices.length) countEl.textContent = t('send.countWaiting');
    else if (q) countEl.textContent = t('send.match', { shown: matched.length, total: devices.length });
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
    box.innerHTML = `<div class="empty-devices">${t('send.empty')}</div>`;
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
    const act = d.activity || 'cold';
    const actTip = esc(t('send.activity.' + act));
    const actDot = `<span class="dev-activity act-${esc(act)}" title="${actTip}"><span class="dot"></span>${actTip}</span>`;
    const transferTag = (d.transferCount || 0) > 0 ? `<span class="dev-xfer" title="${esc(t('send.transferCountTip', { n: d.transferCount }))}">${esc(t('send.transferCount', { n: d.transferCount }))}</span>` : '';
    const renameBtn = fp ? `<button class="dev-rename" type="button" data-rename="${esc(d.id)}" title="${esc(t('send.renameTip'))}" aria-label="${esc(t('send.renameTip'))}">✎</button>` : '';
    return `<div class="device ${on ? 'selected' : ''}" data-addr="${esc(d.id)}" tabindex="0" role="button" aria-pressed="${on}">
      <div class="dev-icon">${ICON[iconKey]}</div>
      <div class="dev-main">
        <div class="dev-name">${esc(shownName)}${aliasTag}${d.trusted ? `<span class="trusted-dot" title="${esc(t('send.trustedTip'))}">${esc(t('send.trusted'))}</span>` : ''}</div>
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
    });
  });
}

function selectDevice(addr) {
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
  selectedAddr = addr;
  selectedName = d ? d.name : '';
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
function connectManual() {
  const raw = $('manualAddr').value.trim();
  const addr = parseAddr(raw);
  if (!addr) {
    toast(hasHost(raw) ? t('send.addrNoPort') : t('send.addrInvalid'));
    return;
  }
  if (multiMode) {
    multiMode = false; picked.clear(); renderDevices();
    window.updateMultiUI?.();
  }
  // 把粘进来的一大段回填成干净地址：用户能立刻看见「到底用的是哪个地址」。
  $('manualAddr').value = addr;
  selectedAddr = addr;
  selectedName = addr;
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
function mergeQueue(list) {
  const seen = new Set(queued.map(f => f.path));
  let added = 0;
  for (const f of list) {
    if (!f || !f.path || seen.has(f.path)) continue;
    seen.add(f.path);
    queued.push(f);
    added++;
  }
  return added;
}

function renderQueue() {
  persistQueue();
  if (!queued.length) {
    $('queue').classList.remove('show');
    updateSendCta();
    return;
  }
  $('queue').classList.add('show');
  $('queueItems').innerHTML = queued.map((f, i) => `
    <div class="queue-item">
      <div class="file-ic">${ICON.file}</div>
      <div class="file-meta"><div class="file-name">${esc(f.name)}</div><div class="file-size">${humanBytes(f.size)}</div></div>
      <span class="mode-chip mode-lan">${ICON.arrow}${esc(t('send.lanChip'))}</span>
      <button class="queue-x" type="button" data-idx="${i}" aria-label="${esc(t('queue.removeAria'))}">×</button>
    </div>`).join('');
  $('queueItems').querySelectorAll('.queue-x').forEach(b => {
    b.addEventListener('click', () => {
      queued.splice(Number(b.dataset.idx), 1);
      renderQueue();
    });
  });
  const total = queued.reduce((s, f) => s + (f.size || 0), 0);
  $('queueMeta').textContent = t('send.queueMeta', { n: queued.length, size: humanBytes(total) });
  updateSendCta();
}

function targets() {
  if (multiMode) {
    return [...picked].map(addr => {
      const d = devices.find(x => x.id === addr);
      return { addr, name: d ? d.name : addr, fingerprint: d?.fingerprint || '' };
    });
  }
  if (!selectedAddr) return [];
  const d = devices.find(x => x.id === selectedAddr);
  return [{ addr: selectedAddr, name: selectedName || selectedAddr, fingerprint: d?.fingerprint || '' }];
}

function updateSendCta() {
  const list = targets();
  const label = $('sendTarget');
  if (multiMode && list.length) {
    label.textContent = t('send.targetMulti', { n: list.length });
  } else if (multiMode) {
    label.textContent = t('send.targetMultiEmpty');
  } else {
    label.textContent = selectedName || (selectedAddr ? selectedAddr : t('send.targetPlaceholder'));
  }
  // 批次进行中禁用：否则连点两下会起两笔，进度会互相盖。
  $('sendCta').disabled = !list.length || queued.length === 0 || runningSends() > 0;
}

// ─── 传输 ───
/**
 * errText 把后端错误翻成当前语言。
 *
 * 后端约定：Error() 返回 "yd:<code>" 或 "yd:<code>|<detail>"。
 * 校验类错误只给码（前端翻译），传输层的技术细节（对端原话、系统调用）
 * 放在 detail 里原样附上——那句话本来就该给排障的人看，硬翻反而丢信息。
 */
function errText(err) {
  const raw = String(err?.message ?? err ?? '');
  const m = raw.match(/yd:([a-z0-9-]+)(?:\|([\s\S]*))?/);
  if (!m) return raw;
  const base = t('err.' + m[1]);
  const detail = m[2] ? m[2].trim() : '';
  // 未翻译时 t() 会回落成 key 本身，此时宁可显示原始错误。
  const head = base === 'err.' + m[1] ? raw : base;
  return detail ? `${head} · ${detail}` : head;
}

// ─── 传输任务 ───
function upsertTask(id, patch) {
  const cur = tasks.get(id) || {
    id, direction: 'send', name: '', peer: '', percent: 0,
    done: 0, total: 0, count: 0, state: 'running',
  };
  Object.assign(cur, patch || {});
  tasks.set(id, cur);
  return cur;
}

/**
 * 任务行用增量更新，而不是每次重建 innerHTML。
 *
 * 两个原因：进度事件每 120ms 就来一条，多设备并发时是「任务数 × 8 条/秒」，
 * 整块重建会让进度条的 CSS transition 每帧从头开始（看起来一跳一跳）；
 * 而且重建会把焦点、文本选择一起清掉，用户点进任务行想做点什么时会被踢出去。
 * 这里只改变化的那几个节点。
 */
const taskEls = new Map();

const ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10-6.5a1 1 0 0 0 0-1.72l-10-6.5A1 1 0 0 0 8 5.5z"/></svg>';

function makeTaskRow(id, dir) {
  const row = document.createElement('div');
  row.className = 'task';
  row.dataset.state = 'running';
  row.dataset.dir = dir;
  row.innerHTML = `<div class="task-top">
      <div class="file-ic">${ICON.file}</div>
      <div class="task-meta">
        <div class="task-name"></div>
        <div class="task-sub"></div>
      </div>
      <button class="task-pause" type="button" hidden>${ICON_PAUSE}</button>
      <div class="task-side">
        <div class="task-pct"></div>
        <div class="task-rate"></div>
      </div>
    </div>
    <div class="progress"><div class="progress-fill striped"></div></div>`;

  const pause = row.querySelector('.task-pause');
  pause.addEventListener('click', async (e) => {
    e.stopPropagation();
    const cur = tasks.get(id);
    if (!cur || cur.direction === 'recv') return;
    const wantPause = cur.state !== 'paused';
    try {
      await api.pauseTransfer(id, wantPause);
    } catch (err) {
      toast(errText(err));
      return;
    }
    // 本地立刻改状态：等后端事件回来会让按钮有一拍延迟，手感很差。
    cur.state = wantPause ? 'paused' : 'running';
    cur.verifying = false;
    renderTasks();
    updateSendCta();
  });

  return {
    row,
    pause,
    name: row.querySelector('.task-name'),
    sub: row.querySelector('.task-sub'),
    pct: row.querySelector('.task-pct'),
    rate: row.querySelector('.task-rate'),
    fill: row.querySelector('.progress-fill'),
  };
}

// humanEta 把剩余秒数说成人话；超过 1 小时就不显示（没意义）。
// humanEta 已拆到 ./util.js

function renderTasks() {
  const box = $('taskList');
  const card = $('transferCard');
  if (!tasks.size) {
    card.classList.remove('show');
    box.innerHTML = '';
    taskEls.clear();
    $('tcCount').textContent = '';
    return;
  }
  card.classList.add('show');
  // 暂停中的也算「进行中」：否则卡片标题会突然变成「传输任务」光秃秃一句，
  // 看起来像什么都没有在跑，而实际上还挂着一笔。
  const running = [...tasks.values()].filter(x => x.state === 'running' || x.state === 'paused').length;
  $('tcCount').textContent = running > 0 ? ` · ${t('transfer.runningCount', { n: running })}` : '';

  const seen = new Set();
  tasks.forEach((x, id) => {
    seen.add(id);
    const dir = x.direction === 'recv' ? 'recv' : 'send';
    let el = taskEls.get(id);
    if (!el) {
      el = makeTaskRow(id, dir);
      taskEls.set(id, el);
      box.appendChild(el.row);
    }
    const pct = Math.max(0, Math.min(100, x.percent || 0));
    const sub = x.state === 'done' ? t('transfer.taskDone')
      : x.state === 'failed' ? (x.error ? errText({ message: x.error }) : t('transfer.taskFailed'))
      : x.state === 'paused' ? t('transfer.paused')
      : x.state === 'canceled' ? t('transfer.taskCanceled')
      : x.verifying ? t('transfer.verifying', { done: humanBytes(x.done), total: humanBytes(x.total) })
      : (x.total ? t('transfer.taskMeta', { done: humanBytes(x.done), total: humanBytes(x.total), count: x.count || 0 })
                 : t('transfer.taskQueued'));

    el.row.dataset.state = x.state;
    el.row.dataset.dir = dir;
    el.name.textContent = x.name || t('transfer.name');
    el.sub.textContent = `${x.peer || t('transfer.peerUnknown')} · ${sub}`;
    el.pct.textContent = `${Math.floor(pct)}%`;
    el.fill.style.width = `${pct}%`;
    el.fill.classList.toggle('striped', x.state === 'running');

    // 速度和剩余时间：进度条只说明「到哪了」，而用户真正想知道的是「还要多久」。
    // 校验阶段读的是本地磁盘、不走网络，这时候报「速度」是假的，直接留空。
    if (x.state === 'running' && x.rate > 0 && !x.verifying) {
      const eta = x.total > x.done ? humanEta((x.total - x.done) / x.rate) : '';
      el.rate.textContent = eta
        ? `${humanBytes(x.rate)}/s · ${t('transfer.eta', { eta })}`
        : `${humanBytes(x.rate)}/s`;
    } else {
      el.rate.textContent = '';
    }

    const canPause = dir === 'send' && (x.state === 'running' || x.state === 'paused');
    el.pause.hidden = !canPause;
    if (canPause) {
      el.pause.innerHTML = x.state === 'paused' ? ICON_PLAY : ICON_PAUSE;
      el.pause.setAttribute('aria-label', t(x.state === 'paused' ? 'transfer.resume' : 'transfer.pause'));
      el.pause.dataset.paused = x.state === 'paused' ? '1' : '';
    }
  });

  // 已结束并被移除的任务（3 秒后 cleanup）在这里真正从 DOM 摘掉。
  taskEls.forEach((el, id) => {
    if (!seen.has(id)) {
      el.row.remove();
      taskEls.delete(id);
    }
  });
}

// batchQueuePaths 记录本批次发出时的待传清单快照（path 集合）。
// 批次成功后只清这些——传输期间用户拖进来的新文件绝不能陪葬。
let batchQueuePaths = new Set();

function onTaskStart(dto) {
  if (!dto || !dto.taskId) return;
  if (dto.direction !== 'recv') {
    // 一次点击只应产生一个批次；后端也会拒绝并发批次，这里加个保险。
    // 第一个 start 到达时清零本批次的统计，并快照待传清单。
    if (runningSends() === 0) {
      batchFailed = 0;
      batchTargets = 0;
      batchQueuePaths = new Set(queued.map(f => f.path));
    }
    batchTargets++;
    updateSendCta();
  }
  upsertTask(dto.taskId, {
    direction: dto.direction || 'send',
    peer: dto.peerName || dto.peer || '',
    count: dto.fileCount || 0,
    total: dto.totalBytes || 0,
    state: 'running',
  });
  renderTasks();
}

// applyProgress 只更新数据，不碰 DOM——批量事件里 N 帧最后只渲染一次。
// TERMINAL_STATES 是任务的收尾状态：一旦进入，任何后续事件都不能把它拉回 running。
// 进度帧与 done 事件之间存在真实竞态（后端 done 已发、最后一帧还在跨桥路上），
// 不设防的话终态任务会被复活成 running——发送按钮永久禁用、任务行永不清理。
const TERMINAL_STATES = new Set(['done', 'failed', 'canceled']);

function applyProgress(p) {
  if (!p || !p.taskId) return;
  const t0 = upsertTask(p.taskId, { direction: p.direction || 'send' });
  upsertTask(p.taskId, {
    name: p.fileName || t0.name,
    peer: p.peerName || t0.peer,
    // 终态任务不更新数字：进度条/速率停在结果状态，不被迟到帧改写
    percent: TERMINAL_STATES.has(t0.state) ? t0.percent : (p.percent || 0),
    done: TERMINAL_STATES.has(t0.state) ? t0.done : (p.bytesDone || 0),
    total: t0.total || p.bytesTotal || 0,
    rate: TERMINAL_STATES.has(t0.state) ? 0 : (p.rate || 0),
    verifying: !TERMINAL_STATES.has(t0.state) && !!p.verifying,
    // 终态 > 暂停 > 运行：暂停保护沿用旧逻辑，终态保护是这一轮补的。
    state: TERMINAL_STATES.has(t0.state) ? t0.state
      : t0.state === 'paused' ? 'paused' : 'running',
  });
}

function onTaskProgress(p) {
  applyProgress(p);
  renderTasks();
}

/**
 * onTaskProgressBatch 处理「一次事件带多笔任务最新进度」的批量帧。
 *
 * Go 侧每 100ms 合并一次，帧数不再随并发设备数增长。这里的做法是先把所有
 * 帧灌进任务表，最后统一渲染一次——10 台设备同时传，DOM 也只动一遍。
 */
function onTaskProgressBatch(list) {
  if (!Array.isArray(list) || !list.length) return;
  list.forEach(applyProgress);
  renderTasks();
}

function onTaskDone(r) {
  if (!r || !r.taskId) {
    // 兜底：没有任务号的老事件（理论上不会出现），按最后一条任务收尾。
    const last = [...tasks.keys()].pop();
    if (last) onTaskDone({ ...r, taskId: last });
    return;
  }
  const cur = upsertTask(r.taskId, {});
  const canceled = /yd:canceled/.test(r.error || '');
  upsertTask(r.taskId, {
    state: r.ok ? 'done' : canceled ? 'canceled' : 'failed',
    percent: r.ok ? 100 : cur.percent,
    error: r.error || '',
    peer: r.peerName || cur.peer,
  });

  if (r.direction === 'send') {
    if (!r.ok) batchFailed++;
    // 这一条已经标成 done/failed，所以 0 就是「整批结束」。
    if (runningSends() === 0) {
      // 全部成功才清空待传清单，失败时保留，方便直接重试。
      // 只清「本批次发出时快照到的那些」：传输期间拖进来的新文件是
      // 下一步要做的事，批次结束把它们一起丢掉是旧版的真实事故。
      if (batchFailed === 0 && batchQueuePaths.size) {
        queued = queued.filter(f => !batchQueuePaths.has(f.path));
        renderQueue();
      }
      batchQueuePaths = new Set();
      updateSendCta();
      // 群发时逐台「已发送」会刷出 3~5 条重叠的 toast，
      // 真正的结论由后端 endSendBatch 给一句；这里只保留单台的提示。
      batchTargets = 0;
    }
  }

  if (!r.ok) {
    if (!canceled) toast(t('transfer.failed', { msg: errText({ message: r.error }) }));
  } else if (r.direction === 'recv') {
    if (r.texts?.length) toast(t('transfer.recvText'));
    else if (r.fileCount > 1) toast(t('transfer.recvMany', { n: r.fileCount }));
    else toast(r.verified ? t('transfer.recvOneOk') : t('transfer.recvOneUnverified'));
  } else if (batchTargets <= 1) {
    // 群发时逐台弹「已发送」会叠出好几条互相盖住的 toast，结论交给批次总结。
    toast(r.verified ? t('transfer.sentOk') : t('transfer.sentUnverified'));
  }

  renderTasks();
  scheduleHistoryRefresh();
  // 完成后留 3 秒让人看见结果，再收掉这一行；同批次还有其他任务时不动。
  setTimeout(() => {
    const cur2 = tasks.get(r.taskId);
    if (cur2 && cur2.state !== 'running') {
      tasks.delete(r.taskId);
      renderTasks();
    }
  }, 3000);
}

/**
 * scheduleHistoryRefresh 把「拉一次记录」合并成一帧内的单次请求。
 *
 * 旧版每笔传输结束会触发**两次**全量拉取：onTaskDone 自己调一次，
 * records:changed 事件再调一次——同一条记录被读两遍、列表重渲染两遍。
 * 现在统一走节流入口：同一批事件（done + records:changed）只拉一次。
 */
let historyRefreshQueued = false;
function scheduleHistoryRefresh() {
  if (historyRefreshQueued) return;
  historyRefreshQueued = true;
  requestAnimationFrame(() => {
    historyRefreshQueued = false;
    loadHistory();
  });
}

// ─── 记录（本机持久化 JSONL） ───
// fmtRecordTime 已拆到 ./util.js
async function loadHistory() {
  try {
    records = (await api.listHistory()) || [];
    renderRecords();
  } catch (e) { console.warn('loadHistory', e); }
}
/**
 * filteredRecords 按搜索词与方向过滤。
 *
 * 记录上限 2000 条，「上周那个文件发给谁了」靠肉眼翻不现实；
 * 过滤只在前端做（数据本来就全在内存里），不再往后端要一个查询接口。
 */
function filteredRecords() {
  const q = (recQuery || '').trim().toLowerCase();
  return records.filter(r => {
    if (recFilter === 'send' && r.direction !== 'send') return false;
    if (recFilter === 'recv' && r.direction !== 'recv') return false;
    if (recFilter === 'fail' && r.ok) return false;
    if (!q) return true;
    const hay = [r.fileName, r.peer, r.dest, r.error, ...(r.paths || [])].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function renderRecords() {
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
async function loadStats30() {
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
function fpShortCode(fp) {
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
const REC_ROW_H = 56;
let recRows = [];                        // 过滤后的记录（真实数据）
let recWin = { start: -1, end: -1 };     // 当前窗口，用于避免重复渲染

function ensureRecShell() {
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

function recRowHTML(r, idx) {
  const send = r.direction === 'send';
  const stCls = r.ok ? 'st-done' : 'st-fail';
  const stTxt = r.ok ? (r.verified ? t('records.stateDone') : t('records.stateDelivered')) : t('records.stateFailed');
  const dirTxt = send ? esc(t('records.dirSend', { peer: r.peer || t('transfer.peer') })) : esc(t('records.dirRecv'));
  const dirChip = send ? 'mode-lan' : 'mode-pah';
  const sub = (r.fileCount > 1 ? t('records.countFiles', { n: r.fileCount }) : '') + humanBytes(r.totalBytes || 0);
  const first = (r.paths && r.paths[0]) || r.dest || '';
  return `<div class="rec-row" data-idx="${idx}">
    <div class="rec-file"><div class="file-ic">${ICON.file}</div><div><div class="rec-name">${esc(r.fileName || t('records.fileFallback'))}</div><div class="rec-size">${esc(sub)}</div></div></div>
    <div><span class="mode-chip ${dirChip}">${ICON.arrow}${dirTxt}</span></div>
    <div><span class="status-tag ${stCls}"><span class="dot" style="background:currentColor"></span>${esc(stTxt)}</span></div>
    <div class="rec-time">${fmtRecordTime(r.time)}</div>
    <div class="rec-actions">
      ${first ? `<button type="button" data-act="reveal" data-path="${esc(first)}" title="${esc(t('records.actRevealTip'))}">${esc(t('records.actReveal'))}</button>` : ''}
      ${first ? `<button type="button" data-act="copy" data-path="${esc(first)}" title="${esc(t('records.actCopyTip'))}">${esc(t('records.actCopy'))}</button>` : ''}
      ${r.paths?.length ? `<button type="button" data-act="resend" data-idx="${idx}" title="${esc(t('records.actResendTip'))}">${esc(t('records.actResend'))}</button>` : ''}
    </div>
  </div>`;
}

function renderRecWindow(force) {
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
let recActionsBound = false;
function bindRecActions() {
  if (recActionsBound) return;
  recActionsBound = true;
  $('recordsTable').addEventListener('click', async (e) => {
    const btn = e.target.closest('.rec-actions button');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    if (act === 'reveal') {
      try { await api.revealPath(btn.dataset.path); } catch (err) { toast(t('records.revealFailed', { msg: errText(err) })); }
      return;
    }
    if (act === 'copy') {
      try { await api.copyText(btn.dataset.path); toast(t('records.pathCopied')); } catch (err) { toast(t('records.copyFailed', { msg: errText(err) })); }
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
        switchView('send');
        toast(t('queue.resend', { n: files.length }));
      } catch (err) { toast(t('queue.prepFailed', { msg: errText(err) })); }
    }
  });
}

// ─── 设置 ───
// 把 settings 同步到所有相关 UI。load 与 save 共用，保证「改了立刻能看到」。
function applySettingsToUI() {
  const name = settings.deviceName || '';
  applyTheme(settings.theme);
  $('stage').dataset.glass = settings.glass;
  $('selfName').textContent = name || t('settings.unnamed');
  $('selfAvatar').textContent = (name || 'Y')[0].toUpperCase();
  $('setDeviceName').value = name;
  $('setDest').textContent = settings.destDir || '—';
  $('riName').textContent = name || '—';
  $('riDest').textContent = settings.destDir || '—';
  // 同名冲突策略 / 常驻开关
  const conflict = settings.conflictPolicy || 'rename';
  document.querySelectorAll('#conflictSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.conflict === conflict));
  setToggle('setTray', !!settings.minimizeToTray);
  setToggle('setNotify', !!settings.notifyOnReceive);
  setToggle('setAutostart', !!settings.autostart);
  setToggle('setConfirm', !!settings.requireConfirm);
  setToggle('setTrustedOnly', !!settings.trustedOnly);
  setToggle('setHotkey', !!settings.hotkeyEnabled);
  setToggle('setAutoUpdate', !!settings.autoUpdate);
  setToggle('setLanShare', !!settings.lanShareEnabled);
  setToggle('setPerDeviceDir', !!settings.perDeviceDir);
  setToggle('setDedup', !!settings.dedupOnReceive);
  setToggle('setOpenFolderOnReceive', !!settings.openFolderOnReceive);
  if ($('setMaxConc')) $('setMaxConc').value = String(settings.maxConcurrentRecv || 1);
  // 口令输入框：正在输入时不回写（否则 saveSettings → applySettingsToUI 会清掉正在敲的字）。
  const passInput = $('setPassphrase');
  if (passInput && document.activeElement !== passInput) passInput.value = settings.transferPassphrase || '';
  if ($('setQuota')) $('setQuota').value = String(settings.dailyQuotaMB || 0);
  if ($('setSpeed')) $('setSpeed').value = String(settings.speedLimitMBps || 0);
  if ($('setPort')) $('setPort').value = String(settings.listenPort || 0);
  if ($('setMaxMB')) $('setMaxMB').value = String(settings.maxReceiveMB || 0);
  if ($('cleanupDays')) $('cleanupDays').value = String(settings.cleanupDays || 0);
  if ($('setFp')) $('setFp').textContent = appInfo.shortCode || '—';
  // 网卡下拉：优先显示用户选择，否则「自动」。
  const sel = $('setInterface');
  if (sel) {
    const want = settings.preferredInterface || '';
    if (![...sel.options].some(o => o.value === want) && want) {
      const opt = document.createElement('option');
      opt.value = want; opt.textContent = t('settings.nicCurrent', { name: want });
      sel.appendChild(opt);
    }
    sel.value = want;
  }
  document.querySelectorAll('#langSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.lang === (settings.language || 'zh')));
  document.querySelectorAll('#themeSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.theme === settings.theme));
  document.querySelectorAll('#glassSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.glass === settings.glass));
  const serverInput = $('setServerUrl');
  if (serverInput) serverInput.value = settings.serverUrl || '';
}

function setToggle(id, on) {
  const el = $(id);
  if (el) el.setAttribute('aria-checked', on ? 'true' : 'false');
}

async function loadSettings() {
  try {
    settings = await api.getSettings();
    applySettingsToUI();
  } catch (e) { console.warn('loadSettings', e); }
}

async function loadInterfaces() {
  try {
    interfaces = (await api.listInterfaces()) || [];
    const sel = $('setInterface');
    if (!sel) return;
    // 保留「自动」+ 当前用户选择，重建其余选项。
    const current = settings.preferredInterface || '';
    sel.innerHTML = `<option value="">${esc(t('settings.nicAuto'))}</option>`;
    interfaces.forEach(iface => {
      const opt = document.createElement('option');
      opt.value = iface.name;
      opt.textContent = `${iface.name} · ${iface.ip}${iface.virtual ? t('settings.nicVirtual') : ''}`;
      sel.appendChild(opt);
    });
    sel.value = current;
  } catch (e) { console.warn('loadInterfaces', e); }
}

async function loadTrusted() {
  try {
    const list = (await api.listTrusted()) || [];
    const box = $('trustedList');
    if (!box) return;
    if (!list.length) { box.innerHTML = `<span class="muted">${esc(t('settings.trustedNone'))}</span>`; return; }
    box.innerHTML = list.map(t2 => `
      <div class="trusted-item">
        <span class="trusted-name">${esc(t2.name || t('settings.trustedUnknown'))}</span>
        <span class="mono trusted-fp">${esc(t2.shortCode)}</span>
        <button type="button" class="trusted-x" data-fp="${esc(t2.fingerprint)}" aria-label="${esc(t('settings.removeAria'))}">×</button>
      </div>`).join('');
    box.querySelectorAll('.trusted-x').forEach(b => {
      b.addEventListener('click', async () => {
        try { await api.forgetTrusted(b.dataset.fp); toast(t('settings.trustedRemoved')); loadTrusted(); }
        catch (e) { toast(t('settings.removeFailed', { msg: e?.message || e })); }
      });
    });
  } catch (e) { console.warn('loadTrusted', e); }
}

async function saveSettings(patch) {
  const prevName = settings.deviceName;
  Object.assign(settings, patch);
  // 先即时更新界面，再持久化；后端失败时回滚显示并提示。
  applySettingsToUI();
  try {
    await api.setSettings(settings);
    // 设备名/端口变更会由后端重建广播，这里只提示结果。
    if (patch.deviceName !== undefined && patch.deviceName !== prevName && receiving) {
      toast(t('settings.nameUpdated'));
    }
    if (patch.listenPort !== undefined) {
      toast(patch.listenPort ? t('settings.portFixed', { port: patch.listenPort }) : t('settings.portAuto'));
    }
  } catch (e) {
    console.warn('saveSettings', e);
    toast(t('settings.saveFailed', { msg: e?.message || e }));
    try { settings = await api.getSettings(); applySettingsToUI(); } catch { /* 保持现状 */ }
  }
}

/**
 * 切换界面语言：先刷静态文案（setLang 内部做），再重画所有动态部分。
 *
 * 为什么必须整体重画而不是「让 t() 下次生效」：
 * 设备卡片、记录表、待传清单都是 innerHTML 生成的一次性快照，
 * 不重画就会一半英文一半中文，比不切语言更糟。
 */
function applyLanguage(lang) {
  setLang(lang);
  settings.language = getLang();
  applyI18n();
  refreshMulti();
  renderDevices(true); // 语言变了要强制重绘：行文案是 innerHTML 快照，跳不过签名检查
  renderQueue();
  renderRecords();
  renderTasks();
  renderBookmarks();
  renderChecks();
  updateSendCta();
  applySettingsToUI();
  if (lastReceiveState) applyReceiveState(lastReceiveState);
  loadInterfaces();
  loadTrusted();
  if (!$('inviteModal').hidden) openInviteModal(modalScene, modalPeer);
  if (currentIncoming) paintIncoming(currentIncoming);
}

// ─── Toast ───
let toastTimer;
function toast(msg) {
  $('toastMsg').textContent = msg;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2800);
}
// esc 已拆到 ./util.js

// 接收状态 → UI。事件推送与首屏主动拉取共用，确保自动开接收的状态不丢。
function applyReceiveState(s) {
  s = s || {};
  lastReceiveState = s;
  receiving = !!s.active;
  $('recvBadge').style.display = receiving ? '' : 'none';
  $('recvTitle').textContent = receiving ? t('recv.active') : t('recv.waiting');
  $('recvDesc').innerHTML = receiving
    ? t('recv.activeDesc', { name: esc(s.deviceName || ''), dest: esc(s.dest || '') })
    : t('recv.waitingDesc');
  const btn = $('recvToggle');
  btn.classList.toggle('on', receiving);
  btn.innerHTML = receiving
    ? `<span class="dot pulse"></span>${esc(t('recv.stop'))}`
    : `<span class="dot"></span>${esc(t('recv.start'))}`;
  if (s.ip) $('riIP').textContent = s.ip;
  if (s.port) $('riPort').textContent = String(s.port);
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
function closeIncoming() {
  $('incomingModal').hidden = true;
  clearInterval(incomingTimer);
  incomingTimer = null;
  currentIncoming = null;
}

// paintIncoming 只负责填文字，不碰倒计时——语言切换时会重调它。
function paintIncoming(dto) {
  const files = (dto.files || []).map(f => `<div class="in-file">${esc(f)}</div>`).join('');
  const more = dto.fileCount > (dto.files || []).length
    ? `<div class="in-file muted">${esc(t('incoming.more', { n: dto.fileCount - dto.files.length }))}</div>` : '';
  $('inTitle').textContent = t('incoming.title');
  $('inDesc').textContent = dto.hasText ? t('incoming.descText') : t('incoming.descFile');
  $('inFiles').innerHTML = files + more;
  $('inPeer').textContent = t('incoming.meta', {
    name: dto.peerName || t('transfer.peer'), n: dto.fileCount, size: humanBytes(dto.totalBytes),
  });
  $('inFp').textContent = dto.shortCode || '';
}

function showIncoming(dto) {
  currentIncoming = dto;
  paintIncoming(dto);
  $('inRemember').checked = true;
  $('incomingModal').hidden = false;

  let left = Number(dto.expiresIn) || 120;
  const tick = () => {
    $('inCountdown').textContent = t('incoming.countdown', { n: left });
    if (left-- <= 0) {
      closeIncoming();
    }
  };
  tick();
  clearInterval(incomingTimer);
  incomingTimer = setInterval(tick, 1000);
}

async function respondIncoming(accept) {
  const dto = currentIncoming;
  if (!dto) return;
  const remember = !!$('inRemember')?.checked;
  closeIncoming();
  try { await api.respondIncoming(dto.id, accept, remember); }
  catch (e) { toast(t('incoming.respondFailed', { msg: e?.message || e })); }
}

// ─── 邀请同事 / 发他新版 / 更新 ───
// 弹层有两种场景：
//  - invite：邀请同事装机。有服务地址 → 二维码指向下载页；无 → 引导直传安装包。
//  - upgrade：对方版本/协议不一致。目标设备固定为对方，突出「直传安装包」。
let modalScene = 'invite';
let modalPeer = null; // upgrade 场景下的对方 PeerDTO

function invUrl() {
  const s = (settings.serverUrl || '').trim().replace(/\/+$/, '');
  return s ? `${s}/download` : '';
}

async function openInviteModal(scene, peer) {
  modalScene = scene;
  modalPeer = peer || null;
  const url = invUrl();
  const modal = $('inviteModal');

  $('imVersions').hidden = scene !== 'upgrade';
  $('imSend').hidden = scene !== 'upgrade';
  $('imPeerLabel').textContent = t('invite.peer');
  $('imSelfLabel').textContent = t('invite.self');

  if (scene === 'upgrade') {
    const peerVer = peer?.appVersion
      || (peer?.version ? t('invite.peerProtocol', { v: peer.version }) : t('invite.peerUnknown'));
    $('imTitle').textContent = t('invite.upgradeTitle');
    $('imDesc').textContent = t('invite.upgradeDesc');
    $('imPeerVer').textContent = peerVer || t('invite.peerOld');
    // 版本号来自后端（GetAppInfo），不再在前端硬编码，避免两处漂移。
    $('imSelfVer').textContent = t('invite.selfVer', {
      v: appInfo.version || '—', p: appInfo.protocol || '1',
    });
    $('imFoot').textContent = t('invite.upgradeFoot');
  } else {
    $('imTitle').textContent = t('invite.title');
    $('imDesc').textContent = t('invite.desc');
    $('imFoot').textContent = url ? t('invite.footWeb') : t('invite.footLan');
  }

  // 有服务地址才显示二维码/链接/打开按钮；纯局域网只留「直传安装包」。
  const showWeb = Boolean(url);
  $('imQr').hidden = !showWeb;
  $('imLink').hidden = !showWeb;
  $('imOpen').hidden = !showWeb;
  $('imCopy').hidden = !showWeb;
  if (showWeb) {
    $('imLink').textContent = url;
    try {
      const svg = await QRCode.toString(url, { type: 'svg', margin: 1, width: 150, color: { dark: '#0a0c0e', light: '#ffffff' } });
      $('imQr').innerHTML = svg;
    } catch { $('imQr').hidden = true; }
  }
  // 纯局域网的邀请场景没有下载页，把「直传安装包」显示出来当主操作。
  if (scene === 'invite' && !showWeb) {
    $('imSend').hidden = false;
    $('imSend').classList.add('primary');
  } else {
    $('imSend').classList.toggle('primary', scene === 'upgrade' && !showWeb);
  }
  modal.hidden = false;
}

function closeInviteModal() { $('inviteModal').hidden = true; }

async function copyInviteUrl() {
  const url = invUrl();
  if (!url) { toast(t('invite.noLink')); return; }
  try { await navigator.clipboard.writeText(url); toast(t('invite.copied')); }
  catch { toast(t('invite.copyFailed', { url })); }
}

async function sendInstaller() {
  // upgrade 场景目标是对方；invite 场景若用户已选设备也可用，否则让用户先选。
  let addr = modalPeer?.addr || modalPeer?.id;
  if (!addr) addr = selectedAddr;
  if (!addr) { toast(t('invite.pickPeer')); return; }
  closeInviteModal();
  try { await api.sendInstaller(addr); }
  catch (e) { toast(t('invite.sendFailed', { msg: e?.message || e })); }
}

function showUpdate(info) {
  if (!info || !info.hasUpdate) return;
  $('ubTitle').textContent = t('update.found', { latest: info.latestVersion, current: info.currentVersion });
  $('ubDesc').textContent = info.notes ? String(info.notes).split('\n')[0] : t('update.notesFallback');
  $('updateBanner').dataset.url = info.downloadPageUrl || info.downloadUrl || '';
  // 只有「有直接下载地址 + 服务端给了 sha256」时才给「立即升级」：
  // 没有摘要就自动替换，等于接受任何人在链路上换一个 exe。
  $('ubInstall').hidden = !(info.downloadUrl && info.sha256);
  $('updateBanner').hidden = false;
}

// ─── 视图切换 ───
let currentView = 'send';

function switchView(view) {
  currentView = view;
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('main').scrollTop = 0;
  // 切回记录页时视口变了（main 高度/位置），窗口要重算一次。
  if (view === 'records') requestAnimationFrame(() => renderRecWindow(true));
}

// ─── 事件绑定 ───
function bindEvents() {
  // 虚拟滚动：只在记录页且滚动停止后的一帧里重算窗口。
  let recScrollQueued = false;
  $('main').addEventListener('scroll', () => {
    if (recScrollQueued) return;
    recScrollQueued = true;
    requestAnimationFrame(() => {
      recScrollQueued = false;
      if (currentView === 'records') renderRecWindow(false);
    });
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (currentView === 'records') renderRecWindow(true);
  });

  events.onDevicesFound((list) => { devices = list || []; renderDevices(); });
  events.onSelfCheck?.((c) => appendCheck(c));
  events.onSelfCheckDone?.((list) => renderChecks(list || []));
  events.onTransferStart(onTaskStart);
  events.onTransferProgress(onTaskProgress);
  if (events.onTransferProgressBatch) events.onTransferProgressBatch(onTaskProgressBatch);
  events.onTransferDone(onTaskDone);
  events.onToast((msg) => toast(typeof msg === 'string' ? msg : JSON.stringify(msg)));
  events.onReceiveState(applyReceiveState);
  events.onAppStatus((s) => {
    if (s.state === 'ready') $('titlebarStatus').textContent = t('titlebar.ready');
    if (s.state === 'scanning') $('selfStatus').textContent = t('self.scanning');
  });
  events.onRecordsChanged(() => scheduleHistoryRefresh());
  events.onUpdateFound((info) => showUpdate(info));
  events.onIncoming((dto) => showIncoming(dto));
  events.onIncomingCanceled(() => { if (currentIncoming) closeIncoming(); });
  events.onOpenFiles(async (files) => {
    if (!Array.isArray(files) || !files.length) return;
    mergeQueue(files);
    renderQueue();
    switchView('send');
    toast(t('queue.dropped', { n: files.length }));
  });

  // 原生拖放：Wails 给的是绝对路径，交给后端 stat/递归展开。
  onFileDrop(async (paths) => {
    try {
      const files = await api.describePaths(paths);
      if (files?.length) {
        const added = mergeQueue(files);
        renderQueue();
        switchView('send');
        toast(added ? t('queue.added', { n: added }) : t('queue.exists'));
      }
    } catch (e) { toast(t('queue.dropFailed', { msg: e?.message || e })); }
  });

  // 方向键在设备间移动：设备卡有 tabindex=0、注释里早就写着「方向键导航」，
  // 但键盘上真的按下去之前它一直不存在——现在补上。焦点不在这张列表时，
  // ↑/↓ 都落到第一行；到头就停在边界，不会绕圈跳变。
  $('devices')?.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...$('devices').querySelectorAll('.device')];
    if (!rows.length) return;
    e.preventDefault();
    const idx = rows.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown'
      ? rows[Math.min(rows.length - 1, idx + 1)]
      : rows[Math.max(0, idx <= 0 ? 0 : idx - 1)];
    if (next && next !== document.activeElement) next.focus();
  });

  // 自检结果区用事件委托绑「添加防火墙规则」：流式追加的行是动态的，
  // 每渲染一次绑一遍会出现「点一次触发 N 次」的叠加绑定。
  $('checks')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-fix="firewall"]');
    if (!btn) return;
    btn.disabled = true;
    try {
      await api.addFirewallRule();
      toast(t('check.firewallAdded'));
      runSelfCheck();
    } catch (err) {
      toast(t('check.firewallFailed', { msg: errText(err) }));
      btn.disabled = false;
    }
  });

  // 弹层焦点陷阱：Tab 循环锁在弹层内，Esc 的处理已有；打开时焦点落进弹层、
  // 关闭时还给触发它的元素。四张弹层共用一个实现。
  ['inviteModal', 'incomingModal', 'shareModal', 'onboardModal'].forEach(id => {
    const modal = $(id);
    if (!modal) return;
    modal.addEventListener('keydown', e => {
      if (e.key !== 'Tab' || modal.hidden) return;
      const focusables = [...modal.querySelectorAll(
        'button:not([hidden]):not([disabled]), input:not([hidden]), select, textarea, a[href], [tabindex="0"]'
      )].filter(el => el.offsetParent !== null || el === document.activeElement);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!modal.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    });
    // 用 MutationObserver 监听 hidden 翻转：打开时抢焦点，关闭时还给原处。
    let lastFocus = null;
    new MutationObserver(() => {
      if (modal.hidden) {
        if (lastFocus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
        lastFocus = null;
      } else if (!lastFocus) {
        lastFocus = document.activeElement;
        const target = modal.querySelector('button:not([hidden]), input, [tabindex="0"]');
        target?.focus({ preventScroll: true });
      }
    }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
  });
}

// ─── UI 交互 ───
function bindUI() {
  $('nav').addEventListener('click', e => {
    const item = e.target.closest('.nav-item'); if (!item) return;
    switchView(item.dataset.view);
  });

  // ── 自定义窗口按钮（Windows / Linux 无边框窗口）──
  // 不用 window.close()：那会绕过 Go 侧的 WindowClosing 钩子，
  // 「关窗缩到托盘」直接失效。Runtime.Window.Close() 才走同一条关闭流程。
  const winMax = $('winMax');
  const syncMaxIcon = async () => {
    if (!winMax || !isWails()) return;
    try {
      const on = await Runtime.Window.IsMaximised();
      winMax.classList.toggle('maximised', !!on);
      const label = t(on ? 'win.restore' : 'win.maximise');
      winMax.setAttribute('aria-label', label);
      winMax.title = label;
    } catch { /* 预览模式没有 runtime，忽略 */ }
  };
  $('winMin')?.addEventListener('click', () => { if (isWails()) Runtime.Window.Minimise(); });
  winMax?.addEventListener('click', () => {
    if (!isWails()) { winMax.classList.toggle('maximised'); return; } // 预览模式只演示图标切换
    Runtime.Window.ToggleMaximise();
    setTimeout(syncMaxIcon, 280); // 等 DWM 动画与状态更新完再读
  });
  $('winClose')?.addEventListener('click', () => { if (isWails()) Runtime.Window.Close(); });
  window.addEventListener('resize', syncMaxIcon); // 双击标题栏 / 贴靠最大化也会更新图标
  syncMaxIcon();

  // 标题栏主题快捷切换：写入 settings 并同步设置页的三段选择，避免关掉设置后显示不一致
  $('themeQuickBtn')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    settings.theme = next;
    document.querySelectorAll('#themeSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.theme === next));
    saveSettings({ theme: next });
  });

  // 投放区的柔光跟着指针走：玻璃需要「有光在动」才不像一块白板
  const dropEl = $('dropzone');
  dropEl?.addEventListener('pointermove', e => {
    const r = dropEl.getBoundingClientRect();
    dropEl.style.setProperty('--gx', ((e.clientX - r.left) / r.width * 100).toFixed(1) + '%');
    dropEl.style.setProperty('--gy', ((e.clientY - r.top) / r.height * 100).toFixed(1) + '%');
  });

  $('btnRescan').addEventListener('click', async () => {
    const lbl = $('rescanLabel');
    lbl.textContent = t('send.rescanning');
    try {
      await api.rescanDevices();
      renderDevices(true);
    } catch (e) {
      toast(t('send.scanFailed', { msg: e.message }));
    } finally {
      lbl.textContent = t('send.rescan');
    }
  });

  // 设备搜索：上百台设备时，按名字/IP 找比顺着列表翻快得多
  const search = $('devSearch');
  let searchTimer;
  search.addEventListener('input', e => {
    const v = e.target.value;
    clearTimeout(searchTimer);
    // 90ms 防抖：每敲一个字母就重建列表，在上百台时会明显卡手
    searchTimer = setTimeout(() => {
      devQuery = v;
      devLimit = 24;   // 换了搜索词就回到第一页，否则「已展开 200 台」会一直生效
      renderDevices();
    }, 90);
  });
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.target.value = '';
      devQuery = '';
      devLimit = 24;
      renderDevices();
    }
  });

  $('devMoreBtn').addEventListener('click', () => {
    devLimit += DEV_PAGE;
    renderDevices();
  });

  // 多选模式开关
  const updateMultiUI = () => {
    refreshMulti();
    $('dropHint').textContent = multiMode ? t('send.hintMulti') : t('send.hintDefault');
    renderDevices();
    updateSendCta();
  };
  window.updateMultiUI = updateMultiUI;
  $('btnMulti').addEventListener('click', () => {
    multiMode = !multiMode;
    picked.clear();
    if (multiMode) {
      selectedAddr = '';
      selectedName = '';
    }
    updateMultiUI();
  });

  $('langSeg').addEventListener('click', e => {
    const b = e.target.closest('.seg'); if (!b) return;
    const next = b.dataset.lang;
    if (next === getLang()) return;
    applyLanguage(next);          // 界面立刻换成新语言
    saveSettings({ language: next }); // 再落盘，重启后照旧
  });

  $('chooseBtn').addEventListener('click', async () => {
    try {
      const files = await api.pickFiles();
      if (!files || !files.length) return;
      const added = mergeQueue(files);
      renderQueue();
      if (!added) toast(t('queue.exists'));
    } catch (e) { toast(t('queue.pickFailed', { msg: e.message })); }
  });

  $('dropzone').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('chooseBtn').click(); } });
  ['dragenter','dragover'].forEach(ev => $('dropzone').addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.add('drag-over'); }));
  ['dragleave','drop'].forEach(ev => $('dropzone').addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.remove('drag-over'); }));
  // 浏览器预览模式没有 Wails 运行时，只能靠 HTML5 drop 拿到文件名（路径不可用），
  // 真实桌面端由上面的 onFileDrop 处理，这条分支只是为了让 UI 预览能跑通。
  $('dropzone').addEventListener('drop', e => {
    if (isWails()) return;
    const files = [...(e.dataTransfer?.files || [])].map(f => ({ name: f.name, path: f.path || f.name, size: f.size }));
    if (files.length) { mergeQueue(files); renderQueue(); }
  });

  $('sendCta').addEventListener('click', async () => {
    const list = targets();
    if (!list.length || !queued.length) return;
    // 忙碌门禁：批次进行中再点会静默起第二笔，两笔共用进度（旧版的真实 bug）。
    if (runningSends() > 0) { toast(t('err.busy')); return; }
    $('sendCta').disabled = true;
    try {
      if (list.length === 1) {
        await api.sendFiles(list[0].addr, queued, list[0].fingerprint);
      } else {
        await api.sendFilesMany(list.map(x => x.addr), queued);
      }
    } catch (e) {
      toast(t('transfer.sendFailed', { msg: errText(e) }));
      $('sendCta').disabled = false;
    }
  });

  $('tcCancel').addEventListener('click', async () => {
    try { await api.cancelTransfer(); }
    catch (e) { toast(t('transfer.cancelFailed', { msg: errText(e) })); }
  });

  // 发文本
  const sendText = async () => {
    const list = targets();
    if (!list.length) { toast(t('send.pickDeviceFirst')); return; }
    const text = $('textInput').value;
    if (!text.trim()) { toast(t('send.textEmpty')); return; }
    try {
      await api.sendText(list[0].addr, text, list[0].fingerprint);
      $('textInput').value = '';
    } catch (e) { toast(t('transfer.sendFailed', { msg: errText(e) })); }
  };
  $('sendTextBtn').addEventListener('click', sendText);
  $('textInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendText(); }
  });

  $('recvToggle').addEventListener('click', async () => {
    try { receiving ? await api.stopReceive() : await api.startReceive(); }
    catch (e) { toast(t('recv.toggleFailed', { msg: e.message })); }
  });

  $('copyAddr').addEventListener('click', async () => {
    if (!receiving) { toast(t('recv.copyNeedStart')); return; }
    // 首行是可直接粘到发送端「手动直连」的地址，下面附上说明，方便发给对方。
    const addr = `${$('riIP').textContent}:${$('riPort').textContent}`;
    const fp = $('riFp')?.textContent || appInfo.shortCode || '';
    const text = `${addr}\n${t('recv.copyNote', { name: settings.deviceName || t('settings.unnamed'), fp })}`;
    try { await navigator.clipboard.writeText(text); toast(t('recv.copied')); }
    catch { toast(t('recv.copyFailed', { addr })); }
  });

  $('setDeviceName').addEventListener('change', e => saveSettings({ deviceName: e.target.value }));
  $('setDest').addEventListener('click', async () => {
    try { const p = await api.pickDestDir(); if (p) { $('setDest').textContent = p; $('riDest').textContent = p; saveSettings({ destDir: p }); } }
    catch (e) { toast(t('settings.destPickFailed', { msg: e.message })); }
  });
  $('themeSeg').addEventListener('click', e => {
    const b = e.target.closest('.seg'); if (!b) return;
    document.querySelectorAll('#themeSeg .seg').forEach(x => x.classList.remove('active')); b.classList.add('active');
    applyTheme(b.dataset.theme); saveSettings({ theme: b.dataset.theme });
  });
  $('glassSeg').addEventListener('click', e => {
    const b = e.target.closest('.seg'); if (!b) return;
    document.querySelectorAll('#glassSeg .seg').forEach(x => x.classList.remove('active')); b.classList.add('active');
    $('stage').dataset.glass = b.dataset.glass; saveSettings({ glass: b.dataset.glass });
  });

  // 同名冲突策略
  $('conflictSeg').addEventListener('click', e => {
    const b = e.target.closest('.seg'); if (!b) return;
    document.querySelectorAll('#conflictSeg .seg').forEach(x => x.classList.remove('active')); b.classList.add('active');
    saveSettings({ conflictPolicy: b.dataset.conflict });
  });

  // 网卡选择
  $('setInterface').addEventListener('change', e => saveSettings({ preferredInterface: e.target.value }));

  // 常驻开关
  const bindToggle = (id, key) => $(id).addEventListener('click', () => {
    const next = $(id).getAttribute('aria-checked') !== 'true';
    setToggle(id, next);
    saveSettings({ [key]: next });
  });
  bindToggle('setTray', 'minimizeToTray');
  bindToggle('setNotify', 'notifyOnReceive');
  bindToggle('setAutostart', 'autostart');
  bindToggle('setConfirm', 'requireConfirm');
  bindToggle('setTrustedOnly', 'trustedOnly');
  bindToggle('setHotkey', 'hotkeyEnabled');
  bindToggle('setAutoUpdate', 'autoUpdate');
  bindToggle('setPerDeviceDir', 'perDeviceDir');
  bindToggle('setDedup', 'dedupOnReceive');
  bindToggle('setOpenFolderOnReceive', 'openFolderOnReceive');

  // 同时接收笔数：1-8，非法输入夹回边界。后端在值变化时自动重启接收。
  if ($('setMaxConc')) {
    $('setMaxConc').addEventListener('change', e => {
      const v = Math.max(1, Math.min(8, Math.round(Number(e.target.value) || 1)));
      e.target.value = String(v);
      saveSettings({ maxConcurrentRecv: v });
    });
  }
  // 传输口令：失焦/回车保存；留空即不启用。
  if ($('setPassphrase')) {
    $('setPassphrase').addEventListener('change', e => saveSettings({ transferPassphrase: e.target.value }));
  }

  // 取对方剪贴板：目标是当前选中的那台；指纹跟着设备走，便于对端校验身份。
  if ($('pullClipBtn')) {
    $('pullClipBtn').addEventListener('click', async () => {
      const list = targets();
      if (!list.length) { toast(t('send.pickDeviceFirst')); return; }
      const d = devices.find(x => x.id === list[0].addr);
      try { await api.pullClipboardFrom(list[0].addr, d?.fingerprint || ''); }
      catch (e) { toast(t('share.failed', { msg: errText(e) })); }
    });
  }

  // 打开日志文件夹：与「打开收件目录」同一个交互模式。
  if ($('btnOpenLogs')) {
    $('btnOpenLogs').addEventListener('click', async () => {
      try { await api.openLogFolder(); }
      catch (e) { toast(t('share.failed', { msg: errText(e) })); }
    });
  }

  // 手机互传开关：开/关都走后端（它同时负责起停 HTTP 服务与落盘状态）
  if ($('setLanShare')) {
    $('setLanShare').addEventListener('click', async () => {
      const turnOn = $('setLanShare').getAttribute('aria-checked') !== 'true';
      try {
        if (turnOn) await api.startLanShare(); else await api.stopLanShare();
      } catch (e) { toast(t('share.failed', { msg: errText(e) })); }
      await refreshShareState();
      toast(t(turnOn ? 'share.started' : 'share.stopped'));
    });
  }
  if ($('btnShareQr')) $('btnShareQr').addEventListener('click', openShareModal);
  if ($('recvShareBtn')) $('recvShareBtn').addEventListener('click', openShareModal);
  if ($('smClose')) $('smClose').addEventListener('click', closeShareModal);
  if ($('shareModal')) $('shareModal').addEventListener('click', e => { if (e.target === $('shareModal')) closeShareModal(); });
  if ($('smCopy')) {
    $('smCopy').addEventListener('click', async () => {
      if (!shareState?.url) return;
      try { await navigator.clipboard.writeText(shareState.url); toast(t('share.copied')); }
      catch { toast(shareState.url); }
    });
  }
  if ($('smShareQueue')) {
    $('smShareQueue').addEventListener('click', async () => {
      if (!queued.length) { toast(t('share.emptyQueue')); return; }
      try {
        const n = await api.sharePathsToPhone(queued.map(f => f.path));
        toast(t('share.shared', { n: n || 0 }));
        await refreshShareState();
      } catch (e) { toast(t('share.failed', { msg: errText(e) })); }
    });
  }
  if ($('smRotate')) {
    $('smRotate').addEventListener('click', async () => {
      try {
        await api.rotateShareToken();
        await refreshShareState();
        await openShareModal();   // 重新画二维码
        toast(t('share.rotated'));
      } catch (e) { toast(t('share.failed', { msg: errText(e) })); }
    });
  }
  if ($('smToggle')) {
    $('smToggle').addEventListener('click', async () => {
      try {
        if (shareState?.active) {
          await api.stopLanShare();
          await refreshShareState();
          closeShareModal();
          toast(t('share.stopped'));
        } else {
          await api.startLanShare();
          await openShareModal();
        }
      } catch (e) { toast(t('share.failed', { msg: errText(e) })); }
    });
  }
  if ($('btnSelfCheck')) $('btnSelfCheck').addEventListener('click', runSelfCheck);
  if ($('btnExportDiag')) $('btnExportDiag').addEventListener('click', async () => {
    const btn = $('btnExportDiag');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const p = await api.exportDiagnostics();
      if (p) {
        // 导出的文件给用户自己看：弹确认后打开所在目录。
        if (window.confirm(t('settings.exportDiagDone', { path: p }))) {
          try { await api.revealPath(p); } catch (_) { /* 用户取消打开无妨 */ }
        }
      }
    } catch (err) {
      toast(t('settings.exportDiagFailed', { msg: err?.message || err }));
    } finally {
      btn.disabled = false;
    }
  });

  // 端口 / 接收上限
  $('setPort').addEventListener('change', e => {
    const v = Math.max(0, Math.min(65535, Number(e.target.value) || 0));
    e.target.value = String(v);
    saveSettings({ listenPort: v });
  });
  $('setMaxMB').addEventListener('change', e => {
    const v = Math.max(0, Number(e.target.value) || 0);
    e.target.value = String(v);
    saveSettings({ maxReceiveMB: v });
  });
  if ($('setQuota')) {
    $('setQuota').addEventListener('change', e => {
      const v = Math.max(0, Number(e.target.value) || 0);
      e.target.value = String(v);
      saveSettings({ dailyQuotaMB: v });
    });
  }
  if ($('setSpeed')) {
    $('setSpeed').addEventListener('change', e => {
      const v = Math.max(0, Number(e.target.value) || 0);
      e.target.value = String(v);
      saveSettings({ speedLimitMBps: v });
    });
  }

  // 清理旧收件：先预览（只统计），再让用户确认（真删）。
  $('btnCleanup').addEventListener('click', async () => {
    const days = Math.max(0, Number($('cleanupDays').value) || 0);
    if (!days) { toast(t('settings.cleanupNeedDays')); return; }
    try {
      const preview = await api.cleanupPreview(days);
      if (!preview?.count) { toast(t('settings.cleanupNone', { n: days })); return; }
      const ok = confirm(t('settings.cleanupConfirm', { n: preview.count, size: humanBytes(preview.bytes) }));
      if (!ok) return;
      const done = await api.cleanupReceived(days);
      toast(t('settings.cleanupDone', { n: done.count, size: humanBytes(done.bytes) }));
      saveSettings({ cleanupDays: days });
      loadHistory();
    } catch (e) { toast(t('settings.cleanupFailed', { msg: e?.message || e })); }
  });

  // 记录搜索 / 方向过滤 / 导出
  const recSearch = $('recSearch');
  if (recSearch) {
    recSearch.addEventListener('input', () => {
      recQuery = recSearch.value;
      renderRecords();
    });
  }
  const recFilterBox = $('recFilter');
  if (recFilterBox) {
    recFilterBox.addEventListener('click', e => {
      const b = e.target.closest('.seg'); if (!b) return;
      recFilterBox.querySelectorAll('.seg').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      recFilter = b.dataset.filter;
      renderRecords();
    });
  }
  if ($('btnExport')) {
    $('btnExport').addEventListener('click', async () => {
      try {
        const p = await api.exportHistoryCSV();
        if (p) toast(t('records.exportDone', { n: filteredRecords().length }));
      } catch (e) { toast(t('records.exportFailed', { msg: errText(e) })); }
    });
  }

  // 清空记录
  $('btnClearHistory').addEventListener('click', async () => {
    if (!records.length) { toast(t('records.none')); return; }
    try { await api.clearHistory(); records = []; renderRecords(); toast(t('records.cleared')); }
    catch (e) { toast(t('records.clearFailed', { msg: e.message })); }
  });

  // 窗口控制交给系统原生标题栏，不再绑定自绘按钮

  $('manualConnectBtn').addEventListener('click', connectManual);
  if ($('manualProbeBtn')) {
    $('manualProbeBtn').addEventListener('click', async () => {
      const addr = parseAddr($('manualAddr').value.trim());
      if (!addr) { toast(hasHost($('manualAddr').value) ? t('send.addrNoPort') : t('send.addrInvalid')); return; }
      const btn = $('manualProbeBtn');
      const old = btn.textContent;
      btn.disabled = true;
      btn.textContent = t('send.probing');
      try {
        const r = await api.probeAddr(addr, '');
        if (r?.busy) toast(t('send.probeBusy', { ms: r.ms || 0 }));
        else if (r?.ok) toast(t('send.probeOk', { ms: r.ms || 0 }));
        else toast(t('send.probeFail', { msg: r?.error || '' }));
      } catch (e) {
        toast(t('send.probeFail', { msg: errText(e) }));
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    });
  }
  $('manualAddr').addEventListener('keydown', e => { if (e.key === 'Enter') connectManual(); });

  // 粘进来就当场清洗：整段「复制连接信息」粘下后立刻只剩 IP:端口，
  // 不用等点「使用此地址」才发现那一串带中文的文本过不了校验。
  // 放在 setTimeout 里是因为 paste 事件触发时 value 还没更新。
  const tidyManual = () => {
    const el = $('manualAddr');
    const addr = parseAddr(el.value);
    if (!addr || addr === el.value.trim()) return;
    el.value = addr;
    toast(t('send.addrTrimmed', { addr }));
  };
  $('manualAddr').addEventListener('paste', () => setTimeout(tidyManual, 0));
  $('manualAddr').addEventListener('change', tidyManual);

  // 邀请同事 / 发他新版 / 更新通道
  $('inviteBtn').addEventListener('click', () => openInviteModal('invite', null));
  $('imClose').addEventListener('click', closeInviteModal);
  $('inviteModal').addEventListener('click', e => { if (e.target === $('inviteModal')) closeInviteModal(); });
  $('imCopy').addEventListener('click', copyInviteUrl);
  $('imSend').addEventListener('click', sendInstaller);
  $('imOpen').addEventListener('click', async () => {
    try { await api.openDownloadPage(); } catch (e) { toast(e?.message || t('invite.openFailed')); }
  });
  $('ubClose').addEventListener('click', () => { $('updateBanner').hidden = true; });
  $('ubDownload').addEventListener('click', async () => {
    const url = $('updateBanner').dataset.url;
    if (!url) { toast(t('update.noUrl')); return; }
    try { await api.openDownloadPage(); } catch { toast(url); }
  });
  $('ubInstall').addEventListener('click', async () => {
    const btn = $('ubInstall');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = t('check.running');
    try {
      await api.installUpdate();
      // 成功时后端会替换二进制并退出当前进程，这里通常不会再往下走。
      toast(t('update.install'));
    } catch (e) {
      toast(t('err.update-failed') + ' · ' + errText(e));
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  // 收件确认
  $('inAccept').addEventListener('click', () => respondIncoming(true));
  $('inReject').addEventListener('click', () => respondIncoming(false));
  $('incomingModal').addEventListener('click', e => {
    if (e.target === $('incomingModal')) respondIncoming(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (!$('incomingModal').hidden) respondIncoming(false);
      else if (!$('inviteModal').hidden) closeInviteModal();
    }
  });

  // 服务地址：失焦/回车保存；留空即回到纯局域网零联网。
  $('setServerUrl').addEventListener('change', e => saveSettings({ serverUrl: e.target.value.trim() }));
  $('btnCheckUpdate').addEventListener('click', async () => {
    const btn = $('btnCheckUpdate'); const old = btn.textContent;
    btn.textContent = t('settings.checking'); btn.disabled = true;
    try {
      const info = await api.checkUpdate();
      if (info?.reason === 'not-configured') toast(t('update.notConfigured'));
      else if (info?.reason === 'offline') toast(t('update.offline'));
      else if (info?.hasUpdate) { toast(t('update.available', { v: info.latestVersion })); showUpdate(info); }
      else toast(t('update.latest', { v: info?.currentVersion || appInfo.version || '—' }));
    } catch (e) { toast(t('update.failed', { msg: e?.message || e })); }
    finally { btn.textContent = old; btn.disabled = false; }
  });

  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (settings.theme === 'auto') applyTheme('auto');
  });
}

// ─── 地址簿 ───
async function loadBookmarks() {
  try {
    bookmarks = (await api.listBookmarks()) || [];
  } catch (e) { bookmarks = []; }
  renderBookmarks();
}

function renderBookmarks() {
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
async function refreshShareState() {
  try { shareState = await api.getLanShare(); } catch (e) { shareState = { active: false }; }
  // 后端会把开关状态落盘，前端本地快照也要跟上：否则切语言重建 UI 时
  // applySettingsToUI 会用旧值把开关拨回去。
  settings.lanShareEnabled = !!shareState?.active;
  setToggle('setLanShare', !!shareState?.active);
  const hint = $('shareUrlHint');
  if (hint) hint.textContent = shareState?.active
    ? (shareState.url || '')
    : t('settings.shareQrHint');
  return shareState;
}

async function openShareModal() {
  await refreshShareState();
  if (!shareState?.active) {
    try { shareState = await api.startLanShare(); }
    catch (e) { toast(t('share.failed', { msg: errText(e) })); return; }
    await refreshShareState();
  }
  const modal = $('shareModal');
  modal.hidden = false;
  $('smToggle').textContent = t('share.stop');
  $('smFoot').textContent = t('share.foot');
  const qrBox = $('smQr');
  const linkBox = $('smLink');
  if (shareState?.url) {
    linkBox.hidden = false;
    linkBox.textContent = shareState.url;
    qrBox.hidden = false;
    try {
      const url = await QRCode.toDataURL(shareState.url, { margin: 1, width: 220, color: { dark: '#0a0d12', light: '#ffffff' } });
      qrBox.innerHTML = `<img alt="QR" src="${url}">`;
    } catch (e) { qrBox.hidden = true; }
  } else {
    qrBox.hidden = true;
    linkBox.hidden = true;
  }
}

function closeShareModal() { $('shareModal').hidden = true; }

// ─── 网络自检 ───
// checkRowHTML 抽出来给「流式追加」与「整表渲染」共用，保证两种路径画出同构的行。
function checkRowHTML(c) {
  return `<div class="check" data-status="${esc(c.status)}" data-id="${esc(c.id)}">
    <span class="dot"></span>
    <div class="check-body">
      <div class="check-title">${esc(t('check.' + c.id) === 'check.' + c.id ? c.id : t('check.' + c.id))}</div>
      <div class="check-detail">${esc(c.detail || '')}</div>
    </div>
    ${c.action === 'firewall' ? `<button type="button" class="check-fix" data-fix="firewall">${esc(t('check.firewallFix'))}</button>` : ''}
  </div>`;
}

function renderChecks(list) {
  const box = $('checks');
  if (!box) return;
  if (!list || !list.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = list.map(checkRowHTML).join('');
}

/**
 * appendCheck 流式追加一项自检结果。
 *
 * 旧版 SelfCheck 同步跑完 2.5 秒的 mDNS 探测才一次性返回，前端只能转圈；
 * 后端现在逐项推 app:selfcheck 事件，这里每收到一项就「亮一盏灯」——
 * 第一项（接收端状态）毫秒级就出现，探测的 2.5 秒不再是黑盒。
 * 同 id 的旧行先移除：自检可以重跑，避免结果叠两份。
 */
function appendCheck(c) {
  if (!c || !c.id) return;
  const box = $('checks');
  if (!box) return;
  if (box.hidden) { box.hidden = false; box.innerHTML = ''; }
  const esc2 = (window.CSS && CSS.escape) ? CSS.escape(c.id) : c.id;
  box.querySelectorAll(`.check[data-id="${esc2}"]`).forEach(el => el.remove());
  box.insertAdjacentHTML('beforeend', checkRowHTML(c));
}

async function runSelfCheck() {
  const btn = $('btnSelfCheck');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = t('check.running');
  // 清空旧结果：亮灯从第一项重新开始，而不是在旧表下面追加。
  const box = $('checks');
  if (box) { box.hidden = true; box.innerHTML = ''; }
  try {
    if (api.selfCheckAsync) {
      // 结果经 app:selfcheck / app:selfcheck-done 事件流入 appendCheck/renderChecks
      await api.selfCheckAsync();
    } else {
      renderChecks((await api.selfCheck()) || []);
    }
  } catch (e) {
    toast(t('share.failed', { msg: errText(e) }));
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ───────────────────── 首次运行引导 ───────────────────── */

/**
 * maybeOnboard 只在「配置文件里没有 onboardingDone 这个键」时弹一次。
 *
 * 老用户升级上来时后端会把它当成已完成（见 loadSettings），所以这里不判断
 * 「是不是第一次启动」而是直接读字段——升级用户不会被打扰。
 *
 * 引导里做的三件事都是「第一次跑必然踩到」的：确认别人看到的名字、
 * 确认文件落到哪、把防火墙和监听一次性调通。做完这三步，第一次传输的
 * 成功率会明显不一样。
 */
async function maybeOnboard() {
  if (!settings || settings.onboardingDone) return;
  const modal = $('onboardModal');
  if (!modal) return;

  $('obName').textContent = settings.deviceName || '—';
  $('obDest').textContent = settings.destDir || '—';
  modal.hidden = false;

  const finish = async () => {
    modal.hidden = true;
    try { await saveSettings({ onboardingDone: true }); } catch { /* 下次再问也无妨 */ }
  };
  $('obDone').addEventListener('click', finish);

  $('obStart').addEventListener('click', async () => {
    const btn = $('obStart');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = t('check.running');
    try {
      if (!receiving) await api.startReceive();
      const list = await api.selfCheck();
      renderChecks(list || []);
      const bad = (list || []).filter(c => c.status !== 'ok').length;
      $('obCheck').textContent = bad === 0
        ? t('onboard.checkOk')
        : t('onboard.checkWarn', { n: bad });
      // 有问题的项直接展示出来（含「添加防火墙规则」按钮），引导里就能修。
      const box = $('onboardChecks');
      if (box) {
        box.hidden = false;
        box.innerHTML = '';
        const src = $('checks');
        if (src) box.innerHTML = src.innerHTML;
        box.querySelectorAll('[data-fix="firewall"]').forEach(b => {
          b.addEventListener('click', async () => {
            try { await api.addFirewallRule(); toast(t('check.firewallAdded')); }
            catch (e) { toast(t('check.firewallFailed', { msg: errText(e) })); }
          });
        });
      }
      // 引导的核心目的是「开始接收」，检查只是附带的。
      if (!receiving) await api.startReceive();
      try { applyReceiveState(await api.getReceiveState()); } catch { /* 状态事件随后会到 */ }
    } catch (e) {
      $('obCheck').textContent = errText(e);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
}

// ─── 启动 ───
async function init() {
  applyPlatform();
  // 关键：先等 Wails runtime 注入完成，再订阅事件与调用 API。
  // 否则在真实桌面端会把事件订阅到 mock listener 上、把设置写进 mock 内存。
  await waitForRuntime();
  bindEvents();
  bindUI();

  try { appInfo = (await api.getAppInfo()) || appInfo; } catch (e) { console.warn('getAppInfo', e); }
  // 身份码先按后端给的值填上：收件页在「未开启接收」时也要能看到它是谁。
  if ($('riFp') && appInfo.shortCode) $('riFp').textContent = appInfo.shortCode;

  await loadSettings();
  // 语言以用户保存的为准；这一步同时会把静态文案刷成对应语言。
  applyLanguage(settings.language || 'zh');

  await loadHistory();
  await loadBookmarks();
  await refreshShareState();

  // 后端在启动时已自动开启接收；主动拉一次状态，避免事件早于订阅而丢失。
  try {
    const st = await api.getReceiveState();
    if (st && 'active' in st) applyReceiveState(st);
  } catch (e) { console.warn('getReceiveState', e); }

  // 「右键发送 / --send 启动」推进来的文件：启动时取一次。
  try {
    const pending = await api.takeQueuedFiles();
    if (pending?.length) {
      mergeQueue(pending);
      renderQueue();
      toast(t('queue.fromStartup', { n: pending.length }));
    }
  } catch (e) { console.warn('takeQueuedFiles', e); }

  try { await api.startDiscovery(); } catch (e) { console.warn('startDiscovery', e); }
  const list = await api.listDevices();
  if (list?.length) { devices = list; renderDevices(); }
  if (!isWails()) {
    $('titlebarStatus').textContent = t('titlebar.preview');
  }

  // 首屏都就绪之后再弹引导：先把真实状态（设备名/目录/接收）摆出来，
  // 而不是让用户对着一个还没填完的窗口做选择。
  maybeOnboard();
}
init();
