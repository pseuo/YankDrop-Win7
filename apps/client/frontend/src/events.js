// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { renderNotices, revealNotice, showUpdate } from './banners.js';
import { chatSendScreenshot } from './chat.js';
import { renderDevices } from './devices.js';
import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { applyReceiveState, closeIncoming, currentIncoming, showIncoming } from './incoming.js';
import { switchView } from './main.js';
import { renderRecWindow, scheduleHistoryRefresh } from './records.js';
import { appendCheck, renderChecks, runSelfCheck } from './selfcheck.js';
import { mergeQueue, onTaskDone, onTaskProgress, onTaskProgressBatch, onTaskStart, renderQueue } from './send.js';
import { currentView, setDevices, records } from './state.js';
import { errText } from './util.js';
import { api, events, onFileDrop } from './wails.js';

export function bindEvents() {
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

  events.onDevicesFound((list) => { setDevices(list || []); renderDevices(); });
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

  // 全局截图热键：等价于点聊天页的「截取屏幕」按钮（框选画布在前端）。
  events.onShotHotkey?.(() => {
    switchView('chat');
    chatSendScreenshot();
  });

  // 外部唤起带文本（yankdrop://send?text=…）：预填发送页的文本框。
  events.onPendingText?.((p) => {
    const text = String(p?.text || '');
    if (!text) return;
    switchView('send');
    const ta = $('textInput');
    if (ta) ta.value = text;
    toast(t('send.pendingText'));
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
