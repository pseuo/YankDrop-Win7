// Wails 桥接层：统一封装 Call.ByName 与 Events.On。
// 用 ByName（按服务方法全名调用）而非生成的 ByID binding，
// 这样前端不依赖 `wails3 generate bindings` 的产物，dev/生产一致。
//
// 在普通浏览器里（无 Wails runtime）自动降级到 mock，方便独立预览 UI。

import * as Runtime from '@wailsio/runtime';
// 优先用 wails3 生成的 bindings（ByID，官方最健壮路径）。
// 该文件由 `wails3 generate bindings` 生成；若尚未生成，回退到 ByName。
import * as GeneratedService from './bindings/github.com/yankdrop/client/internal/desktop/service.js';

const SERVICE = 'github.com/yankdrop/client/internal/desktop.Service';
const hasBindings = typeof GeneratedService.ListDevices === 'function';

// ─── 运行环境检测 ───
// Wails v3 不是往 index.html 注入 <script>，而是在页面导航完成后用 execJS
// 注入 window.wails / window._wails.flags（见 Go 侧 internal/runtime/runtime.go）。
// 前端 module 脚本执行更早：若在模块顶层同步求值 `!!window.wails`，真实桌面端
// 也会拿到 false，于是所有 API 与窗口控制都误走 mock —— 表现为窗口按钮是摆设、
// 改名不生效。因此这里改成「动态检测 + 等待就绪」，不再用模块加载时的快照。
function detectWails() {
  return typeof window !== 'undefined' && !!(window.wails || window._wails?.flags);
}
let runtimeReady = detectWails();

/** 当前是否运行在 Wails 桌面端（动态，每次调用都重新确认）。 */
export function isWails() {
  if (!runtimeReady && detectWails()) runtimeReady = true;
  return runtimeReady;
}

/**
 * 等待 Wails runtime 注入完成。必须在订阅事件 / 调用任何 API 之前 await，
 * 否则真实事件会订阅到 mock 的 listeners 上而永远收不到。
 * 浏览器预览模式会在超时后 resolve(false) 并降级到 mock。
 */
export function waitForRuntime(timeoutMs = 1500) {
  if (isWails()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener('wails:runtime-config-ready', onReady);
      clearInterval(timer);
      clearTimeout(timeout);
    };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };
    // runtimeInit 注入后会派发该事件（若监听器注册时事件已过，靠下面的轮询兜底）
    const onReady = () => finish(isWails());
    window.addEventListener('wails:runtime-config-ready', onReady);
    const timer = setInterval(() => { if (isWails()) finish(true); }, 40);
    const timeout = setTimeout(() => finish(false), timeoutMs);
  });
}

const bridge = {
  call(name, ...args) {
    if (!isWails()) return mock.call(name, ...args);
    if (hasBindings && typeof GeneratedService[name] === 'function') {
      return GeneratedService[name](...args);
    }
    return Runtime.Call.ByName(`${SERVICE}.${name}`, ...args);
  },
  on(name, handler) {
    if (!isWails()) return mock.on(name, handler);
    return Runtime.Events.On(name, (ev) => handler(ev.data));
  },
};

