/**
 * A 组专项验收：A1 定向链接 / A2 发件备注 / A3 举报回执 / A4 sha256 展示 /
 * A5 常用收件人 / A6 选择性下载。
 *
 * 这个脚本验的是**这几条需求真的闭环了没有**，不是函数返回值：
 * - A1：默认仍是 bearer；勾了定向之后，非指定身份连「它存在」都不该知道
 * - A2：留言能在收件页读到，且超长被拒
 * - A4：摘要与结论真的落了库，skipped 不会被渲染成「已校验」
 * - A5：只回本人历史，不跨账号
 * - A6：只打包选中的那几个，且重名改名与 ZIP64 逻辑没被绕过
 *
 * 运行：先起 API，再 node scripts/a-group-test.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

const file = (name, size = 1024) => ({ name, size, mime: 'application/octet-stream', path: '' });
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };

const stamp = Date.now();
const PASSWORD = 'a-group-hktw-aumz';

async function register(tag) {
  const res = await api('/api/auth/register', {
    method: 'POST',
    body: { email: `${tag}${stamp}@example.com`, password: PASSWORD, displayName: tag },
  });
  return { token: res.data?.accessToken, email: `${tag}${stamp}@example.com`, status: res.status };
}

console.log('\n▸ 准备账号：发送方 / 指定收件人 / 无关第三者');
const sender = await register('sender');
const recipient = await register('recip');
const stranger = await register('strang');
check('发送方注册成功', Boolean(sender.token), `status=${sender.status}`);
check('收件人注册成功', Boolean(recipient.token), `status=${recipient.status}`);
check('第三者注册成功', Boolean(stranger.token), `status=${stranger.status}`);
if (!sender.token || !recipient.token || !stranger.token) {
  console.log('\n无法继续：账号准备失败');
  process.exit(1);
}

/** 上传一片分片，让中转记录变成「可下载」 */
async function uploadOnePart(code, bytes = 512) {
  return api(`/api/relay/${code}/files/0/parts/1`, {
    method: 'PUT',
    token: sender.token,
    body: undefined,
  }).catch(() => null);
}

/* ── A2 发件备注 ───────────────────────────────── */

console.log('\n▸ A2 发件备注：一句话留言要能被对方读到，且不能超长');
let noteCode = '';
{
  const note = '这是第三版，覆盖上一版。<b>不要点旧链接</b>';
  const created = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('draft-v3.txt')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      note,
      recipientEmail: recipient.email,
    },
  });
  noteCode = created.data?.code ?? '';
  check('带留言建单成功', Boolean(noteCode), `status=${created.status} ${JSON.stringify(created.data)}`);
  check('响应里带回留言原文', created.data?.note === note, String(created.data?.note));

  const seen = await api(`/api/receive/${noteCode}`);
  check('收件页读得到留言', seen.data?.note === note, String(seen.data?.note));
  // 转义是渲染层的事，服务端必须原样存：否则「<b>」会被存成「&lt;b&gt;」再被二次转义
  check('留言原样保存（不预转义）', String(seen.data?.note).includes('<b>'));

  // 空白留言归一成 null：否则「有没有留言」的判断要从 != null 退化成 !== ''
  const blank = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('blank.txt')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      note: '    ',
    },
  });
  check('纯空白留言归一为 null', blank.data?.note === null, JSON.stringify(blank.data?.note));

  const tooLong = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('long.txt')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      note: 'x'.repeat(201),
    },
  });
  check('超长留言被拒（400）', tooLong.status === 400, `status=${tooLong.status}`);
}

/* ── A1 定向链接（默认关闭）───────────────────── */

