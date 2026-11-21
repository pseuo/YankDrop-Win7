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
  pickFolderArchive: () => bridge.call('PickFolderArchive'),
  describePaths: (paths) => bridge.call('DescribePaths', paths),
  takeQueuedFiles: () => bridge.call('TakeQueuedFiles'),
  sendFiles:     (addr, files, fingerprint, note = '') => bridge.call('SendFiles', addr, files, fingerprint || '', note),
  sendFilesMany: (addrs, files, note = '') => bridge.call('SendFilesMany', addrs, files, note),
  sendText:      (addr, text, fingerprint) => bridge.call('SendText', addr, text, fingerprint || ''),
  cancelTransfer: () => bridge.call('CancelTransfer'),
  pauseTransfer: (taskId, paused) => bridge.call('PauseTransfer', taskId, !!paused),
  probeAddr:     (addr, fp) => bridge.call('ProbeAddr', addr, fp || ''),
  rotateShareToken: () => bridge.call('RotateShareToken'),
  startReceive:  () => bridge.call('StartReceive'),
  stopReceive:   () => bridge.call('StopReceive'),
  getReceiveState:() => bridge.call('GetReceiveState'),
  respondIncoming: (id, accept, remember, picked = null) => bridge.call('RespondIncoming', id, accept, remember, picked),
  getSettings:   () => bridge.call('GetSettings'),
  setSettings:   (s) => bridge.call('SetSettings', s),
  exportSettings: () => bridge.call('ExportSettings'),
  importSettings: () => bridge.call('ImportSettings'),
  getAutoDrop: () => bridge.call('GetAutoDrop'),
  pickAutoDropDir: () => bridge.call('PickAutoDropDir'),
  startAutoDrop: (folder, addr, fingerprint) => bridge.call('StartAutoDrop', folder, addr, fingerprint),
  stopAutoDrop: () => bridge.call('StopAutoDrop'),
  /* 增量同步（v0.8）：规则增删改查 + 立即同步 */
  listSyncRules:  () => bridge.call('ListSyncRules'),
  addSyncRule:    (folder, addr, fingerprint, peerName, intervalMin) => bridge.call('AddSyncRule', folder, addr, fingerprint, peerName || '', intervalMin || 0),
  setSyncRuleEnabled: (id, enabled) => bridge.call('SetSyncRuleEnabled', id, !!enabled),
  removeSyncRule: (id) => bridge.call('RemoveSyncRule', id),
  runSyncNow:     (id) => bridge.call('RunSyncNow', id),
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
  versionInfo:    () => bridge.call('VersionInfo'),
  exportHistoryCSV: () => bridge.call('ExportHistoryCSV'),
  exportHistoryCSVFiltered: (f) => bridge.call('ExportHistoryCSVFiltered', f || {}),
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
  shareSendText:  (text) => bridge.call('ShareSendText', String(text || '')),
  /* 网盘（常驻目录共享）：开关 / 状态 / 轮换令牌 / 选目录 */
  startDrive:    () => bridge.call('StartDrive'),
  stopDrive:     () => bridge.call('StopDrive'),
  getDrive:      () => bridge.call('GetDrive'),
  rotateDriveToken: () => bridge.call('RotateDriveToken'),
  pickDriveDir:  () => bridge.call('PickDriveDir'),
  startMount:    () => bridge.call('StartMount'),
  stopMount:     () => bridge.call('StopMount'),
  getMount:      () => bridge.call('GetMount'),
  findInstaller:  () => bridge.call('FindInstaller'),
  sendInstaller:  (addr) => bridge.call('SendInstaller', addr),
  sendInstallerToAll: () => bridge.call('SendInstallerToAll'),
  readReceivedAttachment: (path) => bridge.call('ReadReceivedAttachment', path),
  openDownloadPage: () => bridge.call('OpenDownloadPage'),
  /* 客户端公告：拉取 + 打开公告里的按钮链接 */
  getClientNotices: () => bridge.call('GetClientNotices'),
  openNoticeLink: (url) => bridge.call('OpenNoticeLink', String(url || '')),
  /* 新增：剪贴板取回 / 日志文件夹 / 近 30 天统计 / 流式自检 */
  pullClipboardFrom: (addr, fp) => bridge.call('PullClipboardFrom', addr, fp || ''),
  openLogFolder:  () => bridge.call('OpenLogFolder'),
  stats30d:       () => bridge.call('Stats30d'),
  selfCheckAsync: () => bridge.call('SelfCheckAsync'),
  /* 新增：粘贴截图落盘 */
  saveImageFile:  (name, b64) => bridge.call('SaveImageFile', name || '', b64 || ''),
  /* 聊天（一期 · 仅局域网 · 1 对 1） */
  chatReady:        () => bridge.call('ChatReady'),
  chatSelfFP:       () => bridge.call('ChatSelfFP'),
  chatContacts:     () => bridge.call('ChatContacts'),
  chatAddContact:   (fp, name) => bridge.call('ChatAddContact', fp || '', name || ''),
  chatRemoveContact:(fp) => bridge.call('ChatRemoveContact', fp || ''),
  chatRenameContact:(fp, name) => bridge.call('ChatRenameContact', fp || '', name || ''),
  chatHistory:      (fp, limit) => bridge.call('ChatHistory', fp || '', limit || 200),
  chatSend:         (fp, addr, kind, text, filePath, replyTo) => bridge.call('ChatSend', fp || '', addr || '', kind || 'text', text || '', filePath || '', replyTo || ''),
  chatReadAttachment: (path) => bridge.call('ChatReadAttachment', path || ''),
  chatOpenFile:     (path) => bridge.call('ChatOpenFile', path || ''),
  chatCopyAttachmentToDrive: (path) => bridge.call('ChatCopyAttachmentToDrive', path || ''),
  chatCaptureScreenshot: (hideSelf) => bridge.call('ChatCaptureScreenshot', !!hideSelf),
  /* 截图区域框选：读回原图 → 按像素框裁剪 */
  chatReadShot:       (path) => bridge.call('ChatReadShot', path || ''),
  chatCropShot:       (path, x, y, w, h) => bridge.call('ChatCropShot', path || '', Math.round(x) || 0, Math.round(y) || 0, Math.round(w) || 0, Math.round(h) || 0),
  /* 群聊（二期 · 星型房间，主机编序） */
  chatRooms:        () => bridge.call('ChatRooms'),
  chatCreateRoom:   (name, fps) => bridge.call('ChatCreateRoom', name || '', fps || []),
  chatInviteMembers:(roomId, fps) => bridge.call('ChatInviteMembers', roomId || '', fps || []),
  chatLeaveRoom:    (roomId) => bridge.call('ChatLeaveRoom', roomId || ''),
  chatRoomHistory:  (roomId, limit) => bridge.call('ChatRoomHistory', roomId || '', limit || 200),
  chatSendRoom:     (roomId, kind, text, filePath, replyTo) => bridge.call('ChatSendRoom', roomId || '', kind || 'text', text || '', filePath || '', replyTo || ''),
  chatPullRoom:     (roomId) => bridge.call('ChatPullRoom', roomId || ''),
  chatSearch:       (query, conv, fromTS, toTS) => bridge.call('ChatSearch', query || '', conv || '', fromTS || 0, toTS || 0),
  chatExport:       (conv, format) => bridge.call('ChatExport', conv || '', format || 'md'),
  chatTogglePin:    (conv, pinned) => bridge.call('ChatTogglePin', conv || '', !!pinned),
  chatReact:        (conv, msgId, emoji, on) => bridge.call('ChatReact', conv || '', msgId || '', emoji || '', !!on),
  /* 大文件卡片（四期）：点「下载」按消息 ID 拉取文件本体 */
  chatPullFile:     (conv, msgId) => bridge.call('ChatPullFile', conv || '', msgId || ''),
  /* 撤回 / 编辑（五期）：改自己已发出的消息 */
  chatRecall:       (conv, msgId) => bridge.call('ChatRecall', conv || '', msgId || ''),
  chatEdit:         (conv, msgId, text) => bridge.call('ChatEdit', conv || '', msgId || '', text || ''),
  /* 正在输入 & 已读回执（五期，仅 1 对 1） */
  chatTyping:       (fp) => bridge.call('ChatTyping', fp || ''),
  chatMarkRead:     (fp, ids) => bridge.call('ChatMarkRead', fp || '', ids || []),
  /* 托盘未读（Go 侧镜像）：清零 + 快照。conv 留空 = 全部清零 */
  chatClearUnread:  (conv) => bridge.call('ChatClearUnread', conv || ''),
  chatUnreadState:  () => bridge.call('ChatUnreadState'),
  /* 群聊管理（六期）：踢人 / 转让群主 / 群公告 */
  chatKickMember:   (roomId, fp) => bridge.call('ChatKickMember', roomId || '', fp || ''),
  chatTransferOwner:(roomId, fp) => bridge.call('ChatTransferOwner', roomId || '', fp || ''),
  chatSetRoomNotice:(roomId, notice) => bridge.call('ChatSetRoomNotice', roomId || '', notice || ''),
  /* 语音 / 截图标注落盘 */
  saveRecordingFile:(name, b64) => bridge.call('SaveRecordingFile', name || '', b64 || ''),
  saveShotEdit:     (name, b64) => bridge.call('SaveShotEdit', name || '', b64 || ''),
  /* 聊天备份 / 恢复 */
  chatBackup:       () => bridge.call('ChatBackup'),
  chatRestore:      () => bridge.call('ChatRestore'),
  /* 定时 / 稍后发送 */
  scheduleSend:     (atUnix, addrs, files, note, fingerprints) => bridge.call('ScheduleSend', Math.floor(atUnix) || 0, addrs || [], files || [], note || '', fingerprints || null),
  listScheduledSends: () => bridge.call('ListScheduledSends'),
  cancelScheduledSend: (id) => bridge.call('CancelScheduledSend', id || ''),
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
  onNotice:         (h) => bridge.on('app:notice', h),
  onNoticeOpen:     (h) => bridge.on('app:notice-open', h),
  onIncoming:       (h) => bridge.on('transfer:incoming', h),
  onIncomingCanceled:(h)=> bridge.on('transfer:incoming-canceled', h),
  onOpenFiles:      (h) => bridge.on('app:open-files', h),
  /* 流式自检：逐项推送 + 完成快照 */
  onSelfCheck:      (h) => bridge.on('app:selfcheck', h),
  onSelfCheckDone:  (h) => bridge.on('app:selfcheck-done', h),
  /* 聊天：每条消息定稿推送 + 联系人快照推送 */
  onChatMessage:    (h) => bridge.on('chat:message', h),
  onChatContacts:   (h) => bridge.on('chat:contacts', h),
  /* 群聊：房间快照推送（建房 / 被拉群 / 名册同步 / 解散） */
  onChatRooms:      (h) => bridge.on('chat:rooms', h),
  onChatProgress:   (h) => bridge.on('chat:progress', h),
  onChatReact:      (h) => bridge.on('chat:react', h),
  /* 五期：正在输入 / 已读回执；热键与外部唤起 */
  onChatTyping:     (h) => bridge.on('chat:typing', h),
  onChatRead:       (h) => bridge.on('chat:read', h),
  /* 托盘未读快照（可选消费）与托盘「跳到未读会话」 */
  onChatUnread:     (h) => bridge.on('chat:unread', h),
  onChatOpen:       (h) => bridge.on('chat:open', h),
  onShotHotkey:     (h) => bridge.on('app:shot-hotkey', h),
  onPendingText:    (h) => bridge.on('app:pending-text', h),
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
  { id: '192.168.1.108:45888', name: '会议室 · 投影 PC', displayName: '会议室 · 投影 PC', addr: '192.168.1.108:45888', version: '0.3.0', compatible: true, activity: 'hot', transferCount: 12, trusted: true, fingerprint: 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd' },
  { id: '192.168.1.117:45901', name: '前台的小米笔记本', displayName: '前台的小米笔记本', addr: '192.168.1.117:45901', version: '0.3.0', compatible: true, activity: 'warm', transferCount: 3, fingerprint: '1122334411223344' },
  { id: '192.168.1.20:45890',  name: 'NAS 存储柜', displayName: 'NAS 存储柜', addr: '192.168.1.20:45890', version: '0.2.0', compatible: false, activity: 'cold', transferCount: 0, fingerprint: 'ffeeddccffeeddcc' },
];
const mockAliases = {};
let mockSyncRules = []; // 增量同步的预览规则表（内存态）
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
  try { const raw = localStorage.getItem(MOCK_HISTORY_KEY); return raw ? JSON.parse(raw) : null; }
  catch { return null; }
}
let mockHistory = loadMockHistory();
if (!Array.isArray(mockHistory)) {
  mockHistory = [{
    id: 'preview-received-image', time: Math.floor(Date.now() / 1000), direction: 'recv',
    peer: '会议室 · 投影 PC', fileName: '收件预览示例.png', fileCount: 1, totalBytes: 68,
    dest: '/preview/received/收件预览示例.png', paths: ['/preview/received/收件预览示例.png'],
    durationMs: 1, verified: true, ok: true,
  }];
  try { localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(mockHistory)); } catch { /* 隐私模式忽略 */ }
}
let mockReceiveState = { active: false };
let mockBookmarks = [
  { addr: '192.168.1.42:45888', name: '会议室 · 投影 PC', fingerprint: '', lastUsed: Math.floor(Date.now()/1000) - 3600, pinned: true },
];
let mockShare = { active: false };
let mockAutoDrop = { active: false };
let mockSettingsBackup = null;
let mockRooms = [
  // 预览用的群聊：故意留一个 gap，好让「补拉缺失消息」提示条在预览里也能被验收。
  // 真实客户端的 gap 来自「主机名册序号 > 本机最大序号」，预览里没有真实房间，
  // 补一个才能看到这条提示条长什么样、能不能关掉。
  {
    id: 'previewroom01', name: '产品讨论组', hostFp: 'aabbccddaabbccdd', isHost: true,
    members: [{ fp: 'aabbccddaabbccdd', name: '会议室 · 投影 PC', online: true, self: true, host: true }],
    createdAt: Date.now() - 86400000, lastMsgAt: Date.now() - 300000,
    lastSeq: 12, maxSeq: 9, gap: 3,
  },
];
let mockRoomSeq = {};
/* 聊天预览数据（内存态，刷新即丢） */
let mockChat = [
  { fp: 'aabbccddaabbccdd', name: '会议室 · 投影 PC', addedAt: Math.floor(Date.now()/1000), lastMsgAt: Math.floor(Date.now()/1000) - 600 },
];
let mockChatMsgs = {};
function mockChatContacts() {
  return mockChat.map((c, i) => ({
    ...c,
    online: i === 0,
    addr: i === 0 ? '192.168.1.108:45888' : '',
    chatPort: i === 0 ? 46001 : 0,
    compatible: true,
  }));
}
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
      case 'ExportSettings': {
        mockSettingsBackup = JSON.parse(JSON.stringify(mockSettings));
        delete mockSettingsBackup.transferPassphrase;
        try { const url = new URL(mockSettingsBackup.serverUrl); url.username = ''; url.password = ''; mockSettingsBackup.serverUrl = url.href; } catch { /* 可为空 */ }
        return Promise.resolve('/preview/yankdrop-settings.json');
      }
      case 'ImportSettings': {
        if (!mockSettingsBackup) return Promise.reject(new Error('预览模式请先导出一份设置'));
        Object.assign(mockSettings, JSON.parse(JSON.stringify(mockSettingsBackup)));
        persistMockSettings();
        return Promise.resolve();
      }
      case 'GetAutoDrop': return Promise.resolve({ ...mockAutoDrop });
      /* 增量同步的预览：内存态规则表，行为与真实引擎一致（无推送） */
      case 'ListSyncRules': return Promise.resolve(mockSyncRules.map(r => ({ ...r })));
      case 'AddSyncRule': {
        const [folder, addr, fp, peerName, interval] = args;
        if (mockSyncRules.some(r => r.folder === folder)) return Promise.reject(new Error('该目录已有同步规则'));
        mockSyncRules.push({ id: 's' + Math.random().toString(16).slice(2, 10), folder, addr, fingerprint: fp, peerName, intervalMin: interval || 5, enabled: true, createdAt: Math.floor(Date.now() / 1000), lastRunAt: 0, lastOK: false, lastMessage: '' });
        return Promise.resolve({ ...mockSyncRules[mockSyncRules.length - 1] });
      }
      case 'SetSyncRuleEnabled': {
        const rule = mockSyncRules.find(r => r.id === args[0]);
        if (rule) rule.enabled = !!args[1];
        return Promise.resolve();
      }
      case 'RemoveSyncRule': {
        mockSyncRules = mockSyncRules.filter(r => r.id !== args[0]);
        return Promise.resolve();
      }
      case 'RunSyncNow': {
        const rule = mockSyncRules.find(r => r.id === args[0]);
        if (!rule) return Promise.reject(new Error('规则不存在'));
        if (!mockPeers.some(p => p.addr === rule.addr && p.compatible)) return Promise.reject(new Error('设备不在线，等它上线后会自动同步'));
        rule.lastRunAt = Math.floor(Date.now() / 1000);
        rule.lastOK = true;
        rule.lastMessage = '';
        return Promise.resolve();
      }
      case 'PickAutoDropDir': return Promise.resolve('/preview/auto-send');
      case 'StartAutoDrop': {
        if (mockAutoDrop.active) return Promise.reject(new Error('自动投递已在运行'));
        if (!args[0] || !mockPeers.some(p => p.addr === args[1] && p.fingerprint === args[2] && p.trusted)) {
          return Promise.reject(new Error('请选择目录和在线受信任设备'));
        }
        mockAutoDrop = { active: true, folder: args[0], addr: args[1], fingerprint: args[2] };
        return Promise.resolve();
      }
      case 'StopAutoDrop': mockAutoDrop = { active: false }; return Promise.resolve();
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
      case 'VersionInfo': return Promise.resolve({ current:'0.4.0', protocol:'1', lastUpdateCheck: new Date().toLocaleString() });
      // 客户端公告：预览模式给一条示例，方便在浏览器里验收公告条样式
      case 'GetClientNotices': {
        if (!mockSettings.serverUrl) {
          return Promise.resolve({ notices: [], issuedAt:new Date().toISOString(), pollSeconds:1800, reason:'not-configured' });
        }
        return Promise.resolve({
          notices: [{
            id: 'demo-notice', level:'warning', display:'bar',
            title:'示例公告：周五 22:00 服务端升级',
            body:'升级期间服务器中转不可用，局域网直传不受影响。\n预计 20 分钟。',
            actionLabel:'查看状态页', actionUrl: mockSettings.serverUrl + '/status',
            publishedAt:new Date().toISOString(), expiresAt:null, updatedAt:new Date().toISOString(),
          }],
          issuedAt:new Date().toISOString(), pollSeconds:1800,
        });
      }
      case 'OpenNoticeLink': {
        fire('app:toast', '已在浏览器打开：' + String(args[0] || ''));
        return Promise.resolve();
      }
      case 'FindInstaller':  return Promise.resolve({ name:'YankDrop-Windows-x64-v0.5.0.zip', path:'/tmp/YankDrop-Windows-x64-v0.5.0.zip', size: 7_820_000 });
      case 'SendInstallerToAll': {
        const targets = mockPeers.filter(p => p.compatible === false || p.version !== '0.6.0');
        return this.call('SendFilesMany', targets.map(p => p.addr), [
          { name: 'YankDrop-Windows-x64-v0.6.0.zip', path: '/preview/YankDrop-Windows-x64-v0.6.0.zip', size: 7_820_000 },
        ]).then(() => ({ queued: targets.length }));
      }
      case 'ReadReceivedAttachment': {
        const authorized = mockHistory.some(r => r.ok && r.direction === 'recv'
          && (r.dest === args[0] || (r.paths || []).includes(args[0])
            || (r.files || []).some(f => f.path === args[0] || f.dest === args[0])));
        if (!authorized || !/\.(png|jpe?g|gif|webp|pdf)$/i.test(args[0] || '')) {
          return Promise.reject(new Error('只能预览成功收件记录中的图片或 PDF'));
        }
        if (/\.pdf$/i.test(args[0])) {
          const stream = 'BT /F1 24 Tf 40 140 Td (YankDrop Preview) Tj ET';
          const objects = [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 240] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
            '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
          ];
          let pdf = '%PDF-1.4\n';
          const offsets = [0];
          objects.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
          const xref = pdf.length;
          pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
          pdf += offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
          pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
          return Promise.resolve({ mime: 'application/pdf', b64: btoa(pdf) });
        }
        return this.call('ChatReadAttachment');
      }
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
      case 'PickFolderArchive': return Promise.resolve({ name: '项目资料.zip', path: '/tmp/项目资料.zip', size: 12 * 1024 * 1024 });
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
        { fingerprint: 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd', shortCode: 'aabb-ccdd-aabb-ccdd', name: '会议室 · 投影 PC', addedAt: Math.floor(Date.now() / 1000) - 86400 },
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
      case 'ShareSendText': fire('app:toast', '预览模式：文字已推送到手机页面（模拟）'); return Promise.resolve();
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
      case 'ExportHistoryCSVFiltered': return Promise.resolve('C:/Users/demo/yankdrop-history.csv');
      case 'InstallUpdate':
      case 'DownloadUpdate': return Promise.reject(new Error('yd:update-failed|preview mode'));
      // 新增能力：预览模式给可交互的假实现，方便验收 UI。
      case 'PullClipboardFrom': fire('app:toast', '预览模式：已取回对方剪贴板（模拟）'); return Promise.resolve();
      case 'SaveImageFile': return Promise.resolve({ name: '截图.png', path: '/tmp/截图.png', size: 1024 * 512 });
      /* ── 聊天预览（浏览器里验收 UI 用）── */
      case 'ChatReady': return Promise.resolve(true);
      case 'ChatContacts': return Promise.resolve(mockChatContacts());
      case 'ChatAddContact': {
        const fp = String(args[0] || '');
        if (fp && !mockChat.some(c => c.fp === fp)) {
          mockChat.push({ fp, name: args[1] || '新朋友', addedAt: Math.floor(Date.now()/1000), lastMsgAt: 0 });
        }
        return Promise.resolve({ fp, name: args[1] || '新朋友', addedAt: Math.floor(Date.now()/1000), online: true, chatPort: 46001, compatible: true });
      }
      case 'ChatRemoveContact': mockChat = mockChat.filter(c => c.fp !== args[0]); return Promise.resolve(true);
      case 'ChatRenameContact': {
        const c = mockChat.find(c => c.fp === args[0]);
        if (c) c.name = args[1] || c.name;
        return Promise.resolve(c || null);
      }
      case 'ChatHistory': return Promise.resolve((mockChatMsgs[args[0]] || []).slice(-(args[1] || 200)));
      case 'ChatRooms': return Promise.resolve(mockRooms.slice());
      case 'ChatCreateRoom': {
        const room = { id: 'room' + Date.now(), name: args[0] || '群聊', hostFp: mockChat[0]?.fp || '', isHost: true,
          members: (mockChat.slice(0, (args[1] || []).length + 1)).map(c => ({ fp: c.fp, name: c.name, online: true, self: c === mockChat[0], host: c === mockChat[0] })),
          createdAt: Date.now(), lastSeq: 0, maxSeq: 0, gap: 0 };
        mockRooms.push(room);
        setTimeout(() => fire('chat:rooms', mockRooms.slice()), 0);
        return Promise.resolve({ room, errors: null });
      }
      case 'ChatInviteMembers': return Promise.resolve({ room: mockRooms.find(r => r.id === args[0]) || mockRooms[0], errors: null });
      case 'ChatLeaveRoom': {
        mockRooms = mockRooms.filter(r => r.id !== args[0]);
        setTimeout(() => fire('chat:rooms', mockRooms.slice()), 0);
        return Promise.resolve(true);
      }
      case 'ChatRoomHistory': return Promise.resolve({ room: mockRooms.find(r => r.id === args[0]) || mockRooms[0], messages: mockChatMsgs[args[0]] || [] });
      case 'ChatSendRoom': {
        const [roomId, kind, text] = args;
        const msg = {
          id: 'm' + Date.now(), dir: 'out', kind: kind || 'text',
          name: kind !== 'text' ? '附件.png' : '', size: kind !== 'text' ? 123456 : 0,
          text: text || '', path: kind !== 'text' ? '/tmp/附件.png' : '',
          room: roomId, seq: (mockRoomSeq[roomId] = (mockRoomSeq[roomId] || 0) + 1),
          actor: '我', actorFp: '', ts: Date.now(), state: 'ok',
        };
        mockChatMsgs[roomId] = mockChatMsgs[roomId] || [];
        mockChatMsgs[roomId].push(msg);
        setTimeout(() => fire('chat:message', { ...msg, ts: Date.now() }), 0);
        setTimeout(() => fire('chat:message', { id: 'r' + Date.now(), dir: 'in', kind: 'text', text: '（群成员模拟回复）', room: roomId, seq: (mockRoomSeq[roomId] = (mockRoomSeq[roomId] || 0) + 1), actor: '同事乙', actorFp: 'x', ts: Date.now(), state: 'ok' }), 800);
        return Promise.resolve(msg);
      }
      case 'ChatPullRoom': return Promise.resolve(0);
      case 'ChatSearch': {
        const q = String(args[0] || '').toLowerCase();
        const all = Object.entries(mockChatMsgs).flatMap(([conv, list]) => list.filter(m => String(m.text || m.name || '').toLowerCase().includes(q)));
        return Promise.resolve(all.slice(0, 50));
      }
      case 'ChatExport': fire('app:toast', '预览模式：聊天记录将导出为 ' + (args[1] || 'md').toUpperCase()); return Promise.resolve('/tmp/chat-export.' + (args[1] || 'md'));
      case 'ChatTogglePin': fire('app:toast', '预览模式：' + (args[1] ? '已置顶' : '已取消置顶')); return Promise.resolve(!!args[1]);
      case 'ChatReact': {
        const [conv, msgId, emoji] = args;
        setTimeout(() => fire('chat:react', { conv, msgId, reactions: [{ emoji: emoji || '👍', actorFp: 'x', actor: '我', ts: Date.now() }] }), 0);
        return Promise.resolve({ conv, msgId, reactions: [{ emoji: emoji || '👍', actorFp: 'x', actor: '我', ts: Date.now() }] });
      }
      /* ── 五 / 六期预览：撤回 / 编辑 / 回执 / 群管理 / 备份 / 定时发送 ── */
      case 'ChatRecall': {
        const [conv, msgId] = args;
        const list = mockChatMsgs[conv] || [];
        const m = list.find(m => m.id === msgId);
        if (m) { m.state = 'recalled'; m.text = ''; m.name = ''; setTimeout(() => fire('chat:message', { ...m }), 0); }
        return Promise.resolve();
      }
      case 'ChatEdit': {
        const [conv, msgId, text] = args;
        const m = (mockChatMsgs[conv] || []).find(m => m.id === msgId);
        if (m) { m.text = text; setTimeout(() => fire('chat:message', { ...m }), 0); }
        return Promise.resolve();
      }
      case 'ChatTyping': return Promise.resolve();
      case 'ChatMarkRead': {
        const [fp, ids] = args;
        setTimeout(() => fire('chat:read', { conv: fp, ids: ids || [], ts: Date.now() }), 0);
        return Promise.resolve();
      }
      case 'ChatKickMember': fire('app:toast', '预览模式：已移出成员'); return Promise.resolve(mockRooms[0] || null);
      case 'ChatTransferOwner': fire('app:toast', '预览模式：群主已转让'); return Promise.resolve(mockRooms[0] || null);
      case 'ChatSetRoomNotice': {
        const room = mockRooms.find(r => r.id === args[0]);
        if (room) room.notice = args[1] || '';
        setTimeout(() => fire('chat:rooms', mockRooms.slice()), 0);
        return Promise.resolve(room || null);
      }
      case 'SaveRecordingFile': return Promise.resolve({ name: '语音.webm', path: '/tmp/语音.webm', size: 64 * 1024 });
      case 'SaveShotEdit': return Promise.resolve({ name: '标注.png', path: '/tmp/标注.png', size: 123456, width: 800, height: 600 });
      case 'ChatBackup': fire('app:toast', '预览模式：聊天备份完成'); return Promise.resolve({ path: '/tmp/chat-backup.zip', fileCount: 12, totalBytes: 12345678 });
      case 'ChatRestore': fire('app:toast', '预览模式：已恢复 12 个文件'); return Promise.resolve({ path: '/tmp/chat-backup.zip', fileCount: 12, totalBytes: 12345678 });
      case 'ScheduleSend': fire('app:toast', '预览模式：定时发送已排程'); return Promise.resolve('sch-mock');
      case 'ListScheduledSends': return Promise.resolve([]);
      case 'CancelScheduledSend': return Promise.resolve(true);
      case 'ChatSend': {
        const [fp, , kind, text] = args;
        const msg = {
          id: 'm' + Date.now(), dir: 'out', kind: kind || 'text',
          name: kind !== 'text' ? '附件.png' : '', size: kind !== 'text' ? 123456 : 0,
          text: text || '', path: kind !== 'text' ? '/tmp/附件.png' : '',
          peerFp: fp, peerName: mockChat.find(c => c.fp === fp)?.name || '', ts: Date.now(),
        };
        mockChatMsgs[fp] = mockChatMsgs[fp] || [];
        mockChatMsgs[fp].push(msg);
        setTimeout(() => fire('chat:message', { ...msg, ts: Date.now() }), 0);
        // 模拟对方回一条
        if (kind === 'text') setTimeout(() => fire('chat:message', { id: 'r'+Date.now(), dir: 'in', kind: 'text', text: '收到！这是预览模式的模拟回复。', peerFp: fp, peerName: '对方', ts: Date.now() }), 800);
        return Promise.resolve({ ...msg, state: 'ok' });
      }
      case 'ChatReadAttachment': return Promise.resolve({ mime: 'image/png', b64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' });
      case 'ChatOpenFile': fire('app:toast', '预览模式：将打开附件'); return Promise.resolve();
      case 'ChatCopyAttachmentToDrive': return Promise.resolve('/shared/' + String(args[0] || '').split(/[\\/]/).pop());
      case 'ChatPullFile': {
        // 模拟大文件下载：进度条走完 → 推「已落盘」的消息定稿。
        const [conv, msgId] = args;
        const total = 80 * 1024 * 1024;
        let sent = 0;
        const timer = setInterval(() => {
          sent = Math.min(sent + 8 * 1024 * 1024, total);
          fire('chat:progress', { id: msgId, conv, sent, total });
          if (sent >= total) clearInterval(timer);
        }, 120);
        setTimeout(() => fire('chat:message', { id: msgId, dir: 'in', kind: 'bigfile', name: '演示视频.mp4', size: total, path: '/tmp/演示视频.mp4', peerFp: conv, peerName: '对方', ts: Date.now() }), 1300);
        return new Promise((res) => setTimeout(() => res('/tmp/演示视频.mp4'), 1400));
      }
      case 'ChatCaptureScreenshot': return Promise.resolve({ name: '截图.png', path: '/tmp/截图.png', size: 234567, width: 1920, height: 1080 });
      case 'ChatReadShot': {
        // 预览模式没有真实抓图，铺一张占位图给框选层用。
        const c = document.createElement('canvas');
        c.width = 1920; c.height = 1080;
        const g = c.getContext('2d');
        g.fillStyle = '#243040'; g.fillRect(0, 0, 1920, 1080);
        g.fillStyle = '#5b8ca8'; g.fillRect(180, 160, 900, 520);
        g.fillStyle = '#c9d6e2'; g.font = '48px sans-serif';
        g.fillText('预览模式截图占位图', 180, 780);
        return Promise.resolve({ mime: 'image/png', b64: c.toDataURL('image/png').split(',')[1] });
      }
      case 'ChatCropShot': return Promise.resolve({ name: '截图 裁剪.png', path: '/tmp/截图 裁剪.png', size: 120000, width: Math.round(args[3]) || 1920, height: Math.round(args[4]) || 1080 });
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
