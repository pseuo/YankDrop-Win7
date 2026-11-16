/**
 * 扩展设置页。
 *
 * 一次只做一件事：把「服务器地址」和「访问令牌」存进 chrome.storage.local，
 * 然后**立刻验一次**——存了却没验，等于让用户在下次右键失败时才发现配错。
 *
 * 三条与安全相关的处理：
 * 1. 令牌输入框是 password 类型，且**回读时只显示掩码**：
 *    扩展存储是明文的，把它显示在一个可能被旁边人看到的设置页上没有好处。
 * 2. 地址输入强制 http(s)，去掉路径。存一个带路径的 origin
 *    会让后台拼接请求时悄悄指向别处。
 * 3. 清除令牌是一个显式按钮，不与「保存」合并：
 *    清掉之后右键菜单全都会失败，那是破坏性动作。
 */

const $ = (id) => document.getElementById(id);
const originEl = $('origin');
const tokenEl = $('token');
const originErr = $('origin-err');
const tokenErr = $('token-err');
const msgEl = $('msg');

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res ?? { ok: false, error: '没有响应' });
    });
  });
}

function setMsg(text, tone = '') {
  msgEl.textContent = text;
  msgEl.className = `msg ${tone}`;
}

function normalizeOrigin(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** 回读已保存的配置：origin 明文，token 只显示掩码 */
void (async () => {
  const data = await chrome.storage.local.get(['origin', 'token']);
  if (data.origin) originEl.value = data.origin;
  if (data.token) {
    tokenEl.value = '••••••••••••••••';
    tokenEl.dataset.saved = '1';
    tokenEl.placeholder = '已保存（要换就整串重新粘贴）';
  }
})();

/* 输入时把上次的报错清掉，别让用户对着过期信息纠结 */
originEl.addEventListener('input', () => {
  originErr.textContent = '';
});
tokenEl.addEventListener('input', () => {
  tokenErr.textContent = '';
  if (tokenEl.dataset.saved === '1') {
    // 用户开始改了就说明他要换：把掩码清掉，避免把一串点点当令牌存进去
    tokenEl.value = '';
    delete tokenEl.dataset.saved;
  }
});

$('save').addEventListener('click', async () => {
  originErr.textContent = '';
  tokenErr.textContent = '';

  const origin = normalizeOrigin(originEl.value);
  if (!origin) {
    originErr.textContent = '请填一个完整的 http(s) 地址，例如 https://yank.example.com';
    return;
  }

  const tokenRaw = tokenEl.value.trim();
  const tokenIsMask = tokenEl.dataset.saved === '1' || tokenRaw.includes('•');
  const token = tokenIsMask ? '' : tokenRaw;

  if (!tokenIsMask && !tokenRaw) {
    tokenErr.textContent = '请粘贴访问令牌（ydp_ 开头）。';
    return;
  }
  if (!tokenIsMask && !tokenRaw.startsWith('ydp_')) {
    tokenErr.textContent = '令牌格式不对：应该以 ydp_ 开头。';
    return;
  }

  /*
   * 站点权限：**先查后请**，且整段用 try/catch 兜住。
   *
   * 三个真实约束，都是踩出来的：
   *
   * 1. `permissions.request()` 需要用户手势。放在这个点击的调用栈里是对的，
   *    从 service worker 转发过来的消息里就没有手势了（会抛
   *    「must be called during a user gesture」）。
   * 2. **已经有权限时不要再 request**。重复申请在部分 Chrome 版本上
   *    会直接让页面崩掉（不是抛错，是 target crashed），
   *    try/catch 也救不回来——页面没了，后面的保存自然不会执行。
   *    所以先 contains 判一下。
   * 3. **申请失败不能阻止保存**。企业策略、无头环境、用户点了「拒绝」，
   *    这三种情况下把配置存下来才是最重要的——否则用户填了半天
   *    地址和令牌，结果什么都没留下。
   *
   * 只申请这一个 origin，不是通配：用户在浏览器权限页上看到的
   * 就是他那台服务器的域名，而不是「所有网站」。
   */
  /*
   * 保存配置 **先做**，权限申请放在后面。
   *
   * 这不是随手排的顺序，是踩出来的：`chrome.permissions.request()`
   * 在某些环境（无头浏览器、企业策略禁用权限 API）里既**不 resolve 也不
   * reject**，而是把页面挂在那里——连 Promise.race 的定时器都不会触发
   * （定时器本身也被冻结）。如果先申请权限，用户看到的就是
   * 「点了保存，什么都没发生」，而他填的地址和令牌一个字都没留下。
   *
   * 所以：**先落盘，再申请**。申请失败最多是「发送时浏览器再问一次」，
   * 而保存失败是「配置全丢」，两者的代价不对等。
   */
  const res = await send({ type: 'save-config', origin, token });
  if (!res.ok) {
    setMsg(res.error ?? '保存失败', 'danger');
    return;
  }

  originEl.value = origin;
  if (token) {
    tokenEl.value = '••••••••••••••••';
    tokenEl.dataset.saved = '1';
  }
  setMsg('已保存。', 'ok');

  /*
   * 配置已经落盘了，现在才申请站点权限。
   *
   * 必须在**这个点击的调用栈里**申请：`permissions.request()` 要求用户手势，
   * 从 service worker 转发的消息里手势已经丢了（会抛
   * 「must be called during a user gesture」）。
   *
   * 只申请这一个 origin，不是通配：用户在浏览器权限页上看到的
   * 就是他那台服务器的域名，而不是「所有网站」。
   *
   * 先 contains 判一下：已经授过还再 request，部分 Chrome 版本会让页面崩掉。
   */
  try {
    const pattern = `${origin}/*`;
    const already = await chrome.permissions.contains({ origins: [pattern] });
    if (!already) {
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (!granted) {
        setMsg('已保存。但没拿到站点访问权限——发送时浏览器会再问一次。', 'warn');
      }
    }
  } catch {
    setMsg('已保存。这个环境不允许自动申请权限，发送时若失败请在扩展详情页手动授权。', 'warn');
  }

  // 保存后立刻验一次，把「配错了」在这里就暴露出来
  await test();
});

$('test').addEventListener('click', test);

async function test() {
  setMsg('正在测试…');
  const res = await send({ type: 'whoami' });
  if (!res.ok) {
    setMsg(res.error ?? '连接失败', 'danger');
    return;
  }
  const who = res.me;
  const canWrite = who.scopes.includes('transfers:write');
  setMsg(
    canWrite
      ? `连接正常：${who.email}（${who.tokenName}）· 可以甩内容`
      : `连接正常：${who.email}，但这把令牌没有「创建与修改传输」权限，右键发送会失败。`,
    canWrite ? 'ok' : 'warn',
  );
}

$('clear').addEventListener('click', async () => {
  await send({ type: 'clear-token' });
  tokenEl.value = '';
  delete tokenEl.dataset.saved;
  tokenEl.placeholder = 'ydp_…';
  setMsg('令牌已清除。右键菜单现在会提示需要重新配置。', 'warn');
});
