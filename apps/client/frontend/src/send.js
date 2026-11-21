// 本文件由 scripts 拆分自 main.js（纯代码搬移）。
// 架构约定见 docs/YankDrop-Roadmap-v1.md §15.3：state.js 持共享可变态，
// 各域模块显式 import/export，main.js 只留组合根（applyLanguage/switchView/bindUI/init）。

import { $, ICON, toast } from './helpers.js';
import { t } from './i18n.js';
import { scheduleHistoryRefresh } from './records.js';
import { devices, multiMode, persistQueue, picked, queued, records, runningSends, selectedAddr, selectedName, sendTemplates, setQueued, tasks } from './state.js';
import { buildTransferReport, errText, esc, humanBytes, humanEta } from './util.js';
import { api } from './wails.js';

export let batchFailed = 0;    // 本批次失败数，用于决定要不要清空待传清单

export let batchTargets = 0;   // 本批次目标台数，用于决定要不要逐台弹提示
// 一键重试：发送失败的任务按目标机记账（addr → 指纹 + 文件快照），
// 点「重试」原样再发一遍。设备不在线时由后端报错，前端不拦。

export let failedSends = [];   // {addr, fp, files}

export let batchFiles = [];    // 本批次发出时的待传清单快照（FileDTO[]）

export let autoRetries = 0;    // 本批次已自动重试的次数（上限 2，与手动重试互补）

export const BIG_SEND_BYTES = 500 * 1024 * 1024;  // 超过这个大小，发送前先确认一次

/**
 * runningSends 直接从任务表算「还有几台在发」。
 *
 * 旧版用一个计数器 +1/-1。问题在于它完全依赖 done 事件必达：只要丢一条
 * （后端提前 return、窗口重载、某一台卡住），计数器就永远大于 0，发送按钮
 * 从此变灰、点不动，而界面上没有任何「正在传输」的迹象可以解释这件事。
 * 从状态派生就不会漂移——状态没了，计数自然归零。
 */

export function mergeQueue(list) {
  const seen = new Set(queued.map(f => f.path));
  let added = 0;
  for (const f of list) {
    if (!f || !f.path || seen.has(f.path)) continue;
    seen.add(f.path);
    queued.push(f);
    added++;
  }
  return added;
}

export function renderSendTemplates() {
  const select = $('sendTemplateSelect');
  const remove = $('sendTemplateDelete');
  if (!select) return;
  const selected = select.value;
  select.innerHTML = `<option value="">${esc(t('send.templateChoose'))}</option>` + sendTemplates.map((item, index) =>
    `<option value="${index}">${esc(item.name)}</option>`).join('');
  if (selected && Number(selected) < sendTemplates.length) select.value = selected;
  if (remove) remove.disabled = !select.value;
}

export function renderQueue() {
  persistQueue();
  if (!queued.length) {
    $('queue').classList.remove('show');
    updateSendCta();
    return;
  }
  $('queue').classList.add('show');
  $('queueItems').innerHTML = queued.map((f, i) => `
    <div class="queue-item">
      <div class="file-ic">${ICON.file}</div>
      <div class="file-meta"><div class="file-name">${esc(f.name)}</div><div class="file-size">${humanBytes(f.size)}</div></div>
      <span class="mode-chip mode-lan">${ICON.arrow}${esc(t('send.lanChip'))}</span>
      <button class="queue-x" type="button" data-idx="${i}" aria-label="${esc(t('queue.removeAria'))}">×</button>
    </div>`).join('');
  $('queueItems').querySelectorAll('.queue-x').forEach(b => {
    b.addEventListener('click', () => {
      queued.splice(Number(b.dataset.idx), 1);
      renderQueue();
    });
  });
  const total = queued.reduce((s, f) => s + (f.size || 0), 0);
  $('queueMeta').textContent = t('send.queueMeta', { n: queued.length, size: humanBytes(total) });
  updateSendCta();
}

export function targets() {
  if (multiMode) {
    return [...picked].map(addr => {
      const d = devices.find(x => x.id === addr);
      return { addr, name: d ? d.name : addr, fingerprint: d?.fingerprint || '' };
    });
  }
  if (!selectedAddr) return [];
  const d = devices.find(x => x.id === selectedAddr);
  return [{ addr: selectedAddr, name: selectedName || selectedAddr, fingerprint: d?.fingerprint || '' }];
}

