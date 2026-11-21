// 增量同步设置卡：把一个目录持续对齐到一台局域网设备。
//
// 独立功能模块（DI 风格，与 config-automation.js / received-preview.js 同款）：
// main.js 只负责创建与按需 refresh，状态与交互都收在这里——拆分 main.js 时
// 整体搬走，不需要拆散面。语义与安全边界在 Go 侧（internal/desktop/sync.go），
// 这里只做三件事：选目录/设备/间隔 → 建规则；展示每条规则的上次结论；
// 立即同步 / 暂停 / 删除。
//
// 候选设备沿用目录自动投递的同一道闸：在线 + 兼容 + 已信任——同步是
// 「以后每次都自动写它」的授权，只见过一面的设备不该出现在下拉里。

import { esc, fmtRecordTime } from './util.js';
import { t } from './i18n.js';

export function bindSyncUI({ api, toast }) {
  const $ = (id) => document.getElementById(id);
  const folderEl = $('syncFolder');
  const deviceEl = $('syncDevice');
  const intervalEl = $('syncInterval');
  const rulesEl = $('syncRules');
  let folder = '';
  let rules = [];
  let targets = []; // 与 deviceEl 的 option 一一对应的候选设备
  let busy = false;
  let refreshing = null;

  function render() {
    if (folderEl) folderEl.textContent = folder || '—';
    if (deviceEl) {
      const selected = deviceEl.value;
      deviceEl.replaceChildren(new Option(t('settings.autoDropChooseDevice'), ''));
      for (const peer of targets) {
        deviceEl.add(new Option(`${peer.displayName || peer.name || peer.addr} · ${peer.addr}`, peer.addr));
      }
      deviceEl.value = targets.some(p => p.addr === selected) ? selected : '';
    }
    if (!rulesEl) return;
    if (!rules.length) {
      rulesEl.textContent = '—';
      return;
    }
    // 规则行：目录 → 设备 · 间隔 · 上次结论 + 三个动作。行是 innerHTML
    // 一次性快照，动作用事件委托，与记录页同一套做法。
    rulesEl.innerHTML = rules.map(r => {
      const peer = targets.find(p => p.addr === r.addr);
      const name = esc(peer?.displayName || r.peerName || r.addr);
      const last = r.lastRunAt ? esc(fmtRecordTime(r.lastRunAt)) + ' · ' : '';
      const state = !r.enabled ? `<span class="muted">${esc(t('settings.syncPaused'))}</span>`
        : r.lastRunAt
          ? (r.lastOK ? esc(t('settings.syncRuleOK')) : `<span class="danger-text">${esc(t('settings.syncRuleFail'))}${r.lastMessage ? '：' + esc(r.lastMessage) : ''}</span>`)
          : esc(t('settings.syncRuleIdle'));
      return `<div class="sync-rule" data-id="${esc(r.id)}">
        <div class="sync-rule-main">
          <span class="sync-rule-folder" title="${esc(r.folder)}">${esc(r.folder)}</span>
          <span class="sync-rule-arrow">→</span>
          <span>${name}</span>
          <span class="muted">${esc(intervalLabel(r.intervalMin))}</span>
        </div>
        <div class="sync-rule-state">${last}${state}</div>
        <div class="sync-rule-actions">
          <button type="button" data-act="run" data-id="${esc(r.id)}">${esc(t('settings.syncRunNow'))}</button>
          <button type="button" data-act="toggle" data-id="${esc(r.id)}" data-enabled="${r.enabled ? '1' : ''}">${esc(r.enabled ? t('settings.syncPause') : t('settings.syncResume'))}</button>
          <button type="button" data-act="remove" data-id="${esc(r.id)}">${esc(t('settings.syncDelete'))}</button>
        </div>
      </div>`;
    }).join('');
  }

  function intervalLabel(min) {
    switch (min) {
      case 1: return t('settings.syncEvery1');
      case 15: return t('settings.syncEvery15');
      case 60: return t('settings.syncEvery60');
      default: return t('settings.syncEvery5');
    }
  }

  function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const [list, peers, trusted] = await Promise.all([
        api.listSyncRules(), api.listDevices(), api.listTrusted(),
      ]);
      rules = list || [];
      const trustedFPs = new Set((trusted || []).map(p => String(p.fingerprint).toLowerCase()));
      targets = (peers || []).filter(p => p.compatible !== false && p.addr && p.fingerprint
        && trustedFPs.has(p.fingerprint.toLowerCase()));
      render();
    })().catch(e => console.warn('syncUI', e)).finally(() => { refreshing = null; });
    return refreshing;
  }

  const bindClick = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };

  bindClick('btnSyncFolder', async () => {
    if (busy) return;
    busy = true;
    try {
      const chosen = await api.pickAutoDropDir();
      if (chosen) { folder = chosen; render(); }
    } catch (e) { toast(t('settings.syncFailed', { msg: e?.message || e })); }
    finally { busy = false; }
  });

  bindClick('btnSyncAdd', async () => {
    if (busy) return;
    const peer = targets.find(p => p.addr === (deviceEl?.value || ''));
    if (!folder) { toast(t('settings.syncPickFirst')); return; }
    if (!peer) { toast(t('settings.syncPickDevice')); return; }
    busy = true;
    try {
      const interval = Number(intervalEl?.value) || 5;
      await api.addSyncRule(folder, peer.addr, peer.fingerprint, peer.displayName || peer.name || '', interval);
      folder = '';
      toast(t('settings.syncAdded'));
      await refresh();
    } catch (e) { toast(t('settings.syncFailed', { msg: e?.message || e })); }
    finally { busy = false; }
  });

  if (rulesEl) {
    rulesEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn || busy) return;
      const { act, id } = btn.dataset;
      busy = true;
      try {
        if (act === 'run') {
          await api.runSyncNow(id);
          toast(t('settings.syncStarted'));
        } else if (act === 'toggle') {
          await api.setSyncRuleEnabled(id, btn.dataset.enabled !== '1');
        } else if (act === 'remove') {
          await api.removeSyncRule(id);
          toast(t('settings.syncRemoved'));
        }
        await refresh();
      } catch (err) { toast(t('settings.syncFailed', { msg: err?.message || err })); }
      finally { busy = false; }
    });
  }

  return { render, refresh };
}
