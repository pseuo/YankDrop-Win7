// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { appInfo, selectedAddr, settings } from './state.js';
import { api } from './wails.js';
import QRCode from 'qrcode';

export let modalScene = 'invite';

export let modalPeer = null; // upgrade 场景下的对方 PeerDTO

export function invUrl() {
  const s = (settings.serverUrl || '').trim().replace(/\/+$/, '');
  return s ? `${s}/download` : '';
}

export async function openInviteModal(scene, peer) {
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

export function closeInviteModal() { $('inviteModal').hidden = true; }

export async function copyInviteUrl() {
  const url = invUrl();
  if (!url) { toast(t('invite.noLink')); return; }
  try { await navigator.clipboard.writeText(url); toast(t('invite.copied')); }
  catch { toast(t('invite.copyFailed', { url })); }
}

export async function sendInstaller() {
  // upgrade 场景目标是对方；invite 场景若用户已选设备也可用，否则让用户先选。
  let addr = modalPeer?.addr || modalPeer?.id;
  if (!addr) addr = selectedAddr;
  if (!addr) { toast(t('invite.pickPeer')); return; }
  closeInviteModal();
  try { await api.sendInstaller(addr); }
  catch (e) { toast(t('invite.sendFailed', { msg: e?.message || e })); }
}

export function showUpdate(info) {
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

export const NOTICE_SEEN_KEY = 'yankdrop.notice.seen';

export let noticeList = [];

export function noticeSeenMap() {
  try { return JSON.parse(localStorage.getItem(NOTICE_SEEN_KEY) || '{}') || {}; }
  catch { return {}; }
}

export function noticeKey(n) { return `${n.id}@${n.updatedAt || ''}`; }

export function isNoticeDismissed(n) { return noticeSeenMap()[noticeKey(n)] === 1; }

export function dismissNotice(n) {
  const map = noticeSeenMap();
  map[noticeKey(n)] = 1;
  // 只留最近 60 条：这是纯本地表，不清理会随发版无限增长
  const keys = Object.keys(map);
  if (keys.length > 60) keys.slice(0, keys.length - 60).forEach((k) => delete map[k]);
  try { localStorage.setItem(NOTICE_SEEN_KEY, JSON.stringify(map)); } catch { /* 隐私模式下写不进去，忽略 */ }
}

export function renderNotices(feed) {
  noticeList = Array.isArray(feed?.notices) ? feed.notices : [];
  const pending = noticeList.filter((n) => !isNoticeDismissed(n));
  // 弹窗优先占一个，剩下的普通公告进顶部条；两者都是「未读才出现」
  renderNoticeModal(pending.find((n) => n.display === 'modal') || null);
  renderNoticeBar(pending.filter((n) => n.display !== 'modal'));
}

export function renderNoticeBar(list) {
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

export function renderNoticeModal(n) {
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

export function dismissCurrentNotice(id) {
  const n = noticeList.find((x) => x.id === id);
  if (n) dismissNotice(n);
  renderNotices({ notices: noticeList });
}

export async function openNoticeAction(url) {
  if (!url) return;
  try { await api.openNoticeLink(url); }
  catch (e) { toast(t('notice.openFailed', { msg: e?.message || e })); }
}

export async function refreshNotices() {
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

export async function revealNotice(id) {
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

export function fillVersion() {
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

export async function refreshLastCheck() {
  const el = $('setLastCheck');
  if (!el) return;
  try {
    const info = await api.versionInfo();
    el.textContent = info?.lastUpdateCheck || t('settings.lastCheckNever');
  } catch { el.textContent = '—'; }
}