export function updateSendCta() {
  const list = targets();
  const label = $('sendTarget');
  if (multiMode && list.length) {
    label.textContent = t('send.targetMulti', { n: list.length });
  } else if (multiMode) {
    label.textContent = t('send.targetMultiEmpty');
  } else {
    label.textContent = selectedName || (selectedAddr ? selectedAddr : t('send.targetPlaceholder'));
  }
  // 批次进行中禁用：否则连点两下会起两笔，进度会互相盖。
  $('sendCta').disabled = !list.length || queued.length === 0 || runningSends() > 0;
}

// ─── 传输 ───
// errText 在 util.js（纯函数，便于单测）；这里只保留任务/进度等有状态逻辑。

// ─── 传输任务 ───

export function upsertTask(id, patch) {
  const cur = tasks.get(id) || {
    id, direction: 'send', name: '', peer: '', percent: 0,
    done: 0, total: 0, count: 0, state: 'running',
  };
  Object.assign(cur, patch || {});
  tasks.set(id, cur);
  return cur;
}

// resolveAddrByPeer：把任务事件里的对端（设备名或 IP:端口）反查成可发送的地址。

export function resolveAddrByPeer(peer) {
  if (!peer) return '';
  const d = devices.find(x => x.id === peer || x.addr === peer
    || x.name === peer || (x.displayName || '') === peer);
  if (d) return d.id;
  // 手动直连的设备不在 devices 里，peer 本身就是 IP:端口
  if (/:\d+$/.test(peer)) return peer;
  return '';
}

// ── 一键重试 ──

export function syncRetryBtn() {
  const btn = $('tcRetry');
  if (btn) btn.hidden = failedSends.length === 0;
}

// ── 完成提示音：两声轻「叮」，Web Audio 合成、零资源文件 ──

export function soundDoneOn() { return localStorage.getItem('sound.done') !== '0'; }

export function playDoneChime() {
  if (!soundDoneOn()) return;
  try {
    const ac = playDoneChime._ac || (playDoneChime._ac = new (window.AudioContext || window.webkitAudioContext)());
    if (ac.state === 'suspended') ac.resume();
    const now = ac.currentTime;
    [[880, 0], [1318.5, 0.12]].forEach(([f, dt]) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + dt);
      g.gain.exponentialRampToValueAtTime(0.16, now + dt + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dt + 0.3);
      o.connect(g).connect(ac.destination);
      o.start(now + dt); o.stop(now + dt + 0.32);
    });
  } catch { /* 没声卡 / 被策略拦了就安静 */ }
}

// blobToBase64：粘贴的图片 Blob → dataURL，后端 SaveImageFile 自己剥前缀。

export function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error || new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

/**
 * 任务行用增量更新，而不是每次重建 innerHTML。
 *
 * 两个原因：进度事件每 120ms 就来一条，多设备并发时是「任务数 × 8 条/秒」，
 * 整块重建会让进度条的 CSS transition 每帧从头开始（看起来一跳一跳）；
 * 而且重建会把焦点、文本选择一起清掉，用户点进任务行想做点什么时会被踢出去。
 * 这里只改变化的那几个节点。
 */

export const taskEls = new Map();

export const ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg>';

export const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10-6.5a1 1 0 0 0 0-1.72l-10-6.5A1 1 0 0 0 8 5.5z"/></svg>';

export function makeTaskRow(id, dir) {
  const row = document.createElement('div');
  row.className = 'task';
  row.dataset.state = 'running';
  row.dataset.dir = dir;
  row.innerHTML = `<div class="task-top">
      <div class="file-ic">${ICON.file}</div>
      <div class="task-meta">
        <div class="task-name"></div>
        <div class="task-sub"></div>
      </div>
      <button class="task-pause" type="button" hidden>${ICON_PAUSE}</button>
      <button class="task-report" type="button" hidden data-i18n="transfer.copyReport">复制报告</button>
      <div class="task-side">
        <div class="task-pct"></div>
        <div class="task-rate"></div>
      </div>
    </div>
    <div class="progress"><div class="progress-fill striped"></div></div>`;

  const pause = row.querySelector('.task-pause');
  pause.addEventListener('click', async (e) => {
    e.stopPropagation();
    const cur = tasks.get(id);
    if (!cur || cur.direction === 'recv') return;
    const wantPause = cur.state !== 'paused';
    try {
      await api.pauseTransfer(id, wantPause);
    } catch (err) {
      toast(errText(err));
      return;
    }
    // 本地立刻改状态：等后端事件回来会让按钮有一拍延迟，手感很差。
    cur.state = wantPause ? 'paused' : 'running';
    cur.verifying = false;
    renderTasks();
    updateSendCta();
  });

  // 传输报告一键复制：成功发送的任务卡上直接出按钮。
  // 报告文本在 onTaskDone 时已按 Result 折好（taskReports），点了就贴。
  const reportBtn = row.querySelector('.task-report');
  reportBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const text = taskReports.get(id);
    if (!text) return;
    try {
      await api.copyText(text);
      toast(t('records.reportCopied'));
    } catch (err) {
      toast(t('records.copyFailed', { msg: errText(err) }));
    }
  });

  return {
    row,
    pause,
    reportBtn,
    name: row.querySelector('.task-name'),
    sub: row.querySelector('.task-sub'),
    pct: row.querySelector('.task-pct'),
    rate: row.querySelector('.task-rate'),
    fill: row.querySelector('.progress-fill'),
  };
}

