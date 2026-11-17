/**
 * O1 / O2 / O4 端到端验证（真实 HTTP）。
 *
 * 单测能验证聚合函数算得对，但验证不了「接线对不对」：
 * 回执有没有真的被下载路径调用、举报处置有没有真的把内容下架、
 * 看板字段有没有真的从服务端到达前端契约。
 *
 * 与 ops-metrics-test.ts 的分工：
 * - 那边是纯函数与仓储语义（不需要起服务）
 * - 这边是路由 + 鉴权 + 状态机（必须起服务）
 *
 * 运行：先起 API（需要后台凭证），再
 *   ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/ops-e2e-test.mjs
 *
 * **必须让 API 以 SITE_MODE=public 启动**，否则举报/申诉相关的 6 项必然失败：
 * 内部模式下 `availableTicketKinds()` 不接受「举报」这类票据（服务端 403），
 * 于是「重复举报去重 / 后台能看到举报 / 处置举报」整条链都断了。
 * 这不是被测代码的问题，而是这个测试**场景本身就是公网运营场景**。
 *
 *   cd apps/api && SITE_MODE=public API_PORT=8799 npm run dev
 *   ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run test:ops-e2e
 *
const B = process.env.BASE_URL ?? 'http://127.0.0.1:8799';
const j = async (r) => {
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
};
let pass = 0, fail = 0;
const ck = (n, ok, x='') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

// 后台登录
const al = await j(await fetch(`${B}/api/admin/login`, {
  method:'POST', headers:{'Content-Type':'application/json'},
  body: JSON.stringify({email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD}),
}));
ck('后台登录', Boolean(al.token), JSON.stringify(al).slice(0,120));
const at = al.token;
if (!at) process.exit(1);

// 建邀请码
const inv = await j(await fetch(`${B}/api/admin/invites`, {
  method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${at}`},
  body: JSON.stringify({maxUses:5,ttlHours:24}),
}));
ck('创建邀请码', Boolean(inv.invite?.code), JSON.stringify(inv).slice(0,150));
const code = inv.invite?.code;

// 带邀请码注册
const reg = await j(await fetch(`${B}/api/auth/register`, {
  method:'POST', headers:{'Content-Type':'application/json'},
  body: JSON.stringify({email:`e2e${Date.now()}@example.com`,password:'pass12345',displayName:'E2E',inviteCode:code}),
}));
ck('凭邀请码注册成功', Boolean(reg.accessToken), JSON.stringify(reg).slice(0,150));
const tok = reg.accessToken;

// 邀请码已用一次
const invList = await j(await fetch(`${B}/api/admin/invites`, {headers:{Authorization:`Bearer ${at}`}}));
const used = invList.find(i=>i.code===code);
ck('邀请码 usedCount 递增', used?.usedCount === 1, `got ${used?.usedCount}`);

// 建中转传输
const tr = await j(await fetch(`${B}/api/transfers`, {
  method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${tok}`},
  body: JSON.stringify({files:[{name:'a.pdf',size:1024,mime:'application/pdf',path:''}],
    preferDirect:false, probe:{mode:'relay',rttMs:null,reason:'跨网',basis:'none',publicIp:null}}),
}));
ck('建中转传输', Boolean(tr.code), JSON.stringify(tr).slice(0,200));
const tcode = tr.code;

// 回执两次
const d1 = await j(await fetch(`${B}/api/receive/${tcode}/downloaded`,{method:'POST'}));
ck('首次回执 firstTime=true', d1.firstTime===true, JSON.stringify(d1));
const d2 = await j(await fetch(`${B}/api/receive/${tcode}/downloaded`,{method:'POST'}));
ck('二次回执 count=2', d2.downloadCount===2 && d2.firstTime===false, JSON.stringify(d2));

// 举报
const rp = await j(await fetch(`${B}/api/receive/${tcode}/report`, {
  method:'POST', headers:{'Content-Type':'application/json'},
  body: JSON.stringify({category:'malware',detail:'e2e 举报'}),
}));
ck('举报成功', rp.ok===true && rp.duplicated===false, JSON.stringify(rp));
const rp2 = await j(await fetch(`${B}/api/receive/${tcode}/report`, {
  method:'POST', headers:{'Content-Type':'application/json'},
  body: JSON.stringify({category:'malware'}),
}));
ck('重复举报被去重', rp2.duplicated===true, JSON.stringify(rp2));

// 后台举报列表
const rep = await j(await fetch(`${B}/api/admin/reports?status=open`, {headers:{Authorization:`Bearer ${at}`}}));
ck('后台能看到举报', rep.total===1 && rep.items[0]?.transfer?.fileCount===1, JSON.stringify(rep).slice(0,200));
const rid = rep.items[0]?.id;

// 看板漏斗 + 成本 + 渠道
const ov = await j(await fetch(`${B}/api/admin/overview`, {headers:{Authorization:`Bearer ${at}`}}));
ck('看板含 funnel', Boolean(ov.funnel?.activation), JSON.stringify(ov.funnel)?.slice(0,150));
ck('漏斗激活率有分母', ov.funnel.activation.registeredUsers>0, JSON.stringify(ov.funnel.activation));
ck('完成量 0（还没上传完）', ov.funnel.pickup.completed===0, JSON.stringify(ov.funnel.pickup));
ck('看板含 cost', Boolean(ov.cost?.guard), JSON.stringify(ov.cost?.guard));
ck('成本 7 天桶', ov.cost.dailyRelayBytes.length===7, String(ov.cost.dailyRelayBytes.length));
ck('看板含 channels', ov.channels?.email===false, JSON.stringify(ov.channels));
ck('待处理举报数=1', ov.moderation.openReports===1, JSON.stringify(ov.moderation));

// 处置举报（下架）
const res = await j(await fetch(`${B}/api/admin/reports/${rid}/resolve`, {
  method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${at}`},
  body: JSON.stringify({status:'resolved',resolution:'e2e 下架',disableSender:false}),
}));
ck('处置举报成功', res.status==='resolved', JSON.stringify(res).slice(0,150));

// 传输应已 canceled
const after = await j(await fetch(`${B}/api/receive/${tcode}`));
ck('被处置的传输已不可取件', after?.error?.code==='NOT_FOUND', JSON.stringify(after).slice(0,150));

// 可执行文件必须被拒
const bad = await j(await fetch(`${B}/api/transfers`, {
  method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${tok}`},
  body: JSON.stringify({files:[{name:'x.exe',size:10,mime:'application/octet-stream',path:''}],preferDirect:false}),
}));
ck('可执行文件被拒', bad?.error?.code==='VALIDATION_FAILED', JSON.stringify(bad).slice(0,150));

console.log(`\nE2E：${pass} 通过 / ${fail} 失败`);
process.exit(fail===0?0:1);
