/**
 * 票据三分类端到端验证（真实 HTTP）。
 *
 * 覆盖重点不是「能不能写进库」，而是**三种票据的处置动作不能互相串味**：
 * - 举报通过 → 下架 + 删实体
 * - 反馈通过 → 传输状态一模一样（不许被顺手删掉）
 * - 申诉通过 → 从 canceled 恢复成 completed（不是再删一次）
 * 这三条里任何一条串了，用户看到的结果都与文案完全相反。
 *
 * 运行：先起 API（SITE_MODE=public，内存仓储即可），再
 *   BASE_URL=http://127.0.0.1:8799 ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/ticket-test.mjs
 */
const B = process.env.BASE_URL ?? 'http://127.0.0.1:8799';
const j = async (r) => {
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};
let pass = 0;
let fail = 0;
const ck = (n, ok, x = '') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

/**
 * 开头先等一个干净的限流窗口。
 *
 * 举报接口是 5/分钟/**IP**，而本脚本要在同一 IP 上连续提交 5 次
 * （举报、反馈、重复举报、错分类、非发送方申诉）。上一次运行的余量
 * 会直接把这 5 次打满，于是测试第一行就红——那不是功能坏了，是测试没算窗口。
 * 与其把断言写得含糊，不如一开始就把前提摆正。
 */
if (!process.env.SKIP_COOLDOWN) {
  console.log('  … 等待限流窗口就绪（65s，设 SKIP_COOLDOWN=1 可跳过）');
  await new Promise((r) => setTimeout(r, 65_000));
}

/* ── 后台登录 ── */
const al = await j(
  await fetch(`${B}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  }),
);
ck('后台登录', Boolean(al.token), JSON.stringify(al).slice(0, 120));
const at = al.token;
if (!at) process.exit(1);

/* ── 注册一个发送方 ── */
const reg = await j(
  await fetch(`${B}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `ticket${Date.now()}@example.com`,
      password: 'pass12345',
      displayName: 'Ticket Owner',
    }),
  }),
);
ck('注册发送方', Boolean(reg.accessToken), JSON.stringify(reg).slice(0, 150));
const tok = reg.accessToken;
if (!tok) process.exit(1);

const mkTransfer = async () => {
  const tr = await j(
    await fetch(`${B}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        files: [{ name: 'a.pdf', size: 1024, mime: 'application/pdf', path: '' }],
        preferDirect: false,
        probe: { mode: 'relay', rttMs: null, reason: '跨网', basis: 'none', publicIp: null },
      }),
    }),
  );
  return tr.code;
};

/* ── 1. 三类票据都能提交（public 模式）── */
const c1 = await mkTransfer();
ck('建中转传输 #1', Boolean(c1), String(c1));

const rep = await j(
  await fetch(`${B}/api/receive/${c1}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'report', category: 'malware', detail: '测试举报' }),
  }),
);
ck('提交举报', rep.ok === true && rep.duplicated === false, JSON.stringify(rep));

const fb = await j(
  await fetch(`${B}/api/receive/${c1}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'feedback', category: 'download-failed', detail: '下载卡在 0%' }),
  }),
);
ck(
  '同一条传输可再提交反馈（按 kind 去重，不互相挡住）',
  fb.ok === true && fb.duplicated === false,
  JSON.stringify(fb),
);

const repDup = await j(
  await fetch(`${B}/api/receive/${c1}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'report', category: 'phishing' }),
  }),
);
ck('重复举报被去重', repDup.duplicated === true, JSON.stringify(repDup));

/* ── 2. 分类必须属于该类型 ── */
const badCat = await j(
  await fetch(`${B}/api/receive/${c1}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // file-corrupt 属于反馈，不属于举报
    body: JSON.stringify({ kind: 'report', category: 'file-corrupt' }),
  }),
);
ck(
  '举报里塞反馈分类被拒（400）',
  badCat?.error?.code === 'VALIDATION_FAILED',
  JSON.stringify(badCat).slice(0, 150),
);

/* ── 3. 非发送方不许申诉 ── */
const appealByGuest = await j(
  await fetch(`${B}/api/receive/${c1}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'appeal', category: 'not-violation' }),
  }),
);
ck(
  '非发送方申诉被拒（403）',
  appealByGuest?.error?.code === 'FORBIDDEN',
  JSON.stringify(appealByGuest).slice(0, 150),
);

/* ── 4. 后台能按类型筛出票据 ── */
const listAll = await j(
  await fetch(`${B}/api/admin/reports?status=open`, { headers: { Authorization: `Bearer ${at}` } }),
);
ck('后台看到举报', listAll.items?.some((i) => i.kind === 'report'), JSON.stringify(listAll.total));
ck('后台看到反馈', listAll.items?.some((i) => i.kind === 'feedback'), JSON.stringify(listAll.total));