// taskReports 缓存成功发送任务的报告文本（taskId → 文本）。
// 任务行 3 秒后被收掉，报告文本随行一起清；记录页的同一笔发送
// 仍能从 history 里的 digests 出报告（recRowHTML 的 data-act="report"）。

export const taskReports = new Map();

// humanEta 把剩余秒数说成人话；超过 1 小时就不显示（没意义）。
// humanEta 已拆到 ./util.js

export function renderTasks() {
  const box = $('taskList');
  const card = $('transferCard');
  if (!tasks.size) {
    card.classList.remove('show');
    box.innerHTML = '';
    taskEls.clear();
    $('tcCount').textContent = '';
    return;
  }
  card.classList.add('show');
  // 暂停中的也算「进行中」：否则卡片标题会突然变成「传输任务」光秃秃一句，
  // 看起来像什么都没有在跑，而实际上还挂着一笔。
  const running = [...tasks.values()].filter(x => x.state === 'running' || x.state === 'paused').length;
  $('tcCount').textContent = running > 0 ? ` · ${t('transfer.runningCount', { n: running })}` : '';

  const seen = new Set();
  tasks.forEach((x, id) => {
    seen.add(id);
    const dir = x.direction === 'recv' ? 'recv' : 'send';
    let el = taskEls.get(id);
    if (!el) {
      el = makeTaskRow(id, dir);
      taskEls.set(id, el);
      box.appendChild(el.row);
    }
    const pct = Math.max(0, Math.min(100, x.percent || 0));
    const sub = x.state === 'done' ? t('transfer.taskDone')
      : x.state === 'failed' ? (x.error ? errText({ message: x.error }) : t('transfer.taskFailed'))
      : x.state === 'paused' ? t('transfer.paused')
      : x.state === 'canceled' ? t('transfer.taskCanceled')
      : x.verifying ? t('transfer.verifying', { done: humanBytes(x.done), total: humanBytes(x.total) })
      : (x.total ? t('transfer.taskMeta', { done: humanBytes(x.done), total: humanBytes(x.total), count: x.count || 0 })
                 : t('transfer.taskQueued'));

    el.row.dataset.state = x.state;
    el.row.dataset.dir = dir;
    el.name.textContent = x.name || t('transfer.name');
    el.sub.textContent = `${x.peer || t('transfer.peerUnknown')} · ${sub}`;
    el.pct.textContent = `${Math.floor(pct)}%`;
    el.fill.style.width = `${pct}%`;
    el.fill.classList.toggle('striped', x.state === 'running');

    // 速度和剩余时间：进度条只说明「到哪了」，而用户真正想知道的是「还要多久」。
    // 校验阶段读的是本地磁盘、不走网络，这时候报「速度」是假的，直接留空。
    if (x.state === 'running' && x.rate > 0 && !x.verifying) {
      const eta = x.total > x.done ? humanEta((x.total - x.done) / x.rate) : '';
      el.rate.textContent = eta
        ? `${humanBytes(x.rate)}/s · ${t('transfer.eta', { eta })}`
        : `${humanBytes(x.rate)}/s`;
    } else {
      el.rate.textContent = '';
    }

    const canPause = dir === 'send' && (x.state === 'running' || x.state === 'paused');
    el.pause.hidden = !canPause;
    if (canPause) {
      el.pause.innerHTML = x.state === 'paused' ? ICON_PLAY : ICON_PAUSE;
      el.pause.setAttribute('aria-label', t(x.state === 'paused' ? 'transfer.resume' : 'transfer.pause'));
      el.pause.dataset.paused = x.state === 'paused' ? '1' : '';
    }
    // 报告按钮只在「发送成功」的任务卡上出现。
    if (el.reportBtn) el.reportBtn.hidden = !(dir === 'send' && x.state === 'done' && taskReports.has(id));
  });

  // 已结束并被移除的任务（3 秒后 cleanup）在这里真正从 DOM 摘掉。
  taskEls.forEach((el, id) => {
    if (!seen.has(id)) {
      el.row.remove();
      taskEls.delete(id);
    }
  });
}