// ─── 供 UI 调用的 API ───
export const api = {
  listDevices:   () => bridge.call('ListDevices'),
  startDiscovery:() => bridge.call('StartDiscovery'),
  stopDiscovery: () => bridge.call('StopDiscovery'),
  rescanDevices: () => bridge.call('RescanDevices'),
  pickFiles:     () => bridge.call('PickFiles'),
  describePaths: (paths) => bridge.call('DescribePaths', paths),
  takeQueuedFiles: () => bridge.call('TakeQueuedFiles'),
  sendFiles:     (addr, files, fingerprint) => bridge.call('SendFiles', addr, files, fingerprint || ''),
  sendFilesMany: (addrs, files) => bridge.call('SendFilesMany', addrs, files),
  sendText:      (addr, text, fingerprint) => bridge.call('SendText', addr, text, fingerprint || ''),
  cancelTransfer: () => bridge.call('CancelTransfer'),
  pauseTransfer: (taskId, paused) => bridge.call('PauseTransfer', taskId, !!paused),
  probeAddr:     (addr, fp) => bridge.call('ProbeAddr', addr, fp || ''),
  rotateShareToken: () => bridge.call('RotateShareToken'),
  startReceive:  () => bridge.call('StartReceive'),
  stopReceive:   () => bridge.call('StopReceive'),
  getReceiveState:() => bridge.call('GetReceiveState'),
  respondIncoming: (id, accept, remember) => bridge.call('RespondIncoming', id, accept, remember),
  getSettings:   () => bridge.call('GetSettings'),
  setSettings:   (s) => bridge.call('SetSettings', s),
  pickDestDir:   () => bridge.call('PickDestDir'),
  listInterfaces:() => bridge.call('ListInterfaces'),
  listHistory:   () => bridge.call('ListHistory'),
  clearHistory:  () => bridge.call('ClearHistory'),
  revealPath:    (p) => bridge.call('RevealPath', p),
  copyText:      (t) => bridge.call('CopyText', t),
  getAppInfo:    () => bridge.call('GetAppInfo'),
  listTrusted:   () => bridge.call('ListTrusted'),
  forgetTrusted: (fp) => bridge.call('ForgetTrusted', fp),
  setDeviceAlias: (fp, name) => bridge.call('SetDeviceAlias', fp, name || ''),
  cleanupPreview: (days) => bridge.call('CleanupPreview', days),
  cleanupReceived: (days) => bridge.call('CleanupReceived', days),
  /* 更新通道 / 邀请同事 / 发他新版 */
  checkUpdate:    () => bridge.call('CheckUpdate'),
  exportHistoryCSV: () => bridge.call('ExportHistoryCSV'),
  installUpdate:  () => bridge.call('InstallUpdate'),
  downloadUpdate: () => bridge.call('DownloadUpdate'),
  selfCheck:      () => bridge.call('SelfCheck'),
  exportDiagnostics: () => bridge.call('ExportDiagnostics'),
  addFirewallRule:() => bridge.call('AddFirewallRule'),
  listBookmarks:  () => bridge.call('ListBookmarks'),
  bookmarkAddr:   (addr, name, fp) => bridge.call('BookmarkAddr', addr, name || '', fp || ''),
  removeBookmark: (addr) => bridge.call('RemoveBookmark', addr),
  pinBookmark:    (addr, pinned) => bridge.call('PinBookmark', addr, !!pinned),
  startLanShare:  () => bridge.call('StartLanShare'),
  stopLanShare:   () => bridge.call('StopLanShare'),
  getLanShare:    () => bridge.call('GetLanShare'),
  sharePathsToPhone: (paths) => bridge.call('SharePathsToPhone', paths),
  findInstaller:  () => bridge.call('FindInstaller'),
  sendInstaller:  (addr) => bridge.call('SendInstaller', addr),
  openDownloadPage: () => bridge.call('OpenDownloadPage'),
  /* 新增：剪贴板取回 / 日志文件夹 / 近 30 天统计 / 流式自检 */
  pullClipboardFrom: (addr, fp) => bridge.call('PullClipboardFrom', addr, fp || ''),
  openLogFolder:  () => bridge.call('OpenLogFolder'),
  stats30d:       () => bridge.call('Stats30d'),
  selfCheckAsync: () => bridge.call('SelfCheckAsync'),
};

// ─── 事件订阅 ───
export const events = {
  onDevicesFound:   (h) => bridge.on('devices:found', h),
  onTransferStart:  (h) => bridge.on('transfer:start', h),
  onTransferProgress:(h)=> bridge.on('transfer:progress', h),
  onTransferProgressBatch:(h)=> bridge.on('transfer:progress:batch', h),
  onTransferDone:   (h) => bridge.on('transfer:done', h),
  onReceiveState:   (h) => bridge.on('receive:state', h),
  onAppStatus:      (h) => bridge.on('app:status', h),
  onToast:          (h) => bridge.on('app:toast', h),
  onRecordsChanged: (h) => bridge.on('records:changed', h),
  onUpdateFound:    (h) => bridge.on('app:update-found', h),
  onIncoming:       (h) => bridge.on('transfer:incoming', h),
  onIncomingCanceled:(h)=> bridge.on('transfer:incoming-canceled', h),
  onOpenFiles:      (h) => bridge.on('app:open-files', h),
  /* 流式自检：逐项推送 + 完成快照 */
  onSelfCheck:      (h) => bridge.on('app:selfcheck', h),
  onSelfCheckDone:  (h) => bridge.on('app:selfcheck-done', h),
};

