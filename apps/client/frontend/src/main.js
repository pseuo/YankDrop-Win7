import { api, events, isWails, waitForRuntime, onFileDrop } from './wails.js';
import * as Runtime from '@wailsio/runtime';
import { openReceivedPreview } from './received-preview.js';
import { bindConfigAutomationUI } from './config-automation.js';
import { t, applyI18n, getLang, setLang } from './i18n.js';
import { esc, normalizeRaw, isPort, isIPv4, parseAddr, hasHost, humanBytes, humanEta, fmtRecordTime } from './util.js';
import './scrollbar.js';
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
let recPeerVal = '';    // 按设备筛选（peer 名称）；'' 是全部设备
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
  autoRules: { enabled: false, trustedAutoAccept: false, autoAcceptExts: '', autoRejectExts: '', blockText: false },
};
let appInfo = { version: '', protocol: '1', shortCode: '', fingerprint: '' };
let records = []; // HistoryDTO[]，来自后端持久化
let interfaces = [];
let configAutomationUI = null;
let receiving = false;
let lastReceiveState = null;  // 语言切换时用它重画收件页
// 传输任务表：taskId → {direction, name, peer, percent, done, total, state}。
// 旧版只有一个 activeTransfer，群发时会被「上一台的 done」提前标成完成。
const tasks = new Map();
let batchFailed = 0;    // 本批次失败数，用于决定要不要清空待传清单
let batchTargets = 0;   // 本批次目标台数，用于决定要不要逐台弹提示
// 一键重试：发送失败的任务按目标机记账（addr → 指纹 + 文件快照），
// 点「重试」原样再发一遍。设备不在线时由后端报错，前端不拦。
let failedSends = [];   // {addr, fp, files}
let batchFiles = [];    // 本批次发出时的待传清单快照（FileDTO[]）
let autoRetries = 0;    // 本批次已自动重试的次数（上限 2，与手动重试互补）
const BIG_SEND_BYTES = 500 * 1024 * 1024;  // 超过这个大小，发送前先确认一次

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
      if (peer) renamePeer(peer);
    });
  });
}

// renamePeer：改设备备注。右键菜单与卡片上的 ✎ 按钮共用同一条路径。
async function renamePeer(peer) {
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

// resolveAddrByPeer：把任务事件里的对端（设备名或 IP:端口）反查成可发送的地址。
function resolveAddrByPeer(peer) {
  if (!peer) return '';
  const d = devices.find(x => x.id === peer || x.addr === peer
    || x.name === peer || (x.displayName || '') === peer);
  if (d) return d.id;
  // 手动直连的设备不在 devices 里，peer 本身就是 IP:端口
  if (/:\d+$/.test(peer)) return peer;
  return '';
}

// ── 一键重试 ──
function syncRetryBtn() {
  const btn = $('tcRetry');
  if (btn) btn.hidden = failedSends.length === 0;
}

// ── 完成提示音：两声轻「叮」，Web Audio 合成、零资源文件 ──
function soundDoneOn() { return localStorage.getItem('sound.done') !== '0'; }
function playDoneChime() {
  if (!soundDoneOn()) return;
  try {
    const ac = playDoneChime._ac || (playDoneChime._ac = new (window.AudioContext || window.webkitAudioContext)());
    if (ac.state === 'suspended') ac.resume();
    const now = ac.currentTime;
    [[880, 0], [1318.5, 0.12]].forEach(([f, dt]) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + dt);
      g.gain.exponentialRampToValueAtTime(0.16, now + dt + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dt + 0.3);
      o.connect(g).connect(ac.destination);
      o.start(now + dt); o.stop(now + dt + 0.32);
    });
  } catch { /* 没声卡 / 被策略拦了就安静 */ }
}