const listFb = await j(
  await fetch(`${B}/api/admin/reports?status=open&kind=feedback`, {
    headers: { Authorization: `Bearer ${at}` },
  }),
);
ck(
  '按 kind=feedback 筛选只回反馈',
  listFb.items?.length > 0 && listFb.items.every((i) => i.kind === 'feedback'),
  JSON.stringify(listFb.items?.map((i) => i.kind)),
);

/* ── 5. 反馈通过不许动传输 ── */
const fbRow = listFb.items[0];
const beforeFb = await j(
  await fetch(`${B}/api/transfers/${fbRow.transferId}`, { headers: { Authorization: `Bearer ${tok}` } }),
);
const fbResolve = await j(
  await fetch(`${B}/api/admin/reports/${fbRow.id}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}` },
    body: JSON.stringify({ status: 'resolved', resolution: '已定位，配置问题' }),
  }),
);
ck('处置反馈成功', fbResolve.status === 'resolved', JSON.stringify(fbResolve).slice(0, 150));
const afterFb = await j(
  await fetch(`${B}/api/transfers/${fbRow.transferId}`, { headers: { Authorization: `Bearer ${tok}` } }),
);
ck(
  '反馈通过**不改**传输状态（关键：不许顺手删掉）',
  beforeFb.status === afterFb.status && afterFb.status !== 'canceled',
  `${beforeFb.status} -> ${afterFb.status}`,
);

/* ── 6. 举报通过 → 下架 ── */
const repRow = listAll.items.find((i) => i.kind === 'report');
const repResolve = await j(
  await fetch(`${B}/api/admin/reports/${repRow.id}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}` },
    body: JSON.stringify({ status: 'resolved', resolution: '确认违规，已下架', disableSender: false }),
  }),
);
ck('处置举报成功', repResolve.status === 'resolved', JSON.stringify(repResolve).slice(0, 150));
const canceled = await j(await fetch(`${B}/api/receive/${repRow.transferCode}`));
ck(
  '举报通过后内容不可取件',
  canceled?.error?.code === 'NOT_FOUND',
  JSON.stringify(canceled).slice(0, 150),
);

/* ── 7. 限流生效，且过窗口后恢复 ── */
/*
 * 前面 6 次提交已经打满「5/分钟/IP」。这不是测试噪音，而是必须验证的产品行为：
 * 举报接口不需要登录，不限流就是一个免费的刷后台通道。
 * 但也要确认它**只是限流**，窗口过后同一个人仍能正常申诉——
 * 一个永久封死的入口比没有入口更糟。
 */
const limited = await j(
  await fetch(`${B}/api/receive/${repRow.transferCode}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: JSON.stringify({ kind: 'appeal', category: 'not-violation' }),
  }),
);
ck(
  '超出限流被拒（429，防刷通道有效）',
  limited?.error?.code === 'RATE_LIMITED',
  JSON.stringify(limited).slice(0, 150),
);

console.log('  … 等待限流窗口（65s）');
await new Promise((r) => setTimeout(r, 65_000));

/* ── 8. 发送方对被下架的传输申诉 → 后台通过 → 恢复 ── */
const appeal = await j(
  await fetch(`${B}/api/receive/${repRow.transferCode}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: JSON.stringify({
      kind: 'appeal',
      category: 'not-violation',
      detail: '这份文件是我们自己的资料',
      contactEmail: 'owner@example.com',
    }),
  }),
);
ck('限流窗口过后发送方申诉可提交', appeal.ok === true, JSON.stringify(appeal));

const appealList = await j(
  await fetch(`${B}/api/admin/reports?status=open&kind=appeal`, {
    headers: { Authorization: `Bearer ${at}` },
  }),
);
const appealRow = appealList.items?.[0];
ck('后台能看到申诉', Boolean(appealRow), JSON.stringify(appealList.total));
ck(
  '申诉挂着原举报 id（上下文可追溯）',
  Boolean(appealRow?.appealOfId),
  String(appealRow?.appealOfId),
);

const appealResolve = await j(
  await fetch(`${B}/api/admin/reports/${appealRow.id}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}` },
    body: JSON.stringify({ status: 'resolved', resolution: '误判，恢复' }),
  }),
);
ck('处置申诉成功', appealResolve.status === 'resolved', JSON.stringify(appealResolve).slice(0, 200));
ck(
  '申诉通过后传输已恢复（不是再删一次）',
  appealResolve.transfer?.status === 'completed',
  `transfer.status=${appealResolve.transfer?.status}`,
);

/* ── 9. 看板按类型计数 ── */
const ov = await j(
  await fetch(`${B}/api/admin/overview`, { headers: { Authorization: `Bearer ${at}` } }),
);
ck('看板返回 moderation 分类型计数', typeof ov.moderation === 'object', JSON.stringify(ov.moderation));

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
