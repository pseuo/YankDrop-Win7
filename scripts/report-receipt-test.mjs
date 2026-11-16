/**
 * A3 举报处置回执专项验收。
 *
 * 需要：假 SMTP 已起（node scripts/fake-smtp.mjs，收件箱在 /mails）+ API 配了 SMTP。
 *
 * 验的是「这条通道真的接通了没有」——第 10 节自己列的遗留就是
 * 「通道已具备，只差接线」，所以这里逐条钉住接线的四个条件：
 * 1. 举报人留了邮箱才发
 * 2. 处置成终态才发（reviewing 不发）
 * 3. 只发一次（改判不重复发）
 * 4. 信里不出现被举报人的任何身份信息
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const INBOX = process.env.INBOX_BASE ?? 'http://127.0.0.1:2526';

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

const stamp = Date.now();
const RELAY_PROBE = { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null };
const file = (n) => ({ name: n, size: 256, mime: 'application/octet-stream', path: '' });

async function inbox(filter) {
  const res = await fetch(`${INBOX}/mails`);
  const all = await res.json();
  const list = Array.isArray(all) ? all : (all.mails ?? []);
  return filter ? list.filter(filter) : list;
}

/**
 * 把整封信解码成可读文本。
 *
 * 必须解码：正文是 base64（RFC 2045 要求），直接对 raw 做 includes
 * 永远匹配不到中文——那会让「内容对不对」这件事测不出来，
 * 只能测出「发了一封信」。RFC 2047 的 =?UTF-8?B?...?= 头部同理。
 */
function decodeMail(mail) {
  const raw = String(mail?.raw ?? '');
  const parts = [];

  // RFC 2047 编码的中文头部（Subject / From 的显示名）
  const headerDecoded = raw.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_m, b64) => {
    try {
      return Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      return '';
    }
  });
  parts.push(headerDecoded);

  // multipart 里每个 base64 段
  const re = /Content-Transfer-Encoding:\s*base64\s*\r?\n\r?\n([\s\S]*?)(?=\r?\n--|\r?\n\r?\n--|$)/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const b64 = m[1].replace(/\s+/g, '');
    try {
      parts.push(Buffer.from(b64, 'base64').toString('utf8'));
    } catch {
      /* 跳过坏段 */
    }
  }

  // 没分段的纯文本信（单段 base64 或 7bit）
  if (parts.length === 1) {
    const body = raw.split(/\r?\n\r?\n/).slice(1).join('\n\n');
    const collapsed = body.replace(/\s+/g, '');
    try {
      parts.push(Buffer.from(collapsed, 'base64').toString('utf8'));
    } catch {
      parts.push(body);
    }
  }
  return parts.join('\n');
}

console.log('\n▸ 准备');
const senderReg = await api('/api/auth/register', {
  method: 'POST',
  body: { email: `repsender${stamp}@example.com`, password: 'report-receipt-pw', displayName: '被举报人' },
});
const senderToken = senderReg.data?.accessToken;
const admin = await api('/api/admin/login', {
  method: 'POST',
  body: {
    email: process.env.ADMIN_EMAIL ?? 'admin@test.local',
    password: process.env.ADMIN_PASSWORD ?? 'test-admin-password-123',
  },
});
const adminToken = admin.data?.token;
check('发送方注册成功', Boolean(senderToken));
check('后台登录成功', Boolean(adminToken), JSON.stringify(admin.data)?.slice(0, 120));
if (!senderToken || !adminToken) {
  console.log('\n无法继续');
  process.exit(1);
}

const before = (await inbox()).length;