// blobToBase64：粘贴的图片 Blob → dataURL，后端 SaveImageFile 自己剥前缀。
function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error || new Error('read failed'));
    r.readAsDataURL(blob);
  });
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
      autoRetries = 0;   // 新批次开始，自动重试计数归零
      batchQueuePaths = new Set(queued.map(f => f.path));
      // FileDTO 快照：失败重试时原样再发，不依赖待传清单后续有没有被改
      batchFiles = queued.filter(f => batchQueuePaths.has(f.path));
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
    if (!r.ok) {
      batchFailed++;
      // 记一笔失败账：peer 可能是设备名（自动发现）或 IP:端口（手动直连），
      // 都能反查出地址与指纹；实在对不上就放弃这条，别让重试按钮发错人。
      const addr = resolveAddrByPeer(r.peerName || cur.peer);
      if (addr && batchFiles.length && !failedSends.some(x => x.addr === addr)) {
        const dev = devices.find(x => x.id === addr);
        failedSends.push({ addr, fp: dev?.fingerprint || '', files: batchFiles.slice() });
      }
    }
    // 这一条已经标成 done/failed，所以 0 就是「整批结束」。
    if (runningSends() === 0) {
      // 全部成功才清空待传清单，失败时保留，方便直接重试。
      // 只清「本批次发出时快照到的那些」：传输期间拖进来的新文件是
      // 下一步要做的事，批次结束把它们一起丢掉是旧版的真实事故。
      if (batchFailed === 0 && batchQueuePaths.size) {
        queued = queued.filter(f => !batchQueuePaths.has(f.path));
        renderQueue();
        failedSends = [];   // 整批成功，失败账清零
      }
      batchQueuePaths = new Set();
      updateSendCta();
      // 群发时逐台「已发送」会刷出 3~5 条重叠的 toast，
      // 真正的结论由后端 endSendBatch 给一句；这里只保留单台的提示。
      batchTargets = 0;
      // 失败自动重试：指数退避（3s、9s），最多 2 次。Wi-Fi 抖一下就能
      // 成功的传输不该逼用户手点重试；2 次都失败说明是真断了，交给用户。
      // 用户已手动起了别的批次（runningSends > 0）时定时器自动让位。
      if (failedSends.length && autoRetries < 2) {
        autoRetries++;
        const attempt = autoRetries;
        const snapshot = failedSends.slice();
        failedSends = [];
        syncRetryBtn();
        toast(t('transfer.autoRetry', { n: attempt }));
        setTimeout(async () => {
          if (runningSends() > 0) return;
          for (const f of snapshot) {
            try { await api.sendFiles(f.addr, f.files, f.fp, ''); }
            catch (e) {
              failedSends.push(f);
              toast(t('transfer.sendFailed', { msg: errText(e) }));
            }
          }
          syncRetryBtn();
        }, 3000 * attempt);
      }
    }
    syncRetryBtn();
  }

  if (r.ok) playDoneChime();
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
/** 按设备筛选下拉：从记录里聚合出所有对端，保持当前选中项。 */
function syncPeerOptions() {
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
function filteredRecords() {
  const q = (recQuery || '').trim().toLowerCase();
  return records.filter(r => {
    if (recFilter === 'send' && r.direction !== 'send') return false;
    if (recFilter === 'recv' && r.direction !== 'recv') return false;
    if (recFilter === 'fail' && r.ok) return false;
    if (recPeerVal && r.peer !== recPeerVal) return false;
    if (!q) return true;
    const hay = [r.fileName, r.peer, r.dest, r.error, ...(r.paths || [])].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function renderRecords() {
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
  const preview = !send && r.ok && r.paths?.find(path => /\.(png|jpe?g|gif|webp|pdf)$/i.test(path));
  return `<div class="rec-row" data-idx="${idx}">
    <div class="rec-file"><div class="file-ic">${ICON.file}</div><div><div class="rec-name">${esc(r.fileName || t('records.fileFallback'))}</div><div class="rec-size">${esc(sub)}</div></div></div>
    <div><span class="mode-chip ${dirChip}">${ICON.arrow}${dirTxt}</span></div>
    <div><span class="status-tag ${stCls}"><span class="dot" style="background:currentColor"></span>${esc(stTxt)}</span></div>
    <div class="rec-time">${fmtRecordTime(r.time)}</div>
    <div class="rec-actions">
      ${preview ? `<button type="button" data-act="preview" data-path="${esc(preview)}">${esc(t('records.preview'))}</button>` : ''}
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
    if (act === 'resend') {
      const rec = recRows[Number(btn.dataset.idx)];
      if (!rec?.paths?.length) return;
      try {
        const files = await api.describePaths(rec.paths);
        if (!files?.length) { toast(t('queue.missing')); return; }
        mergeQueue(files);
        renderQueue();
        // 顺手把对方再选上：设备在线就直接对准，省一步
        const peer = devices.find(x => x.addr === rec.peer || x.name === rec.peer || (x.displayName || '') === rec.peer);
        if (peer) selectDevice(peer.id);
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
  const autoRules = settings.autoRules || {};
  setToggle('setAutoRules', !!autoRules.enabled);
  setToggle('setTrustedAutoAccept', !!autoRules.trustedAutoAccept);
  setToggle('setBlockText', !!autoRules.blockText);
  if ($('setAutoAcceptExts') && document.activeElement !== $('setAutoAcceptExts')) $('setAutoAcceptExts').value = autoRules.autoAcceptExts || '';
  if ($('setAutoRejectExts') && document.activeElement !== $('setAutoRejectExts')) $('setAutoRejectExts').value = autoRules.autoRejectExts || '';
  document.querySelectorAll('.auto-rule-detail').forEach(el => { el.hidden = !autoRules.enabled; });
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
  if ($('setChatRetention')) $('setChatRetention').value = String(settings.chatRetentionDays || 0);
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
  refreshLastCheck(); // 「还没检查过」这类动态文案随语言刷新
  if (lastReceiveState) applyReceiveState(lastReceiveState);
  loadInterfaces();
  loadTrusted();
  if (!$('inviteModal').hidden) openInviteModal(modalScene, modalPeer);
  if (currentIncoming) paintIncoming(currentIncoming);
  configAutomationUI?.render();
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
function closeIncoming() {
  $('incomingModal').hidden = true;
  clearInterval(incomingTimer);
  incomingTimer = null;
  currentIncoming = null;
}

// paintIncoming 只负责填文字，不碰倒计时——语言切换时会重调它。
function paintIncoming(dto) {
  const entries = Array.isArray(dto.entries) && dto.entries.length
    ? dto.entries
    : (dto.files || []).map((name, index) => ({ index, name, size: 0 }));
  const canPick = dto.pickCapable && entries.length > 0;
  const selected = new Set((dto._picked || entries.map(f => f.index)).map(Number));
  $('inTitle').textContent = t('incoming.title');
  $('inDesc').textContent = dto.hasText ? t('incoming.descText') : t('incoming.descFile');
  const note = $('inNote');
  if (note) { note.hidden = !dto.note; note.textContent = dto.note ? `“${dto.note}”` : ''; }
  const selectRow = $('inSelectRow');
  if (selectRow) selectRow.hidden = !canPick;
  const files = entries.map(f => {
    const checked = selected.has(Number(f.index));
    const label = `${esc(f.name || t('transfer.file'))}${f.size ? ` <span class="in-file-size">${esc(humanBytes(f.size))}</span>` : ''}`;
    return canPick
      ? `<label class="in-file in-file-pick"><input type="checkbox" class="in-pick" data-index="${Number(f.index)}" ${checked ? 'checked' : ''}> <span>${label}</span></label>`
      : `<div class="in-file">${label}</div>`;
  }).join('');
  $('inFiles').innerHTML = files;
  $('inPeer').textContent = t('incoming.meta', {
    name: dto.peerName || t('transfer.peer'), n: dto.fileCount, size: humanBytes(dto.totalBytes),
  });
  $('inFp').textContent = dto.shortCode || '';
  updateIncomingSelection();
}

function updateIncomingSpace(dto, total) {
  const free = Number(dto.freeBytes) || 0;
  const space = $('inSpace');
  if (!space) return;
  const insufficient = free > 0 && total > free;
  space.hidden = !insufficient;
  space.textContent = insufficient ? t('incoming.spaceWarning', { free: humanBytes(free), size: humanBytes(total) }) : '';
}

function incomingPicked() {
  return [...document.querySelectorAll('#inFiles .in-pick:checked')].map(el => Number(el.dataset.index));
}

function updateIncomingSelection() {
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
    all.checked = picked.length === entries.length;
    all.indeterminate = picked.length > 0 && picked.length < entries.length;
  }
  const accept = $('inAccept');
  if (accept) accept.disabled = picked.length === 0;
}

function showIncoming(dto) {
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

async function respondIncoming(accept) {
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

/* ═══ 客户端公告（后台发布 · 拉取 + 紧急通道）═══
 * 数据全部由后端拉取：定时 30 分钟一次，紧急公告走 SSE 只推「变了」信号。
 * 这里只管展示与本地已读：
 *   - 已读键是 id@updatedAt，所以运营改了内容会重新提示一次，
 *     但同一条内容不会每次启动都挡路。
 *   - 正文一律 textContent：桌面端页面能调本机能力，不吃任何 HTML。
 */
const NOTICE_SEEN_KEY = 'yankdrop.notice.seen';
let noticeList = [];

function noticeSeenMap() {
  try { return JSON.parse(localStorage.getItem(NOTICE_SEEN_KEY) || '{}') || {}; }
  catch { return {}; }
}

function noticeKey(n) { return `${n.id}@${n.updatedAt || ''}`; }

function isNoticeDismissed(n) { return noticeSeenMap()[noticeKey(n)] === 1; }

function dismissNotice(n) {
  const map = noticeSeenMap();
  map[noticeKey(n)] = 1;
  // 只留最近 60 条：这是纯本地表，不清理会随发版无限增长
  const keys = Object.keys(map);
  if (keys.length > 60) keys.slice(0, keys.length - 60).forEach((k) => delete map[k]);
  try { localStorage.setItem(NOTICE_SEEN_KEY, JSON.stringify(map)); } catch { /* 隐私模式下写不进去，忽略 */ }
}

function renderNotices(feed) {
  noticeList = Array.isArray(feed?.notices) ? feed.notices : [];
  const pending = noticeList.filter((n) => !isNoticeDismissed(n));
  // 弹窗优先占一个，剩下的普通公告进顶部条；两者都是「未读才出现」
  renderNoticeModal(pending.find((n) => n.display === 'modal') || null);
  renderNoticeBar(pending.filter((n) => n.display !== 'modal'));
}

function renderNoticeBar(list) {
  const bar = $('noticeBar');
  if (!bar) return;
  const n = list[0];
  if (!n) {
    bar.hidden = true;
    bar.dataset.noticeId = '';
    return;
  }
  bar.hidden = false;
  bar.dataset.noticeId = n.id;
  bar.dataset.level = n.level || 'info';
  const extra = list.length > 1 ? t('notice.more', { n: list.length - 1 }) : '';
  $('nbTitle').textContent = (n.title || '') + extra;
  $('nbText').textContent = n.body || '';
  const btn = $('nbAction');
  if (n.actionUrl && n.actionLabel) {
    btn.hidden = false;
    btn.textContent = n.actionLabel;
    btn.dataset.url = n.actionUrl;
  } else {
    btn.hidden = true;
    btn.dataset.url = '';
  }
}

function renderNoticeModal(n) {
  const mask = $('noticeModal');
  if (!mask) return;
  if (!n) {
    mask.hidden = true;
    mask.dataset.noticeId = '';
    return;
  }
  mask.hidden = false;
  mask.dataset.noticeId = n.id;
  $('nmLevel').textContent = t('notice.levelCritical');
  $('nmTitle').textContent = n.title || '';
  $('nmBody').textContent = n.body || '';
  const btn = $('nmAction');
  if (n.actionUrl && n.actionLabel) {
    btn.hidden = false;
    btn.textContent = n.actionLabel;
    btn.dataset.url = n.actionUrl;
  } else {
    btn.hidden = true;
    btn.dataset.url = '';
  }
}

/** 关闭当前这条：记进本地已读表，再把列表重渲染一遍（可能还有下一条） */
function dismissCurrentNotice(id) {
  const n = noticeList.find((x) => x.id === id);
  if (n) dismissNotice(n);
  renderNotices({ notices: noticeList });
}

async function openNoticeAction(url) {
  if (!url) return;
  try { await api.openNoticeLink(url); }
  catch (e) { toast(t('notice.openFailed', { msg: e?.message || e })); }
}

async function refreshNotices() {
  try {
    const feed = await api.getClientNotices();
    renderNotices(feed);
  } catch (e) {
    // 公告拉不到不该在界面上变成一次报错：没有公告和拉取失败，用户看到的是同一件事
    console.warn('getClientNotices', e);
  }
}

/**
 * 点系统通知进来：无视本地已读，把这条公告重新摆出来。
 * 本地列表里可能还没有（窗口刚起来 / 刚被清过），那就先拉一次再找。
 */
async function revealNotice(id) {
  let n = noticeList.find((x) => x.id === id);
  if (!n) {
    await refreshNotices();
    n = noticeList.find((x) => x.id === id);
  }
  if (!n) return;
  if (n.display === 'modal') renderNoticeModal(n);
  else renderNoticeBar([n]);
}

/* ═══ 聊天（一期 · 仅局域网 · 1 对 1）═══
 * 消息与附件全部走 QUIC 直连、落本机（不经服务器）；
 * 好友 = 证书指纹 + 备注。本节只管展示与输入，协议都在 Go 侧。
 */

let chatContactsList = [];        // 联系人快照（后端已合并在线状态）
let chatRoomsList = [];           // 群聊房间快照（后端已算好 gap / 在线状态）
let chatActiveFp = '';            // 当前打开的 1 对 1 会话（与 chatActiveRoom 互斥）
let chatActiveRoom = '';          // 当前打开的群聊会话
const chatUnread = new Map();     // 会话键（fp 或 roomID）-> 未读条数
const chatHistories = new Map();  // 会话键 -> Message[]（增量维护）
const chatImgCache = new Map();   // 附件路径 -> dataURL（缩略图复用）
let chatSending = false;          // 串行发送（与后端 sendMu 双保险）

/* 三期增量状态 */
const chatDrafts = new Map();       // 会话键 -> 输入草稿（切换会话保留）
const chatReacts = new Map();       // 会话键 -> Map(msgID -> Reaction[])
const chatProgress = new Map();     // 消息 ID -> {sent, total}（发送中进度条）
let chatReplyCtx = null;            // {id, preview, actor} 引用回复上下文
let chatMenuFor = null;             // 消息右键菜单当前针对的消息对象
let chatAtMenu = null;              // @ 补全浮层元素（存在 = 正在补全）
const chatGapDismissed = new Set(); // 会话键 -> 用户已手动关掉补拉提示

/** 当前会话的统一键：群聊用房间 ID，1 对 1 用对端指纹。 */
function chatActiveId() { return chatActiveRoom || chatActiveFp; }

/** 当前是否在群聊会话里。 */
function chatIsRoom() { return !!chatActiveRoom; }

function chatMsgKey(m) { return m.id || (m.ts + ':' + (m.text || m.name || '')); }

/**
 * 两个消息类型是否相容——用来把「本地占位」和「后端定稿」对上。
 *
 * 大文件会自动从 image/file 转成 bigfile 卡片，所以这两种算相容。
 */
function chatKindCompatible(a, b) {
  if (a === b) return true;
  const card = (k) => k === 'bigfile';
  const plain = (k) => k === 'image' || k === 'file';
  return (card(a) && plain(b)) || (card(b) && plain(a));
}

async function initChat() {
  events.onChatContacts((list) => {
    chatContactsList = list || [];
    renderChatContacts();
  });
  events.onChatRooms((list) => {
    chatRoomsList = list || [];
    // 被踢出 / 群解散时若正开着这个群，收掉会话。
    if (chatActiveRoom && !chatRoomsList.some(r => r.id === chatActiveRoom)) {
      chatActiveRoom = '';
      resetChatHead();
      renderChatThread();
    }
    renderChatContacts();
  });
  // 附件发送进度：按消息 ID 找到气泡，只更新进度条不重排整个会话。
  events.onChatProgress((p) => {
    if (!p?.id) return;
    chatProgress.set(p.id, { sent: p.sent || 0, total: p.total || 0 });
    const bar = document.querySelector(`.chat-progress[data-mid="${CSS.escape(p.id)}"]`);
    if (bar) {
      const pct = p.total > 0 ? Math.min(100, Math.round((p.sent / p.total) * 100)) : 0;
      bar.style.width = pct + '%';
      const label = bar.parentElement.querySelector('.chat-progress-text');
      if (label) label.textContent = `${humanBytes(p.sent)} / ${humanBytes(p.total)} · ${pct}%`;
      if (pct >= 100) {
        const wrap = bar.closest('.chat-progress-wrap');
        if (wrap) wrap.remove();
        chatProgress.delete(p.id);
      }
    }
  });
  // 表情回应变化：更新对应气泡下的回应条（不重排会话）。
  events.onChatReact((r) => {
    if (!r?.conv || !r?.msgId) return;
    let byMsg = chatReacts.get(r.conv);
    if (!byMsg) { byMsg = new Map(); chatReacts.set(r.conv, byMsg); }
    if ((r.reactions || []).length) byMsg.set(r.msgId, r.reactions);
    else byMsg.delete(r.msgId);
    renderChatReactions(r.conv, r.msgId);
  });
  events.onChatMessage((m) => {
    if (!m?.peerFp && !m?.room) return;
    const conv = m.room ? String(m.room) : String(m.peerFp).toLowerCase();
    const arr = chatHistories.get(conv) || [];
    // 幂等去重：同一条消息可能先收到「发送中」再收到「定稿」两次推送。
    let idx = arr.findIndex(x => chatMsgKey(x) === chatMsgKey(m));
    // 本地占位合并：前端在发请求前先插了一条 id 为 local- 的占位（后端 ID 前端拿不到），
    // 要把它换成后端那条。
    // 不换的话同一个附件在气泡里会出现两次，而占位那条指向临时目录的文件——
    // 后端只放行读聊天附件目录，读不出来就是一张裂图。
    //
    // 先按「同名/同文」精确匹配；匹配不上就退到最近一条类型相容的占位：
    // 发送是串行的（chatSending 闸门），同一时刻只可能有一条占位在飞。
    if (idx < 0 && m.dir === 'out') {
      const locals = arr
        .map((x, i) => ({ x, i }))
        .filter(({ x }) => String(x.id || '').startsWith('local-') && chatKindCompatible(x.kind, m.kind));
      const sameContent = (x) => ((x.kind || 'text') === 'text')
        ? (x.text || '') === (m.text || '')
        : (x.name || '') === (m.name || '');
      const exact = locals.find(({ x }) => sameContent(x));
      const pick = exact || locals[locals.length - 1];
      if (pick) idx = pick.i;
    }
    if (idx >= 0) arr[idx] = m; else arr.push(m);
    chatHistories.set(conv, arr);
    chatContactsList.forEach(c => { if (String(c.fp).toLowerCase() === conv) c.lastMsgAt = m.ts; });
    chatRoomsList.forEach(r => { if (r.id === conv) r.lastMsgAt = m.ts; });
    if (conv === chatActiveId()) {
      renderChatThread();
      // 群消息带序号：刷新 gap 提示（主机名册序号在 rooms 快照里）。
      if (m.room) renderChatGap();
    } else if (m.dir === 'in') {
      chatUnread.set(conv, (chatUnread.get(conv) || 0) + 1);
      updateChatBadge();
      const who = m.room ? (m.actor || t('chat.unknownPeer')) : contactName(conv);
      toast(`${who}: ${m.kind === 'text' ? (m.text || '') : (m.name || '[附件]')}`);
    }
    renderChatContacts();
  });

  try {
    chatContactsList = (await api.chatContacts()) || [];
  } catch (e) { console.warn('chatContacts', e); }
  try {
    chatRoomsList = (await api.chatRooms()) || [];
  } catch (e) { console.warn('chatRooms', e); }
  // 本机聊天身份：回应条上「我的那份」可点击撤回。
  try { window.__chatSelfFP = (await api.chatSelfFP()) || ''; } catch (e) { console.warn('chatSelfFP', e); }
  renderChatContacts();

  // 预载各会话的最近记录（打开页面秒出内容）。
  for (const c of chatContactsList) {
    const fp = String(c.fp).toLowerCase();
    try {
      const msgs = (await api.chatHistory(fp, 200)) || [];
      chatHistories.set(fp, msgs);
    } catch (e) { console.warn('chatHistory', fp, e); }
  }
  for (const r of chatRoomsList) {
    try {
      const th = await api.chatRoomHistory(r.id, 200);
      chatHistories.set(r.id, th?.messages || []);
      if (th?.room) chatRoomsList = chatRoomsList.map(x => x.id === r.id ? th.room : x);
    } catch (e) { console.warn('chatRoomHistory', r.id, e); }
  }
  renderChatContacts();
}

function contactName(fp) {
  const c = chatContactsList.find(c => String(c.fp).toLowerCase() === String(fp).toLowerCase());
  return c?.name || t('chat.unknownPeer');
}

function updateChatBadge() {
  const total = [...chatUnread.values()].reduce((s, n) => s + n, 0);
  const badge = $('chatBadge');
  if (!badge) return;
  badge.textContent = total > 99 ? '99+' : String(total);
  badge.style.display = total > 0 ? '' : 'none';
  badge.classList.toggle('chat-badge', true);
}

function renderChatContacts() {
  const box = $('chatContacts');
  if (!box) return;
  // 好友与群聊合并成一个列表：置顶的排最前（按置顶时刻），其余按最近消息时间。
  const rooms = chatRoomsList.map(r => ({ kind: 'room', id: r.id, name: r.name, lastMsgAt: r.lastMsgAt || 0, online: r.isHost || r.hostOnline, pinned: !!r.pinned, dto: r }));
  const dms = chatContactsList.map(c => ({ kind: 'dm', id: String(c.fp).toLowerCase(), name: c.name, lastMsgAt: c.lastMsgAt || 0, online: c.online && c.chatPort > 0, pinned: !!c.pinned, dto: c }));
  const all = [...rooms, ...dms].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.lastMsgAt || 0) - (a.lastMsgAt || 0);
  });
  if (!all.length) {
    box.innerHTML = `<div class="chat-contacts-empty">${esc(t('chat.noContacts'))}</div>`;
    return;
  }
  box.innerHTML = all.map(c => {
    const last = c.lastMsgAt ? fmtChatTime(c.lastMsgAt) : '';
    const unread = chatUnread.get(c.id) || 0;
    const active = c.id === chatActiveId();
    const pinBtn = `<button class="chat-del chat-pin${c.pinned ? ' pinned' : ''}" data-pin="${esc(c.id)}" data-pin-kind="${c.kind}" data-pin-state="${c.pinned ? '1' : '0'}" data-i18n-title="${c.pinned ? 'chat.unpin' : 'chat.pin'}" title="${esc(c.pinned ? t('chat.unpin') : t('chat.pin'))}">📌</button>`;
    if (c.kind === 'room') {
      const n = (c.dto.members || []).length;
      const sub = last || t('chat.memberCount', { n });
      return `<div class="chat-contact${active ? ' active' : ''}${c.pinned ? ' pinned' : ''}" data-room="${esc(c.id)}" tabindex="0" role="button">
        <div class="chat-avatar chat-room-avatar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
        </div>
        <div class="chat-contact-meta">
          <div class="chat-contact-name">${esc(c.name)}${c.online ? '<span class="chat-online-dot"></span>' : ''}</div>
          <div class="chat-contact-sub">${esc(sub)}</div>
        </div>
        ${unread ? `<span class="chat-unread">${unread > 99 ? '99+' : unread}</span>` : ''}
        ${pinBtn}
        <button class="chat-del" data-leave="${esc(c.id)}" data-i18n-title="chat.leave" title="${esc(t('chat.leave'))}">×</button>
      </div>`;
    }
    return `<div class="chat-contact${active ? ' active' : ''}${c.pinned ? ' pinned' : ''}" data-fp="${esc(c.id)}" tabindex="0" role="button">
      <div class="chat-avatar">${esc((c.name || '?').slice(0, 1).toUpperCase())}</div>
      <div class="chat-contact-meta">
        <div class="chat-contact-name">${esc(c.name)}${c.online ? '<span class="chat-online-dot"></span>' : ''}</div>
        <div class="chat-contact-sub">${esc(last || (c.online ? t('chat.online') : t('chat.offline')))}</div>
      </div>
      ${unread ? `<span class="chat-unread">${unread > 99 ? '99+' : unread}</span>` : ''}
      ${pinBtn}
      <button class="chat-del" data-del="${esc(c.id)}" data-i18n-title="chat.remove" title="${esc(t('chat.remove'))}">×</button>
    </div>`;
  }).join('');
}

function fmtChatTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 打开会话头部的通用还原（关掉会话时用）。 */
function resetChatHead() {
  chatActiveFp = '';
  chatActiveRoom = '';
  $('chatPeerName').textContent = '—';
  $('chatPeerStatus').textContent = '';
  $('chatRenameBtn').hidden = true;
  $('chatRoomInfoBtn').hidden = true;
  $('chatInviteBtn').hidden = true;
  $('chatLeaveBtn').hidden = true;
  $('chatGapBar').hidden = true;
}

/** 切会话时的草稿交接：保存当前输入框内容，恢复目标会话的草稿。 */
function swapChatDraft() {
  const input = $('chatInput');
  if (!input) return;
  const prev = input.dataset.conv;
  if (prev) {
    const text = input.value || '';
    if (text) chatDrafts.set(prev, text);
    else chatDrafts.delete(prev);
  }
  const next = chatActiveId();
  input.dataset.conv = next || '';
  input.value = next ? (chatDrafts.get(next) || '') : '';
  input.style.height = 'auto';
}

async function openChat(fp) {
  chatActiveRoom = '';
  chatActiveFp = String(fp).toLowerCase();
  chatUnread.delete(chatActiveFp);
  updateChatBadge();
  if (!chatHistories.has(chatActiveFp)) {
    try { chatHistories.set(chatActiveFp, (await api.chatHistory(chatActiveFp, 200)) || []); }
    catch (e) { console.warn('chatHistory', e); chatHistories.set(chatActiveFp, []); }
  }
  const c = chatContactsList.find(c => String(c.fp).toLowerCase() === chatActiveFp);
  $('chatPeerName').textContent = c?.name || contactName(chatActiveFp);
  const st = $('chatPeerStatus');
  if (c?.online && c.chatPort > 0) {
    st.textContent = t('chat.statusOnline');
    st.dataset.state = 'on';
  } else if (c?.online) {
    st.textContent = t('chat.statusNoChat');
    st.dataset.state = 'warn';
  } else {
    st.textContent = t('chat.statusOffline');
    st.dataset.state = 'off';
  }
  $('chatRenameBtn').hidden = false;
  $('chatRoomInfoBtn').hidden = true;
  $('chatInviteBtn').hidden = true;
  $('chatLeaveBtn').hidden = true;
  $('chatGapBar').hidden = true;
  resetChatReply();
  swapChatDraft();
  renderChatContacts();
  renderChatThread();
}

/** 打开群聊会话：拉历史 + 房间元数据，渲染成员数与 gap 提示。 */
async function openRoom(roomId) {
  chatActiveFp = '';
  chatActiveRoom = String(roomId);
  chatUnread.delete(chatActiveRoom);
  updateChatBadge();
  let th = null;
  try { th = await api.chatRoomHistory(chatActiveRoom, 200); }
  catch (e) { console.warn('chatRoomHistory', e); }
  const room = th?.room;
  chatHistories.set(chatActiveRoom, th?.messages || []);
  if (room) {
    chatRoomsList = chatRoomsList.some(r => r.id === room.id)
      ? chatRoomsList.map(r => r.id === room.id ? room : r)
      : [...chatRoomsList, room];
  }
  renderChatRoomHead(room);
  resetChatReply();
  swapChatDraft();
  renderChatContacts();
  renderChatThread();
  renderChatGap();
}

function renderChatRoomHead(room) {
  if (!room) return;
  $('chatPeerName').textContent = room.name;
  const st = $('chatPeerStatus');
  const n = (room.members || []).length;
  const host = (room.members || []).find(m => m.host);
  const hostName = host ? (host.self ? t('chat.self') : host.name) : '';
  if (room.isHost) {
    st.textContent = `${t('chat.hosting')} · ${t('chat.memberCount', { n })}`;
    st.dataset.state = 'on';
  } else if (room.hostOnline) {
    st.textContent = `${t('chat.memberCount', { n })} · ${t('chat.hostIs', { name: hostName })}`;
    st.dataset.state = 'on';
  } else {
    st.textContent = `${t('chat.memberCount', { n })} · ${t('chat.hostOffline')}`;
    st.dataset.state = 'off';
  }
  $('chatRenameBtn').hidden = true;
  $('chatRoomInfoBtn').hidden = false;
  $('chatInviteBtn').hidden = !room.isHost;
  $('chatLeaveBtn').hidden = false;
}

/** gap 提示条：主机名册序号 > 本机最大序号 → 有错过的消息。 */
function renderChatGap() {
  const bar = $('chatGapBar');
  if (!bar || !chatIsRoom()) return;
  const room = chatRoomsList.find(r => r.id === chatActiveRoom);
  const gap = room?.gap || 0;
  // 用户手动关掉过的会话不再冒出来：提示条是「有消息漏了」的提醒，
  // 不是待办事项——一直杵在顶上反而挡着聊天记录。
  if (gap > 0 && !chatGapDismissed.has(chatActiveRoom)) {
    $('chatGapText').textContent = t('chat.gapHint', { n: gap });
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }
}

async function chatLoadImage(path, el) {
  if (chatImgCache.has(path)) { el.src = chatImgCache.get(path); return; }
  try {
    const data = await api.chatReadAttachment(path);
    if (data?.b64) {
      const url = `data:${data.mime || 'image/png'};base64,${data.b64}`;
      chatImgCache.set(path, url);
      el.src = url;
      return;
    }
  } catch (e) { /* 读不到就走下面的兜底 */ }
  // 读不出来（发送中的临时文件、已被清理的暂存）：不留浏览器的碎图标，
  // 换成文件名卡片——等定稿消息到了，重绘时就是真正的缩略图了。
  el.replaceWith(chatImgFallback(el));
}

/** 图片暂时读不出来时的兜底块：文件名 + 状态说明。 */
function chatImgFallback(el) {
  const box = document.createElement('div');
  box.className = 'chat-img-fallback';
  const name = document.createElement('div');
  name.className = 'chat-file-name';
  name.textContent = el.getAttribute('alt') || '';
  const hint = document.createElement('div');
  hint.className = 'chat-file-size';
  hint.textContent = t('chat.imgPending');
  box.appendChild(name);
  box.appendChild(hint);
  return box;
}

function chatBubbleHTML(m, idx) {
  const mine = m.dir === 'out';
  let body = '';
  if (m.kind === 'text') {
    body = `<div class="chat-text">${esc(m.text)}</div>`;
  } else if (m.kind === 'image' && m.path) {
    body = `<div class="chat-img-wrap"><img class="chat-img" data-img-path="${esc(m.path)}" alt="${esc(m.name || '图片')}" tabindex="0">
      <div class="chat-file-name">${esc(m.name || '')}</div></div>`;
  } else if (m.kind === 'bigfile') {
    // 大文件卡片（四期）：消息只有元数据，文件本体点「下载」按需拉取。
    // 自己发的卡片不提供「打开」——路径指向本机原件，可能不在聊天附件
    // 白名单目录里；接收方拉取完成后才有 path，可打开 / 定位。
    const have = !!m.path;
    body = `<div class="chat-file chat-bigfile">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M13 2v7h7"/><path d="M12 17v-6"/><path d="m9 14 3-3 3 3"/></svg>
      <div class="chat-file-meta">
        <div class="chat-file-name">${esc(m.name || '文件')}</div>
        <div class="chat-file-size">${humanBytes(m.size || 0)} · ${esc(t('chat.bigTag'))}</div>
      </div>
      <div class="chat-file-actions">
        ${!mine && !have ? `<button class="hint-pill primary chat-big-pull" data-pull="${esc(m.id || '')}" data-pull-size="${m.size || 0}">${esc(t('chat.bigDownload'))}</button>` : ''}
        ${mine && !have ? `<span class="chat-big-note">${esc(t('chat.bigReady'))}</span>` : ''}
        ${have ? `<button class="hint-pill chat-file-open" data-open="${esc(m.path)}">${esc(t('chat.open'))}</button>
          <button class="hint-pill chat-file-reveal" data-reveal="${esc(m.path)}">${esc(t('chat.reveal'))}</button>` : ''}
      </div>
    </div>`;
  } else {
    body = `<div class="chat-file">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M13 2v7h7"/></svg>
      <div class="chat-file-meta">
        <div class="chat-file-name">${esc(m.name || '文件')}</div>
        <div class="chat-file-size">${humanBytes(m.size || 0)}</div>
      </div>
      <div class="chat-file-actions">
        <button class="hint-pill chat-file-open" data-open="${esc(m.path || '')}" ${m.path ? '' : 'disabled'}>${esc(t('chat.open'))}</button>
        <button class="hint-pill chat-file-reveal" data-reveal="${esc(m.path || '')}" ${m.path ? '' : 'disabled'}>${esc(t('chat.reveal'))}</button>
      </div>
    </div>`;
  }
  // 引用块（sender 端没拿到 preview 时显示退化样式）。
  const reply = m.replyTo
    ? `<div class="chat-quote${m.replyPreview ? '' : ' empty'}" data-quote="${esc(m.replyTo)}">
        ${m.replyActor ? `<div class="chat-quote-actor">${esc(m.replyActor)}</div>` : ''}
        <div class="chat-quote-preview">${esc(m.replyPreview || t('chat.quoteMissing'))}</div>
      </div>`
    : '';
  // 发送进度条（有进度的消息才渲染；100% 后由进度事件移除）。
  const prog = chatProgress.get(m.id);
  const progress = prog
    ? `<div class="chat-progress-wrap"><div class="chat-progress" data-mid="${esc(m.id)}" style="width:${prog.total > 0 ? Math.min(100, Math.round((prog.sent / prog.total) * 100)) : 0}%"></div>
        <div class="chat-progress-text">${esc(humanBytes(prog.sent))} / ${esc(humanBytes(prog.total))}</div></div>`
    : '';
  // 悬浮操作按钮（转发 / 引用 / 回应）：历史消息与已定稿消息才可用。
  const canAct = !String(m.id).startsWith('local-');
  const actions = canAct
    ? `<div class="chat-msg-actions">
        <button class="chat-act" data-act="react" data-idx="${idx}" data-i18n-title="chat.react" title="${esc(t('chat.react'))}">🙂</button>
        <button class="chat-act" data-act="reply" data-idx="${idx}" data-i18n-title="chat.quoteReply" title="${esc(t('chat.quoteReply'))}">↩</button>
        <button class="chat-act" data-act="forward" data-idx="${idx}" data-i18n-title="chat.forward" title="${esc(t('chat.forward'))}">➦</button>
      </div>`
    : '';
  const stateCls = mine ? (m.state === 'failed' ? ' failed' : m.state === 'ok' ? ' sent' : ' sending') : '';
  const failed = m.state === 'failed'
    ? `<div class="chat-fail">${esc(m.err || t('chat.sendFailed'))}<button class="chat-retry" data-retry="${idx}">${esc(t('chat.retry'))}</button></div>`
    : '';
  // 群消息：别人发的要亮出「谁说的」（自己发的靠右侧对齐已可辨）。
  const actor = (!mine && m.room && m.actor)
    ? `<div class="chat-actor">${esc(m.actor)}</div>` : '';
  return `<div class="chat-row${mine ? ' mine' : ''}" data-msg-idx="${idx}" data-mid="${esc(m.id || '')}">
    <div class="chat-bubble${stateCls}">${actor}${reply}${body}${progress}
      <div class="chat-msg-time">${esc(fmtChatTime(m.ts))}${mine ? (m.state === 'ok' ? ' · ' + esc(t('chat.delivered')) : m.state === 'failed' ? ' · ' + esc(t('chat.undelivered')) : '') : ''}</div>
      ${failed}${actions}
      <div class="chat-msg-reactions" data-reactions-for="${esc(m.id || '')}"></div>
    </div>
  </div>`;
}

function renderChatThread() {
  const box = $('chatMessages');
  if (!box) return;
  if (!chatActiveId()) {
    box.innerHTML = `<div class="chat-empty">${esc(t('chat.pickContact'))}</div>`;
    return;
  }
  const msgs = chatHistories.get(chatActiveId()) || [];
  if (!msgs.length) {
    box.innerHTML = `<div class="chat-empty">${esc(t('chat.emptyThread'))}</div>`;
    return;
  }
  // 只在用户本来就贴着底部时自动滚到底：翻历史时被拽回去很恼火。
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = msgs.map((m, i) => chatBubbleHTML(m, i)).join('');
  box.querySelectorAll('img.chat-img').forEach(el => chatLoadImage(el.dataset.imgPath, el));
  renderAllChatReactions();
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

/* ── 表情回应（三期）── */

/** 会话键下某条消息的回应列表。 */
function reactionsOf(conv, msgId) {
  return chatReacts.get(conv)?.get(msgId) || [];
}

/** 首次渲染 / 重渲染当前会话里所有回应条。 */
function renderAllChatReactions() {
  const box = $('chatMessages');
  if (!box || !chatActiveId()) return;
  box.querySelectorAll('.chat-msg-reactions').forEach(el => {
    fillReactionsRow(el, chatActiveId(), el.dataset.reactionsFor || '');
  });
}

/** 只更新一条消息的回应条（chat:react 事件路径，避免重排整个会话）。 */
function renderChatReactions(conv, msgId) {
  if (conv !== chatActiveId()) return;
  const el = document.querySelector(`.chat-msg-reactions[data-reactions-for="${CSS.escape(msgId)}"]`);
  if (el) fillReactionsRow(el, conv, msgId);
}

function fillReactionsRow(el, conv, msgId) {
  const list = reactionsOf(conv, msgId);
  if (!list.length) { el.innerHTML = ''; return; }
  // 按 emoji 聚合计数；本机回应过的组可点击撤回。
  const self = String((window.__chatSelfFP) || '').toLowerCase();
  const groups = new Map();
  for (const r of list) {
    const g = groups.get(r.emoji) || { n: 0, mine: false };
    g.n++;
    if (String(r.actorFp || '').toLowerCase() === self) g.mine = true;
    groups.set(r.emoji, g);
  }
  el.innerHTML = [...groups.entries()].map(([emoji, g]) =>
    `<button class="chat-react-chip${g.mine ? ' mine' : ''}" data-react-emoji="${esc(emoji)}" data-react-msg="${esc(msgId)}">${esc(emoji)}${g.n > 1 ? ` <b>${g.n}</b>` : ''}</button>`
  ).join('');
}

/** 回应选择浮层：几个常用 emoji + 一行自定义。 */
const CHAT_REACT_EMOJIS = ['👍', '😂', '❤️', '🎉', '😮', '😢', '🤔', '🫡'];

function showReactPicker(msg, anchorEl) {
  document.querySelector('.chat-react-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'chat-react-menu glass';
  menu.innerHTML = CHAT_REACT_EMOJIS.map(e => `<button class="chat-react-option" data-react-emoji="${e}" data-react-msg="${esc(msg.id)}">${e}</button>`).join('');
  document.body.appendChild(menu);
  const r = anchorEl.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - mr.width - 8))}px`;
  menu.style.top = `${Math.max(8, r.top - mr.height - 6)}px`;
  menu.style.zIndex = '95';
  const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('.chat-react-option');
    if (!opt) return;
    menu.remove();
    toggleChatReact(chatActiveId(), opt.dataset.reactMsg, opt.dataset.reactEmoji);
  });
}

/** 加 / 撤一个回应（本机已回应过同一 emoji 时撤，反之加）。 */
async function toggleChatReact(conv, msgId, emoji) {
  if (!conv || !msgId) return;
  const self = String((window.__chatSelfFP) || '').toLowerCase();
  const mine = reactionsOf(conv, msgId).some(r => String(r.actorFp || '').toLowerCase() === self && r.emoji === emoji);
  try { await api.chatReact(conv, msgId, emoji, !mine); }
  catch (e) { toast(t('chat.reactFailed', { msg: errText(e) })); }
}

/* ── 大文件卡片（四期）：按需拉取 ── */

/**
 * 点卡片上的「下载」：后端 fget 从卡片作者处拉文件本体，
 * 进度复用 chat:progress 事件（进度条按消息 ID 对齐气泡）。
 * 成功后后端会推一次补了 path 的定稿消息，卡片自动换成「打开 / 定位」。
 */
async function chatPullFile(msgId, total) {
  const conv = chatActiveId();
  if (!conv || !msgId) return;
  if (chatProgress.has(msgId)) return; // 正在拉，别重复点
  chatProgress.set(msgId, { sent: 0, total });
  renderChatThread();
  try {
    await api.chatPullFile(conv, msgId);
    chatProgress.delete(msgId);
  } catch (e) {
    chatProgress.delete(msgId);
    toast(t('chat.bigPullFail', { msg: errText(e) }));
    renderChatThread();
  }
}

async function chatSendNow(kind, text, filePath) {
  const convId = chatActiveId();
  if (!convId) { toast(t('chat.pickContact')); return; }
  if (chatSending) return;
  if (chatIsRoom()) {
    // 群聊：主机随时可发；成员要求主机在线。
    const room = chatRoomsList.find(r => r.id === chatActiveRoom);
    if (room && !room.isHost && !room.hostOnline) { toast(t('chat.hostOffline')); return; }
    chatSending = true;
    try {
      const pending = {
        id: 'local-' + Date.now(), dir: 'out', kind, text: text || '',
        name: filePath ? filePath.split(/[\\/]/).pop() : '', path: filePath || '',
        room: chatActiveRoom, ts: Date.now(),
      };
      const arr = chatHistories.get(chatActiveRoom) || [];
      arr.push(pending);
      chatHistories.set(chatActiveRoom, arr);
      renderChatThread();
      const res = await api.chatSendRoom(chatActiveRoom, kind, text || '', filePath || '', chatReplyCtx?.id || '');
      if (chatReplyCtx && chatReplyCtx.conv === chatActiveRoom) resetChatReply();
      chatDrafts.delete(chatActiveRoom);
      if (!res) throw new Error('no result');
      if (res.state === 'ok' && room) { room.lastSeq = Math.max(room.lastSeq || 0, res.seq || 0); renderChatGap(); }
    } catch (e) {
      toast(t('chat.sendFailed', { msg: errText(e) }));
      const arr = chatHistories.get(chatActiveRoom) || [];
      const last = arr[arr.length - 1];
      if (last && String(last.id).startsWith('local-')) { last.state = 'failed'; last.err = errText(e); renderChatThread(); }
    } finally {
      chatSending = false;
    }
    return;
  }
  const c = chatContactsList.find(c => String(c.fp).toLowerCase() === chatActiveFp);
  if (!c?.online) { toast(t('chat.peerOffline')); return; }
  if (c.chatPort <= 0) { toast(t('chat.peerNoChat')); return; }
  chatSending = true;
  try {
    // 发送中的占位消息先上屏（后端也会推一次，幂等合并）。
    const pending = {
      id: 'local-' + Date.now(), dir: 'out', kind, text: text || '',
      name: filePath ? filePath.split(/[\\/]/).pop() : '', path: filePath || '',
      peerFp: chatActiveFp, peerName: c.name, ts: Date.now(),
    };
    const arr = chatHistories.get(chatActiveFp) || [];
    arr.push(pending);
    chatHistories.set(chatActiveFp, arr);
    renderChatThread();
    const res = await api.chatSend(chatActiveFp, c.addr || '', kind, text || '', filePath || '', chatReplyCtx?.id || '');
    if (chatReplyCtx && chatReplyCtx.conv === chatActiveFp) resetChatReply();
    chatDrafts.delete(chatActiveFp);
    if (!res) throw new Error('no result');
  } catch (e) {
    toast(t('chat.sendFailed', { msg: errText(e) }));
    // 占位消息标记失败，让用户看到而不是凭空消失。
    const arr = chatHistories.get(chatActiveFp) || [];
    const last = arr[arr.length - 1];
    if (last && String(last.id).startsWith('local-')) { last.state = 'failed'; last.err = errText(e); renderChatThread(); }
  } finally {
    chatSending = false;
  }
}

async function chatSendText() {
  const input = $('chatInput');
  const text = (input.value || '').trim();
  if (!text) return;
  input.value = '';
  input.style.height = 'auto';
  await chatSendNow('text', text, '');
  resetChatReply();
}

/** pickFiles 返回 FileDTO[]（{name,path,size}），逐条串行发，保证顺序。 */
async function chatSendFiles() {
  let files = [];
  try { files = (await api.pickFiles()) || []; } catch { return; }
  for (const f of files) {
    if (!f?.path) continue;
    const ext = (f.name || '').split('.').pop()?.toLowerCase() || '';
    const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
    await chatSendNow(isImage ? 'image' : 'file', '', f.path);
  }
}

/** 截图：Go 侧抓屏 → PNG → 按图片消息发送。 */
async function chatSendScreenshot() {
  // 三种方式让用户自己挑：框选一块 / 整屏（藏掉本窗口）/ 整屏（留着本窗口）。
  // 之前只有一种「全屏」，而且画面正中杵着聊天窗口自己，用户既没法裁也躲不掉。
  showChatShotMenu();
}

/** 截图方式菜单。 */
function showChatShotMenu() {
  document.querySelector('.chat-shot-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'chat-shot-menu glass';
  const items = [
    { mode: 'region', ico: '✂', title: t('chat.shotRegion'),     hint: t('chat.shotRegionHint') },
    { mode: 'full',   ico: '▣', title: t('chat.shotFull'),       hint: t('chat.shotFullHint') },
    { mode: 'keep',   ico: '▤', title: t('chat.shotFullKeep'),  hint: t('chat.shotFullKeepHint') },
  ];
  menu.innerHTML = `<div class="chat-shot-menu-title">${esc(t('chat.shotMenuTitle'))}</div>` +
    items.map(it => `<button class="chat-shot-item" data-mode="${esc(it.mode)}">
        <span class="chat-shot-ico">${esc(it.ico)}</span>
        <span class="chat-shot-text"><b>${esc(it.title)}</b><i>${esc(it.hint)}</i></span>
      </button>`).join('');

  const btn = $('chatShotBtn');
  const r = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.left = `${Math.max(8, r.left)}px`;
  menu.style.bottom = `${window.innerHeight - r.top + 6}px`;
  menu.style.zIndex = '95';
  document.body.appendChild(menu);

  const close = (ev) => {
    if (!menu.contains(ev.target) && ev.target !== btn) {
      menu.remove();
      document.removeEventListener('click', close);
    }
  };
  setTimeout(() => document.addEventListener('click', close), 0);
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.chat-shot-item');
    if (!item) return;
    menu.remove();
    document.removeEventListener('click', close);
    const mode = item.dataset.mode;
    if (mode === 'region') chatShotRegionFlow();
    else chatShotWholeFlow(mode === 'keep');
  });
}

/**
 * 整屏截图：抓一张整屏直接发。
 * hideSelf 为真时先藏起本窗口——不然画面正中就是聊天窗口自己。
 */
async function chatShotWholeFlow(hideSelf) {
  let shot;
  try { shot = await api.chatCaptureScreenshot(hideSelf); }
  catch (e) { toast(t('chat.shotFailed', { msg: errText(e) })); return; }
  if (!shot?.path) { toast(t('chat.shotFailed', { msg: 'no file' })); return; }
  await chatSendNow('image', '', shot.path);
}

/**
 * 区域框选：藏起本窗口 → 抓整屏 → 在这张图上拖一个框 → 裁剪 → 发送。
 *
 * 框选落在**已抓到的图片**上而不是屏幕上：用户在图上拖的框直接就是图片像素，
 * 不用做「网页坐标 → 屏幕坐标 → 多显示器偏移 → DPI 缩放」这四层换算，
 * 也就不会出现「框的和实际差半个屏」这种事。
 */
async function chatShotRegionFlow() {
  let shot;
  try { shot = await api.chatCaptureScreenshot(true); }
  catch (e) { toast(t('chat.shotFailed', { msg: errText(e) })); return; }
  if (!shot?.path) { toast(t('chat.shotFailed', { msg: 'no file' })); return; }

  let data;
  try { data = await api.chatReadShot(shot.path); }
  catch (e) { toast(t('chat.shotFailed', { msg: errText(e) })); return; }
  if (!data?.b64) { toast(t('chat.shotFailed', { msg: 'no image' })); return; }

  const pick = await chatShotSelectOverlay(data.b64);
  if (!pick || pick.mode === 'cancel') return;

  let out = shot;
  if (pick.mode === 'region') {
    try { out = await api.chatCropShot(shot.path, pick.x, pick.y, pick.w, pick.h); }
    catch (e) { toast(t('chat.shotFailed', { msg: errText(e) })); return; }
  }
  if (!out?.path) { toast(t('chat.shotFailed', { msg: 'no file' })); return; }
  await chatSendNow('image', '', out.path);
}

/**
 * 框选层：把抓到的整屏图铺开，用户拖框。
 * 返回 {mode:'region',x,y,w,h}（图片像素）/ {mode:'full'} / {mode:'cancel'}。
 */
function chatShotSelectOverlay(b64) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'shot-overlay';
    overlay.innerHTML = `
      <div class="shot-stage">
        <img class="shot-img" src="data:image/png;base64,${b64}" draggable="false" alt="">
        <div class="shot-sel" hidden></div>
      </div>
      <div class="shot-bar">
        <span class="shot-hint">${esc(t('chat.shotDragHint'))}</span>
        <span class="shot-size"></span>
        <button class="shot-btn" data-act="full">${esc(t('chat.shotUseFull'))}</button>
        <button class="shot-btn ghost" data-act="cancel">${esc(t('chat.shotCancel'))}</button>
      </div>`;
    document.body.appendChild(overlay);

    const img = overlay.querySelector('.shot-img');
    const sel = overlay.querySelector('.shot-sel');
    const size = overlay.querySelector('.shot-size');
    let start = null;
    let cur = null;
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish({ mode: 'cancel' }); }
    };
    document.addEventListener('keydown', onKey);

    // 屏幕坐标 → 图片像素。
    const toImage = (e) => {
      const r = img.getBoundingClientRect();
      const sx = img.naturalWidth / r.width;
      const sy = img.naturalHeight / r.height;
      return {
        x: Math.max(0, Math.min(img.naturalWidth, (e.clientX - r.left) * sx)),
        y: Math.max(0, Math.min(img.naturalHeight, (e.clientY - r.top) * sy)),
      };
    };
    // 图片像素 → 叠加层上的 CSS 像素（选框要贴着图画）。
    const toCss = (x, y) => {
      const r = img.getBoundingClientRect();
      const sx = r.width / img.naturalWidth;
      const sy = r.height / img.naturalHeight;
      return { x: x * sx, y: y * sy };
    };

    const paint = () => {
      if (!start || !cur) return;
      const x = Math.min(start.x, cur.x);
      const y = Math.min(start.y, cur.y);
      const w = Math.abs(cur.x - start.x);
      const h = Math.abs(cur.y - start.y);
      const c = toCss(x, y);
      sel.hidden = false;
      sel.style.left = `${c.x}px`;
      sel.style.top = `${c.y}px`;
      sel.style.width = `${w * (img.getBoundingClientRect().width / img.naturalWidth)}px`;
      sel.style.height = `${h * (img.getBoundingClientRect().height / img.naturalHeight)}px`;
      size.textContent = t('chat.shotSelected', { w: Math.round(w), h: Math.round(h) });
    };

    overlay.addEventListener('mousedown', (e) => {
      if (e.target !== img) return;
      e.preventDefault();
      start = toImage(e);
      cur = start;
      paint();
    });
    overlay.addEventListener('mousemove', (e) => {
      if (!start) return;
      cur = toImage(e);
      paint();
    });
    overlay.addEventListener('mouseup', (e) => {
      if (!start) return;
      cur = toImage(e);
      const x = Math.min(start.x, cur.x);
      const y = Math.min(start.y, cur.y);
      const w = Math.round(Math.abs(cur.x - start.x));
      const h = Math.round(Math.abs(cur.y - start.y));
      start = null;
      // 误点（没拖动）不算选区：让它继续等着，而不是发一张 0×0 的图。
      if (w < 8 || h < 8) return;
      finish({ mode: 'region', x: Math.round(x), y: Math.round(y), w, h });
    });

    overlay.querySelector('.shot-bar').addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'full') finish({ mode: 'full' });
      else if (act === 'cancel') finish({ mode: 'cancel' });
    });
  });
}

