// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { openShotAnnotator } from './annotate.js';
import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { switchView } from './main.js';
import { refreshScheduledList, syncScheduledRefresh } from './schedule.js';
import { blobToBase64, targets } from './send.js';
import { currentView, devices, picked } from './state.js';
import { errText, esc, forwardTargets, humanBytes } from './util.js';
import { api, events } from './wails.js';

export let chatContactsList = [];        // 联系人快照（后端已合并在线状态）
// —— 跨模块写入用的 setter（ES live binding 只允许声明处赋值）——
export function setChatContactsList(v) { chatContactsList = v; }
export function setChatRoomsList(v) { chatRoomsList = v; }

export let chatRoomsList = [];           // 群聊房间快照（后端已算好 gap / 在线状态）

export let chatActiveFp = '';            // 当前打开的 1 对 1 会话（与 chatActiveRoom 互斥）

export let chatActiveRoom = '';          // 当前打开的群聊会话

export const chatUnread = new Map();     // 会话键（fp 或 roomID）-> 未读条数

export const chatHistories = new Map();  // 会话键 -> Message[]（增量维护）

export const chatImgCache = new Map();   // 附件路径 -> dataURL（缩略图复用）

export let chatSending = false;          // 串行发送（与后端 sendMu 双保险）


/* 三期增量状态 */

export const chatDrafts = new Map();       // 会话键 -> 输入草稿（切换会话保留）

export const chatReacts = new Map();       // 会话键 -> Map(msgID -> Reaction[])

export const chatProgress = new Map();     // 消息 ID -> {sent, total}（发送中进度条）

export let chatReplyCtx = null;            // {id, preview, actor} 引用回复上下文

export let chatMenuFor = null;             // 消息右键菜单当前针对的消息对象

export let chatAtMenu = null;              // @ 补全浮层元素（存在 = 正在补全）

export const chatGapDismissed = new Map(); // 会话键 -> 已关闭时的 gap 值
/* 五期增量状态 */

export const chatReadSent = new Map();     // 会话键 -> Set(msgID)：已给对端发过回执的来信

export let chatTypingBarTimer = 0;         // 「对方正在输入」提示的自动消失定时器

export let chatTypingSendAt = 0;           // 上次发出 typing 提示的时刻（节流 3s）

export let chatTypingPeer = '';            // 当前正在输入的对端（1 对 1）
/* 语音消息状态 */

export let chatRecorder = null;            // MediaRecorder 实例（录音中非空）

export let chatRecStream = null;            // 当前录音的麦克风轨道

export let chatRecChunks = [];             // 录音数据块

export let chatRecStartedAt = 0;           // 录音开始时刻（计时显示）

export let chatRecTimer = 0;               // 计时器句柄

export let chatRecStopping = false;        // 防止取消/发送按钮重复触发停止

/** 当前会话的统一键：群聊用房间 ID，1 对 1 用对端指纹。 */

export function chatActiveId() { return chatActiveRoom || chatActiveFp; }

/** 当前是否在群聊会话里。 */

export function chatIsRoom() { return !!chatActiveRoom; }

export function chatMsgKey(m) { return m.id || (m.ts + ':' + (m.text || m.name || '')); }

/**
 * 两个消息类型是否相容——用来把「本地占位」和「后端定稿」对上。
 *
 * 大文件会自动从 image/file 转成 bigfile 卡片，所以这两种算相容。
 */

export function chatKindCompatible(a, b) {
  if (a === b) return true;
  const card = (k) => k === 'bigfile';
  const plain = (k) => k === 'image' || k === 'file' || k === 'voice';
  return (card(a) && plain(b)) || (card(b) && plain(a));
}

// 标注层（annotate.js）是独立模块，拿不到 main.js 闭包里的 t()；
// 挂到 window 上供它取译文。
window.__t = t;