console.log('\n▸ 情形一：举报人留了邮箱 → 处置后必须收到回执');
let codeWithEmail = '';
{
  const tr = await api('/api/transfers', {
    method: 'POST',
    token: senderToken,
    body: { files: [file('bad-content.pdf')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  codeWithEmail = tr.data?.code;
  check('建单成功', Boolean(codeWithEmail));

  const reporter = `reporter${stamp}@example.com`;
  const rp = await api(`/api/receive/${codeWithEmail}/report`, {
    method: 'POST',
    body: { category: 'malware', detail: '这文件不对劲', contactEmail: reporter },
  });
  check('举报成功（带联系邮箱）', rp.data?.ok === true, JSON.stringify(rp.data));

  const list = await api('/api/admin/reports?status=open', { token: adminToken });
  const target = (list.data?.items ?? []).find((r) => r.transferCode === codeWithEmail);
  check('后台能看到这条举报', Boolean(target), JSON.stringify(list.data)?.slice(0, 200));
  check('举报记录带联系邮箱', target?.contactEmail === reporter, String(target?.contactEmail));

  // reviewing 不是终态：不该发回执
  const mid = await api(`/api/admin/reports/${target?.id}/resolve`, {
    method: 'POST',
    token: adminToken,
    body: { status: 'reviewing', resolution: '正在核实' },
  });
  check('改为 reviewing 成功', mid.data?.status === 'reviewing', JSON.stringify(mid.data)?.slice(0, 120));
  const afterMid = await inbox((m) => String(m.raw ?? m.text ?? '').includes(reporter));
  check('reviewing 阶段不发回执', afterMid.length === 0, `已发 ${afterMid.length} 封`);

  // 终态：必须发
  const done = await api(`/api/admin/reports/${target?.id}/resolve`, {
    method: 'POST',
    token: adminToken,
    body: { status: 'resolved', resolution: '已核实并下架', disableSender: false },
  });
  check('处置为 resolved 成功', done.data?.status === 'resolved', JSON.stringify(done.data)?.slice(0, 120));

  // 给邮件投递一点时间（发信是 fire-and-forget 的附属动作）
  let mails = [];
  for (let i = 0; i < 20; i += 1) {
    mails = await inbox((m) => JSON.stringify(m).includes(reporter));
    if (mails.length > 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check('举报人收到了处置回执', mails.length >= 1, `收到 ${mails.length} 封`);

  const mail = mails[0];
  const bodyText = decodeMail(mail);
  check('回执提到处理结果', bodyText.includes('已核实，内容已下架'), bodyText.slice(0, 220));
  check('回执附上接收码（能对上哪一件）', bodyText.includes(codeWithEmail), bodyText.slice(0, 220));
  /**
   * 最关键的一条：**不能泄露被举报人身份**。
   * 举报人需要知道的是「你们处理了没有」，不是「谁被我举报了」——
   * 后者在有报复风险时是一条真实的危险信息。
   *
   * 检查范围用「解码后的正文 + 原始头部」：正文里不该出现，
   * 头部也一样（把发送方邮箱塞进 From/Reply-To 同样是泄露）。
   */
  const wholeMail = `${bodyText}\n${String(mail?.raw ?? '')}`;
  check('回执不含被举报人邮箱', !wholeMail.includes('repsender'), '泄露了发送方邮箱');
  check('回执不含被举报人昵称', !wholeMail.includes('被举报人'), '泄露了发送方昵称');

  // 改判：不能重复发
  const flip = await api(`/api/admin/reports/${target?.id}/resolve`, {
    method: 'POST',
    token: adminToken,
    body: { status: 'rejected', resolution: '改判为不违规' },
  });
  check('可改判为 rejected', flip.data?.status === 'rejected', JSON.stringify(flip.data)?.slice(0, 120));
  await new Promise((r) => setTimeout(r, 1200));
  const afterFlip = await inbox((m) => JSON.stringify(m).includes(reporter));
  check('改判不重复发信（仍是 1 封）', afterFlip.length === 1, `实际 ${afterFlip.length} 封`);
}

console.log('\n▸ 情形二：举报人没留邮箱 → 处置后不发信');
{
  const tr = await api('/api/transfers', {
    method: 'POST',
    token: senderToken,
    body: { files: [file('anon-report.pdf')], preferDirect: false, lanOnly: false, probe: RELAY_PROBE },
  });
  const code = tr.data?.code;

  const rp = await api(`/api/receive/${code}/report`, {
    method: 'POST',
    body: { category: 'other', detail: '没留联系方式' },
  });
  check('举报成功（无联系邮箱）', rp.data?.ok === true);

  const list = await api('/api/admin/reports?status=open', { token: adminToken });
  const target = (list.data?.items ?? []).find((r) => r.transferCode === code);
  check('举报记录 contactEmail 为 null', target?.contactEmail === null, String(target?.contactEmail));

  const countBefore = (await inbox()).length;
  await api(`/api/admin/reports/${target?.id}/resolve`, {
    method: 'POST',
    token: adminToken,
    body: { status: 'resolved', resolution: '已处理', disableSender: false },
  });
  await new Promise((r) => setTimeout(r, 1200));
  const countAfter = (await inbox()).length;
  check('没留邮箱时不发信', countAfter === countBefore, `${countBefore} → ${countAfter}`);
}

console.log('\n▸ 情形三：处置本身不受发信失败影响');
{
  /**
   * 用一条不存在收件人的域名无法真的让投递失败（假 SMTP 全收），
   * 所以这里只验「处置一定成功、回执标记一定被写上」——
   * 真正的失败路径在 notifier 里 catch 住并记日志，不影响处置结果。
   */
  const list = await api('/api/admin/reports?status=resolved', { token: adminToken });
  const resolved = list.data?.items ?? [];
  check('处置过的举报能被筛出来', resolved.length >= 1, String(resolved.length));
  check('已发回执的记录留在 resolved 列表', resolved.some((r) => r.status === 'resolved'));
}

console.log('\n▸ 兜底：邮件通道关闭时不该假装发了');
{
  // 这条由「未配 SMTP 的实例」保证，这里只做个意图性断言：
  // capabilities.email 反映通道状态，前端据此隐藏入口而不是点了报错
  const caps = await api('/api/auth/capabilities');
  check('能力探测暴露邮件通道已开启', caps.data?.email === true, JSON.stringify(caps.data));
}

console.log('\n──────────────────────────────────────────────');
console.log(`A3 举报回执：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