/** 粘贴截图：剪贴板里的图片 → SaveImageFile 落盘 → 按图片发送。 */
async function chatHandlePaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const it of items) {
    if (it.type?.startsWith('image/')) {
      e.preventDefault();
      const blob = it.getAsFile();
      if (!blob) return;
      const b64 = await blobToBase64(blob);
      // 文件名里不能有冒号（Windows 非法），也别依赖本地化的时间格式：
      // 之前用 toLocaleString 拼出来的是「11/18 14:33:32」，落盘直接被系统拒绝。
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const name = `截图 ${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}-${p2(now.getMinutes())}-${p2(now.getSeconds())}.png`;
      try {
        const saved = await api.saveImageFile(name, b64);
        if (saved?.path) await chatSendNow('image', '', saved.path);
      } catch (err) { toast(t('chat.pasteFailed', { msg: errText(err) })); }
      return;
    }
  }
}

/** 添加好友：从在线设备里选（必须广播了 chat 端口才能聊）。 */
function showChatAddPicker() {
  const existing = new Set(chatContactsList.map(c => String(c.fp).toLowerCase()));
  const candidates = devices.filter(d => d.fingerprint && !existing.has(String(d.fingerprint).toLowerCase()));
  document.querySelector('.chat-add-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'chat-add-menu glass';
  if (!candidates.length) {
    menu.innerHTML = `<div class="chat-add-empty">${esc(t('chat.noCandidates'))}</div>`;
  } else {
    menu.innerHTML = candidates.map(d => `<button class="chat-add-item" data-fp="${esc(d.fingerprint)}" data-name="${esc(d.displayName || d.name)}">
      <span class="chat-avatar sm">${esc((d.displayName || d.name || '?').slice(0, 1).toUpperCase())}</span>
      <span>${esc(d.displayName || d.name)}</span>
      ${d.chatPort > 0 ? '' : `<span class="chat-nochat">${esc(t('chat.peerNoChat'))}</span>`}
    </button>`).join('');
  }
  const btn = $('chatAddBtn');
  const r = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.right = `${window.innerWidth - r.right}px`;
  menu.style.zIndex = '90';
  document.body.appendChild(menu);
  const close = (ev) => { if (!menu.contains(ev.target) && ev.target !== btn) { menu.remove(); document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
  menu.addEventListener('click', async (e) => {
    const item = e.target.closest('.chat-add-item');
    if (!item) return;
    menu.remove();
    try {
      await api.chatAddContact(item.dataset.fp, item.dataset.name || '');
      chatContactsList = (await api.chatContacts()) || [];
      renderChatContacts();
      toast(t('chat.added', { name: item.dataset.name || '' }));
    } catch (err) { toast(t('chat.addFailed', { msg: errText(err) })); }
  });
}

async function chatRemove(fp) {
  const name = contactName(fp);
  try { await api.chatRemoveContact(fp); } catch (e) { toast(t('chat.removeFailed', { msg: errText(e) })); return; }
  if (chatActiveFp === fp) { resetChatHead(); renderChatThread(); }
  chatContactsList = chatContactsList.filter(c => String(c.fp).toLowerCase() !== fp);
  renderChatContacts();
  toast(t('chat.removed', { name }));
}

/* ── 群聊（二期）── */

/** 发起群聊 / 邀请入群的选人浮层：多选在线好友 → 确认。
 *  roomId 为空 = 建新群；否则 = 给已有群加人（仅主机）。 */
function showChatGroupPicker(roomId) {
  const existing = new Set(chatContactsList.map(c => String(c.fp).toLowerCase()));
  const candidates = devices.filter(d => d.fingerprint && d.chatPort > 0 && !existing.has(String(d.fingerprint).toLowerCase()));
  const isCreate = !roomId;
  const editingRoom = isCreate ? null : chatRoomsList.find(r => r.id === roomId);
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  const title = isCreate ? t('chat.newGroup') : t('chat.invite');
  const confirmLabel = isCreate ? t('chat.create') : t('chat.invite');
  overlay.innerHTML = `<div class="chat-modal glass">
    <div class="chat-modal-title">${esc(title)}</div>
    ${isCreate ? `<input class="chat-modal-name" id="chatGroupNameInput" maxlength="60" placeholder="${esc(t('chat.groupName'))}">` : ''}
    <div class="chat-modal-list">
      ${candidates.length ? candidates.map(d => `
        <label class="chat-add-item chat-pick-item">
          <input type="checkbox" value="${esc(d.fingerprint)}" checked>
          <span class="chat-avatar sm">${esc((d.displayName || d.name || '?').slice(0, 1).toUpperCase())}</span>
          <span>${esc(d.displayName || d.name)}</span>
        </label>`).join('')
      : `<div class="chat-add-empty">${esc(t('chat.noCandidates'))}</div>`}
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
      <button class="hint-pill primary" data-ok ${candidates.length ? '' : 'disabled'}>${esc(confirmLabel)}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-ok]').addEventListener('click', async () => {
    const fps = [...overlay.querySelectorAll('input[type="checkbox"]:checked')].map(cb => cb.value);
    const name = isCreate ? (overlay.querySelector('#chatGroupNameInput')?.value || '').trim() : '';
    try {
      if (isCreate) {
        const res = await api.chatCreateRoom(name, fps);
        close();
        chatRoomsList = (await api.chatRooms()) || [];
        renderChatContacts();
        toast(t('chat.roomCreated', { name: res?.room?.name || name }));
        if (res?.room?.id) await openRoom(res.room.id);
        const errs = Object.entries(res?.errors || {});
        if (errs.length) toast(t('chat.invitePartial', { n: errs.length }));
      } else {
        const res = await api.chatInviteMembers(roomId, fps);
        close();
        if (res?.room) {
          chatRoomsList = chatRoomsList.map(r => r.id === roomId ? res.room : r);
          renderChatRoomHead(res.room);
        }
        const okCount = fps.length - Object.keys(res?.errors || {}).length;
        toast(t('chat.inviteDone', { ok: okCount, fail: Object.keys(res?.errors || {}).length }));
        renderChatContacts();
      }
    } catch (err) { toast(t('chat.roomCreateFailed', { msg: errText(err) })); }
  });
}

/** 群成员浮层：只读名册（谁在线、谁是群主、谁是本机）。 */
function showChatMembers(roomId) {
  const room = chatRoomsList.find(r => r.id === roomId);
  if (!room) return;
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  overlay.innerHTML = `<div class="chat-modal glass">
    <div class="chat-modal-title">${esc(room.name)} · ${t('chat.memberCount', { n: (room.members || []).length })}</div>
    <div class="chat-modal-list">
      ${(room.members || []).map(m => `
        <div class="chat-add-item">
          <span class="chat-avatar sm">${esc((m.name || '?').slice(0, 1).toUpperCase())}</span>
          <span>${esc(m.name || m.fp.slice(0, 8))}</span>
          ${m.host ? `<span class="chat-tag">${esc(t('chat.hostTag'))}</span>` : ''}
          ${m.self ? `<span class="chat-tag">${esc(t('chat.selfTag'))}</span>` : ''}
          ${m.online ? '<span class="chat-online-dot"></span>' : ''}
        </div>`).join('')}
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-cancel]').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

/** 退出群聊（成员）/ 解散（主机）。 */
async function chatLeaveRoom(roomId) {
  const room = chatRoomsList.find(r => r.id === roomId);
  if (!room) return;
  const isHost = !!room.isHost;
  if (!window.confirm(isHost ? t('chat.dissolveConfirm', { name: room.name }) : t('chat.leaveConfirm', { name: room.name }))) return;
  try {
    await api.chatLeaveRoom(roomId);
    if (chatActiveRoom === roomId) { resetChatHead(); renderChatThread(); }
    chatRoomsList = chatRoomsList.filter(r => r.id !== roomId);
    renderChatContacts();
    toast(isHost ? t('chat.dissolved', { name: room.name }) : t('chat.leftRoom', { name: room.name }));
  } catch (e) { toast(t('chat.leaveFailed', { msg: errText(e) })); }
}

/** 补拉缺失消息（成员向主机 gpull）。 */
async function chatPullMissing() {
  if (!chatIsRoom()) return;
  const btn = $('chatPullBtn');
  if (btn) { btn.disabled = true; btn.textContent = t('chat.pulling'); }
  try {
    const n = await api.chatPullRoom(chatActiveRoom);
    if (n > 0) toast(t('chat.pulled', { n }));
    else toast(t('chat.pulledNone'));
    // 补拉后房间快照（lastSeq/gap）已由后端刷新，重拉一次元数据。
    const th = await api.chatRoomHistory(chatActiveRoom, 200);
    if (th?.room) {
      chatRoomsList = chatRoomsList.map(r => r.id === chatActiveRoom ? th.room : r);
      chatHistories.set(chatActiveRoom, th.messages || []);
      renderChatThread();
      renderChatGap();
    }
  } catch (e) { toast(t('chat.pullFailed', { msg: errText(e) })); }
  if (btn) { btn.disabled = false; btn.textContent = t('chat.pullMissing'); }
}

/** 重命名：线程头里的名字变成输入框，Enter/失焦保存。 */
function chatStartRename() {
  if (!chatActiveFp) return;
  const el = $('chatPeerName');
  if (el.querySelector('input')) return;
  const cur = el.textContent;
  el.innerHTML = `<input class="chat-rename-input" value="${esc(cur)}" maxlength="32">`;
  const input = el.querySelector('input');
  input.focus(); input.select();
  const save = async () => {
    const v = input.value.trim();
    if (v && v !== cur) {
      try {
        await api.chatRenameContact(chatActiveFp, v);
        chatContactsList = chatContactsList.map(c => String(c.fp).toLowerCase() === chatActiveFp ? { ...c, name: v } : c);
      } catch (e) { toast(t('chat.renameFailed', { msg: errText(e) })); }
    }
    el.textContent = chatContactsList.find(c => String(c.fp).toLowerCase() === chatActiveFp)?.name || cur;
    renderChatContacts();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  input.addEventListener('blur', save);
}

/* ── 引用回复（三期）── */

/** 设置引用上下文并显示输入区上方的预览条。 */
function setChatReply(m) {
  const conv = chatActiveId();
  if (!conv || !m?.id) return;
  let actor = m.actor || '';
  if (!actor && m.dir === 'in') actor = m.peerName || contactName(conv);
  chatReplyCtx = { id: m.id, preview: m.kind === 'text' ? (m.text || '') : `[${m.kind === 'image' ? t('chat.imageLabel') : t('chat.fileLabel')}] ${m.name || ''}`, actor, conv };
  $('chatReplyActor').textContent = actor || t('chat.unknownPeer');
  const preview = chatReplyCtx.preview;
  $('chatReplyPreview').textContent = preview.length > 120 ? preview.slice(0, 120) + '…' : preview;
  $('chatReplyBar').hidden = false;
  $('chatInput')?.focus();
}

/** 清掉引用上下文（发送完成 / 切会话 / 手动取消）。 */
function resetChatReply() {
  chatReplyCtx = null;
  const bar = $('chatReplyBar');
  if (bar) bar.hidden = true;
}

/* ── 消息悬浮操作（三期）── */

/** 处理气泡上的动作按钮：回应 / 引用 / 转发。 */
function onChatMsgAction(act, idx, anchorEl) {
  const msgs = chatHistories.get(chatActiveId()) || [];
  const m = msgs[Number(idx)];
  if (!m) return;
  if (act === 'react') { showReactPicker(m, anchorEl); return; }
  if (act === 'reply') { setChatReply(m); return; }
  if (act === 'forward') { showChatForwardPicker(m); return; }
}

/** 转发：把一条消息（文本 / 图片 / 文件）发给选中的好友或群。 */
function showChatForwardPicker(msg) {
  const targets = [
    ...chatRoomsList.map(r => ({ kind: 'room', id: r.id, name: r.name })),
    ...chatContactsList.map(c => ({ kind: 'dm', id: String(c.fp).toLowerCase(), name: c.name })),
  ];
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  overlay.innerHTML = `<div class="chat-modal glass">
    <div class="chat-modal-title">${esc(t('chat.forwardTitle'))}</div>
    <div class="chat-forward-preview glass">${esc(msg.kind === 'text' ? msg.text : `[${msg.kind === 'image' ? t('chat.imageLabel') : msg.kind === 'bigfile' ? t('chat.bigTag') : t('chat.fileLabel')}] ${msg.name || ''}`)}</div>
    <div class="chat-modal-list">
      ${targets.map(x => `<label class="chat-add-item chat-pick-item">
        <input type="checkbox" value="${esc(x.id)}" data-kind="${x.kind}" ${targets.length === 1 ? 'checked' : ''}>
        <span class="chat-avatar sm">${esc(x.name.slice(0, 1).toUpperCase())}</span>
        <span>${esc(x.name)}</span>
      </label>`).join('') || `<div class="chat-add-empty">${esc(t('chat.noCandidates'))}</div>`}
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
      <button class="hint-pill primary" data-ok>${esc(t('chat.forward'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-ok]').addEventListener('click', async () => {
    const picked = [...overlay.querySelectorAll('input[type="checkbox"]:checked')];
    if (!picked.length) return;
    close();
    let ok = 0, fail = 0;
    for (const cb of picked) {
      try {
        if (cb.dataset.kind === 'room') await api.chatSendRoom(cb.value, msg.kind, msg.text || '', msg.path || '', '');
        else await api.chatSend(cb.value, '', msg.kind, msg.text || '', msg.path || '', '');
        ok++;
      } catch { fail++; }
    }
    toast(fail ? t('chat.forwardPartial', { ok, fail }) : t('chat.forwardDone', { n: ok }));
  });
}

/* ── 置顶（三期）── */

async function chatTogglePin(conv, kind, nowPinned) {
  try {
    await api.chatTogglePin(conv, !nowPinned);
    if (kind === 'room') {
      chatRoomsList = chatRoomsList.map(r => r.id === conv ? { ...r, pinned: !nowPinned } : r);
    } else {
      chatContactsList = chatContactsList.map(c => String(c.fp).toLowerCase() === conv ? { ...c, pinned: !nowPinned } : c);
    }
    renderChatContacts();
  } catch (e) { toast(errText(e)); }
}

/* ── 搜索（三期）── */

/** 搜索面板：关键词 + 会话范围 + 可选时间窗。 */
function showChatSearch() {
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  overlay.innerHTML = `<div class="chat-modal glass chat-modal-wide">
    <div class="chat-modal-title">${esc(t('chat.searchTitle'))}</div>
    <input class="chat-modal-name" id="chatSearchInput" placeholder="${esc(t('chat.searchPlaceholder'))}" autofocus>
    <div class="chat-search-filters">
      <select id="chatSearchScope" class="chat-modal-name">
        <option value="">${esc(t('chat.searchAllConv'))}</option>
        ${chatActiveId() ? `<option value="${esc(chatActiveId())}" selected>${esc(chatIsRoom() ? (chatRoomsList.find(r => r.id === chatActiveRoom)?.name || '') : contactName(chatActiveFp))}</option>` : ''}
      </select>
      <input type="date" id="chatSearchFrom" class="chat-modal-name" title="${esc(t('chat.searchFrom'))}">
      <span class="chat-search-dash">–</span>
      <input type="date" id="chatSearchTo" class="chat-modal-name" title="${esc(t('chat.searchTo'))}" value="${iso(today)}">
    </div>
    <div class="chat-modal-list" id="chatSearchResults">
      <div class="chat-add-empty">${esc(t('chat.searchHint'))}</div>
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const input = overlay.querySelector('#chatSearchInput');
  const scopeSel = overlay.querySelector('#chatSearchScope');
  const fromEl = overlay.querySelector('#chatSearchFrom');
  const toEl = overlay.querySelector('#chatSearchTo');
  const results = overlay.querySelector('#chatSearchResults');
  let timer = null;
  const run = async () => {
    const q = input.value.trim();
    if (!q) { results.innerHTML = `<div class="chat-add-empty">${esc(t('chat.searchHint'))}</div>`; return; }
    const from = fromEl.value ? new Date(fromEl.value + 'T00:00:00').getTime() : 0;
    const to = toEl.value ? new Date(toEl.value + 'T23:59:59').getTime() : 0;
    let msgs = [];
    try { msgs = (await api.chatSearch(q, scopeSel.value || '', from, to)) || []; }
    catch (e) { results.innerHTML = `<div class="chat-add-empty">${esc(errText(e))}</div>`; return; }
    if (!msgs.length) { results.innerHTML = `<div class="chat-add-empty">${esc(t('chat.searchEmpty'))}</div>`; return; }
    results.innerHTML = msgs.map((m, i) => {
      const conv = m.room || String(m.peerFp || '').toLowerCase();
      const who = m.room ? (m.actor || t('chat.unknownPeer')) : (m.dir === 'out' ? t('chat.self') : contactName(conv));
      const convName = m.room ? (chatRoomsList.find(r => r.id === m.room)?.name || t('chat.groupLabel')) : contactName(conv);
      const body = m.kind === 'text' ? (m.text || '') : `[${m.kind === 'image' ? t('chat.imageLabel') : m.kind === 'bigfile' ? t('chat.bigTag') : t('chat.fileLabel')}] ${m.name || ''}`;
      return `<div class="chat-search-item" data-i="${i}" data-conv="${esc(conv)}" data-mid="${esc(m.id)}">
        <div class="chat-search-meta"><b>${esc(who)}</b> · ${esc(convName)} · ${esc(fmtChatTime(m.ts))}</div>
        <div class="chat-search-body">${esc(body)}</div>
      </div>`;
    }).join('');
    results.dataset.msgs = JSON.stringify(msgs);
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 250); });
  [scopeSel, fromEl, toEl].forEach(el => el.addEventListener('change', run));
  results.addEventListener('click', (e) => {
    const item = e.target.closest('.chat-search-item');
    if (!item) return;
    const msgs = JSON.parse(results.dataset.msgs || '[]');
    const m = msgs[Number(item.dataset.i)];
    close();
    jumpToMessage(item.dataset.conv, item.dataset.mid);
  });
  setTimeout(() => input.focus(), 0);
}

/** 从搜索结果跳回会话并高亮那条消息。 */
async function jumpToMessage(conv, msgId) {
  const isRoom = chatRoomsList.some(r => r.id === conv);
  if (isRoom) { if (chatActiveRoom !== conv) await openRoom(conv); }
  else { if (chatActiveFp !== conv) await openChat(conv); }
  const row = document.querySelector(`.chat-row[data-mid="${CSS.escape(msgId)}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.querySelector('.chat-bubble')?.classList.add('flash');
  setTimeout(() => row.querySelector('.chat-bubble')?.classList.remove('flash'), 1600);
}

/* ── 导出（三期）── */

function showChatExportMenu() {
  const conv = chatActiveId();
  if (!conv) { toast(t('chat.exportNeedConv')); return; }
  document.querySelector('.chat-export-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'chat-export-menu glass';
  menu.innerHTML = `
    <button class="chat-add-item" data-fmt="md">📝 Markdown (.md)</button>
    <button class="chat-add-item" data-fmt="html">🌐 HTML (.html)</button>`;
  const btn = $('chatExportBtn');
  const r = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.right = `${window.innerWidth - r.right}px`;
  menu.style.zIndex = '90';
  document.body.appendChild(menu);
  const close = (ev) => { if (!menu.contains(ev.target) && ev.target !== btn) { menu.remove(); document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
  menu.addEventListener('click', async (e) => {
    const item = e.target.closest('[data-fmt]');
    if (!item) return;
    menu.remove();
    try {
      const path = await api.chatExport(conv, item.dataset.fmt);
      if (path) toast(t('chat.exportDone', { path }));
    } catch (err) {
      if (!/cancel|取消/i.test(errText(err))) toast(t('chat.exportFailed', { msg: errText(err) }));
    }
  });
}

/* ── 群聊 @ 补全（三期）── */

/** 在群里输入 @名字 时弹出成员补全；确认后替换为「@名字 」。 */
function handleChatAtComplete() {
  const input = $('chatInput');
  if (!input || !chatIsRoom()) { closeAtMenu(); return; }
  const upto = input.value.slice(0, input.selectionStart || input.value.length);
  const m = upto.match(/@([^\s@]{0,16})$/);
  if (!m) { closeAtMenu(); return; }
  const room = chatRoomsList.find(r => r.id === chatActiveRoom);
  const members = (room?.members || []).filter(x => !x.self);
  const typed = m[1].toLowerCase();
  const candidates = members.filter(x => (x.name || '').toLowerCase().includes(typed)).slice(0, 8);
  if (!candidates.length) { closeAtMenu(); return; }
  if (!chatAtMenu) {
    chatAtMenu = document.createElement('div');
    chatAtMenu.className = 'chat-at-menu glass';
    document.body.appendChild(chatAtMenu);
    chatAtMenu.addEventListener('mousedown', (e) => {
      const opt = e.target.closest('[data-at-name]');
      if (!opt) return;
      e.preventDefault();
      pickAtName(opt.dataset.atName);
    });
  }
  chatAtMenu.innerHTML = candidates.map((x, i) =>
    `<button class="chat-add-item${i === 0 ? ' active' : ''}" data-at-name="${esc(x.name)}">
      <span class="chat-avatar sm">${esc((x.name || '?').slice(0, 1).toUpperCase())}</span>
      <span>${esc(x.name)}${x.host ? ` <span class="chat-tag">${esc(t('chat.hostTag'))}</span>` : ''}</span>
    </button>`).join('');
  const r = input.getBoundingClientRect();
  chatAtMenu.style.left = `${r.left}px`;
  chatAtMenu.style.bottom = `${window.innerHeight - r.top + 6}px`;
  chatAtMenu.style.zIndex = '95';
  chatAtMenu.dataset.query = m[1];
}

function pickAtName(name) {
  const input = $('chatInput');
  if (!input || !chatAtMenu) return;
  const pos = input.selectionStart || input.value.length;
  const upto = input.value.slice(0, pos).replace(/@[^\s@]{0,16}$/, `@${name} `);
  input.value = upto + input.value.slice(pos);
  const caret = upto.length;
  input.setSelectionRange(caret, caret);
  input.focus();
  closeAtMenu();
}

function closeAtMenu() {
  chatAtMenu?.remove();
  chatAtMenu = null;
}

function bindChatUI() {
  const contacts = $('chatContacts');
  contacts?.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); chatRemove(del.dataset.del); return; }
    const leave = e.target.closest('[data-leave]');
    if (leave) { e.stopPropagation(); chatLeaveRoom(leave.dataset.leave); return; }
    const pin = e.target.closest('[data-pin]');
    if (pin) { e.stopPropagation(); chatTogglePin(pin.dataset.pin, pin.dataset.pinKind, pin.dataset.pinState === '1'); return; }
    const row = e.target.closest('.chat-contact');
    if (row?.dataset.room) { openRoom(row.dataset.room); return; }
    if (row) openChat(row.dataset.fp);
  });
  contacts?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.chat-contact');
    if (row) { e.preventDefault(); if (row.dataset.room) openRoom(row.dataset.room); else openChat(row.dataset.fp); }
  });

  $('chatSendBtn')?.addEventListener('click', chatSendText);
  const input = $('chatInput');
  input?.addEventListener('keydown', (e) => {
    // @ 补全浮层开着时：Enter 选第一个候选，Esc 关掉，都不发送。
    if (chatAtMenu) {
      if (e.key === 'Enter') { e.preventDefault(); const first = chatAtMenu.querySelector('.chat-add-item'); if (first) pickAtName(first.dataset.atName); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeAtMenu(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); chatSendText(); }
  });
  input?.addEventListener('paste', chatHandlePaste);
  // 输入框自适应高度（上限 ~6 行）+ 草稿保存 + @ 补全。
  input?.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
    if (chatActiveId()) chatDrafts.set(chatActiveId(), input.value || '');
    handleChatAtComplete();
  });
  input?.addEventListener('blur', () => setTimeout(closeAtMenu, 150));

  $('chatAttachBtn')?.addEventListener('click', chatSendFiles);
  $('chatShotBtn')?.addEventListener('click', chatSendScreenshot);
  $('chatAddBtn')?.addEventListener('click', showChatAddPicker);
  $('chatRenameBtn')?.addEventListener('click', chatStartRename);
  // 群聊（二期）
  $('chatNewGroupBtn')?.addEventListener('click', () => showChatGroupPicker(''));
  $('chatRoomInfoBtn')?.addEventListener('click', () => { if (chatIsRoom()) showChatMembers(chatActiveRoom); });
  $('chatInviteBtn')?.addEventListener('click', () => { if (chatIsRoom()) showChatGroupPicker(chatActiveRoom); });
  $('chatLeaveBtn')?.addEventListener('click', () => { if (chatIsRoom()) chatLeaveRoom(chatActiveRoom); });
  $('chatPullBtn')?.addEventListener('click', chatPullMissing);
  // 补拉提示条可以关掉：它是提醒，不是待办，一直杵在顶上会挡聊天记录。
  $('chatGapClose')?.addEventListener('click', () => {
    if (chatActiveRoom) chatGapDismissed.add(chatActiveRoom);
    renderChatGap();
  });
  // 三期：搜索 / 导出 / 引用取消
  $('chatSearchBtn')?.addEventListener('click', showChatSearch);
  $('chatExportBtn')?.addEventListener('click', showChatExportMenu);
  $('chatReplyCancel')?.addEventListener('click', resetChatReply);

  // 会话区事件委托：图片点击放大（打开原件）、文件打开/定位、失败重发、
  // 气泡动作（回应/引用/转发）、回应 chip（点击撤自己的回应）、引用块点击跳转。
  $('chatMessages')?.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (act) { onChatMsgAction(act.dataset.act, act.dataset.idx, act); return; }
    const chip = e.target.closest('.chat-react-chip');
    if (chip) { toggleChatReact(chatActiveId(), chip.dataset.reactMsg, chip.dataset.reactEmoji); return; }
    const quote = e.target.closest('[data-quote]');
    if (quote && quote.dataset.quote) { jumpToMessage(chatActiveId(), quote.dataset.quote); return; }
    const open = e.target.closest('[data-open]');
    if (open && open.dataset.open) { api.chatOpenFile(open.dataset.open).catch(err => toast(errText(err))); return; }
    const pull = e.target.closest('[data-pull]');
    if (pull && pull.dataset.pull) { chatPullFile(pull.dataset.pull, Number(pull.dataset.pullSize) || 0); return; }
    const reveal = e.target.closest('[data-reveal]');
    if (reveal && reveal.dataset.reveal) { api.revealPath(reveal.dataset.reveal).catch(err => toast(errText(err))); return; }
    const retry = e.target.closest('[data-retry]');
    if (retry !== null) {
      const msgs = chatHistories.get(chatActiveId()) || [];
      const m = msgs[Number(retry.dataset.retry)];
      if (m) chatSendNow(m.kind, m.text || '', m.path || '');
      return;
    }
    const img = e.target.closest('img.chat-img');
    if (img?.dataset.imgPath) api.chatOpenFile(img.dataset.imgPath).catch(() => {});
  });
}

// ─── 视图切换 ───
let currentView = 'send';

function switchView(view) {
  // 离开聊天页时把输入框内容存进草稿（回来时恢复）。
  if (currentView === 'chat' && view !== 'chat') {
    const input = $('chatInput');
    const conv = chatActiveId();
    if (input && conv) {
      const v = input.value || '';
      if (v) chatDrafts.set(conv, v); else chatDrafts.delete(conv);
    }
    closeAtMenu();
  }
  currentView = view;
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('main').scrollTop = 0;
  // 切回记录页时视口变了（main 高度/位置），窗口要重算一次。
  if (view === 'records') requestAnimationFrame(() => renderRecWindow(true));
  if (view === 'settings') configAutomationUI?.refresh().catch(e => console.warn('autoDrop', e));
  // 切到聊天页：在线状态可能变了（后端以 peers 快照合并），拉一次最新联系人。
  if (view === 'chat') {
    api.chatContacts().then((list) => { chatContactsList = list || []; renderChatContacts(); }).catch(() => {});
    api.chatRooms().then((list) => { chatRoomsList = list || []; if (chatIsRoom()) renderChatGap(); renderChatContacts(); }).catch(() => {});
  }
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
  // 公告事件只在「内容真的变了」时推送（后端比对 ETag），直接重渲染即可
  if (events.onNotice) events.onNotice((feed) => renderNotices(feed));
  // 点公告的系统通知：窗口已经被后端拉到前台，这里把那条公告重新摆出来
  if (events.onNoticeOpen) events.onNoticeOpen((id) => { void revealNotice(String(id || '')); });
  events.onIncoming((dto) => showIncoming(dto));
  events.onIncomingCanceled((id) => { if (currentIncoming && (!id || currentIncoming.id === id)) closeIncoming(); });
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

  // 标题栏本机地址一键复制：手机端手动连接时对着屏幕抄 IP 太折磨
  $('tbAddrCopy')?.addEventListener('click', async () => {
    const val = $('tbAddrVal')?.textContent || '';
    if (!val || val === '—') return;
    try { await navigator.clipboard.writeText(val); toast(t('toast.copied')); } catch { /* 同上，静默 */ }
  });

  // 收件页「直连地址」区块的复制按钮：同标题栏，纯地址、不校验接收状态
  $('riAddrCopy')?.addEventListener('click', async () => {
    const val = $('riAddr')?.textContent || '';
    if (!val || val === '—') return;
    try { await navigator.clipboard.writeText(val); toast(t('toast.copied')); } catch { /* 同上，静默 */ }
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

  // 大文件防手滑：单批超过阈值（默认 500MB）先确认一次再发
  let pendingSend = false;
  const doSendBatch = async () => {
    const list = targets();
    if (!list.length || !queued.length) return;
    // 忙碌门禁：批次进行中再点会静默起第二笔，两笔共用进度（旧版的真实 bug）。
    if (runningSends() > 0) { toast(t('err.busy')); return; }
    $('sendCta').disabled = true;
    try {
      if (list.length === 1) {
        await api.sendFiles(list[0].addr, queued, list[0].fingerprint, $('sendNote').value.trim());
      } else {
        await api.sendFilesMany(list.map(x => x.addr), queued, $('sendNote').value.trim());
      }
    } catch (e) {
      toast(t('transfer.sendFailed', { msg: errText(e) }));
      $('sendCta').disabled = false;
    }
  };
  $('sendCta').addEventListener('click', () => {
    const list = targets();
    if (!list.length || !queued.length) return;
    if (runningSends() > 0) { toast(t('err.busy')); return; }
    // 重复提示：同名同大小的文件之前成功传出去过，轻提示不打断流程。
    // 历史里 peer 是名字、这里的目标是地址，对不上就不用对——
    // 「发过没有」比「发给谁」更防手滑。
    const seen = new Set(
      records.filter(r => r.direction === 'send' && r.ok && r.fileCount === 1)
             .map(r => `${r.fileName}|${r.totalBytes}`));
    const dup = queued.filter(f => seen.has(`${f.name}|${f.size}`)).length;
    if (dup) toast(t('queue.duplicate', { n: dup }));
    const total = queued.reduce((s, f) => s + (f.size || 0), 0);
    if (total > BIG_SEND_BYTES) {
      pendingSend = true;
      $('bsDesc').textContent = t('send.bigDesc', { size: humanBytes(total), n: list.length });
      $('bigSendModal').hidden = false;
      return;
    }
    doSendBatch();
  });
  $('bsConfirm')?.addEventListener('click', () => {
    $('bigSendModal').hidden = true;
    if (pendingSend) { pendingSend = false; doSendBatch(); }
  });
  $('bsCancel')?.addEventListener('click', () => {
    $('bigSendModal').hidden = true;
    pendingSend = false;
  });

  // 一键重试：失败的传输原样再发一遍（逐台顺序发，失败各自 toast）
  $('tcRetry')?.addEventListener('click', async () => {
    if (!failedSends.length) return;
    if (runningSends() > 0) { toast(t('err.busy')); return; }
    const list = failedSends.splice(0);
    syncRetryBtn();
    for (const f of list) {
      try { await api.sendFiles(f.addr, f.files, f.fp); }
      catch (e) { toast(t('transfer.sendFailed', { msg: errText(e) })); }
    }
  });

  // 收件页「打开保存目录」：接收完成的最后一跳，别让用户自己去翻资源管理器
  $('riOpenDest')?.addEventListener('click', async () => {
    if (!settings.destDir) { toast(t('recv.destEmpty')); return; }
    try { await api.revealPath(settings.destDir); }
    catch (e) { toast(t('records.revealFailed', { msg: errText(e) })); }
  });

  // 完成提示音开关：本地偏好，存 localStorage 不进配置文件
  const soundBtn = $('setSound');
  if (soundBtn) {
    const syncSound = () => soundBtn.setAttribute('aria-checked', soundDoneOn() ? 'true' : 'false');
    soundBtn.addEventListener('click', () => {
      localStorage.setItem('sound.done', soundDoneOn() ? '0' : '1');
      syncSound();
    });
    syncSound();
  }

  // 窗口置顶：状态记忆在 localStorage，重启恢复
  const pinBtn = $('winPin');
  if (pinBtn) {
    const syncPin = async () => {
      const on = localStorage.getItem('window.pinned') === '1';
      pinBtn.classList.toggle('on', on);
      pinBtn.title = t(on ? 'win.unpin' : 'win.pin');
      try { await Runtime.Window.SetAlwaysOnTop(on); } catch { /* 预览模式无窗口 */ }
    };
    pinBtn.addEventListener('click', () => {
      const on = localStorage.getItem('window.pinned') === '1';
      localStorage.setItem('window.pinned', on ? '0' : '1');
      syncPin();
    });
    syncPin();
  }

  // 剪贴板图片直发：往文本框 Ctrl+V 一张截图，自动落盘进待传清单。
  // 纯文本粘贴不受影响；后端 SaveImageFile 落到临时目录后走普通文件通道。
  $('textInput')?.addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const img = items.find(x => x.kind === 'file' && x.type && x.type.startsWith('image/'));
    if (!img) return;   // 文本照常粘
    e.preventDefault();
    const blob = img.getAsFile();
    if (!blob) return;
    try {
      const b64 = await blobToBase64(blob);
      const stamp = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const timeStr = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}-${pad(stamp.getMinutes())}-${pad(stamp.getSeconds())}`;
      const file = await api.saveImageFile(t('send.pasteImageName', { time: timeStr }), b64);
      if (!file) { toast(t('send.pasteImageFailed', { msg: 'empty' })); return; }
      const added = mergeQueue([file]);
      renderQueue();
      if (added) toast(t('send.pasteImageAdded'));
      else toast(t('queue.exists'));
    } catch (err) {
      toast(t('send.pasteImageFailed', { msg: err?.message || err }));
    }
  });

  // 设备卡片右键菜单：把散在各处的设备操作收进一处（复制 IP / 改备注 / 取剪贴板 / 设为目标）
  const ctxMenu = document.createElement('div');
  ctxMenu.className = 'ctx-menu';
  ctxMenu.hidden = true;
  document.body.appendChild(ctxMenu);
  const closeCtx = () => { ctxMenu.hidden = true; };
  document.addEventListener('click', closeCtx);
  document.addEventListener('scroll', closeCtx, true);
  window.addEventListener('blur', closeCtx);
  $('devices').addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.device');
    if (!card) return;
    e.preventDefault();
    const d = devices.find(x => x.id === card.dataset.addr);
    if (!d) return;
    const items = [
      { label: t('send.ctxCopyIp'), act: async () => { try { await navigator.clipboard.writeText(d.addr); toast(t('toast.copied')); } catch { /* 静默 */ } } },
      { label: t('send.ctxRename'), act: () => renamePeer(d) },
      { label: t('send.ctxPullClip'), act: () => { api.pullClipboardFrom(d.id, d.fingerprint).catch(er => toast(t('transfer.sendFailed', { msg: errText(er) }))); } },
      { label: multiMode ? t('send.ctxPick') : t('send.ctxTarget'), act: () => selectDevice(d.id) },
    ];
    ctxMenu.innerHTML = items.map((it, i) => `<button type="button" data-ctx="${i}">${esc(it.label)}</button>`).join('');
    ctxMenu.hidden = false;
    // 防止贴着屏幕右/下缘被裁掉
    const r = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.min(e.clientX, window.innerWidth - r.width - 8) + 'px';
    ctxMenu.style.top = Math.min(e.clientY, window.innerHeight - r.height - 8) + 'px';
    ctxMenu.onclick = (ev) => {
      const b = ev.target.closest('[data-ctx]');
      if (!b) return;
      closeCtx();
      items[Number(b.dataset.ctx)].act();
    };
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
    const addr = $('riAddr')?.textContent || '';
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
  const autoRulePatch = (patch) => saveSettings({ autoRules: { ...(settings.autoRules || {}), ...patch } });
  const bindAutoRuleToggle = (id, key) => $(id).addEventListener('click', () => {
    const next = $(id).getAttribute('aria-checked') !== 'true';
    setToggle(id, next); autoRulePatch({ [key]: next });
  });
  bindAutoRuleToggle('setAutoRules', 'enabled');
  bindAutoRuleToggle('setTrustedAutoAccept', 'trustedAutoAccept');
  bindAutoRuleToggle('setBlockText', 'blockText');
  $('setAutoAcceptExts').addEventListener('change', e => autoRulePatch({ autoAcceptExts: e.target.value }));
  $('setAutoRejectExts').addEventListener('change', e => autoRulePatch({ autoRejectExts: e.target.value }));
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
  // 发文字到手机：验证码/链接「在电脑看到、要在手机用」的通道。
  // 手机页在下一轮轮询里收到，顶部出现文字卡，一键复制。
  if ($('smSendText')) {
    $('smSendText').addEventListener('click', async () => {
      const input = $('smText');
      const txt = (input.value || '').trim();
      if (!txt) return;
      const btn = $('smSendText');
      btn.disabled = true;
      try {
        await api.shareSendText(txt);
        input.value = '';
        toast(t('share.textDone'));
      } catch (e) {
        toast(t('share.textFailed', { msg: errText(e) }));
      } finally {
        btn.disabled = false;
      }
    });
    // 回车直接发，输入验证码时最顺手。
    $('smText').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); $('smSendText').click(); }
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
  // 聊天消息保留期：0 = 永久。清理由 Go 侧每日循环执行，这里只落盘。
  if ($('setChatRetention')) {
    $('setChatRetention').addEventListener('change', e => {
      const v = Math.max(0, Math.min(3650, Number(e.target.value) || 0));
      saveSettings({ chatRetentionDays: v });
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
  const recPeerSel = $('recPeer');
  if (recPeerSel) {
    recPeerSel.addEventListener('change', () => {
      recPeerVal = recPeerSel.value;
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
  $('btnUpgradeAll').addEventListener('click', async () => {
    const btn = $('btnUpgradeAll');
    btn.disabled = true;
    try { const result = await api.sendInstallerToAll(); toast(t('send.upgradeQueued', { n: result?.queued || 0 })); }
    catch (e) { toast(t('invite.sendFailed', { msg: errText(e) })); }
    finally { btn.disabled = false; }
  });
  $('imOpen').addEventListener('click', async () => {
    try { await api.openDownloadPage(); } catch (e) { toast(e?.message || t('invite.openFailed')); }
  });
  $('ubClose').addEventListener('click', () => { $('updateBanner').hidden = true; });

  /* 客户端公告：关闭 = 记本地已读；按钮走系统浏览器 */
  $('nbClose').addEventListener('click', () => {
    const id = $('noticeBar').dataset.noticeId;
    if (id) dismissCurrentNotice(id);
  });
  $('nbAction').addEventListener('click', () => {
    void openNoticeAction($('nbAction').dataset.url);
  });
  $('nmClose').addEventListener('click', () => {
    const id = $('noticeModal').dataset.noticeId;
    if (id) dismissCurrentNotice(id);
  });
  $('nmAction').addEventListener('click', () => {
    void openNoticeAction($('nmAction').dataset.url);
  });
  // Esc 关弹窗：与其它弹层保持一致，键盘用户不该被困在一个遮罩里
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('noticeModal').hidden) return;
    const id = $('noticeModal').dataset.noticeId;
    if (id) dismissCurrentNotice(id);
  });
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
  $('inFiles').addEventListener('change', e => {
    if (e.target.matches('.in-pick')) {
      currentIncoming._picked = incomingPicked();
      updateIncomingSelection();
    }
  });
  $('inSelectAll').addEventListener('change', e => {
    document.querySelectorAll('#inFiles .in-pick').forEach(el => { el.checked = e.target.checked; });
    if (currentIncoming) currentIncoming._picked = incomingPicked();
    updateIncomingSelection();
  });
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
    finally { btn.textContent = old; btn.disabled = false; refreshLastCheck(); }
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

/** 版本号露出：首页 eyebrow 徽标 + 侧边栏底部徽标 + 设置页「关于」行（后两处点击复制排障信息）。
 *  值只信后端 GetAppInfo，前端不硬编码，避免两处漂移。 */
function fillVersion() {
  const ver = appInfo.version ? `v${appInfo.version}` : '';
  const pill = $('appVer');
  if (pill) {
    if (ver) { pill.textContent = ver; pill.hidden = false; }
    else pill.hidden = true;
  }
  const copyDebug = async () => {
    const lines = [
      `${ver} · 协议 ${appInfo.protocol || '1'}`,
      appInfo.shortCode ? `身份码 ${appInfo.shortCode}` : '',
      appInfo.fingerprint ? `指纹 ${appInfo.fingerprint}` : '',
    ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      toast(t('toast.copied'));
    } catch { /* 剪贴板被拒就静默，别为一个小徽标弹错误 */ }
  };
  for (const id of ['selfVer', 'setVer']) {
    const el = $(id);
    if (!el) continue;
    if (!ver) { el.hidden = true; continue; }
    el.textContent = ver;
    el.hidden = false;
    el.onclick = copyDebug;
  }
}

/** 「上次检查更新」：设置页展示。Go 侧在每次真实出网检查后记录（失败也算）。
 *  长驻托盘用户靠每日静默复查保持这个值新鲜——设置页要能看到它确实在转。 */
async function refreshLastCheck() {
  const el = $('setLastCheck');
  if (!el) return;
  try {
    const info = await api.versionInfo();
    el.textContent = info?.lastUpdateCheck || t('settings.lastCheckNever');
  } catch { el.textContent = '—'; }
}

async function init() {
  applyPlatform();
  // 关键：先等 Wails runtime 注入完成，再订阅事件与调用 API。
  // 否则在真实桌面端会把事件订阅到 mock listener 上、把设置写进 mock 内存。
  await waitForRuntime();
  bindEvents();
  bindUI();
  configAutomationUI = bindConfigAutomationUI({
    api, toast, isVisible: () => currentView === 'settings',
    onImported: async () => {
      settings = await api.getSettings();
      applyLanguage(settings.language || 'zh');
      applyReceiveState(await api.getReceiveState());
    },
  });

  try { appInfo = (await api.getAppInfo()) || appInfo; } catch (e) { console.warn('getAppInfo', e); }
  // 身份码先按后端给的值填上：收件页在「未开启接收」时也要能看到它是谁。
  if ($('riFp') && appInfo.shortCode) $('riFp').textContent = appInfo.shortCode;
  fillVersion();
  refreshLastCheck();

  await loadSettings();
  // 语言以用户保存的为准；这一步同时会把静态文案刷成对应语言。
  applyLanguage(settings.language || 'zh');

  await loadHistory();
  await loadBookmarks();
  await refreshShareState();
  await initChat();
  bindChatUI();
  // 公告：先拿一次缓存值（事件可能早于订阅），之后由后端推送更新
  await refreshNotices();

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