// batchQueuePaths 记录本批次发出时的待传清单快照（path 集合）。
// 批次成功后只清这些——传输期间用户拖进来的新文件绝不能陪葬。

export let batchQueuePaths = new Set();

export function onTaskStart(dto) {
  if (!dto || !dto.taskId) return;
  if (dto.direction !== 'recv') {
    // 一次点击只应产生一个批次；后端也会拒绝并发批次，这里加个保险。
    // 第一个 start 到达时清零本批次的统计，并快照待传清单。
    if (runningSends() === 0) {
      batchFailed = 0;
      batchTargets = 0;
      autoRetries = 0;   // 新批次开始，自动重试计数归零
      batchQueuePaths = new Set(queued.map(f => f.path));
      // FileDTO 快照：失败重试时原样再发，不依赖待传清单后续有没有被改
      batchFiles = queued.filter(f => batchQueuePaths.has(f.path));
    }
    batchTargets++;
    updateSendCta();
  }
  upsertTask(dto.taskId, {
    direction: dto.direction || 'send',
    peer: dto.peerName || dto.peer || '',
    count: dto.fileCount || 0,
    total: dto.totalBytes || 0,
    state: 'running',
  });
  renderTasks();
}

// applyProgress 只更新数据，不碰 DOM——批量事件里 N 帧最后只渲染一次。
// TERMINAL_STATES 是任务的收尾状态：一旦进入，任何后续事件都不能把它拉回 running。
// 进度帧与 done 事件之间存在真实竞态（后端 done 已发、最后一帧还在跨桥路上），
// 不设防的话终态任务会被复活成 running——发送按钮永久禁用、任务行永不清理。

export const TERMINAL_STATES = new Set(['done', 'failed', 'canceled']);

export function applyProgress(p) {
  if (!p || !p.taskId) return;
  const t0 = upsertTask(p.taskId, { direction: p.direction || 'send' });
  upsertTask(p.taskId, {
    name: p.fileName || t0.name,
    peer: p.peerName || t0.peer,
    // 终态任务不更新数字：进度条/速率停在结果状态，不被迟到帧改写
    percent: TERMINAL_STATES.has(t0.state) ? t0.percent : (p.percent || 0),
    done: TERMINAL_STATES.has(t0.state) ? t0.done : (p.bytesDone || 0),
    total: t0.total || p.bytesTotal || 0,
    rate: TERMINAL_STATES.has(t0.state) ? 0 : (p.rate || 0),
    verifying: !TERMINAL_STATES.has(t0.state) && !!p.verifying,
    // 终态 > 暂停 > 运行：暂停保护沿用旧逻辑，终态保护是这一轮补的。
    state: TERMINAL_STATES.has(t0.state) ? t0.state
      : t0.state === 'paused' ? 'paused' : 'running',
  });
}

export function onTaskProgress(p) {
  applyProgress(p);
  renderTasks();
}

/**
 * onTaskProgressBatch 处理「一次事件带多笔任务最新进度」的批量帧。
 *
 * Go 侧每 100ms 合并一次，帧数不再随并发设备数增长。这里的做法是先把所有
 * 帧灌进任务表，最后统一渲染一次——10 台设备同时传，DOM 也只动一遍。
 */

export function onTaskProgressBatch(list) {
  if (!Array.isArray(list) || !list.length) return;
  list.forEach(applyProgress);
  renderTasks();
}