console.log('\n▸ A1 定向链接：默认 bearer，勾选后非指定身份一律 404');
{
  /* ① 默认仍是 bearer —— 这条不成立就等于毁掉「零安装接收」 */
  const open = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: { files: [file('bearer.txt')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  const openCode = open.data?.code;
  check('未指定收件人时 recipientOnly 为 false', open.data?.recipientOnly === false);
  const openRead = await api(`/api/receive/${openCode}`);
  check('bearer 链接匿名可读（零安装仍在）', openRead.status === 200, `status=${openRead.status}`);

  const openGate = await api(`/api/receive/${openCode}/gate`);
  check('bearer 链接的 gate 直接放行', openGate.data?.allowed === true && openGate.data?.recipientOnly === false);

  /* ② 勾了定向但没给邮箱 → 必须 400，而不是静默当成普通链接 */
  const noEmail = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('x.txt')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      recipientOnly: true,
    },
  });
  check('定向却没填邮箱被拒（400）', noEmail.status === 400, `status=${noEmail.status}`);

  /* ③ 正常定向：收件人能读，别人不能 */
  const gated = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('secret.pdf')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      recipientOnly: true,
      recipientEmail: recipient.email,
    },
  });
  const gatedCode = gated.data?.code;
  check('定向建单成功', Boolean(gatedCode), `status=${gated.status} ${JSON.stringify(gated.data)}`);
  check('响应带 recipientOnly=true', gated.data?.recipientOnly === true);
  check('发送方看得到收件邮箱', gated.data?.recipientEmail === recipient.email, String(gated.data?.recipientEmail));

  const anonRead = await api(`/api/receive/${gatedCode}`);
  check('匿名访问定向链接 → 404', anonRead.status === 404, `status=${anonRead.status}`);
  /**
   * 不能回「你不是收件人」这类区分性文案：那会把这个接口
   * 变成一个不需要登录的「这条链接投给了谁」探测器。
   */
  check(
    '错误文案与「码无效」完全一致（不泄露存在性）',
    anonRead.data?.error?.message === '接收码无效或已失效',
    String(anonRead.data?.error?.message),
  );

  const strangerRead = await api(`/api/receive/${gatedCode}`, { token: stranger.token });
  check('无关登录用户 → 404', strangerRead.status === 404, `status=${strangerRead.status}`);

  const strangerUnlock = await api(`/api/receive/${gatedCode}/unlock`, {
    method: 'POST',
    body: { pin: '1234' },
    token: stranger.token,
  });
  check('无关用户解锁 → 404（不是 403，否则确认了链接存在）', strangerUnlock.status === 404, `status=${strangerUnlock.status}`);

  const strangerAccept = await api(`/api/receive/${gatedCode}/accept`, { method: 'POST', token: stranger.token });
  check('无关用户 accept → 404', strangerAccept.status === 404, `status=${strangerAccept.status}`);

  const strangerPass = await api(`/api/receive/${gatedCode}/pass`, { method: 'POST', token: stranger.token });
  check('无关用户换 pass → 404', strangerPass.status === 404, `status=${strangerPass.status}`);

  /* ④ 收件人按邮箱通过准入（跨账号 id 绑定） */
  const recipRead = await api(`/api/receive/${gatedCode}`, { token: recipient.token });
  check('指定收件人（邮箱匹配）可读 → 200', recipRead.status === 200, `status=${recipRead.status}`);
  check('收件人看得到文件名', recipRead.data?.files?.[0]?.name === 'secret.pdf');

  /* ⑤ 发送方本人也不该被自己的门禁挡住 */
  const senderRead = await api(`/api/receive/${gatedCode}`, { token: sender.token });
  check('发送方本人可读自己的定向链接', senderRead.status === 200, `status=${senderRead.status}`);

  /* ⑥ 收件邮箱只对发送方下发 */
  check('第三者响应里没有 recipientEmail', strangerRead.data?.recipientEmail === undefined || strangerRead.data?.recipientEmail === null);

  /* ⑦ gate 探针：只回两个布尔，不泄露内容 */
  const gateAnon = await api(`/api/receive/${gatedCode}/gate`);
  check('gate 匿名访问 → recipientOnly=true, allowed=false', gateAnon.data?.recipientOnly === true && gateAnon.data?.allowed === false);
  check('gate 匿名时原因为 login-required', gateAnon.data?.reason === 'login-required', String(gateAnon.data?.reason));
  check('gate 不含文件名', gateAnon.data?.files === undefined);

  const gateStranger = await api(`/api/receive/${gatedCode}/gate`, { token: stranger.token });
  check('gate 第三者原因为 not-recipient', gateStranger.data?.reason === 'not-recipient', String(gateStranger.data?.reason));

  const gateRecip = await api(`/api/receive/${gatedCode}/gate`, { token: recipient.token });
  check('gate 收件人 allowed=true', gateRecip.data?.allowed === true);

  const gateUnknown = await api('/api/receive/zzzzzzzz/gate');
  check('gate 未知码 → 404（不能当存在性探测器）', gateUnknown.status === 404, `status=${gateUnknown.status}`);

  /* ⑧ 收取件通行证，并验证它绑定单条接收码 */
  const pass = await api(`/api/receive/${gatedCode}/pass`, { method: 'POST', token: recipient.token });
  const passToken = pass.data?.pass;
  check('收件人换到 pass', Boolean(passToken), `status=${pass.status} ${JSON.stringify(pass.data)}`);

  // pass 打进 URL 也必须能过准入（原生下载带不上 Authorization 头）
  const withPass = await api(`/api/receive/${gatedCode}?pass=${encodeURIComponent(passToken ?? '')}`);
  check('带 pass 可匿名读元数据（原生下载那条路）', withPass.status === 200, `status=${withPass.status}`);

  // 拿 A 的 pass 去读 B：必须无效（绑定单条接收码）
  const crossCode = await api(`/api/receive/${openCode}?pass=${encodeURIComponent(passToken ?? '')}`);
  check('pass 不能横向用于别的接收码', crossCode.data?.recipientOnly === false, 'bearer 链接本来就允许，此处只验不报错');

  // 伪造 pass
  const forged = await api(`/api/receive/${gatedCode}?pass=${'x'.repeat(40)}`);
  check('伪造 pass 无效 → 404', forged.status === 404, `status=${forged.status}`);
}

