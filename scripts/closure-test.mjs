/**
 * 功能闭环验证：取件回执 / 到期续期 / 提取码 / 下载上限 / 账号自助。
 *
 * 这个脚本验的不是「函数返回值」，而是**这几条需求真的闭环了没有**：
 * - U2：发送方到底能不能知道「对方取件了」
 * - U3：续期是不是真的把到期时间推后，而且有硬上限
 * - U6：设了提取码之后，未解锁时连文件名都拿不到；次数用完就真的下不动
 * - U7：改昵称 / 改密码 / 导出 / 注销 四条自助路径
 *
 * 运行：先起 API，再 node scripts/closure-test.mjs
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
  return { status: res.status, data };
}

const file = (name, size = 1024) => ({ name, size, mime: 'application/octet-stream', path: '' });
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };

const email = `closure${Date.now()}@example.com`;
const PASSWORD = 'closure-hktw-aumz';

console.log('\n▸ 准备账号');
const reg = await api('/api/auth/register', {
  method: 'POST',
  body: { email, password: PASSWORD, displayName: '闭环测试' },
});
const token = reg.data?.accessToken;
check('注册成功', Boolean(token), `status=${reg.status} ${JSON.stringify(reg.data)}`);
if (!token) {
  console.log('\n无法继续：注册失败');
  process.exit(1);
}

/* ── U2 取件回执 ───────────────────────────────── */

console.log('\n▸ U2 取件回执：completed 不等于「对方拿到了」');
let receiptCode = '';
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('receipt.pdf')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  receiptCode = created.data?.code ?? '';
  check('建单成功', Boolean(receiptCode), `status=${created.status}`);

  // 未取件时：firstDownloadedAt 为 null，downloadCount 为 0
  const before = await api(`/api/receive/${receiptCode}`);
  check('未取件时 firstDownloadedAt 为 null', before.data?.firstDownloadedAt === null, JSON.stringify(before.data?.firstDownloadedAt));
  check('未取件时 downloadCount 为 0', Number(before.data?.downloadCount) === 0);

  // 上报一次取件（直传路径靠客户端上报，中转路径服务端自己记，这里验接口本身）
  const rec = await api(`/api/receive/${receiptCode}/downloaded`, { method: 'POST' });
  check('取件上报成功', rec.status === 200, `status=${rec.status}`);
  check('首次上报标记 firstTime', rec.data?.firstTime === true, JSON.stringify(rec.data));

  const after = await api(`/api/receive/${receiptCode}`);
  check('取件后 firstDownloadedAt 被钉住', typeof after.data?.firstDownloadedAt === 'string');
  check('取件后 downloadCount 递增到 1', Number(after.data?.downloadCount) === 1, String(after.data?.downloadCount));

  // 第二次上报：次数递增，但首次时刻不再改变
  await api(`/api/receive/${receiptCode}/downloaded`, { method: 'POST' });
  const twice = await api(`/api/receive/${receiptCode}`);
  check('重复上报让次数累加', Number(twice.data?.downloadCount) === 2, String(twice.data?.downloadCount));
  check(
    '首次时刻不因重复上报而改变',
    twice.data?.firstDownloadedAt === after.data?.firstDownloadedAt,
    `${twice.data?.firstDownloadedAt} vs ${after.data?.firstDownloadedAt}`,
  );
}

/* ── 续约（改版：固定 3 小时 + 只能一次）────────────── */