export async function initChat() {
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
    } else if (chatIsRoom()) {
      // 房间元数据（gap/公告）可能由后台同步事件更新，必须同步刷新顶部提示。
      renderChatGap();
      renderChatNoticeBar();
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
  // 已读回执：对端读走了一批我发的消息 → 更新气泡时间行。
  events.onChatRead((r) => {
    if (!r?.conv) return;
    if (r.readers) {
      // 群已读：按 msgID 合并读者明细（「已读 x/y」随气泡刷新）。
      const arr = chatHistories.get(r.conv) || [];
      let changed = false;
      for (const [id, readers] of Object.entries(r.readers)) {
        const m = arr.find(x => x.id === id);
        if (m) { m.readers = Object.assign({}, m.readers || {}, readers); changed = true; }
      }
      if (changed && r.conv === chatActiveId()) renderChatThread();
      return;
    }
    if (!(r.ids || []).length) return;
    const arr = chatHistories.get(r.conv) || [];
    const set = new Set(r.ids || []);
    let changed = false;
    for (const m of arr) {
      if (m.dir === 'out' && set.has(m.id) && !m.readAt) { m.readAt = r.ts || Date.now(); changed = true; }
    }
    if (changed && r.conv === chatActiveId()) renderChatThread();
  });
  // 正在输入：提示条 + 自动消失。
  events.onChatTyping((t2) => {
    if (t2?.room) showChatTypingRoom(String(t2.room), String(t2.actor || ''));
    else if (t2?.peerFp) showChatTyping(String(t2.peerFp).toLowerCase());
  });
  // 托盘「跳到未读会话」：切到聊天页并直接打开目标会话（不让人再自己找）。
  events.onChatOpen((conv) => {
    const id = String(conv || '').toLowerCase();
    if (!id) return;
    switchView('chat');
    if (chatRoomsList.some(r => r.id === id)) openRoom(id);
    else openChat(id);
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
      // 会话开着且窗口在前台：对刚收到的来信立即回执。
      if (m.dir === 'in') {
        markConvRead(conv);
        // 托盘未读同步清零：会话开着 = 用户正看着，托盘不该再挂着红点
        //（1 对 1 的已读回执路径也会清，这里兜住「窗口没聚焦」与群聊两条路）。
        api.chatClearUnread(conv);
      }
    } else if (m.dir === 'in') {
      chatUnread.set(conv, (chatUnread.get(conv) || 0) + 1);
      updateChatBadge();
      const who = m.room ? (m.actor || t('chat.unknownPeer')) : contactName(conv);
      const prefix = chatMentionedMe(m) ? '@ ' : '';
      toast(`${prefix}${who}: ${m.state === 'recalled' ? t('chat.recalled') : m.kind === 'text' ? (m.text || '') : (m.name || '[附件]')}`);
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

export function contactName(fp) {
  const c = chatContactsList.find(c => String(c.fp).toLowerCase() === String(fp).toLowerCase());
  return c?.name || t('chat.unknownPeer');
}

export function updateChatBadge() {
  const total = [...chatUnread.values()].reduce((s, n) => s + n, 0);
  const badge = $('chatBadge');
  if (!badge) return;
  badge.textContent = total > 99 ? '99+' : String(total);
  badge.style.display = total > 0 ? '' : 'none';
  badge.classList.toggle('chat-badge', true);
}

export function renderChatContacts() {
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

export function fmtChatTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 打开会话头部的通用还原（关掉会话时用）。 */

export function resetChatHead() {
  chatActiveFp = '';
  chatActiveRoom = '';
  $('chatPeerName').textContent = '—';
  $('chatPeerStatus').textContent = '';
  $('chatRenameBtn').hidden = true;
  $('chatRoomInfoBtn').hidden = true;
  $('chatInviteBtn').hidden = true;
  $('chatLeaveBtn').hidden = true;
  $('chatGapBar').hidden = true;
  const nb = $('chatNoticeBar');
  if (nb) nb.hidden = true;
  const tb = $('chatTypingBar');
  if (tb) tb.hidden = true;
}

/** 切会话时的草稿交接：保存当前输入框内容，恢复目标会话的草稿。 */

export function swapChatDraft() {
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

export async function openChat(fp) {
  chatActiveRoom = '';
  chatActiveFp = String(fp).toLowerCase();
  chatUnread.delete(chatActiveFp);
  updateChatBadge();
  api.chatClearUnread(chatActiveFp);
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
  $('chatTypingBar').hidden = true;
  resetChatReply();
  swapChatDraft();
  renderChatContacts();
  renderChatThread();
  markConvRead(chatActiveFp);
}

/** 打开群聊会话：拉历史 + 房间元数据，渲染成员数与 gap 提示。 */

export async function openRoom(roomId) {
  chatActiveFp = '';
  chatActiveRoom = String(roomId);
  chatUnread.delete(chatActiveRoom);
  updateChatBadge();
  api.chatClearUnread(chatActiveRoom);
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
  $('chatTypingBar').hidden = true;
  resetChatReply();
  swapChatDraft();
  renderChatContacts();
  renderChatThread();
  renderChatGap();
}

export function renderChatRoomHead(room) {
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
  renderChatNoticeBar();
}

/** gap 提示条：主机名册序号 > 本机最大序号 → 有错过的消息。 */

export function renderChatGap() {
  const bar = $('chatGapBar');
  if (!bar || !chatIsRoom()) return;
  const room = chatRoomsList.find(r => r.id === chatActiveRoom);
  const gap = room?.gap || 0;
  // 关闭只针对当前 gap 快照；如果 gap 变化（新消息或补拉后），重新提醒。
  if (gap <= 0) chatGapDismissed.delete(chatActiveRoom);
  const dismissedGap = chatGapDismissed.get(chatActiveRoom);
  if (gap > 0 && gap !== dismissedGap) {
    $('chatGapText').textContent = t('chat.gapHint', { n: gap });
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }
}

export async function chatLoadImage(path, el) {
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

export function chatImgFallback(el) {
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

export function chatBubbleHTML(m, idx) {
  const mine = m.dir === 'out';
  // 撤回态：整条气泡只剩占位（历史留档，时间还在）。
  if (m.state === 'recalled') {
    return `<div class="chat-row${mine ? ' mine' : ''}" data-msg-idx="${idx}" data-mid="${esc(m.id || '')}">
      <div class="chat-bubble recalled"><div class="chat-text chat-recalled">${esc(t('chat.recalled'))}</div>
        <div class="chat-msg-time">${esc(fmtChatTime(m.ts))}</div>
      </div>
    </div>`;
  }
  let body = '';
  if (m.kind === 'text') {
    body = `<div class="chat-text">${chatRenderText(m.text, m.room)}</div>`;
  } else if (m.kind === 'voice') {
    // 语音消息（五期）：内嵌播放器 + 大小。数据 URL 由 audio 元素加载
    // 后自动带出时长，不额外维护一个时长字段。
    body = m.path
      ? `<div class="chat-voice"><audio class="chat-voice-player" controls preload="metadata" src=""></audio>
          <div class="chat-file-size">${esc(m.name || t('chat.voiceLabel'))} · ${esc(humanBytes(m.size || 0))}</div></div>`
      : `<div class="chat-file">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>
          <div class="chat-file-meta"><div class="chat-file-name">${esc(m.name || t('chat.voiceLabel'))}</div>
          <div class="chat-file-size">${esc(humanBytes(m.size || 0))}</div></div></div>`;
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
          <button class="hint-pill chat-file-reveal" data-reveal="${esc(m.path)}">${esc(t('chat.reveal'))}</button>
          <button class="hint-pill chat-file-drive" data-drive-copy="${esc(m.path)}">${esc(t('chat.copyToDrive'))}</button>` : ''}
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
        <button class="hint-pill chat-file-drive" data-drive-copy="${esc(m.path || '')}" ${m.path ? '' : 'disabled'}>${esc(t('chat.copyToDrive'))}</button>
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
  // 悬浮操作按钮（转发 / 引用 / 回应 + 撤回 / 编辑）：历史消息与已定稿消息才可用。
  // 撤回对任何自己发出的消息可用；编辑只放行自己的文本消息（协议同口径）。
  const self = String((window.__chatSelfFP) || '').toLowerCase();
  const isAuthor = mine || String(m.actorFp || '').toLowerCase() === self;
  const canAct = !String(m.id).startsWith('local-');
  const actions = canAct
    ? `<div class="chat-msg-actions">
        <button class="chat-act" data-act="react" data-idx="${idx}" data-i18n-title="chat.react" title="${esc(t('chat.react'))}">🙂</button>
        <button class="chat-act" data-act="reply" data-idx="${idx}" data-i18n-title="chat.quoteReply" title="${esc(t('chat.quoteReply'))}">↩</button>
        <button class="chat-act" data-act="forward" data-idx="${idx}" data-i18n-title="chat.forward" title="${esc(t('chat.forward'))}">➦</button>
        ${isAuthor && m.state === 'ok' ? `<button class="chat-act" data-act="recall" data-idx="${idx}" data-i18n-title="chat.recall" title="${esc(t('chat.recall'))}">⌫</button>` : ''}
        ${isAuthor && m.kind === 'text' && m.state === 'ok' ? `<button class="chat-act" data-act="edit" data-idx="${idx}" data-i18n-title="chat.edit" title="${esc(t('chat.edit'))}">✎</button>` : ''}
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
      <div class="chat-msg-time">${esc(fmtChatTime(m.ts))}${mine && m.state === 'ok' ? ' · ' + esc(chatReadLabel(m)) : ''}${mine && m.state === 'failed' ? ' · ' + esc(t('chat.undelivered')) : ''}</div>
      ${failed}${actions}
      <div class="chat-msg-reactions" data-reactions-for="${esc(m.id || '')}"></div>
    </div>
  </div>`;
}

export function renderChatThread() {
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
  // 语音气泡：附件走与图片同一道 base64 闸（file:// 子资源被 WebView2 拦）。
  box.querySelectorAll('audio.chat-voice-player').forEach(async el => {
    const row = el.closest('.chat-row');
    const msgs = chatHistories.get(chatActiveId()) || [];
    const m = msgs[Number(row?.dataset.msgIdx)];
    if (!m?.path) return;
    try {
      const data = await api.chatReadAttachment(m.path);
      if (data?.b64) el.src = `data:${data.mime || 'audio/webm'};base64,${data.b64}`;
    } catch (e) { console.warn('chatReadAttachment', e); }
  });
  renderAllChatReactions();
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

/* ── 表情回应（三期）── */

/** 会话键下某条消息的回应列表。 */

export function reactionsOf(conv, msgId) {
  return chatReacts.get(conv)?.get(msgId) || [];
}

/** 首次渲染 / 重渲染当前会话里所有回应条。 */

export function renderAllChatReactions() {
  const box = $('chatMessages');
  if (!box || !chatActiveId()) return;
  box.querySelectorAll('.chat-msg-reactions').forEach(el => {
    fillReactionsRow(el, chatActiveId(), el.dataset.reactionsFor || '');
  });
}

/** 只更新一条消息的回应条（chat:react 事件路径，避免重排整个会话）。 */

export function renderChatReactions(conv, msgId) {
  if (conv !== chatActiveId()) return;
  const el = document.querySelector(`.chat-msg-reactions[data-reactions-for="${CSS.escape(msgId)}"]`);
  if (el) fillReactionsRow(el, conv, msgId);
}

export function fillReactionsRow(el, conv, msgId) {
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

export const CHAT_REACT_EMOJIS = ['👍', '😂', '❤️', '🎉', '😮', '😢', '🤔', '🫡'];

export function showReactPicker(msg, anchorEl) {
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

export async function toggleChatReact(conv, msgId, emoji) {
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

export async function chatPullFile(msgId, total) {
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

export async function chatSendNow(kind, text, filePath) {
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

export async function chatSendText() {
  const input = $('chatInput');
  const text = (input.value || '').trim();
  if (!text) return;
  input.value = '';
  input.style.height = 'auto';
  await chatSendNow('text', text, '');
  resetChatReply();
}

/** 输入框 keydown：节流向对端发「正在输入」。 */

export function onChatInputTyping() { notifyChatTyping(); }

/* ── 语音消息（五期）── */

export const CHAT_VOICE_MAX_MS = 10 * 60 * 1000; // 录音上限 10 分钟（后端附件上限 20MB 同口径）

/** 点麦克风：开始 / 停止录音。开始需要浏览器麦克风授权。 */

export async function chatToggleRecording() {
  if (chatRecorder) { void chatStopRecording(true); return; }
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) {
    toast(t('chat.voiceUnsupported'));
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast(t('chat.voiceDenied'));
    return;
  }
  // webm/opus 是 WebView2 (Chromium) 的默认产出；老对端会拒收并降级显示。
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
  chatRecChunks = [];
  chatRecStream = stream;
  chatRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  chatRecorder.ondataavailable = (e) => { if (e.data?.size) chatRecChunks.push(e.data); };
  chatRecorder.onstop = () => { stream.getTracks().forEach(t => t.stop()); };
  chatRecorder.start(1000);
  chatRecStartedAt = Date.now();
  $('chatRecBar').hidden = false;
  chatRecStopping = false;
  const tick = () => {
    if (!chatRecorder) return;
    const sec = Math.floor((Date.now() - chatRecStartedAt) / 1000);
    $('chatRecTime').textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    if (Date.now() - chatRecStartedAt >= CHAT_VOICE_MAX_MS) { void chatStopRecording(true); return; }
    chatRecTimer = setTimeout(tick, 250);
  };
  tick();
}

/** 结束录音。send=true 时落盘并发送，否则丢弃。 */

export async function chatStopRecording(send) {
  if (!chatRecorder || chatRecStopping) return;
  chatRecStopping = true;
  const rec = chatRecorder;
  chatRecorder = null;
  clearTimeout(chatRecTimer);
  chatRecTimer = 0;
  $('chatRecBar').hidden = true;
  const durationMs = Date.now() - chatRecStartedAt;
  const chunks = chatRecChunks;
  chatRecChunks = [];
  // onstop 里停轨道；这里等它收完最后一帧。
  try {
    await new Promise((res) => {
      const prev = rec.onstop;
      rec.onstop = () => { prev?.(); res(); };
      try {
        if (rec.state === 'recording') rec.stop();
        else res();
      } catch {
        chatRecStream?.getTracks().forEach((track) => track.stop());
        res();
      }
    });
    if (!send || !chunks.length || durationMs < 500) return;
    const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
    if (blob.size > 20 * 1024 * 1024) { toast(t('chat.voiceTooLong')); return; }
    const buf = new Uint8Array(await blob.arrayBuffer());
    // base64 编码（分块避免 arg 串长度问题；语音 ≤20MB，一次性可接受）。
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < buf.length; i += CH) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
    }
    const b64 = btoa(bin);
    const sec = Math.round(durationMs / 1000);
    try {
      const f = await api.saveRecordingFile(t('chat.voiceName', { s: sec }), b64);
      if (f?.path) await chatSendNow('voice', '', f.path);
    } catch (e) { toast(t('chat.voiceFailed', { msg: errText(e) })); }
  } finally {
    chatRecStream?.getTracks().forEach((track) => track.stop());
    chatRecStream = null;
    chatRecStopping = false;
    $('chatRecBar').hidden = true;
  }
}

/** pickFiles 返回 FileDTO[]（{name,path,size}），逐条串行发，保证顺序。 */

export async function chatSendFiles() {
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

export async function chatSendScreenshot() {
  // 三种方式让用户自己挑：框选一块 / 整屏（藏掉本窗口）/ 整屏（留着本窗口）。
  // 之前只有一种「全屏」，而且画面正中杵着聊天窗口自己，用户既没法裁也躲不掉。
  showChatShotMenu();
}

/** 截图方式菜单。 */

export function showChatShotMenu() {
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

export async function chatShotWholeFlow(hideSelf) {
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

export async function chatShotRegionFlow() {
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
  // 标注层（五期）：裁出来的图先进编辑器；「直接发送 / 取消」沿用原图。
  try {
    const cur = await api.chatReadShot(out.path);
    if (cur?.b64) {
      const annotated = await openShotAnnotator(`data:image/png;base64,${cur.b64}`);
      if (annotated) {
        const edited = await api.saveShotEdit(`${out.name || '截图'}-标注.png`, annotated);
        if (edited?.path) out = edited;
      }
    }
  } catch (e) { console.warn('annotate', e); }
  await chatSendNow('image', '', out.path);
}

/**
 * 框选层：把抓到的整屏图铺开，用户拖框。
 * 返回 {mode:'region',x,y,w,h}（图片像素）/ {mode:'full'} / {mode:'cancel'}。
 */

export function chatShotSelectOverlay(b64) {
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

export async function chatHandlePaste(e) {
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

export function showChatAddPicker() {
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

export async function chatRemove(fp) {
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

export function showChatGroupPicker(roomId) {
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

export function showChatMembers(roomId) {
  const room = chatRoomsList.find(r => r.id === roomId);
  if (!room) return;
  const canManage = !!room.isHost;
  const overlay = document.createElement('div');
  overlay.className = 'chat-modal-overlay';
  overlay.innerHTML = `<div class="chat-modal glass">
    <div class="chat-modal-title">${esc(room.name)} · ${t('chat.memberCount', { n: (room.members || []).length })}</div>
    ${canManage ? `<div class="chat-notice-edit">
        <input class="mc-input" id="chatNoticeInput" maxlength="500" value="${esc(room.notice || '')}"
               placeholder="${esc(t('chat.noticePlaceholder'))}" data-i18n-placeholder="chat.noticePlaceholder">
        <button class="hint-pill" id="chatNoticeSave" type="button">${esc(t('chat.noticeSave'))}</button>
      </div>` : (room.notice ? `<div class="chat-notice-view">${esc(room.notice)}</div>` : '')}
    <div class="chat-modal-list">
      ${(room.members || []).map(m => `
        <div class="chat-add-item">
          <span class="chat-avatar sm">${esc((m.name || '?').slice(0, 1).toUpperCase())}</span>
          <span>${esc(m.name || m.fp.slice(0, 8))}</span>
          ${m.host ? `<span class="chat-tag">${esc(t('chat.hostTag'))}</span>` : ''}
          ${m.self ? `<span class="chat-tag">${esc(t('chat.selfTag'))}</span>` : ''}
          ${m.online ? '<span class="chat-online-dot"></span>' : ''}
          ${canManage && !m.self && !m.host ? `<span class="chat-member-ops">
            <button class="hint-pill chat-member-op" data-owner="${esc(m.fp)}" title="${esc(t('chat.transferOwner'))}">${esc(t('chat.transferOwnerShort'))}</button>
            <button class="hint-pill chat-member-op danger" data-kick="${esc(m.fp)}" title="${esc(t('chat.kick'))}">${esc(t('chat.kickShort'))}</button>
          </span>` : ''}
        </div>`).join('')}
    </div>
    <div class="chat-modal-actions">
      <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-cancel]').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  // 群公告：改完向全员重发 invite（后端口径），本机快照同步。
  overlay.querySelector('#chatNoticeSave')?.addEventListener('click', async () => {
    const notice = overlay.querySelector('#chatNoticeInput').value.trim();
    try {
      const dto = await api.chatSetRoomNotice(roomId, notice);
      if (dto?.notice !== undefined) {
        chatRoomsList = chatRoomsList.map(r => r.id === roomId ? { ...r, notice: dto.notice } : r);
        renderChatRoomHead(chatRoomsList.find(r => r.id === roomId));
        renderChatNoticeBar();
      }
      overlay.remove();
      toast(t('chat.noticeSaved'));
    } catch (e) { toast(t('chat.noticeFailed', { msg: errText(e) })); }
  });
  // 踢人 / 转让群主。
  overlay.querySelectorAll('[data-kick]').forEach(btn => btn.addEventListener('click', async () => {
    if (!window.confirm(t('chat.kickConfirm'))) return;
    try {
      const dto = await api.chatKickMember(roomId, btn.dataset.kick);
      if (dto?.room) chatRoomsList = chatRoomsList.map(r => r.id === roomId ? dto.room : r);
      overlay.remove();
      showChatMembers(roomId);
      toast(t('chat.kicked'));
    } catch (e) { toast(t('chat.kickFailed', { msg: errText(e) })); }
  }));
  overlay.querySelectorAll('[data-owner]').forEach(btn => btn.addEventListener('click', async () => {
    if (!window.confirm(t('chat.ownerConfirm'))) return;
    try {
      const dto = await api.chatTransferOwner(roomId, btn.dataset.owner);
      if (dto?.room) chatRoomsList = chatRoomsList.map(r => r.id === roomId ? dto.room : r);
      overlay.remove();
      renderChatRoomHead(chatRoomsList.find(r => r.id === roomId));
      renderChatNoticeBar();
      toast(t('chat.ownerTransferred'));
    } catch (e) { toast(t('chat.ownerFailed', { msg: errText(e) })); }
  }));
}

/** 群公告条：开着群聊时显示当前公告（无公告则隐藏）。 */

export function renderChatNoticeBar() {
  const bar = $('chatNoticeBar');
  if (!bar) return;
  const room = chatRoomsList.find(r => r.id === chatActiveRoom);
  const notice = room?.notice || '';
  if (chatIsRoom() && notice) {
    $('chatNoticeText').textContent = notice;
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }
}

/** 退出群聊（成员）/ 解散（主机）。 */

export async function chatLeaveRoom(roomId) {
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

export async function chatPullMissing() {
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
      renderChatNoticeBar();
    }
  } catch (e) { toast(t('chat.pullFailed', { msg: errText(e) })); }
  if (btn) { btn.disabled = false; btn.textContent = t('chat.pullMissing'); }
}

/** 重命名：线程头里的名字变成输入框，Enter/失焦保存。 */

export function chatStartRename() {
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

export function setChatReply(m) {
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

export function resetChatReply() {
  chatReplyCtx = null;
  const bar = $('chatReplyBar');
  if (bar) bar.hidden = true;
}

/* ── 消息悬浮操作（三期）── */

/** 处理气泡上的动作按钮：回应 / 引用 / 转发。 */

export function onChatMsgAction(act, idx, anchorEl) {
  const msgs = chatHistories.get(chatActiveId()) || [];
  const m = msgs[Number(idx)];
  if (!m) return;
  if (act === 'react') { showReactPicker(m, anchorEl); return; }
  if (act === 'reply') { setChatReply(m); return; }
  if (act === 'forward') { showChatForwardPicker(m); return; }
  if (act === 'recall') { chatRecallMessage(m); return; }
  if (act === 'edit') { showChatEditModal(m); return; }
}

/* ── 撤回 / 编辑（五期）── */

/** 撤回一条自己发出的消息。先确认再撤（撤回不可逆）。 */

export async function chatRecallMessage(m) {
  const conv = chatActiveId();
  if (!conv || !m?.id) return;
  if (!window.confirm(t('chat.recallConfirm'))) return;
  try {
    await api.chatRecall(conv, m.id);
  } catch (e) { toast(t('chat.recallFailed', { msg: errText(e) })); }
}

/** 编辑自己的文本消息：弹一个小模态框改文案。 */

export function showChatEditModal(m) {
  const conv = chatActiveId();
  if (!conv || !m?.id) return;
  document.querySelector('.chat-modal-overlay')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'chat-modal-overlay';
  wrap.innerHTML = `
    <div class="chat-modal glass">
      <div class="chat-modal-title">${esc(t('chat.editTitle'))}</div>
      <textarea class="chat-edit-input" id="chatEditInput" maxlength="16000" rows="4"></textarea>
      <div class="chat-modal-actions">
        <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
        <button class="hint-pill primary" data-ok>${esc(t('chat.editSave'))}</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const ta = wrap.querySelector('#chatEditInput');
  ta.value = m.text || '';
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('[data-cancel]').addEventListener('click', close);
  wrap.querySelector('[data-ok]').addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    close();
    try { await api.chatEdit(conv, m.id, text); }
    catch (e) { toast(t('chat.editFailed', { msg: errText(e) })); }
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      wrap.querySelector('[data-ok]').click();
    }
    if (e.key === 'Escape') close();
  });
}

/* ── 正在输入 & 已读回执（五期）── */

/** chatRenderText 渲染文本正文：群聊里把 @名字 高亮出来（含被 @ 的自己）。 */

export function chatRenderText(text, room) {
  const safe = esc(text);
  if (!room || !text || !text.includes('@')) return safe;
  const roomDto = chatRoomsList.find(r => r.id === room);
  const names = (roomDto?.members || []).map(m => m.name).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) return safe;
  let out = safe;
  for (const n of names) {
    const at = '@' + esc(n);
    if (out.includes(at)) {
      out = out.split(at).join(`<span class="chat-mention">${at}</span>`);
    }
  }
  return out;
}

/** 我自己是否被这条群消息 @ 了（成员指纹比对）。 */

export function chatMentionedMe(m) {
  const self = String((window.__chatSelfFP) || '').toLowerCase();
  return (m.mentions || []).some(fp => String(fp || '').toLowerCase() === self);
}

/**
 * 消息时间行上的已读标注：1 对 1 用 readAt（已读 / 已送达）；
 * 群用 readers 明细算「已读 x/y」（x 不含作者自己，y = 其他成员数）。
 */
function chatReadLabel(m) {
  if (m.room) {
    const room = chatRoomsList.find(r => r.id === m.room);
    const total = Math.max(0, ((room?.members || []).length) - 1);
    if (!total) return t('chat.delivered');
    let n = 0;
    for (const fp of Object.keys(m.readers || {})) {
      if (String(fp).toLowerCase() !== String(m.actorFp || '').toLowerCase()) n++;
    }
    return t('chat.read') + ` ${n}/${total}`;
  }
  return m.readAt ? t('chat.read') : t('chat.delivered');
}

/** 对方正在输入：显示提示条，4 秒无后续自动消失。 */

export function showChatTyping(peerFp) {
  if (chatIsRoom() || peerFp !== chatActiveFp) return;
  const bar = $('chatTypingBar');
  if (!bar) return;
  bar.textContent = t('chat.typingHint');
  bar.hidden = false;
  clearTimeout(chatTypingBarTimer);
  chatTypingBarTimer = setTimeout(() => { bar.hidden = true; }, 4000);
}

/** 群「正在输入」：提示真正在输入的人（帧 Actor 经主机转交保留）。 */

export function showChatTypingRoom(roomId, actor) {
  if (!chatIsRoom() || chatActiveId() !== roomId) return;
  const bar = $('chatTypingBar');
  if (!bar) return;
  bar.textContent = t('chat.typingHintRoom', { actor: actor || '?' });
  bar.hidden = false;
  clearTimeout(chatTypingBarTimer);
  chatTypingBarTimer = setTimeout(() => { bar.hidden = true; }, 4000);
}

/** 输入框有动静时节流发 typing 提示（3 秒最多一帧，协议一发一连很贵）。 */

export function notifyChatTyping() {
  if (!chatActiveFp) return;
  const now = Date.now();
  if (now - chatTypingSendAt < 3000) return;
  if (chatIsRoom()) {
    // 群：帧带房间经主机转交（主机 / 成员离线由编排层静默兜底）。
    chatTypingSendAt = now;
    api.chatTyping(chatActiveFp).catch(() => {});
    return;
  }
  const c = chatContactsList.find(c => String(c.fp).toLowerCase() === chatActiveFp);
  if (!c?.online || !(c.chatPort > 0)) return;
  chatTypingSendAt = now;
  api.chatTyping(chatActiveFp).catch(() => {});
}

/**
 * 把当前会话的来信标记已读并给对端发回执。
 * 触发点：打开会话、窗口聚焦、会话开着时收到新消息。
 * 去重：本机 Set 过滤大部分，后端 reads.json 再兜底一层（幂等无害）。
 */

export function markConvRead(conv) {
  if (!conv) return; // 群与 1 对 1 都回执（后端按会话类型分流：群走 per-actor 表）
  const msgs = chatHistories.get(conv) || [];
  let sent = chatReadSent.get(conv);
  if (!sent) { sent = new Set(); chatReadSent.set(conv, sent); }
  const pending = msgs.filter(m => m.dir === 'in' && m.id && !sent.has(m.id)).map(m => m.id);
  if (!pending.length) return;
  pending.forEach(id => sent.add(id));
  if (document.hasFocus()) {
    api.chatMarkRead(conv, pending).catch(() => {});
  } else {
    // 窗口没聚焦就先不回执：聚焦事件里再补发（Set 里已记录，会过滤重复）。
    pending.forEach(id => sent.delete(id));
  }
}

/** 转发：把一条消息（文本 / 图片 / 文件）发给选中的好友或群。 */

export function showChatForwardPicker(msg) {
  const targets = [
    ...chatRoomsList.map(r => ({ kind: 'room', id: r.id, name: r.name })),
    ...chatContactsList.map(c => ({ kind: 'dm', id: String(c.fp).toLowerCase(), name: c.name })),
  ];
  // 直传到设备：只对已落到本机的文件类消息开放（text 没有实体文件；
  // 未拉取的大文件没有本地路径，硬转只会失败）。
  const hasLocalFile = msg.kind !== 'text' && !!msg.path;
  const devList = hasLocalFile ? forwardTargets(devices) : [];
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
      ${devList.length ? `<div class="chat-forward-section">${esc(t('chat.forwardToDevice'))}</div>
      ${devList.map(d => `<label class="chat-add-item chat-pick-item">
        <input type="checkbox" value="${esc(d.addr)}" data-kind="device">
        <span class="chat-avatar sm">${esc((d.displayName || d.name || '?').slice(0, 1).toUpperCase())}</span>
        <span>${esc(d.displayName || d.name || d.addr)}</span>
        <span class="chat-pick-sub">${esc(d.addr)}</span>
      </label>`).join('')}` : (msg.kind === 'bigfile' && !msg.path ? `<div class="chat-add-empty">${esc(t('chat.forwardNeedsPull'))}</div>` : '')}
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
        else if (cb.dataset.kind === 'device') {
          // 直传：本地路径复用（chat/files 里的附件副本），不重新选文件。
          const dev = devices.find(x => x.addr === cb.value);
          const files = await api.describePaths([msg.path]);
          if (!dev || !files?.length) throw new Error('no device or file');
          await api.sendFiles(dev.addr, files, dev.fingerprint || '', '');
        }
        else await api.chatSend(cb.value, '', msg.kind, msg.text || '', msg.path || '', '');
        ok++;
      } catch { fail++; }
    }
    toast(fail ? t('chat.forwardPartial', { ok, fail }) : t('chat.forwardDone', { n: ok }));
  });
}

/* ── 置顶（三期）── */

export async function chatTogglePin(conv, kind, nowPinned) {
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

export function showChatSearch() {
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

export async function jumpToMessage(conv, msgId) {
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

export function showChatExportMenu() {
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

export function handleChatAtComplete() {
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

export function pickAtName(name) {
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

export function closeAtMenu() {
  chatAtMenu?.remove();
  chatAtMenu = null;
}

export function bindChatUI() {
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
  // 输入框自适应高度（上限 ~6 行）+ 草稿保存 + @ 补全 + typing 节流。
  input?.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
    if (chatActiveId()) chatDrafts.set(chatActiveId(), input.value || '');
    handleChatAtComplete();
    notifyChatTyping();
  });
  input?.addEventListener('blur', () => setTimeout(closeAtMenu, 150));

  $('chatAttachBtn')?.addEventListener('click', chatSendFiles);
  $('chatShotBtn')?.addEventListener('click', chatSendScreenshot);
  $('chatMicBtn')?.addEventListener('click', chatToggleRecording);
  $('chatRecCancel')?.addEventListener('click', () => { void chatStopRecording(false); });
  $('chatRecSend')?.addEventListener('click', () => { void chatStopRecording(true); });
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
    if (chatActiveRoom) {
      const room = chatRoomsList.find(r => r.id === chatActiveRoom);
      chatGapDismissed.set(chatActiveRoom, room?.gap || 0);
    }
    renderChatGap();
  });
  // 三期：搜索 / 导出 / 引用取消；七期：聊天备份 / 恢复
  $('chatSearchBtn')?.addEventListener('click', showChatSearch);
  $('chatExportBtn')?.addEventListener('click', showChatExportMenu);
  $('chatReplyCancel')?.addEventListener('click', resetChatReply);
  $('chatBackupBtn')?.addEventListener('click', async () => {
    try {
      const r = await api.chatBackup();
      if (r?.path) toast(t('chat.backupDone', { n: r.fileCount }));
    } catch (e) { if (errText(e)) toast(t('chat.backupFailed', { msg: errText(e) })); }
  });
  $('chatRestoreBtn')?.addEventListener('click', async () => {
    if (!window.confirm(t('chat.restoreConfirm'))) return;
    try {
      const r = await api.chatRestore();
      if (r?.fileCount) {
        // 本地缓存全部作废，重拉一遍。
        chatHistories.clear();
        chatReadSent.clear();
        chatContactsList = (await api.chatContacts()) || [];
        chatRoomsList = (await api.chatRooms()) || [];
        renderChatContacts();
        resetChatHead();
        renderChatThread();
      }
    } catch (e) { if (errText(e)) toast(t('chat.restoreFailed', { msg: errText(e) })); }
  });
  // 窗口聚焦：把挂着没发的已读回执补上。
  window.addEventListener('focus', () => {
    if (currentView === 'chat') {
      markConvRead(chatActiveId());
      // 托盘未读：窗口被叫到前台 = 用户回头了，当前会话不再算未读。
      api.chatClearUnread(chatActiveId());
    }
    if (currentView === 'send') refreshScheduledList();
    syncScheduledRefresh();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && currentView === 'send') refreshScheduledList();
    syncScheduledRefresh();
  });

  // 会话区事件委托：图片点击放大（打开原件）、文件打开/定位、失败重发、
  // 气泡动作（回应/引用/转发）、回应 chip（点击撤自己的回应）、引用块点击跳转。
  $('chatMessages')?.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (act) { onChatMsgAction(act.dataset.act, act.dataset.idx, act); return; }
    const chip = e.target.closest('.chat-react-chip');
    if (chip) { toggleChatReact(chatActiveId(), chip.dataset.reactMsg, chip.dataset.reactEmoji); return; }
    const quote = e.target.closest('[data-quote]');
    if (quote && quote.dataset.quote) { jumpToMessage(chatActiveId(), quote.dataset.quote); return; }
    const driveCopy = e.target.closest('[data-drive-copy]');
    if (driveCopy && driveCopy.dataset.driveCopy) {
      driveCopy.disabled = true;
      api.chatCopyAttachmentToDrive(driveCopy.dataset.driveCopy)
        .then(path => toast(t('chat.copiedToDrive', { name: path.split(/[\\/]/).pop() })))
        .catch(err => toast(errText(err)))
        .finally(() => { driveCopy.disabled = false; });
      return;
    }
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
