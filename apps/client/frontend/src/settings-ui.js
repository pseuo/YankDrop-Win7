// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, applyTheme, toast } from './helpers.js';
import { t } from './i18n.js';
import { refreshMountState } from './share-drive.js';
import { appInfo, receiving, setSettings, settings } from './state.js';
import { esc } from './util.js';
import { api } from './wails.js';

export let interfaces = [];

export function applySettingsToUI() {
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
  // 接收三态：online（默认）/ dnd / invisible。
  document.querySelectorAll('#receiveModeSeg .seg').forEach(b => b.classList.toggle('active', b.dataset.mode === (settings.receiveMode || 'online')));
  // 定时勿扰：开关 + 两个时刻（正在输入的控件不回写，与口令同一待遇）。
  const quiet = settings.quietHours || {};
  setToggle('setQuietHours', !!quiet.enabled);
  if ($('setQuietStart') && document.activeElement !== $('setQuietStart')) $('setQuietStart').value = quiet.start || '22:00';
  if ($('setQuietEnd') && document.activeElement !== $('setQuietEnd')) $('setQuietEnd').value = quiet.end || '07:00';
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
  if ($('setRecvSpeed')) $('setRecvSpeed').value = String(settings.recvSpeedLimitMBps || 0);
  if ($('setCopyHash')) setToggle('setCopyHash', !!settings.copyHashOnReceive);
  if ($('setRecvCmd')) $('setRecvCmd').value = settings.recvCommand || '';
  if ($('setHotkeyShow')) $('setHotkeyShow').value = settings.hotkeyShow || '';
  if ($('setHotkeyShot')) $('setHotkeyShot').value = settings.hotkeyShot || '';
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

export function setToggle(id, on) {
  const el = $(id);
  if (el) el.setAttribute('aria-checked', on ? 'true' : 'false');
}

export async function loadSettings() {
  try {
    setSettings( await api.getSettings());
    applySettingsToUI();
    await refreshMountState();
  } catch (e) { console.warn('loadSettings', e); }
}

export async function loadInterfaces() {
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

export async function loadTrusted() {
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

export async function saveSettings(patch) {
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
    try { setSettings(await api.getSettings()); applySettingsToUI(); } catch { /* 保持现状 */ }
  }
}

/**
 * 切换界面语言：先刷静态文案（setLang 内部做），再重画所有动态部分。
 *
 * 为什么必须整体重画而不是「让 t() 下次生效」：
 * 设备卡片、记录表、待传清单都是 innerHTML 生成的一次性快照，
 * 不重画就会一半英文一半中文，比不切语言更糟。
 */
