// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。



export let devices = [];

export let selectedAddr = '';

export let selectedName = ''; // 当前目标的显示名；手动直连时就是 IP:端口

export let multiMode = false;        // 多选模式：点设备是「勾选」而不是「换目标」

export let picked = new Set();       // 多选模式下已勾选的 addr
// 待传清单持久化：崩溃 / 重启后仍能恢复上次选好的文件（复用本地存储，
// 文件本身不落库，只记 name/path/size——路径失效时发送会给出明确错误）。

export const QUEUE_STORE_KEY = 'yankdrop.preview.queue';

export const SEND_TEMPLATES_KEY = 'yankdrop.send.templates';

export function loadSendTemplates() {
  try {
    const value = JSON.parse(localStorage.getItem(SEND_TEMPLATES_KEY) || '[]');
    return Array.isArray(value) ? value.filter(item => item && typeof item.name === 'string' && typeof item.text === 'string').slice(0, 20) : [];
  } catch { return []; }
}

export function persistSendTemplates() {
  try { localStorage.setItem(SEND_TEMPLATES_KEY, JSON.stringify(sendTemplates)); } catch { /* 隐私模式忽略 */ }
}

export let sendTemplates = loadSendTemplates();

export function loadQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_STORE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(f => f && typeof f.path === 'string') : [];
  } catch { return []; }
}

export function persistQueue() {
  try { localStorage.setItem(QUEUE_STORE_KEY, JSON.stringify(queued)); } catch { /* 隐私模式忽略 */ }
}

export let queued = loadQueue();

export let settings = {
  deviceName: '', destDir: '', theme: 'auto', glass: 'full', autostart: false,
  preferredInterface: '', conflictPolicy: 'rename', minimizeToTray: true,
  notifyOnReceive: true, serverUrl: '', listenPort: 0, requireConfirm: false,
  maxReceiveMB: 0, cleanupDays: 7, language: 'zh',
  trustedOnly: false, dailyQuotaMB: 0, speedLimitMBps: 0, recvSpeedLimitMBps: 0,
  copyHashOnReceive: false, recvCommand: '', hotkeyShow: '', hotkeyShot: '', lanShareEnabled: false,
  mountProtocol: 'smb', mountSource: '', mountUsername: '', mountPassword: '', mountPoint: '',
  hotkeyEnabled: false, autoUpdate: false, perDeviceDir: false, dedupOnReceive: false,
  openFolderOnReceive: false, maxConcurrentRecv: 1, transferPassphrase: '', driveDuration: '7d',
  receiveMode: 'online',
  autoRules: { enabled: false, trustedAutoAccept: false, autoAcceptExts: '', autoRejectExts: '', blockText: false },
  quietHours: { enabled: false, start: '', end: '' },
};

export let appInfo = { version: '', protocol: '1', shortCode: '', fingerprint: '' };

export let records = []; // HistoryDTO[]，来自后端持久化

export let receiving = false;

export const tasks = new Map();

export function runningSends() {
  let n = 0;
  tasks.forEach(x => {
    if (x.direction !== 'recv' && x.state === 'running') n++;
  });
  return n;
}

export let currentView = 'send';

// —— 跨模块写入用的 setter（ES live binding 只允许声明处赋值）——
export function setCurrentView(v) { currentView = v; }
export function setMultiMode(v) { multiMode = v; }
export function setQueued(v) { queued = v; }
export function setReceiving(v) { receiving = v; }
export function setRecords(v) { records = v; }
export function setSelectedAddr(v) { selectedAddr = v; }
export function setSelectedName(v) { selectedName = v; }
export function setSettings(v) { settings = v; }

export function setAppInfo(v) { appInfo = v; }
export function setDevices(v) { devices = v; }
