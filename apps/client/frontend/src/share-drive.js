// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { setToggle } from './settings-ui.js';
import { settings } from './state.js';
import { errText, esc } from './util.js';
import { api } from './wails.js';
import QRCode from 'qrcode';

export let shareState = null;  // 手机互传状态

export let driveState = null;  // 网盘共享状态

export let mountState = null;  // 系统网络盘挂载状态

export async function refreshShareState() {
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

export async function openShareModal() {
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

export function closeShareModal() { $('shareModal').hidden = true; }

// ─── 网盘 ───

export async function refreshMountState() {
  try {
    mountState = await api.getMount();
    const active = !!mountState?.active;
    const button = $('mountToggle');
    if (button) button.textContent = t(active ? 'mount.stop' : 'mount.start');
    if ($('mountStatus')) $('mountStatus').textContent = active ? `${mountState.mountPoint} · ${mountState.protocol}` : (mountState?.error || '');
    if (mountState) {
      $('mountProtocol').value = mountState.protocol || settings.mountProtocol || 'smb';
      $('mountSource').value = mountState.source || settings.mountSource || '';
      $('mountPoint').value = mountState.mountPoint || settings.mountPoint || '';
      $('mountUsername').value = settings.mountUsername || '';
    }
    if ($('mountProtocol')) $('mountProtocol').disabled = active;
    if ($('mountSource')) $('mountSource').disabled = active;
    if ($('mountPoint')) $('mountPoint').disabled = active;
    if ($('mountUsername')) $('mountUsername').disabled = active;
    if ($('mountPassword')) $('mountPassword').disabled = active;
  } catch (e) { console.warn('refreshMountState', e); }
}

export async function refreshDriveState() {
  try { driveState = await api.getDrive(); } catch (e) { driveState = { active: false }; }
  // 后端会把开关状态落盘，本地快照跟上（与手机互传同一理由）。
  settings.driveEnabled = !!driveState?.active;
  const duration = $('driveDuration');
  if (duration && settings.driveDuration) duration.value = settings.driveDuration;
  const dir = $('driveDirVal');
  if (dir) dir.textContent = driveState?.root || t('drive.noDir');
  const url = $('driveUrl');
  if (url) url.textContent = driveState?.active ? (driveState.url || '—') : '—';
  const exp = $('driveExpires');
  if (exp) {
    exp.textContent = driveState?.active && driveState?.expiresAt
      ? new Date(driveState.expiresAt * 1000).toLocaleDateString()
      : '—';
  }
  const title = $('driveTitle');
  const desc = $('driveDesc');
  const label = $('driveToggleLabel');
  if (title) title.textContent = driveState?.active ? t('drive.active') : t('drive.waiting');
  if (label) label.textContent = driveState?.active ? t('drive.stop') : t('drive.start');
  if (desc) {
    desc.innerHTML = driveState?.active
      ? esc(t('drive.activeDesc'))
      : (driveState?.root ? esc(t('drive.waitingDesc')) : esc(t('drive.needDir')));
  }
  return driveState;
}

export async function openDriveModal() {
  await refreshDriveState();
  if (!driveState?.active) {
    try { driveState = await api.startDrive(); }
    catch (e) { toast(t('drive.failed', { msg: errText(e) })); return; }
    await refreshDriveState();
  }
  const modal = $('driveModal');
  modal.hidden = false;
  $('dmFoot').textContent = t('drive.modalFoot');
  const qrBox = $('dmQr');
  const linkBox = $('dmLink');
  if (driveState?.url) {
    linkBox.hidden = false;
    linkBox.textContent = driveState.url;
    qrBox.hidden = false;
    try {
      const url = await QRCode.toDataURL(driveState.url, { margin: 1, width: 220, color: { dark: '#0a0d12', light: '#ffffff' } });
      qrBox.innerHTML = `<img alt="QR" src="${url}">`;
    } catch (e) { qrBox.hidden = true; }
  } else {
    qrBox.hidden = true;
    linkBox.hidden = true;
  }
}

export function closeDriveModal() { $('driveModal').hidden = true; }

// ─── 网络自检 ───
// checkRowHTML 抽出来给「流式追加」与「整表渲染」共用，保证两种路径画出同构的行。