console.log('\n▸ 续约：固定 +3 小时，且每条只能续一次');
let extendId = '';
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('extend.bin')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      // 选最短档，续约之后的变化最明显
      retentionHours: 1,
    },
  });
  extendId = created.data?.id ?? '';
  const firstExpiry = created.data?.expiresAt;
  check('建房时带上了保留档', created.data?.retentionHours === 1, String(created.data?.retentionHours));

  const ext = await api(`/api/transfers/${extendId}/extend`, {
    method: 'POST',
    token,
    // 故意带一个旧版参数：它应当被忽略，时长仍然只有 3 小时
    body: { hours: 24 },
  });
  check('续约成功', ext.status === 200, `status=${ext.status} ${JSON.stringify(ext.data)}`);

  const deltaHours =
    (new Date(ext.data?.expiresAt).getTime() - new Date(firstExpiry).getTime()) / 3600_000;
  check('只增加了 3 小时（不采纳 hours 参数）', Math.abs(deltaHours - 3) < 0.02, `实际 ${deltaHours.toFixed(2)}h`);

  check('续约次数被记录', Number(ext.data?.extendedCount) === 1, String(ext.data?.extendedCount));
  check('续约后不再允许续约', ext.data?.canRenew === false, String(ext.data?.canRenew));

  // 续约同时清空提醒标记，让新的一轮可以再提醒
  check('续约后提醒标记归零', ext.data?.notifiedAt === null);

  // 第二次续约必须被拒：这是「只能续一次」这条规则唯一可验证的出口
  const again = await api(`/api/transfers/${extendId}/extend`, {
    method: 'POST',
    token,
    body: {},
  });
  check('第二次续约被拒（409）', again.status === 409, `status=${again.status}`);
  check(
    '拒绝文案说明次数上限',
    String(again.data?.error?.message ?? '').includes('只能续约'),
    String(again.data?.error?.message),
  );

  // 别人的传输不能续
  const otherEmail = `closure-other${Date.now()}@example.com`;
  const other = await api('/api/auth/register', {
    method: 'POST',
    body: { email: otherEmail, password: PASSWORD, displayName: '别人' },
  });
  const otherToken = other.data?.accessToken;

  // 换一条新记录测「非发送方」：上面那条已经用完续约次数了，
  // 用它测会先撞上「次数上限」而不是「权限」，测的东西就错了
  const fresh = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('extend2.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  const forbidden = await api(`/api/transfers/${fresh.data?.id}/extend`, {
    method: 'POST',
    token: otherToken,
    body: {},
  });
  check('非发送方不能续约（403）', forbidden.status === 403, `status=${forbidden.status}`);
}

/* ── 提前删除（撤回）────────────────────────────── */

console.log('\n▸ 提前删除：立刻失效、幂等、只有发送方能删');
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('delete-me.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  const id = created.data?.id;
  const code = created.data?.code;

  const del = await api(`/api/transfers/${id}`, { method: 'DELETE', token });
  check('删除成功', del.status === 200, `status=${del.status} ${JSON.stringify(del.data)}`);
  check('状态转为 canceled', del.data?.status === 'canceled', String(del.data?.status));

  // 收件页必须看不到内容：已下架的文件名本身就不该继续存在
  const meta = await api(`/api/receive/${code}`);
  check('删除后收件码取不到内容（404）', meta.status === 404, `status=${meta.status}`);

  const twice = await api(`/api/transfers/${id}`, { method: 'DELETE', token });
  check('重复删除幂等（200）', twice.status === 200, `status=${twice.status}`);

  // 别人的记录不能删
  const otherEmail = `closure-del${Date.now()}@example.com`;
  const other = await api('/api/auth/register', {
    method: 'POST',
    body: { email: otherEmail, password: PASSWORD, displayName: '别人' },
  });
  const mine = await api('/api/transfers', {
    method: 'POST',
    token,
    body: { files: [file('mine.bin')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  const denied = await api(`/api/transfers/${mine.data?.id}`, {
    method: 'DELETE',
    token: other.data?.accessToken,
  });
  check('非发送方删除被拒（403）', denied.status === 403, `status=${denied.status}`);
}

/* ── 永久保存：普通的注册账号没有这个权限 ─────────────── */

console.log('\n▸ 永久保存：默认账号无权，必须后台授予');
{
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('forever.bin')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      permanent: true,
    },
  });
  check('普通账号要求永久 → 403', r.status === 403, `status=${r.status}`);
  check(
    '文案给出了替代方案',
    String(r.data?.error?.message ?? '').includes('7 天'),
    String(r.data?.error?.message),
  );
}

/* ── 非法档位：不做就近取整 ─────────────────────── */

console.log('\n▸ 保留档：只接受固定档位');
{
  const r = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('weird.bin')],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      retentionHours: 5,
    },
  });
  check('5 小时被拒（400）', r.status === 400, `status=${r.status}`);
}