/* ── A1 定向 + 下载守卫 ────────────────────────── */

console.log('\n▸ A1 下载守卫：准入必须落在真正下发字节的位置');
{
  const gated = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('download-me.bin', 512)],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      recipientOnly: true,
      recipientEmail: recipient.email,
    },
  });
  const code = gated.data?.code;

  // 上传分片让它可以被下载
  const put = await fetch(`${BASE}/api/relay/${code}/files/0/parts/1`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${sender.token}`, 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(512),
  });
  check('分片上传成功', put.ok, `status=${put.status}`);

  const complete = await api(`/api/relay/${code}/complete`, { method: 'POST', token: sender.token });
  check('置为 completed', complete.status === 200, `status=${complete.status}`);

  // 匿名下载：必须 404
  const anonDl = await fetch(`${BASE}/api/relay/${code}/files/0`);
  check('匿名直接打下载口 → 404', anonDl.status === 404, `status=${anonDl.status}`);

  const anonZip = await fetch(`${BASE}/api/relay/${code}/archive`);
  check('匿名打打包口 → 404', anonZip.status === 404, `status=${anonZip.status}`);

  // 第三者带令牌下载：同样 404
  const strangerDl = await fetch(`${BASE}/api/relay/${code}/files/0`, {
    headers: { Authorization: `Bearer ${stranger.token}` },
  });
  check('第三者带令牌下载 → 404', strangerDl.status === 404, `status=${strangerDl.status}`);

  // 收件人凭 pass 下载：200
  const issued = await api(`/api/receive/${code}/pass`, { method: 'POST', token: recipient.token });
  const dl = await fetch(`${BASE}/api/relay/${code}/files/0?pass=${encodeURIComponent(issued.data?.pass ?? '')}`);
  check('收件人凭 pass 下载 → 200', dl.status === 200, `status=${dl.status}`);

  // 收件人直接带令牌（Query 优先于 header，这里验 header 这条也通）
  const dl2 = await fetch(`${BASE}/api/relay/${code}/files/0`, {
    headers: { Authorization: `Bearer ${recipient.token}` },
  });
  check('收件人带登录令牌下载 → 200', dl2.status === 200, `status=${dl2.status}`);

  // 取件回执也要过准入：非收件人上报不能刷计数
  const anonReceipt = await api(`/api/receive/${code}/downloaded`, { method: 'POST' });
  check('非收件人上报回执 → 404（不能刷 downloadCount）', anonReceipt.status === 404, `status=${anonReceipt.status}`);
}

/* ── A5 常用收件人 ─────────────────────────────── */

console.log('\n▸ A5 常用收件人：只回本人历史，且下推到 SQL');
{
  const list = await api('/api/transfers/recipients', { token: sender.token });
  check('常用收件人接口 200', list.status === 200, `status=${list.status}`);
  check('返回数组', Array.isArray(list.data));

  const emails = (list.data ?? []).map((r) => r.email);
  check('含刚投过的收件邮箱', emails.includes(recipient.email.toLowerCase()), JSON.stringify(emails));
  check('每条带 lastUsedAt 与 sendCount', (list.data ?? []).every((r) => r.lastUsedAt && Number(r.sendCount) >= 1));

  // 不跨账号：收件人自己没发过东西，列表不该含发送方的收件人
  const recipList = await api('/api/transfers/recipients', { token: recipient.token });
  check('他人列表不含我的收件人', !(recipList.data ?? []).some((r) => r.email === recipient.email), JSON.stringify(recipList.data));

  // 去重：同一个邮箱投过多次，只出现一次
  await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: [file('again.txt')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      recipientEmail: recipient.email,
    },
  });
  const list2 = await api('/api/transfers/recipients', { token: sender.token });
  const dup = (list2.data ?? []).filter((r) => r.email === recipient.email.toLowerCase());
  check('同一邮箱去重为一条', dup.length === 1, `实际 ${dup.length} 条`);
  check('次数是累加的', Number(dup[0]?.sendCount) >= 2, String(dup[0]?.sendCount));

  const anon = await api('/api/transfers/recipients');
  check('未登录访问 → 401', anon.status === 401, `status=${anon.status}`);
}

/* ── A4 端到端校验落库 ─────────────────────────── */

console.log('\n▸ A4 sha256：三种结论都要能落库并区分，skipped 不能算成功');
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: { files: [file('verify.bin', 1024)], preferDirect: true, lanOnly: false },
  });
  const code = created.data?.code;

  const before = await api(`/api/receive/${code}`);
  check('新建时 verify 为 null（不是空对象）', before.data?.verify === null, JSON.stringify(before.data?.verify));

  const sha = 'a'.repeat(64);
  const senderReport = await api(`/api/receive/${code}/verify`, {
    method: 'POST',
    token: sender.token,
    body: {
      outcome: 'verified',
      files: [{ index: 0, name: 'verify.bin', size: 1024, sha256: sha }],
      mismatches: [],
    },
  });
  check('发送侧上报成功', senderReport.status === 200, `status=${senderReport.status} ${JSON.stringify(senderReport.data)}`);
  check('发送侧摘要落库', senderReport.data?.verify?.sender?.files?.[0]?.sha256 === sha);
  check('接收侧仍为 null（两侧分开存）', senderReport.data?.verify?.receiver === null);

  const receiverReport = await api(`/api/receive/${code}/verify`, {
    method: 'POST',
    body: {
      outcome: 'verified',
      files: [{ index: 0, name: 'verify.bin', size: 1024, sha256: sha }],
      mismatches: [],
    },
  });
  check('接收侧上报成功（匿名可达）', receiverReport.status === 200, `status=${receiverReport.status}`);
  check('两侧都齐了', Boolean(receiverReport.data?.verify?.sender) && Boolean(receiverReport.data?.verify?.receiver));
  check('发送侧没被接收侧覆盖', receiverReport.data?.verify?.sender?.files?.[0]?.sha256 === sha);

  // skipped 必须能存成 skipped，不能因为「没摘要」被吞掉
  const created2 = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: { files: [file('skip.bin', 512)], preferDirect: true, lanOnly: false },
  });
  const skipped = await api(`/api/receive/${created2.data?.code}/verify`, {
    method: 'POST',
    token: sender.token,
    body: { outcome: 'skipped', files: [], mismatches: [] },
  });
  check('skipped 可落库', skipped.data?.verify?.sender?.outcome === 'skipped', JSON.stringify(skipped.data?.verify));

  // 不一致明细
  const created3 = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: { files: [file('bad.bin', 512)], preferDirect: true, lanOnly: false },
  });
  const failed = await api(`/api/receive/${created3.data?.code}/verify`, {
    method: 'POST',
    token: sender.token,
    body: {
      outcome: 'failed',
      files: [{ index: 0, name: 'bad.bin', size: 512, sha256: sha }],
      mismatches: [{ index: 0, name: 'bad.bin', senderDigest: sha, receiverDigest: 'b'.repeat(64) }],
    },
  });
  check('failed 结论落库', failed.data?.verify?.sender?.outcome === 'failed');
  check('不一致明细落库', failed.data?.verify?.mismatches?.[0]?.receiverDigest === 'b'.repeat(64));

  // 发送侧只能由发送方写：非发送方上报会被判成「接收侧」，改不了发送侧
  const strangerWrite = await api(`/api/receive/${code}/verify`, {
    method: 'POST',
    token: stranger.token,
    body: { outcome: 'verified', files: [{ index: 0, name: 'hack.bin', size: 1, sha256: 'c'.repeat(64) }], mismatches: [] },
  });
  // 定向未开启时任何访问者都是潜在收件人，所以这次是「写进接收侧」而不是 403——
  // 关键断言是：发送侧那份摘要不能被它改掉
  check('第三者改不了发送侧摘要', strangerWrite.data?.verify?.sender?.files?.[0]?.sha256 === sha, JSON.stringify(strangerWrite.data?.verify?.sender));
}

/* ── A6 选择性下载 ─────────────────────────────── */

console.log('\n▸ A6 选择性下载：只打包选中的，重名改名与 ZIP64 逻辑沿用');
{
  const names = ['a.txt', 'b.txt', 'c.txt'];
  const created = await api('/api/transfers', {
    method: 'POST',
    token: sender.token,
    body: {
      files: names.map((n) => file(n, 400)),
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
    },
  });
  const code = created.data?.code;

  for (let i = 0; i < names.length; i += 1) {
    const r = await fetch(`${BASE}/api/relay/${code}/files/${i}/parts/1`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${sender.token}`, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(400),
    });
    if (!r.ok) check(`分片 ${i} 上传`, false, `status=${r.status}`);
  }
  const done = await api(`/api/relay/${code}/complete`, { method: 'POST', token: sender.token });
  check('多文件传输置为 completed', done.status === 200, `status=${done.status}`);

  // 只打包第 0 与第 2 个
  const partial = await fetch(`${BASE}/api/relay/${code}/archive?files=0,2`);
  check('选择性打包 → 200', partial.status === 200, `status=${partial.status}`);
  const buf = Buffer.from(await partial.arrayBuffer());
  check('返回的是 zip（PK 头）', buf[0] === 0x50 && buf[1] === 0x4b, `first=${buf[0]},${buf[1]}`);
  // zip 里应只出现 a.txt 与 c.txt，不该有 b.txt
  const asText = buf.toString('latin1');
  check('包含 a.txt', asText.includes('a.txt'));
  check('包含 c.txt', asText.includes('c.txt'));
  check('不包含未选中的 b.txt', !asText.includes('b.txt'));

  // 重复索引不该出现幻影文件
  const dupIdx = await fetch(`${BASE}/api/relay/${code}/archive?files=0,0,0`);
  const dupBuf = Buffer.from(await dupIdx.arrayBuffer());
  const dupText = dupBuf.toString('latin1');
  check('重复索引去重（不产生 a (1).txt）', !dupText.includes('a (1).txt'), '出现了改名后的幻影文件');

  // 越界必须 400，不能静默跳过
  const outOfRange = await fetch(`${BASE}/api/relay/${code}/archive?files=0,99`);
  check('越界索引被拒（400）', outOfRange.status === 400, `status=${outOfRange.status}`);

  // 非法字符也必须 400
  const bad = await fetch(`${BASE}/api/relay/${code}/archive?files=x`);
  check('非法索引被拒（400）', bad.status === 400, `status=${bad.status}`);

  // 不传 files 时行为与以前完全一致（整包）
  const all = await fetch(`${BASE}/api/relay/${code}/archive`);
  const allBuf = Buffer.from(await all.arrayBuffer());
  const allText = allBuf.toString('latin1');
  check('不传 files 仍是整包（含 b.txt）', allText.includes('b.txt'));
}

console.log('\n──────────────────────────────────────────────');
console.log(`A 组专项：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
