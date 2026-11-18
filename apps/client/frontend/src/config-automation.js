import { t } from './i18n.js';

// 可独立接入的设置备份与目录自动投递 API。
// 导入/导出均由 Go 后端显示原生文件对话框。
export function createConfigAutomationAPI(bridge) {
  return {
    exportSettings: () => bridge.call('ExportSettings'),
    importSettings: () => bridge.call('ImportSettings'),
    getAutoDrop: () => bridge.call('GetAutoDrop'),
    pickAutoDropDir: () => bridge.call('PickAutoDropDir'),
    startAutoDrop: (folder, addr, fingerprint) => bridge.call('StartAutoDrop', folder, addr, fingerprint || ''),
    stopAutoDrop: () => bridge.call('StopAutoDrop'),
  };
}

export function bindConfigAutomationUI({ api, toast, onImported, isVisible }) {
  const $ = id => document.getElementById(id);
  const folderButton = $('btnAutoDropFolder');
  const toggle = $('btnAutoDropToggle');
  const select = $('autoDropDevice');
  const importButton = $('btnImportSettings');
  const exportButton = $('btnExportSettings');
  let state = { active: false };
  let folder = '';
  let targets = [];
  let busy = false;
  let refreshing = null;

  function render() {
    const selected = state.active ? state.addr : select.value;
    select.replaceChildren(new Option(t('settings.autoDropChooseDevice'), ''));
    for (const peer of targets) {
      select.add(new Option(`${peer.displayName || peer.name || peer.addr} · ${peer.addr}`, peer.addr));
    }
    if (state.active && !targets.some(p => p.addr === state.addr)) {
      select.add(new Option(state.addr, state.addr));
    }
    select.value = selected;
    $('autoDropFolder').textContent = state.active ? state.folder : folder || '—';
    $('autoDropFolder').title = state.active ? state.folder : folder;
    $('autoDropStatus').textContent = state.active
      ? t('settings.autoDropActive', { addr: state.addr }) : t('settings.autoDropIdle');
    toggle.textContent = t(state.active ? 'settings.autoDropStop' : 'settings.autoDropStart');
    select.setAttribute('aria-label', t('settings.autoDropDevice'));
    select.disabled = busy || state.active;
    folderButton.disabled = busy || state.active;
    toggle.disabled = busy || (!state.active && (!folder || !select.value));
  }

  function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const [next, peers, trusted] = await Promise.all([
        api.getAutoDrop(), api.listDevices(), api.listTrusted(),
      ]);
      state = next || { active: false };
      if (state.folder) folder = state.folder;
      const trustedFPs = new Set((trusted || []).map(p => String(p.fingerprint).toLowerCase()));
      targets = (peers || []).filter(p => p.compatible !== false && p.addr && p.fingerprint
        && trustedFPs.has(p.fingerprint.toLowerCase()));
      render();
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  folderButton.addEventListener('click', async () => {
    if (busy || state.active) return;
    busy = true; render();
    try { const chosen = await api.pickAutoDropDir(); if (chosen) folder = chosen; }
    catch (e) { toast(t('settings.autoDropFailed', { msg: e?.message || e })); }
    finally { busy = false; render(); }
  });
  select.addEventListener('change', render);
  toggle.addEventListener('click', async () => {
    if (busy) return;
    const target = targets.find(p => p.addr === select.value);
    if (!state.active && (!folder || !target)) { toast(t('settings.autoDropMissing')); return; }
    busy = true; render();
    try {
      if (state.active) await api.stopAutoDrop();
      else await api.startAutoDrop(folder, target.addr, target.fingerprint);
      await refresh();
    } catch (e) { toast(t('settings.autoDropFailed', { msg: e?.message || e })); }
    finally { busy = false; render(); }
  });
  exportButton.addEventListener('click', async () => {
    if (exportButton.disabled) return;
    exportButton.disabled = true; importButton.disabled = true;
    try {
      const path = await api.exportSettings();
      if (path) toast(t('settings.configExported', { path }));
    } catch (e) { toast(t('settings.configFailed', { msg: e?.message || e })); }
    finally { exportButton.disabled = false; importButton.disabled = false; }
  });
  importButton.addEventListener('click', async () => {
    if (importButton.disabled) return;
    exportButton.disabled = true; importButton.disabled = true;
    try {
      await api.importSettings();
      await onImported();
      await refresh();
      toast(t('settings.configImported'));
    } catch (e) { toast(t('settings.configFailed', { msg: e?.message || e })); }
    finally { exportButton.disabled = false; importButton.disabled = false; }
  });

  const poll = setInterval(() => {
    if (!busy && !document.hidden && isVisible()) refresh().catch(e => console.warn('autoDrop', e));
  }, 3000);
  window.addEventListener('pagehide', () => clearInterval(poll), { once: true });
  render();
  return { refresh, render };
}