// ─── 原生文件拖放 ───
/**
 * onFileDrop 订阅 Wails 的系统级拖放事件，拿到的是**绝对路径数组**。
 *
 * 为什么不能只靠 HTML5 的 drop：WebView2 里的 File 对象没有 path
 * （那是 Electron 补的），只有文件名，后端拿到也打不开。
 * 前提是窗口开了 EnableFileDrop，且目标元素带 data-file-drop-target。
 */
export function onFileDrop(handler) {
  if (!isWails()) return () => {};
  try {
    return Runtime.Events.On('common:WindowFilesDropped', (ev) => {
      const list = ev?.data?.filenames || ev?.filenames || [];
      if (Array.isArray(list) && list.length) handler(list);
    });
  } catch {
    return () => {};
  }
}

// ─── 浏览器预览 mock ───
const mockPeers = [
  { id: '192.168.1.108:45888', name: '会议室 · 投影 PC', displayName: '会议室 · 投影 PC', addr: '192.168.1.108:45888', version: '0.3.0', compatible: true, activity: 'hot', transferCount: 12, fingerprint: 'aabbccddaabbccdd' },
  { id: '192.168.1.117:45901', name: '前台的小米笔记本', displayName: '前台的小米笔记本', addr: '192.168.1.117:45901', version: '0.3.0', compatible: true, activity: 'warm', transferCount: 3, fingerprint: '1122334411223344' },
  { id: '192.168.1.20:45890',  name: 'NAS 存储柜', displayName: 'NAS 存储柜', addr: '192.168.1.20:45890', version: '0.2.0', compatible: false, activity: 'cold', transferCount: 0, fingerprint: 'ffeeddccffeeddcc' },
];
const mockAliases = {};
const DEFAULT_MOCK_SETTINGS = { deviceName: 'Bruce 的 MacBook', destDir: '/Users/bruce/Downloads', theme: 'auto', glass: 'full', autostart: false, preferredInterface: '', conflictPolicy: 'rename', minimizeToTray: true, notifyOnReceive: true, serverUrl: '', listenPort: 0, requireConfirm: false, maxReceiveMB: 0, cleanupDays: 7, language: 'zh', onboardingDone: true };
const MOCK_STORE_KEY = 'yankdrop.preview.settings';
// 预览模式的设置也落 localStorage：刷新页面后改名/换主题仍保留，
// 与桌面端「重启不丢」的行为一致，避免误以为设置没生效。
function loadMockSettings() {
  try {
    const raw = localStorage.getItem(MOCK_STORE_KEY);
    return raw ? { ...DEFAULT_MOCK_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_MOCK_SETTINGS };
  } catch { return { ...DEFAULT_MOCK_SETTINGS }; }
}
function persistMockSettings() {
  try { localStorage.setItem(MOCK_STORE_KEY, JSON.stringify(mockSettings)); } catch { /* 隐私模式下忽略 */ }
}
const mockSettings = loadMockSettings();
const mockInterfaces = [
  { name: 'Wi-Fi', ip: '192.168.1.23', virtual: false },
  { name: 'Ethernet', ip: '192.168.1.88', virtual: false },
  { name: 'vEthernet (WSL)', ip: '172.28.0.1', virtual: true },
  { name: 'docker0', ip: '172.17.0.1', virtual: true },
];
const MOCK_HISTORY_KEY = 'yankdrop.preview.history';
function loadMockHistory() {
  try { const raw = localStorage.getItem(MOCK_HISTORY_KEY); return raw ? JSON.parse(raw) : []; }
  catch { return []; }
}
let mockHistory = loadMockHistory();
let mockReceiveState = { active: false };
let mockBookmarks = [
  { addr: '192.168.1.42:45888', name: '会议室 · 投影 PC', fingerprint: '', lastUsed: Math.floor(Date.now()/1000) - 3600, pinned: true },
];
let mockShare = { active: false };
function persistMockHistory() {
  try { localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(mockHistory)); } catch { /* 隐私模式忽略 */ }
}
const listeners = new Map();