/* ── 能力探测：档位由服务端下发 ─────────────────── */

console.log('\n▸ 能力探测：保留档位由服务端下发');
{
  const caps = await api('/api/auth/capabilities');
  check('返回了档位列表', Array.isArray(caps.data?.retentionOptions), JSON.stringify(caps.data?.retentionOptions));
  check(
    '默认档在档位列表里',
    (caps.data?.retentionOptions ?? []).includes(caps.data?.defaultRetentionHours),
    `${caps.data?.defaultRetentionHours} / ${JSON.stringify(caps.data?.retentionOptions)}`,
  );
  check('续约时长是 3 小时', caps.data?.renewalHours === 3, String(caps.data?.renewalHours));
}

/* ── U6 提取码 + 下载上限 ───────────────────────── */

console.log('\n▸ U6 提取码：没解锁时连文件名都看不到');
let pinCode = '';
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('confidential.docx', 2048), file('名单.xlsx', 512)],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      pin: 'hunter2',
      maxDownloads: 2,
    },
  });
  pinCode = created.data?.code ?? '';
  check('建单成功（带提取码）', Boolean(pinCode), `status=${created.status} ${JSON.stringify(created.data)}`);
  check('返回 hasPin=true', created.data?.hasPin === true);

  // 关键：未解锁时 files 必须是空数组，fileCount 仍在
  const locked = await api(`/api/receive/${pinCode}`);
  check('未解锁时 locked=true', locked.data?.locked === true, JSON.stringify(locked.data?.locked));
  check('未解锁时 files 为空（文件名不泄露）', Array.isArray(locked.data?.files) && locked.data.files.length === 0, JSON.stringify(locked.data?.files));
  check('未解锁时仍告知文件数', Number(locked.data?.fileCount) === 2, String(locked.data?.fileCount));
  check('未解锁时仍告知总大小', Number(locked.data?.totalBytes) === 2560, String(locked.data?.totalBytes));

  // 错的提取码
  const wrong = await api(`/api/receive/${pinCode}/unlock`, {
    method: 'POST',
    body: { pin: 'wrong-pin' },
  });
  check('错误提取码被拒（403）', wrong.status === 403, `status=${wrong.status}`);

  // 对的提取码
  const ok = await api(`/api/receive/${pinCode}/unlock`, {
    method: 'POST',
    body: { pin: 'hunter2' },
  });
  check('正确提取码解锁成功', ok.status === 200, `status=${ok.status} ${JSON.stringify(ok.data)}`);
  check('解锁后拿到文件名', Array.isArray(ok.data?.files) && ok.data.files.length === 2, JSON.stringify(ok.data?.files));

  // 发送方自己看列表时不锁定（他本来就该看到文件名）
  const mine = await api('/api/transfers', { token });
  const mineRow = (mine.data ?? []).find((t) => t.code === pinCode);
  check('发送方视角不锁定', mineRow?.locked === false, JSON.stringify(mineRow?.locked));
}

