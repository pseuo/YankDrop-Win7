/**
 * 扩展弹窗。三件事：显示配置状态、甩一段手输内容、跳去设置。
 *
 * 刻意不做「列出我的传输记录」：那是网页版的活。
 * 弹窗只有 340px 宽，塞一个列表进去会让最主要的那一个动作（甩）被挤走。
 *
 * 与 background.js 的关系：只通过 chrome.runtime.sendMessage 通信。
 * 不要 import background.js —— 那是一个 MV3 service worker，
 * 它的事件监听在页面上下文里注册是无效的（而且会注册两遍）。
 */

const $ = (id) => document.getElementById(id);
const textEl = $('text');
const countEl = $('count');
const sendBtn = $('send');
const statusEl = $('status');
const hintEl = $('hint');
const settingsBtn = $('settings');
const openWeb = $('open-web');

/** 与服务端一致的长度上限（shared 的 TEXT_MAX_LENGTH）。超了由服务端 400，这里提前提示 */
const TEXT_MAX = 32 * 1024;

let configured = false;

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      // 读不到 lastError 会把「扩展被重载」表现成「没反应」
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res ?? { ok: false, error: '没有响应' });
    });
  });
}

async function refreshStatus() {
  const res = await send({ type: 'whoami' });

  if (!res.ok) {
    configured = false;
    statusEl.textContent = res.error ?? '还没配置';
    statusEl.className = 'sub danger';
    hintEl.textContent = '先在设置里填服务器地址和访问令牌。';
    sendBtn.disabled = true;
    return;
  }

  configured = true;
  const who = res.me;
  statusEl.textContent = `${who.email} · ${who.tokenName}`;
  statusEl.className = 'sub ok';
  hintEl.textContent = '';
  sendBtn.disabled = textEl.value.trim().length === 0;

  /*
   * 只读权限的令牌不能建传输：提前说明，而不是让他点了才看到 403。
   * 这是「设置页给了什么权限，这里就表现成什么样」的一致性。
   */
  if (!who.scopes.includes('transfers:write')) {
    hintEl.textContent = '这把令牌没有「创建与修改传输」权限，去设置里换一把。';
    sendBtn.disabled = true;
  }
}

function updateCount() {
  const value = textEl.value;
  countEl.textContent = `${value.length} 字`;
  const tooLong = value.length > TEXT_MAX;
  countEl.className = tooLong ? 'count danger' : 'count';
  if (configured) sendBtn.disabled = value.trim().length === 0 || tooLong;
}

textEl.addEventListener('input', updateCount);

sendBtn.addEventListener('click', async () => {
  const value = textEl.value.trim();
  if (!value) return;

  sendBtn.disabled = true;
  sendBtn.textContent = '正在甩…';

  const res = await send({ type: 'yank-text', text: value, title: '浏览器扩展' });

  sendBtn.textContent = '拽过去';
  if (res.ok) {
    textEl.value = '';
    updateCount();
    hintEl.textContent = `已发送（${res.transfer.code}）。打开网页版可以在记录里拿到链接。`;
    hintEl.className = 'hint ok';
    // 成功后关掉弹窗：他的注意力该回到刚才那个页面
    setTimeout(() => window.close(), 1200);
  } else {
    hintEl.textContent = res.error ?? '发送失败';
    hintEl.className = 'hint danger';
    sendBtn.disabled = false;
  }
});

settingsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

/* 打开网页版：用配置里的 origin，拿不到就禁用（不猜一个默认域名） */
void (async () => {
  const { origin } = await chrome.storage.local.get(['origin']);
  if (origin) {
    openWeb.href = origin;
  } else {
    openWeb.removeAttribute('href');
    openWeb.style.opacity = '0.4';
    openWeb.style.pointerEvents = 'none';
  }
})();

void refreshStatus();
textEl.focus();