const mock = {
  call(name, ...args) {
    switch (name) {
      case 'ListDevices':    return Promise.resolve(mockPeers);
      case 'StartDiscovery': return Promise.resolve();
      case 'StopDiscovery':  return Promise.resolve();
      case 'GetSettings':    return Promise.resolve(mockSettings);
      case 'SetSettings':    Object.assign(mockSettings, args[0]); persistMockSettings(); return Promise.resolve();
      case 'SetDeviceAlias': {
        const fp = String(args[0] || '').toLowerCase();
        const nm = String(args[1] || '');
        mockAliases[fp] = nm;
        mockPeers.forEach(d => { if (String(d.fingerprint || '').toLowerCase() === fp) { d.alias = nm; d.displayName = nm || d.name; } });
        fire('devices:found', mockPeers.slice());
        return Promise.resolve();
      }
      case 'PickDestDir':    return Promise.resolve(mockSettings.destDir);
      case 'ListInterfaces': return Promise.resolve(mockInterfaces);
      case 'ListHistory':    return Promise.resolve(mockHistory);
      case 'ExportDiagnostics': return Promise.resolve('/tmp/yankdrop-diagnostics-demo.txt');
      case 'ClearHistory':   mockHistory = []; persistMockHistory(); fire('records:changed', null); return Promise.resolve();
      // 更新通道：预览模式给一份「有新版本」的假数据，方便验收提示 UI。
      case 'CheckUpdate': {
        if (!mockSettings.serverUrl) return Promise.resolve({ currentVersion:'0.4.0', latestVersion:'0.4.0', hasUpdate:false, reason:'not-configured' });
        return Promise.resolve({ currentVersion:'0.4.0', latestVersion:'0.5.0', hasUpdate:true, downloadUrl:(mockSettings.serverUrl+'/download.zip'), downloadPageUrl:(mockSettings.serverUrl+'/download'), notes:'示例：修复了局域网发现的稳定性问题。', releasedAt:new Date().toISOString(), sha256:'demo-sha256' });
      }
      case 'FindInstaller':  return Promise.resolve({ name:'YankDrop-Windows-x64-v0.5.0.zip', path:'/tmp/YankDrop-Windows-x64-v0.5.0.zip', size: 7_820_000 });
      case 'SendInstaller': {
        fire('app:toast', '正在把安装包发给对方：YankDrop-Windows-x64-v0.5.0.zip');
        let p = 0;
        const t = setInterval(() => {
          p = Math.min(100, p + 10);
          fire('transfer:progress', { fileName:'YankDrop-Windows-x64-v0.5.0.zip', bytesDone: p*78200, bytesTotal: 7_820_000, percent:p });
          if (p >= 100) { clearInterval(t); fire('app:toast', '安装包已送达，让对方解压后重新运行 YankDrop.exe 即可升级'); }
        }, 150);
        return Promise.resolve();
      }
      case 'OpenDownloadPage': {
        if (!mockSettings.serverUrl) return Promise.reject(new Error('当前是纯局域网模式，没有配置服务地址'));
        fire('app:toast', '已在浏览器打开下载页：' + mockSettings.serverUrl + '/download');
        return Promise.resolve();
      }
      case 'PickFiles':      return Promise.resolve([{ name: '设计稿-final.zip', path: '/tmp/设计稿-final.zip', size: 248 * 1024 * 1024 }]);
      case 'StartReceive':   setTimeout(() => { mockReceiveState = { active:true, deviceName:mockSettings.deviceName, ip:'192.168.1.23', port:45888, dest:mockSettings.destDir, interfaceName:'Wi-Fi', message:'正在等人投递' }; fire('receive:state', mockReceiveState); }, 100); return Promise.resolve();
      case 'StopReceive':    mockReceiveState = { active: false, message: '已停止接收' }; fire('receive:state', mockReceiveState); return Promise.resolve();
      case 'GetReceiveState': return Promise.resolve(mockReceiveState);
      case 'SendFiles': {
        const files = args[1] || [];
        const taskId = 'mock' + Date.now();
        fire('transfer:start', { taskId, direction: 'send', peer: args[0], peerName: args[0], fileCount: files.length, totalBytes: files[0]?.size || 0 });
        let p = 0;
        const t = setInterval(() => {
          p = Math.min(100, p + Math.random() * 8 + 2);
          fire('transfer:progress', { taskId, direction: 'send', peerName: args[0], fileName: files[0]?.name || '文件', bytesDone: Math.round(p/100*(files[0]?.size||1e8)), bytesTotal: files[0]?.size||1e8, percent: p, rate: 86*1024*1024 });
          if (p >= 100) {
            clearInterval(t);
            mockHistory.unshift({ id: String(Date.now()), time: Math.floor(Date.now()/1000), direction: 'send', peer: args[0], fileName: files[0]?.name || '文件', fileCount: files.length, totalBytes: files[0]?.size || 0, durationMs: 1200, verified: true, ok: true });
            persistMockHistory();
            fire('transfer:done', { taskId, direction:'send', ok:true, mode:'lan', fileCount:files.length, totalBytes:files[0]?.size||0, durationMs:1200, verified:true, mismatches:[] });
          }
        }, 160);
        return Promise.resolve();
      }
      case 'RescanDevices':  fire('devices:found', mockPeers); return Promise.resolve();
      case 'DescribePaths':  return Promise.resolve((args[0] || []).map(p => ({
        name: String(p).split(/[\\/]/).pop() || 'file', path: p, size: 4 * 1024 * 1024,
      })));
      case 'TakeQueuedFiles': return Promise.resolve([]);
      case 'SendFilesMany': {
        fire('app:toast', `预览模式：将依次发给 ${(args[0] || []).length} 台设备`);
        return Promise.resolve();
      }
      case 'SendText': {
        fire('app:toast', '预览模式：文本已发送（模拟）');
        return Promise.resolve();
      }
      case 'CancelTransfer': {
        fire('transfer:done', { ok: false, direction: 'send', error: '已取消', fileCount: 0, totalBytes: 0, durationMs: 0, verified: false });
        return Promise.resolve();
      }
      case 'RespondIncoming': return Promise.resolve();
      case 'ListTrusted':    return Promise.resolve([
        { fingerprint: 'a1b2c3d4e5f60718', shortCode: 'a1b2-c3d4-e5f6-0718', name: '会议室 · 投影 PC', addedAt: Math.floor(Date.now() / 1000) - 86400 },
      ]);
      case 'ForgetTrusted':  return Promise.resolve();
      case 'RevealPath':     fire('app:toast', '预览模式：已在文件管理器中定位（模拟）'); return Promise.resolve();
      case 'CopyText':       navigator.clipboard?.writeText(args[0]).catch(() => {}); return Promise.resolve();
      case 'GetAppInfo':     return Promise.resolve({
        version: '0.6.0', protocol: '1', fingerprint: 'a1b2c3d4e5f60718',
        shortCode: 'a1b2-c3d4-e5f6-0718', platform: 'windows', peerTtlSec: 90, partFileDays: 7,
      });
      case 'CleanupPreview':
      case 'CleanupReceived': return Promise.resolve({ count: 3, bytes: 42 * 1024 * 1024 });
      // 地址簿：预览模式下用内存数组，刷新即丢（不写 localStorage，免得和真实配置混淆）。
      case 'ListBookmarks':  return Promise.resolve(mockBookmarks.slice());
      case 'BookmarkAddr': {
        if (!mockBookmarks.some(b => b.addr === args[0])) {
          mockBookmarks.push({ addr: args[0], name: args[1] || '', fingerprint: args[2] || '', lastUsed: Math.floor(Date.now()/1000) });
        }
        return Promise.resolve();
      }
      case 'RemoveBookmark': mockBookmarks = mockBookmarks.filter(b => b.addr !== args[0]); return Promise.resolve();
      case 'PinBookmark': return Promise.resolve();
      // 手机互传：给一个假地址，方便验收二维码/开关的交互。
      case 'StartLanShare': mockShare = { active: true, url: 'http://192.168.1.23:45889/?t=demo-token', port: 45889, token: 'demo-token', shared: 0 }; return Promise.resolve(mockShare);
      case 'StopLanShare':  mockShare = { active: false }; return Promise.resolve();
      case 'GetLanShare':   return Promise.resolve(mockShare);
      case 'SharePathsToPhone': return Promise.resolve((args[0] || []).length);
      case 'AddFirewallRule': return Promise.resolve();
      case 'PauseTransfer': return Promise.resolve();
      case 'RotateShareToken':
        mockShare = { active: true, url: 'http://192.168.1.23:45889/?t=' + Math.random().toString(16).slice(2, 14), port: 45889, shared: mockShare.shared || 0 };
        return Promise.resolve(mockShare);
      // 预览里随机给三种结果：通 / 忙 / 不通，方便看三种提示文案。
      case 'ProbeAddr': {
        const r = Math.random();
        if (r < 0.15) return Promise.reject(new Error('yd:conn-failed|dial udp: timeout'));
        if (r < 0.35) return Promise.resolve({ ok: true, busy: true, ms: 12 + Math.floor(Math.random() * 40) });
        return Promise.resolve({ ok: true, ms: 6 + Math.floor(Math.random() * 30) });
      }
      case 'ExportHistoryCSV': return Promise.resolve('C:/Users/demo/yankdrop-history.csv');
      case 'InstallUpdate':
      case 'DownloadUpdate': return Promise.reject(new Error('yd:update-failed|preview mode'));
      // 新增能力：预览模式给可交互的假实现，方便验收 UI。
      case 'PullClipboardFrom': fire('app:toast', '预览模式：已取回对方剪贴板（模拟）'); return Promise.resolve();
      case 'OpenLogFolder': fire('app:toast', '预览模式：将打开日志文件夹'); return Promise.resolve();
      case 'Stats30d': {
        const day = 86400, now = Math.floor(Date.now() / 1000);
        return Promise.resolve({
          days: 30, bytes: 3.6 * 1024 ** 3, count: 27, sentBytes: 2.1 * 1024 ** 3, recvBytes: 1.5 * 1024 ** 3,
          failCount: 2, topSend: '会议室 · 投影 PC', topRecv: '前台的小米笔记本',
          perDay: Array.from({ length: 30 }, (_, i) => Math.max(0, Math.round(Math.sin(i / 3) * 3e8 + (i % 7 === 0 ? 2e8 : 0)))),
          now,
        });
      }
      case 'SelfCheck': return Promise.resolve([
        { id: 'listen', status: 'ok', detail: '正在 192.168.1.23:45888 上等待投递' },
        { id: 'mdns', status: 'ok', detail: '听到 2 台设备在广播' },
        { id: 'iface', status: 'warn', detail: '有 2 块网卡（Wi-Fi / Ethernet），对方连不上时先在设置里换一块试试' },
        { id: 'disk', status: 'ok', detail: '可用空间 128.4 GB' },
        { id: 'firewall', status: 'warn', action: 'firewall', detail: '没找到 YankDrop 的防火墙规则（预览模式）' },
      ]);
      case 'SelfCheckAsync': {
        // 预览模式也走流式：逐项延迟推出，验收「逐项亮灯」的效果。
        const items = [
          { id: 'listen', status: 'ok', detail: '正在 192.168.1.23:45888 上等待投递' },
          { id: 'mdns', status: 'ok', detail: '听到 2 台设备在广播' },
          { id: 'iface', status: 'warn', detail: '有 2 块网卡（Wi-Fi / Ethernet），对方连不上时先在设置里换一块试试' },
          { id: 'disk', status: 'ok', detail: '可用空间 128.4 GB' },
          { id: 'firewall', status: 'warn', action: 'firewall', detail: '没找到 YankDrop 的防火墙规则（预览模式）' },
        ];
        items.forEach((c, i) => setTimeout(() => {
          fire('app:selfcheck', c);
          if (i === items.length - 1) fire('app:selfcheck-done', items);
        }, 150 * (i + 1)));
        return Promise.resolve();
      }
      default: return Promise.resolve();
    }
  },
  on(name, handler) {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push(handler);
    return () => {};
  },
};

function fire(name, data) {
  (listeners.get(name) || []).forEach((h) => h(data));
}
