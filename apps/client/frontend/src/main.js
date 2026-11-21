// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { closeInviteModal, copyInviteUrl, dismissCurrentNotice, fillVersion, modalPeer, modalScene, openInviteModal, openNoticeAction, refreshLastCheck, refreshNotices, sendInstaller, showUpdate } from './banners.js';
import { bindChatUI, chatActiveId, chatContactsList, chatDrafts, chatIsRoom, chatRoomsList, closeAtMenu, initChat, renderChatContacts, renderChatGap, setChatContactsList, setChatRoomsList } from './chat.js';
import { bindConfigAutomationUI } from './config-automation.js';
import { DEV_PAGE, connectManual, devGroupFilter, devLimit, loadBookmarks, refreshMulti, renamePeer, renderBookmarks, renderDevices, selectDevice, setDevGroupFilter, setDevLimit, setDevQuery, setDeviceGroup } from './devices.js';
import { bindEvents } from './events.js';
import { $, applyPlatform, applyTheme, toast } from './helpers.js';
import { applyI18n, getLang, setLang, t } from './i18n.js';
import { applyReceiveState, currentIncoming, incomingPicked, lastReceiveState, paintIncoming, respondIncoming, updateIncomingSelection } from './incoming.js';
import { maybeOnboard } from './onboard.js';
import { currentRecFilter, filteredRecords, loadHistory, recFilter, renderRecWindow, renderRecords, setRecFilter, setRecPeerVal, setRecQuery, setRecTimeVal } from './records.js';
import { refreshScheduledList, showScheduleModal, syncScheduledRefresh } from './schedule.js';
import { renderChecks, runSelfCheck } from './selfcheck.js';
import { BIG_SEND_BYTES, blobToBase64, failedSends, mergeQueue, renderQueue, renderSendTemplates, renderTasks, soundDoneOn, syncRetryBtn, targets, updateSendCta } from './send.js';
import { applySettingsToUI, loadInterfaces, loadSettings, loadTrusted, saveSettings, setToggle } from './settings-ui.js';
import { closeDriveModal, closeShareModal, driveState, mountState, openDriveModal, openShareModal, refreshDriveState, refreshMountState, refreshShareState, shareState } from './share-drive.js';
import { appInfo, currentView, devices, multiMode, persistSendTemplates, picked, queued, receiving, records, runningSends, sendTemplates, settings, setAppInfo, setCurrentView, setDevices, setMultiMode, setRecords, setSelectedAddr, setSelectedName, setSettings } from './state.js';
import { bindSyncUI } from './sync-ui.js';
import { errText, esc, hasHost, humanBytes, parseAddr } from './util.js';
import { api, isWails, waitForRuntime } from './wails.js';
import * as Runtime from '@wailsio/runtime';
import './scrollbar.js';

let configAutomationUI = null;

let syncUI = null; // 增量同步设置卡（sync-ui.js）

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
  renderSendTemplates();
  renderChecks();
  updateSendCta();
  applySettingsToUI();
  refreshLastCheck(); // 「还没检查过」这类动态文案随语言刷新
  if (lastReceiveState) applyReceiveState(lastReceiveState);
  refreshDriveState(); // 网盘卡的动态文案（标题/按钮/描述）随语言刷新
  loadInterfaces();
  loadTrusted();
  if (!$('inviteModal').hidden) openInviteModal(modalScene, modalPeer);
  if (currentIncoming) paintIncoming(currentIncoming);
  configAutomationUI?.render();
}

// ─── Toast ───

export function switchView(view) {
  // 返回发送页时立即刷新，停留期间按需轮询。
  if (view === 'send' && currentView !== 'send') refreshScheduledList();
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
  setCurrentView( view);
  syncScheduledRefresh();
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('main').scrollTop = 0;
  // 切回记录页时视口变了（main 高度/位置），窗口要重算一次。
  if (view === 'records') requestAnimationFrame(() => renderRecWindow(true));
  if (view === 'settings') {
    configAutomationUI?.refresh().catch(e => console.warn('autoDrop', e));
    syncUI?.refresh();
  }
  // 切到聊天页：在线状态可能变了（后端以 peers 快照合并），拉一次最新联系人。
  if (view === 'chat') {
    api.chatContacts().then((list) => { setChatContactsList(list || []); renderChatContacts(); }).catch(() => {});
    api.chatRooms().then((list) => { setChatRoomsList(list || []); if (chatIsRoom()) renderChatGap(); renderChatContacts(); }).catch(() => {});
  }
}