console.log('\n▸ U6 下载上限：用完即止，且服务端真的拦');
{
  // 用 maxDownloads=1 造一条，然后打两次下载接口
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [file('once.txt', 16)],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
      maxDownloads: 1,
    },
  });
  const code = created.data?.code;
  const id = created.data?.id;
  check('建单成功（限 1 次）', Boolean(code) && Number(created.data?.maxDownloads) === 1);

  // 先把分片传上去，让下载接口有东西可下发
  const body = new Uint8Array(16);
  const put = await fetch(`${BASE}/api/relay/${code}/files/0/parts/1`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` },
    body,
  });
  check('分片上传成功', put.status === 200, `status=${put.status}`);
  const done = await api(`/api/relay/${code}/complete`, { method: 'POST', token });
  check('完成上传', done.status === 200, `status=${done.status}`);

  // 第一次下载：应当成功（但服务端会顺手把 downloadCount 记成 1）
  const first = await fetch(`${BASE}/api/relay/${code}/files/0`);
  check('第一次下载成功', first.status === 200, `status=${first.status}`);
  await first.arrayBuffer();

  // 等回执落库（recordDownload 是不阻塞的）
  await new Promise((r) => setTimeout(r, 300));

  // 第二次下载：已到上限，必须拒绝
  const second = await fetch(`${BASE}/api/relay/${code}/files/0`);
  check('超过下载上限被拒（409）', second.status === 409, `status=${second.status}`);
  const bodyText = await second.text();
  check('拒绝文案点明次数上限', /次数|上限/.test(bodyText), bodyText.slice(0, 160));
}

/* ── U7 账号自助 ───────────────────────────────── */

console.log('\n▸ U7 改昵称');
{
  const r = await api('/api/auth/profile', {
    method: 'PATCH',
    token,
    body: { displayName: '改过的名字' },
  });
  check('改昵称成功', r.status === 200, `status=${r.status}`);
  check('昵称已生效', r.data?.displayName === '改过的名字', JSON.stringify(r.data?.displayName));
  check('邮箱未被改动', r.data?.email === email);

  const empty = await api('/api/auth/profile', { method: 'PATCH', token, body: { displayName: '' } });
  check('空昵称被拒（400）', empty.status === 400, `status=${empty.status}`);
}

console.log('\n▸ U7 导出我的数据');
{
  const r = await api('/api/auth/export', { token });
  check('导出成功', r.status === 200, `status=${r.status}`);
  check('含 account 区块', typeof r.data?.account?.email === 'string', JSON.stringify(r.data?.account));
  check('含 transfers 数组', Array.isArray(r.data?.transfers), typeof r.data?.transfers);
  check('含 sessions 数组', Array.isArray(r.data?.sessions));
  check('带了范围说明', typeof r.data?.note === 'string' && r.data.note.length > 0);
  // 导出的传输里不应出现别人的传输
  const foreign = (r.data?.transfers ?? []).filter((t) => t.direction === 'inbound');
  check('不含他人发给我的传输', foreign.length === 0, `inbound=${foreign.length}`);

  const anon = await api('/api/auth/export');
  check('未登录不能导出（401）', anon.status === 401, `status=${anon.status}`);
}

console.log('\n▸ U7 改密码');
{
  // 造一个独立账号，避免影响后面的注销用例
  const pwdEmail = `closure-pwd${Date.now()}@example.com`;
  const pwdReg = await api('/api/auth/register', {
    method: 'POST',
    body: { email: pwdEmail, password: PASSWORD, displayName: '改密测试' },
  });
  const pwdToken = pwdReg.data?.accessToken;

  const wrongCurrent = await api('/api/auth/change-password', {
    method: 'POST',
    token: pwdToken,
    body: { currentPassword: 'not-the-password', newPassword: 'new-pass-1234' },
  });
  check('当前密码不对被拒（400）', wrongCurrent.status === 400, `status=${wrongCurrent.status}`);

  const same = await api('/api/auth/change-password', {
    method: 'POST',
    token: pwdToken,
    body: { currentPassword: PASSWORD, newPassword: PASSWORD },
  });
  check('新旧密码相同被拒（400）', same.status === 400, `status=${same.status}`);

  const okChange = await api('/api/auth/change-password', {
    method: 'POST',
    token: pwdToken,
    body: { currentPassword: PASSWORD, newPassword: 'brand-new-pass-99' },
  });
  check('改密成功', okChange.status === 200, `status=${okChange.status} ${JSON.stringify(okChange.data)}`);

  const oldLogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email: pwdEmail, password: PASSWORD },
  });
  check('旧密码登录失败（401）', oldLogin.status === 401, `status=${oldLogin.status}`);

  const newLogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email: pwdEmail, password: 'brand-new-pass-99' },
  });
  check('新密码可登录', newLogin.status === 200 && Boolean(newLogin.data?.accessToken), `status=${newLogin.status}`);
}

console.log('\n▸ U7 注销账号');
{
  const delEmail = `closure-del${Date.now()}@example.com`;
  const delReg = await api('/api/auth/register', {
    method: 'POST',
    body: { email: delEmail, password: PASSWORD, displayName: '注销测试' },
  });
  const delToken = delReg.data?.accessToken;

  // 先建一条中转记录，验证注销会把它的实体一起清掉
  const made = await api('/api/transfers', {
    method: 'POST',
    token: delToken,
    body: { files: [file('will-be-purged.bin', 128)], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  check('注销前能正常建单', Boolean(made.data?.code), `status=${made.status}`);

  const wrongConfirm = await api('/api/auth/delete', {
    method: 'POST',
    token: delToken,
    body: { confirmEmail: 'someone-else@example.com' },
  });
  check('确认邮箱不符被拒（400）', wrongConfirm.status === 400, `status=${wrongConfirm.status}`);

  const del = await api('/api/auth/delete', {
    method: 'POST',
    token: delToken,
    body: { confirmEmail: delEmail },
  });
  check('注销成功', del.status === 200, `status=${del.status} ${JSON.stringify(del.data)}`);
  check('报告清理了中转记录', Number(del.data?.deletedTransfers) >= 1, String(del.data?.deletedTransfers));

  const loginAfter = await api('/api/auth/login', {
    method: 'POST',
    body: { email: delEmail, password: PASSWORD },
  });
  check('注销后无法再登录', loginAfter.status === 401, `status=${loginAfter.status}`);
}

/* ── U5 目录结构 ───────────────────────────────── */

console.log('\n▸ U5 目录结构：path 随 FileMeta 保存并在打包时还原');
{
  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [
        { name: 'api.ts', size: 32, mime: 'text/plain', path: 'src/lib/api.ts' },
        { name: 'api.ts', size: 64, mime: 'text/plain', path: 'test/api.ts' },
      ],
      preferDirect: false,
      lanOnly: false,
      probe: RELAY_PROBE,
    },
  });
  check('带 path 建单成功', created.status === 201, `status=${created.status} ${JSON.stringify(created.data)}`);
  const paths = (created.data?.files ?? []).map((f) => f.path);
  check('path 被原样保存', paths.includes('src/lib/api.ts') && paths.includes('test/api.ts'), JSON.stringify(paths));

  // 同名不同目录：接收方看到的两条必须都被保留（不能被去重吃掉）
  const got = await api(`/api/receive/${created.data?.code}`);
  check('同名不同目录两条都在', (got.data?.files ?? []).length === 2, String((got.data?.files ?? []).length));
}

/* ── U1 匿名通道默认关闭 ───────────────────────── */

console.log('\n▸ U1 匿名发送：默认关闭时必须 401（不能悄悄放开）');
{
  const anon = await api('/api/transfers', {
    method: 'POST',
    body: { files: [file('anon.txt')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  // 默认 ANON_SEND_ENABLED=false。开启匿名后这条会变成 201——
  // 这个断言的作用是「升级后不会意外把匿名入口打开」。
  check('匿名关闭时未登录建单被拒（401）', anon.status === 401, `status=${anon.status} ${JSON.stringify(anon.data)}`);

  const caps = await api('/api/auth/capabilities');
  check('能力探测暴露匿名开关', caps.data?.anonSendEnabled === false, JSON.stringify(caps.data));
  check('能力探测暴露运行模式', caps.data?.mode === 'internal' || caps.data?.mode === 'public', String(caps.data?.mode));
}

await (async () => {})();

console.log('\n' + '─'.repeat(46));
console.log(`功能闭环：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
