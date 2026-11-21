// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { fmtChatTime } from './chat.js';
import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { targets } from './send.js';
import { currentView, queued } from './state.js';
import { errText, esc, roundUpToMinute } from './util.js';
import { api } from './wails.js';

export let scheduledRefreshTimer = null;

export function syncScheduledRefresh() {
  const shouldRefresh = currentView === 'send' && !document.hidden;
  if (shouldRefresh && scheduledRefreshTimer === null) {
    scheduledRefreshTimer = setInterval(refreshScheduledList, 30000);
  } else if (!shouldRefresh && scheduledRefreshTimer !== null) {
    clearInterval(scheduledRefreshTimer);
    scheduledRefreshTimer = null;
  }
}

/* ── 定时 / 稍后发送 ── */

/** 当前待传清单 + 目标设备 → 排一份定时任务。 */

export function showScheduleModal() {
  const list = targets();
  const items = queued;
  if (!list.length) { toast(t('send.pickDeviceFirst')); return; }
  if (!items.length) { toast(t('send.queueEmpty')); return; }
  document.querySelector('.schedule-modal')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'schedule-modal';
  wrap.innerHTML = `
    <div class="chat-modal glass">
      <div class="chat-modal-title">${esc(t('send.scheduleTitle'))}</div>
      <div class="schedule-picks">
        ${[1, 5, 30, 60].map(m => `<button class="hint-pill schedule-pick" data-min="${m}">${t('send.scheduleIn', { m })}</button>`).join('')}
      </div>
      <input class="mc-input" id="scheduleAt" type="datetime-local">
      <div class="schedule-summary">${esc(t('send.scheduleSummary', { n: items.length, peer: list.map(x => x.displayName || x.name).join('、') }))}</div>
      <div class="chat-modal-actions">
        <button class="hint-pill" data-cancel>${esc(t('chat.cancel'))}</button>
        <button class="hint-pill primary" data-ok>${esc(t('send.scheduleOk'))}</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('[data-cancel]').addEventListener('click', close);
  wrap.querySelectorAll('.schedule-pick').forEach(b => b.addEventListener('click', () => {
    const at = roundUpToMinute(Date.now() + Number(b.dataset.min) * 60000);
    wrap.querySelector('#scheduleAt').value = toLocalInput(new Date(at));
  }));
  wrap.querySelector('[data-ok]').addEventListener('click', async () => {
    const v = wrap.querySelector('#scheduleAt').value;
    if (!v) return;
    const at = new Date(v).getTime();
    if (!(at > Date.now())) { toast(t('send.schedulePast')); return; }
    const addrs = list.map(x => x.addr);
    const fps = {};
    list.forEach(x => { if (x.fingerprint) fps[x.addr] = x.fingerprint; });
    try {
      await api.scheduleSend(Math.floor(at / 1000), addrs, items, $('sendNote')?.value || '', fps);
      close();
      toast(t('send.scheduleDone'));
      refreshScheduledList();
    } catch (e) { toast(t('send.scheduleFailed', { msg: errText(e) })); }
  });
}

export function toLocalInput(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 拉取并渲染定时任务列表（含取消按钮）。 */
// 状态 → 文案 key 的显式映射。曾经在这里按状态动态拼 key 前缀，
// i18n 对账测试（scripts/i18n-keys-test.mts）只会把半截前缀当成一个缺失词条报错；
// 显式映射让「每个状态必须有词条」在字典层面可检查。

export const SCHEDULED_STATE_KEY = {
  sent: 'send.scheduled_sent',
  failed: 'send.scheduled_failed',
  canceled: 'send.scheduled_canceled',
  expired: 'send.scheduled_expired',
};

export async function refreshScheduledList() {
  if (currentView !== 'send' || document.hidden) return;
  const box = $('scheduledList');
  if (!box) return;
  let list = [];
  try { list = (await api.listScheduledSends()) || []; }
  catch (e) { return; }
  const active = list.filter(x => x.state === 'pending');
  const done = list.filter(x => x.state && x.state !== 'pending').slice(-5);
  box.hidden = !(active.length || done.length);
  $('scheduledMeta').textContent = active.length ? t('send.scheduledMeta', { n: active.length }) : '';
  if (!box.hidden) {
    box.innerHTML = [...active, ...done].map(x => `
      <div class="scheduled-item${x.state && x.state !== 'pending' ? ' done' : ''}">
        <span class="scheduled-time">${esc(fmtChatTime(x.at * 1000))}</span>
        <span class="scheduled-name">${esc((x.files || [])[0]?.name || '')}${(x.files || []).length > 1 ? ` 等 ${x.files.length} 个` : ''}</span>
        <span class="scheduled-peer">${esc((x.addrs || []).join(' '))}</span>
        ${x.state && x.state !== 'pending' ? `<span class="chat-tag"${x.error ? ` title="${esc(t('send.scheduledError', { error: x.error }))}"` : ''}>${esc(t(SCHEDULED_STATE_KEY[x.state] ?? 'send.scheduledError', {}))}</span>` : ''}
        ${x.state === 'pending' ? `<button class="chat-del" data-unschedule="${esc(x.id)}" title="${esc(t('send.scheduledCancel'))}">×</button>` : ''}
      </div>`).join('');
    box.querySelectorAll('[data-unschedule]').forEach(b => b.addEventListener('click', async () => {
      try { await api.cancelScheduledSend(b.dataset.unschedule); } catch { /* 幂等 */ }
      refreshScheduledList();
    }));
  }
}