// ─── 事件绑定 ───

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
  const groupFilter = $('devGroupFilter');
  groupFilter.addEventListener('change', e => {
    setDevGroupFilter( e.target.value);
    setDevLimit( 24);
    renderDevices();
  });
  const search = $('devSearch');
  let searchTimer;
  search.addEventListener('input', e => {
    const v = e.target.value;
    clearTimeout(searchTimer);
    // 90ms 防抖：每敲一个字母就重建列表，在上百台时会明显卡手
    searchTimer = setTimeout(() => {
      setDevQuery( v);
      setDevLimit( 24);   // 换了搜索词就回到第一页，否则「已展开 200 台」会一直生效
      renderDevices();
    }, 90);
  });
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.target.value = '';
      setDevQuery( '');
      setDevLimit( 24);
      renderDevices();
    }
  });

  $('devMoreBtn').addEventListener('click', () => {
    setDevLimit(devLimit + DEV_PAGE);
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
    setMultiMode( !multiMode);
    picked.clear();
    if (multiMode) {
      setSelectedAddr( '');
      setSelectedName( '');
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
  $('zipFolderBtn').addEventListener('click', async () => {
    const button = $('zipFolderBtn');
    button.disabled = true;
    try {
      const archive = await api.pickFolderArchive();
      if (!archive?.path) return;
      mergeQueue([archive]);
      renderQueue();
      toast(t('send.zipCreated', { name: archive.name }));
    } catch (e) { toast(t('send.zipFailed', { msg: errText(e) })); }
    finally { button.disabled = false; }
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
      ...(d.fingerprint ? [{ label: t('send.ctxGroup'), act: () => setDeviceGroup(d) }] : []),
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

  /* ── 定时 / 稍后发送 ── */
  $('scheduleBtn')?.addEventListener('click', showScheduleModal);
  renderSendTemplates();
  $('sendTemplateSelect')?.addEventListener('change', (e) => {
    const index = e.target.value === '' ? -1 : Number(e.target.value);
    if (Number.isInteger(index) && index >= 0 && sendTemplates[index]) $('sendNote').value = sendTemplates[index].text;
    $('sendTemplateDelete').disabled = index < 0;
  });
  $('sendTemplateSave')?.addEventListener('click', () => {
    const text = $('sendNote')?.value.trim() || '';
    if (!text) { toast(t('send.templateNeedContent')); return; }
    if (sendTemplates.length >= 20) { toast(t('send.templateLimit')); return; }
    const name = window.prompt(t('send.templateName'), text.slice(0, 32));
    if (name === null || !name.trim()) return;
    sendTemplates.push({ name: name.trim().slice(0, 40), text: text.slice(0, 240) });
    persistSendTemplates();
    renderSendTemplates();
    toast(t('send.templateSaved'));
  });
  $('sendTemplateDelete')?.addEventListener('click', () => {
    const select = $('sendTemplateSelect');
    const index = select?.value === '' ? -1 : Number(select?.value);
    if (!Number.isInteger(index) || index < 0 || !sendTemplates[index]) return;
    sendTemplates.splice(index, 1);
    persistSendTemplates();
    renderSendTemplates();
    toast(t('send.templateRemoved'));
  });
  refreshScheduledList();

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

  // 接收三态：勿扰/隐身走 SetSettings 统一落盘并重启接收。
  if ($('receiveModeSeg')) {
    $('receiveModeSeg').addEventListener('click', e => {
      const b = e.target.closest('.seg');
      if (!b) return;
      document.querySelectorAll('#receiveModeSeg .seg').forEach(x => x.classList.toggle('active', x === b));
      saveSettings({ receiveMode: b.dataset.mode });
    });
  }

  // 定时勿扰：嵌套结构体走 autoRulePatch 同款合并写法；时刻失焦即存。
  const quietPatch = (patch) => saveSettings({
    quietHours: {
      enabled: !!(settings.quietHours?.enabled),
      start: settings.quietHours?.start || '22:00',
      end: settings.quietHours?.end || '07:00',
      ...patch,
    }
  });
  if ($('setQuietHours')) {
    $('setQuietHours').addEventListener('click', () => {
      const next = $('setQuietHours').getAttribute('aria-checked') !== 'true';
      setToggle('setQuietHours', next);
      quietPatch({ enabled: next });
    });
  }
  if ($('setQuietStart')) $('setQuietStart').addEventListener('change', e => quietPatch({ start: e.target.value || '22:00' }));
  if ($('setQuietEnd')) $('setQuietEnd').addEventListener('change', e => quietPatch({ end: e.target.value || '07:00' }));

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

  // ─── 网盘：开关 / 选目录 / 二维码 / 上传口令 ───
  // 开关直接走后端（它同时起停 HTTP 服务与落盘状态），与手机互传同一交互。
  if ($('mountProtocol')) $('mountProtocol').value = settings.mountProtocol || 'smb';
  if ($('mountSource')) $('mountSource').value = settings.mountSource || '';
  if ($('mountPoint')) $('mountPoint').value = settings.mountPoint || '';
  if ($('mountUsername')) $('mountUsername').value = settings.mountUsername || '';
  if ($('mountToggle')) {
    $('mountToggle').addEventListener('click', async () => {
      try {
        if (mountState?.active) await api.stopMount();
        else {
          const current = await api.getSettings();
          Object.assign(current, {
            mountProtocol: $('mountProtocol').value,
            mountSource: $('mountSource').value.trim(),
            mountPoint: $('mountPoint').value.trim(),
            mountUsername: $('mountUsername').value.trim(),
            mountPassword: $('mountPassword').value,
          });
          await api.setSettings(current);
          setSettings( current);
          await api.startMount();
          $('mountPassword').value = '';
        }
        await refreshMountState();
      } catch (e) {
        toast(t('drive.failed', { msg: errText(e) }));
        await refreshMountState();
      }
    });
  }
  if ($('driveToggle')) {
    $('driveToggle').addEventListener('click', async () => {
      const turnOn = !driveState?.active;
      try {
        if (turnOn) {
          await saveSettings({ driveDuration: $('driveDuration')?.value || '7d' });
          await api.startDrive();
        } else await api.stopDrive();
      } catch (e) {
        toast(t('drive.failed', { msg: errText(e) }));
      }
      await refreshDriveState();
      if (driveState?.active) toast(t('drive.started'));
    });
  }
  if ($('btnPickDriveDir')) {
    $('btnPickDriveDir').addEventListener('click', async () => {
      try {
        const p = await api.pickDriveDir();
        if (p) { await refreshDriveState(); toast(t('drive.dirSet')); }
      } catch (e) { toast(t('drive.failed', { msg: errText(e) })); }
    });
  }
  if ($('drivePassSave')) {
    $('drivePassSave').addEventListener('click', async () => {
      const v = ($('drivePass').value || '').trim();
      await saveSettings({ driveUploadPass: v });
      $('drivePass').value = '';
      // 口令变了后端会重启页面（URL 与令牌不变——轮换令牌才换地址）。
      await refreshDriveState();
      toast(t(v ? 'drive.passSaved' : 'drive.passCleared'));
    });
  }
  if ($('btnDriveQr')) $('btnDriveQr').addEventListener('click', openDriveModal);
  if ($('btnDriveRotate')) {
    $('btnDriveRotate').addEventListener('click', async () => {
      try {
        await api.rotateDriveToken();
        await refreshDriveState();
        toast(t('share.rotated'));
      } catch (e) { toast(t('drive.failed', { msg: errText(e) })); }
    });
  }
  if ($('dmClose')) $('dmClose').addEventListener('click', closeDriveModal);
  if ($('driveModal')) $('driveModal').addEventListener('click', e => { if (e.target === $('driveModal')) closeDriveModal(); });
  if ($('dmCopy')) {
    $('dmCopy').addEventListener('click', async () => {
      if (!driveState?.url) return;
      try { await navigator.clipboard.writeText(driveState.url); toast(t('share.copied')); }
      catch { toast(driveState.url); }
    });
  }
  if ($('dmRotate')) {
    $('dmRotate').addEventListener('click', async () => {
      try {
        await api.rotateDriveToken();
        await refreshDriveState();
        await openDriveModal();   // 重新画二维码
        toast(t('share.rotated'));
      } catch (e) { toast(t('drive.failed', { msg: errText(e) })); }
    });
  }
  if ($('dmToggle')) {
    $('dmToggle').addEventListener('click', async () => {
      try {
        await api.stopDrive();
        await refreshDriveState();
        closeDriveModal();
        toast(t('drive.stopped'));
      } catch (e) { toast(t('drive.failed', { msg: errText(e) })); }
    });
  }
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
  if ($('setRecvSpeed')) {
    $('setRecvSpeed').addEventListener('change', e => {
      const v = Math.max(0, Number(e.target.value) || 0);
      e.target.value = String(v);
      saveSettings({ recvSpeedLimitMBps: v });
    });
  }
  if ($('setCopyHash')) {
    $('setCopyHash').addEventListener('click', () => {
      saveSettings({ copyHashOnReceive: !settings.copyHashOnReceive });
    });
  }
  if ($('setRecvCmd')) {
    // 失焦才保存：命令要整段敲完，change 事件在 blur 时也会触发。
    $('setRecvCmd').addEventListener('change', e => {
      saveSettings({ recvCommand: (e.target.value || '').trim() });
    });
  }
  // 全局热键录制：readonly 输入框，点进去按下组合键即录制。
  // Ctrl/Alt/Shift/Super(+CmdOrCtrl) + 单个字母/数字，与后端 validAccel 同口径。
  const bindHotkeyInput = (id, field) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('keydown', e => {
      e.preventDefault();
      if (e.key === 'Escape') { el.blur(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        el.value = '';
        saveSettings({ [field]: '' });
        return;
      }
      const mods = [];
      if (e.ctrlKey || e.metaKey) mods.push('CmdOrCtrl');
      if (e.altKey) mods.push('Alt');
      if (e.shiftKey) mods.push('Shift');
      if (e.key.length === 1 && /[a-z0-9]/i.test(e.key) && mods.length) {
        el.value = [...mods, e.key.toUpperCase()].join('+');
        saveSettings({ [field]: el.value });
      }
    });
    el.addEventListener('click', () => { el.value = ''; });
    el.addEventListener('blur', () => { el.value = settings[field] || ''; });
  };
  bindHotkeyInput('setHotkeyShow', 'hotkeyShow');
  bindHotkeyInput('setHotkeyShot', 'hotkeyShot');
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
      setRecQuery( recSearch.value);
      renderRecords();
    });
  }
  const recPeerSel = $('recPeer');
  if (recPeerSel) {
    recPeerSel.addEventListener('change', () => {
      setRecPeerVal( recPeerSel.value);
      renderRecords();
    });
  }
  const recFilterBox = $('recFilter');
  if (recFilterBox) {
    recFilterBox.addEventListener('click', e => {
      const b = e.target.closest('.seg'); if (!b) return;
      recFilterBox.querySelectorAll('.seg').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      setRecFilter( b.dataset.filter);
      renderRecords();
    });
  }
  // 时间窗过滤：与方向/设备筛选叠加，导出也吃同一组条件。
  const recTimeBox = $('recTime');
  if (recTimeBox) {
    recTimeBox.addEventListener('click', e => {
      const b = e.target.closest('.seg'); if (!b) return;
      recTimeBox.querySelectorAll('.seg').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      setRecTimeVal( b.dataset.time);
      renderRecords();
    });
  }
  if ($('btnExport')) {
    $('btnExport').addEventListener('click', async () => {
      try {
        // 按当前筛选导出：界面上看到什么，CSV 里就是什么——
        // 导出内容与显示对不上，对账时两边都得查一遍。
        const p = await api.exportHistoryCSVFiltered(currentRecFilter());
        if (p) toast(t('records.exportDone', { n: filteredRecords().length }));
      } catch (e) { toast(t('records.exportFailed', { msg: errText(e) })); }
    });
  }

  // 清空记录
  $('btnClearHistory').addEventListener('click', async () => {
    if (!records.length) { toast(t('records.none')); return; }
    try { await api.clearHistory(); setRecords([]); renderRecords(); toast(t('records.cleared')); }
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
      const picked = new Set(incomingPicked());
      const index = Number(e.target.dataset.index);
      if (e.target.checked) picked.add(index); else picked.delete(index);
      currentIncoming._picked = [...picked];
      updateIncomingSelection();
    }
  });
  $('inSelectAll').addEventListener('change', e => {
    if (!currentIncoming) return;
    const visible = [...document.querySelectorAll('#inFiles .in-pick')].map(el => Number(el.dataset.index));
    const picked = new Set(incomingPicked());
    visible.forEach(index => e.target.checked ? picked.add(index) : picked.delete(index));
    currentIncoming._picked = [...picked];
    paintIncoming(currentIncoming);
  });
  $('inSearch')?.addEventListener('input', () => currentIncoming && paintIncoming(currentIncoming));
  $('inExtFilter')?.addEventListener('change', () => currentIncoming && paintIncoming(currentIncoming));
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
      setSettings( await api.getSettings());
      applyLanguage(settings.language || 'zh');
      applyReceiveState(await api.getReceiveState());
    },
  });
  syncUI = bindSyncUI({ api, toast });

  try { setAppInfo((await api.getAppInfo()) || appInfo); } catch (e) { console.warn('getAppInfo', e); }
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
  await refreshDriveState();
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
  if (list?.length) { setDevices(list); renderDevices(); }
  syncScheduledRefresh();
  if (!isWails()) {
    $('titlebarStatus').textContent = t('titlebar.preview');
  }

  // 首屏都就绪之后再弹引导：先把真实状态（设备名/目录/接收）摆出来，
  // 而不是让用户对着一个还没填完的窗口做选择。
  maybeOnboard();
}
init();

init();
