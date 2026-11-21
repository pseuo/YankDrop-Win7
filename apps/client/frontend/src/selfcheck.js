// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, toast } from './helpers.js';
import { t } from './i18n.js';
import { errText, esc } from './util.js';
import { api } from './wails.js';

export function checkRowHTML(c) {
  return `<div class="check" data-status="${esc(c.status)}" data-id="${esc(c.id)}">
    <span class="dot"></span>
    <div class="check-body">
      <div class="check-title">${esc(t('check.' + c.id) === 'check.' + c.id ? c.id : t('check.' + c.id))}</div>
      <div class="check-detail">${esc(c.detail || '')}</div>
    </div>
    ${c.action === 'firewall' ? `<button type="button" class="check-fix" data-fix="firewall">${esc(t('check.firewallFix'))}</button>` : ''}
  </div>`;
}

export function renderChecks(list) {
  const box = $('checks');
  if (!box) return;
  if (!list || !list.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = list.map(checkRowHTML).join('');
}

/**
 * appendCheck 流式追加一项自检结果。
 *
 * 旧版 SelfCheck 同步跑完 2.5 秒的 mDNS 探测才一次性返回，前端只能转圈；
 * 后端现在逐项推 app:selfcheck 事件，这里每收到一项就「亮一盏灯」——
 * 第一项（接收端状态）毫秒级就出现，探测的 2.5 秒不再是黑盒。
 * 同 id 的旧行先移除：自检可以重跑，避免结果叠两份。
 */

export function appendCheck(c) {
  if (!c || !c.id) return;
  const box = $('checks');
  if (!box) return;
  if (box.hidden) { box.hidden = false; box.innerHTML = ''; }
  const esc2 = (window.CSS && CSS.escape) ? CSS.escape(c.id) : c.id;
  box.querySelectorAll(`.check[data-id="${esc2}"]`).forEach(el => el.remove());
  box.insertAdjacentHTML('beforeend', checkRowHTML(c));
}

export async function runSelfCheck() {
  const btn = $('btnSelfCheck');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = t('check.running');
  // 清空旧结果：亮灯从第一项重新开始，而不是在旧表下面追加。
  const box = $('checks');
  if (box) { box.hidden = true; box.innerHTML = ''; }
  try {
    if (api.selfCheckAsync) {
      // 结果经 app:selfcheck / app:selfcheck-done 事件流入 appendCheck/renderChecks
      await api.selfCheckAsync();
    } else {
      renderChecks((await api.selfCheck()) || []);
    }
  } catch (e) {
    toast(t('share.failed', { msg: errText(e) }));
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ───────────────────── 首次运行引导 ───────────────────── */

/**
 * maybeOnboard 只在「配置文件里没有 onboardingDone 这个键」时弹一次。
 *
 * 老用户升级上来时后端会把它当成已完成（见 loadSettings），所以这里不判断
 * 「是不是第一次启动」而是直接读字段——升级用户不会被打扰。
 *
 * 引导里做的三件事都是「第一次跑必然踩到」的：确认别人看到的名字、
 * 确认文件落到哪、把防火墙和监听一次性调通。做完这三步，第一次传输的
 * 成功率会明显不一样。
 */
