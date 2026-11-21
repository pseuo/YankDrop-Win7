// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { applyReceiveState } from './incoming.js';
import { renderChecks } from './selfcheck.js';
import { saveSettings } from './settings-ui.js';
import { receiving, settings } from './state.js';
import { errText } from './util.js';
import { api } from './wails.js';

export async function maybeOnboard() {
  if (!settings || settings.onboardingDone) return;
  const modal = $('onboardModal');
  if (!modal) return;

  $('obName').textContent = settings.deviceName || '—';
  $('obDest').textContent = settings.destDir || '—';
  modal.hidden = false;

  const finish = async () => {
    modal.hidden = true;
    try { await saveSettings({ onboardingDone: true }); } catch { /* 下次再问也无妨 */ }
  };
  $('obDone').addEventListener('click', finish);

  $('obStart').addEventListener('click', async () => {
    const btn = $('obStart');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = t('check.running');
    try {
      if (!receiving) await api.startReceive();
      const list = await api.selfCheck();
      renderChecks(list || []);
      const bad = (list || []).filter(c => c.status !== 'ok').length;
      $('obCheck').textContent = bad === 0
        ? t('onboard.checkOk')
        : t('onboard.checkWarn', { n: bad });
      // 有问题的项直接展示出来（含「添加防火墙规则」按钮），引导里就能修。
      const box = $('onboardChecks');
      if (box) {
        box.hidden = false;
        box.innerHTML = '';
        const src = $('checks');
        if (src) box.innerHTML = src.innerHTML;
        box.querySelectorAll('[data-fix="firewall"]').forEach(b => {
          b.addEventListener('click', async () => {
            try { await api.addFirewallRule(); toast(t('check.firewallAdded')); }
            catch (e) { toast(t('check.firewallFailed', { msg: errText(e) })); }
          });
        });
      }
      // 引导的核心目的是「开始接收」，检查只是附带的。
      if (!receiving) await api.startReceive();
      try { applyReceiveState(await api.getReceiveState()); } catch { /* 状态事件随后会到 */ }
    } catch (e) {
      $('obCheck').textContent = errText(e);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
}

// ─── 启动 ───

/** 版本号露出：首页 eyebrow 徽标 + 侧边栏底部徽标 + 设置页「关于」行（后两处点击复制排障信息）。
 *  值只信后端 GetAppInfo，前端不硬编码，避免两处漂移。 */