export function onTaskDone(r) {
  if (!r || !r.taskId) {
    // 兜底：没有任务号的老事件（理论上不会出现），按最后一条任务收尾。
    const last = [...tasks.keys()].pop();
    if (last) onTaskDone({ ...r, taskId: last });
    return;
  }
  const cur = upsertTask(r.taskId, {});
  const canceled = /yd:canceled/.test(r.error || '');
  upsertTask(r.taskId, {
    state: r.ok ? 'done' : canceled ? 'canceled' : 'failed',
    percent: r.ok ? 100 : cur.percent,
    error: r.error || '',
    peer: r.peerName || cur.peer,
  });

  // 成功的发送折一份报告文本：任务卡上立刻有「复制报告」出口。
  // 停留时间也从 3 秒放宽到 12 秒——3 秒点不到按钮。
  if (r.direction === 'send' && r.ok) {
    taskReports.set(r.taskId, buildTransferReport({
      time: Math.floor(Date.now() / 1000),
      peerName: r.peerName || cur.peer,
      fileCount: r.fileCount,
      totalBytes: r.totalBytes,
      durationMs: r.durationMs,
      verified: !!r.verified,
      digests: r.digests,
    }));
  }

  if (r.direction === 'send') {
    if (!r.ok) {
      batchFailed++;
      // 记一笔失败账：peer 可能是设备名（自动发现）或 IP:端口（手动直连），
      // 都能反查出地址与指纹；实在对不上就放弃这条，别让重试按钮发错人。
      const addr = resolveAddrByPeer(r.peerName || cur.peer);
      if (addr && batchFiles.length && !failedSends.some(x => x.addr === addr)) {
        const dev = devices.find(x => x.id === addr);
        failedSends.push({ addr, fp: dev?.fingerprint || '', files: batchFiles.slice() });
      }
    }
    // 这一条已经标成 done/failed，所以 0 就是「整批结束」。
    if (runningSends() === 0) {
      // 全部成功才清空待传清单，失败时保留，方便直接重试。
      // 只清「本批次发出时快照到的那些」：传输期间拖进来的新文件是
      // 下一步要做的事，批次结束把它们一起丢掉是旧版的真实事故。
      if (batchFailed === 0 && batchQueuePaths.size) {
        setQueued( queued.filter(f => !batchQueuePaths.has(f.path)));
        renderQueue();
        failedSends = [];   // 整批成功，失败账清零
      }
      batchQueuePaths = new Set();
      updateSendCta();
      // 群发时逐台「已发送」会刷出 3~5 条重叠的 toast，
      // 真正的结论由后端 endSendBatch 给一句；这里只保留单台的提示。
      batchTargets = 0;
      // 失败自动重试：指数退避（3s、9s），最多 2 次。Wi-Fi 抖一下就能
      // 成功的传输不该逼用户手点重试；2 次都失败说明是真断了，交给用户。
      // 用户已手动起了别的批次（runningSends > 0）时定时器自动让位。
      if (failedSends.length && autoRetries < 2) {
        autoRetries++;
        const attempt = autoRetries;
        const snapshot = failedSends.slice();
        failedSends = [];
        syncRetryBtn();
        toast(t('transfer.autoRetry', { n: attempt }));
        setTimeout(async () => {
          if (runningSends() > 0) return;
          for (const f of snapshot) {
            try { await api.sendFiles(f.addr, f.files, f.fp, ''); }
            catch (e) {
              failedSends.push(f);
              toast(t('transfer.sendFailed', { msg: errText(e) }));
            }
          }
          syncRetryBtn();
        }, 3000 * attempt);
      }
    }
    syncRetryBtn();
  }

  if (r.ok) playDoneChime();
  if (!r.ok) {
    if (!canceled) toast(t('transfer.failed', { msg: errText({ message: r.error }) }));
  } else if (r.direction === 'recv') {
    if (r.texts?.length) toast(t('transfer.recvText'));
    else if (r.fileCount > 1) toast(t('transfer.recvMany', { n: r.fileCount }));
    else toast(r.verified ? t('transfer.recvOneOk') : t('transfer.recvOneUnverified'));
  } else if (batchTargets <= 1) {
    // 群发时逐台弹「已发送」会叠出好几条互相盖住的 toast，结论交给批次总结。
    toast(r.verified ? t('transfer.sentOk') : t('transfer.sentUnverified'));
  }

  renderTasks();
  scheduleHistoryRefresh();
  // 完成后留 3 秒让人看见结果，再收掉这一行；同批次还有其他任务时不动。
  // 成功的发送带「复制报告」按钮，3 秒点不完，放宽到 12 秒。
  const lingerMs = taskReports.has(r.taskId) ? 12000 : 3000;
  setTimeout(() => {
    const cur2 = tasks.get(r.taskId);
    if (cur2 && cur2.state !== 'running') {
      tasks.delete(r.taskId);
      taskReports.delete(r.taskId);
      renderTasks();
    }
  }, lingerMs);
}

/**
 * scheduleHistoryRefresh 把「拉一次记录」合并成一帧内的单次请求。
 *
 * 旧版每笔传输结束会触发**两次**全量拉取：onTaskDone 自己调一次，
 * records:changed 事件再调一次——同一条记录被读两遍、列表重渲染两遍。
 * 现在统一走节流入口：同一批事件（done + records:changed）只拉一次。
 */
