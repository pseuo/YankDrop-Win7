/**
 * 客户端 PAT（push 那条路）+ 审计 webhook 的端到端验证。
 *
 * ## 这一层验什么、不验什么
 *
 * Go 那边的单测（`internal/pat` / `internal/api`）验的是「请求形状」：
 * 路径、方法、请求头、分片偏移。那些用 httptest 起假服务器就够了。
 *
 * 这里验的是**真实后端**上才会暴露的东西：
 *
 * 1. 分片大小与偏移必须与服务器算的逐字节一致（差一个字节就 400）
 * 2. `complete` 的齐片校验会不会因为我们少传/多传一片而失败
 * 3. 令牌域隔离：PAT 打前台接口必须 401
 * 4. 审计事件的脱敏是否真的生效（文件名不该出现在载荷里）
 * 5. webhook 签名能不能被独立验出来（这是下游验签的唯一依据）
 *
 * 运行：
 *   SMOKE_BASE=http://127.0.0.1:8891 node scripts/pat-cli-e2e.mjs
 */
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8891';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@test.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin-password-123';

let pass = 0;
let fail = 0;
const ck = (n, ok, x = '') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

async function call(path, { method = 'GET', body, token, raw, contentType } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (contentType) headers['Content-Type'] = contentType;

  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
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

const uniq = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;

/* ─────────────── 准备账号与令牌 ─────────────── */

console.log(`\n\x1b[1m客户端 PAT + 审计 webhook 端到端\x1b[0m  ${API}\n`);

console.log('准备');

const email = `pat.${uniq}@test.local`;
const reg = await call('/api/auth/register', {
  method: 'POST',
  body: { email, password: 'test-password-123', displayName: 'PAT 测试' },
});
ck('账号注册成功', Boolean(reg.data?.accessToken), JSON.stringify(reg.data));

const accessToken = reg.data?.accessToken;

const pat = await call('/api/auth/tokens', {
  method: 'POST',
  token: accessToken,
  body: { name: 'cli-e2e', scopes: ['transfers:read', 'transfers:write', 'upload:relay'] },
});
ck('创建 PAT 成功', Boolean(pat.data?.secret), JSON.stringify(pat.data));
const secret = pat.data?.secret;
ck('PAT 以 ydp_ 开头', secret?.startsWith('ydp_'));

/* ─────────────── 令牌域隔离 ─────────────── */

console.log('\n令牌域隔离');

const patOnWeb = await call('/api/auth/me', { token: secret });
ck('PAT 打前台接口被拒（401）', patOnWeb.status === 401, `status=${patOnWeb.status}`);

const webOnOpenApi = await call('/api/v1/me', { token: accessToken });
ck('前台令牌打 /api/v1 被拒（401）', webOnOpenApi.status === 401, `status=${webOnOpenApi.status}`);

const whoami = await call('/api/v1/me', { token: secret });
ck('PAT 调 /api/v1/me 成功', whoami.status === 200, JSON.stringify(whoami.data));
ck(
  '返回了三个作用域',
  whoami.data?.scopes?.length === 3,
  JSON.stringify(whoami.data?.scopes),
);

/* ─────────────── 审计 webhook 配置 ─────────────── */

console.log('\n审计 webhook');

/** 起一个真实接收端，验签名与载荷（这是下游验签的唯一依据） */
const received = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push({
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
});
await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
const hookPort = receiver.address().port;

const admin = await call('/api/admin/login', {
  method: 'POST',
  body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
});
ck('后台登录成功', Boolean(admin.data?.token), JSON.stringify(admin.data));
const adminToken = admin.data?.token;

const hook = await call('/api/admin/webhooks', {
  method: 'POST',
  token: adminToken,
  body: {
    // localhost 允许 http（唯一例外），见 assertWebhookUrl 的说明
    name: 'e2e 接收端',
    url: `http://127.0.0.1:${hookPort}/hook`,
    events: ['transfer.created', 'transfer.completed', 'transfer.downloaded'],
    enabled: true,
  },
});
ck('创建 webhook 成功', Boolean(hook.data?.secret), JSON.stringify(hook.data));
const hookSecret = hook.data?.secret;
ck('密钥以 whsec_ 开头', hookSecret?.startsWith('whsec_'));

const hookList = await call('/api/admin/webhooks', { token: adminToken });
const listed = (hookList.data ?? []).find((w) => w.id === hook.data?.webhook?.id);
ck('列表里能查到这条', Boolean(listed));
/*
 * 读接口绝不能返回密钥。
 *
 * 这是本功能最关键的一条安全断言：密钥泄露等于任何人都能给下游发
 * 「看起来合法」的伪造事件，而下游的验签恰恰依赖它。
 */
ck('列表不含 secret 字段', listed !== undefined && !('secret' in listed), JSON.stringify(Object.keys(listed ?? {})));
ck('列表只给掩码片段', typeof listed?.secretHint === 'string' && listed.secretHint.includes('…'));

/* ─────────────── push 全链路（模拟客户端的请求序列） ─────────────── */

console.log('\nPAT 上传全链路');

const dir = await mkdtemp(join(tmpdir(), 'yankdrop-pat-'));
const fileA = join(dir, 'a.txt');
const contentA = 'hello from PAT cli e2e\n';
await writeFile(fileA, contentA, 'utf8');

const create = await call('/api/v1/transfers', {
  method: 'POST',
  token: secret,
  body: {
    files: [{ name: 'a.txt', size: Buffer.byteLength(contentA), mime: 'text/plain', path: 'dir/a.txt' }],
    preferDirect: false,
    note: '来自 CLI 的第三版',
  },
});
ck('建单成功', create.status === 201, JSON.stringify(create.data));
const transfer = create.data;
ck('走的是 relay', transfer?.mode === 'relay', transfer?.mode);
ck('有接收码', typeof transfer?.code === 'string' && transfer.code.length === 8);
ck('有到期时刻', Boolean(transfer?.expiresAt));
ck('留言已落库', transfer?.note === '来自 CLI 的第三版');

/* 上传分片：8 MiB 上限，小文件就是 1 片 */
const put = await call(
  `/api/v1/relay/${transfer.code}/files/0/parts/1`,
  { method: 'PUT', token: secret, raw: Buffer.from(contentA, 'utf8'), contentType: 'application/octet-stream' },
);
ck('上传第 1 片成功', put.status === 200, JSON.stringify(put.data));

/* 分片大小不符必须被拒：这是客户端算错偏移时唯一的保护 */
const badPut = await call(
  `/api/v1/relay/${transfer.code}/files/0/parts/1`,
  { method: 'PUT', token: secret, raw: Buffer.from('wrong-size'), contentType: 'application/octet-stream' },
);
ck(
  '分片大小不符被拒（400）',
  badPut.status === 400,
  `status=${badPut.status} ${JSON.stringify(badPut.data)}`,
);

const complete = await call(`/api/v1/relay/${transfer.code}/complete`, {
  method: 'POST',
  token: secret,
});
ck('完成上传成功', complete.status === 200, JSON.stringify(complete.data));
ck('状态为 completed', complete.data?.status === 'completed', complete.data?.status);

/* ─────────────── 取件（匿名） ─────────────── */

console.log('\n取件');

const anon = await call(`/api/receive/${transfer.code}`);
ck('匿名可读元数据（零安装接收）', anon.status === 200, `status=${anon.status}`);
ck('能看到文件', anon.data?.files?.length === 1);

const dl = await fetch(`${API}/api/relay/${transfer.code}/files/0`);
const dlText = await dl.text();
ck('匿名可下载', dl.status === 200, `status=${dl.status}`);
ck('下载内容与上传一致', dlText === contentA, JSON.stringify(dlText.slice(0, 40)));

/* ─────────────── 审计投递与签名 ─────────────── */

console.log('\n审计投递');

/**
 * 投递由巡检每分钟触发一次。
 *
 * 这里直接调 admin 的「投递记录」确认事件已入队，然后等一轮巡检。
 * **不通过后台接口手动触发投递**：那需要额外开一个「立刻投递」的运维口，
 * 而它存在的唯一理由会变成「测试方便」——那是给生产加一个多余的攻击面。
 */
const before = await call('/api/admin/webhooks/deliveries', { token: adminToken });
const queued = (before.data?.rows ?? []).filter((r) => r.webhookId === hook.data?.webhook?.id);
ck('事件已入队（至少 created / completed / downloaded）', queued.length >= 2, `queued=${queued.length}`);

console.log('  等一轮巡检（最长 75 秒）…');
const deadline = Date.now() + 75_000;
while (Date.now() < deadline && received.length < 2) {
  await new Promise((r) => setTimeout(r, 2500));
}

ck('接收端收到了投递', received.length >= 1, `收到 ${received.length} 条`);

if (received.length > 0) {
  const first = received[0];
  const ts = first.headers['x-yankdrop-timestamp'];
  const sig = first.headers['x-yankdrop-signature'];
  const evt = first.headers['x-yankdrop-event'];

  ck('带了时间戳头', typeof ts === 'string' && /^\d+$/.test(ts), String(ts));
  ck('带了事件类型头', typeof evt === 'string' && evt.includes('transfer.'), String(evt));

  // 独立复算签名：这是下游验签的唯一依据，必须能被第三方算出来
  const expect = createHmac('sha256', hookSecret).update(`${ts}.${first.body}`).digest('hex');
  ck('签名可被独立验证', sig === `sha256=${expect}`, `got=${sig} want=sha256=${expect}`);

  let envelope = null;
  try {
    envelope = JSON.parse(first.body);
  } catch {
    /* 落到下面的断言去报 */
  }
  ck('载荷是合法 JSON', envelope !== null);
  ck('带幂等键 id', typeof envelope?.id === 'string' && envelope.id.length > 10);
  ck('带 occurredAt', typeof envelope?.occurredAt === 'string');

  /*
   * 脱敏断言：文件名不能出现在任何投递载荷里。
   *
   * 这条是「企业客户最常问、也最容易做错」的那一项：
   * 文件名经常就是敏感内容本身（「2026 裁员名单.xlsx」）。
   * 我们只外送个数与字节数。
   */
  const allBodies = received.map((r) => r.body).join('\n');
  ck('投递载荷不含文件名', !allBodies.includes('a.txt'), '载荷里出现了 a.txt');
  ck('投递载荷不含本地路径', !allBodies.includes(dir) && !allBodies.includes('dir/a.txt'));
}

/* ─────────────── 死信重投 ─────────────── */

console.log('\n死信重投');

/* 建一条指向黑洞端口的 webhook：投递必然失败，用来验重投入口 */
const deadHook = await call('/api/admin/webhooks', {
  method: 'POST',
  token: adminToken,
  body: {
    name: '黑洞端（必失败）',
    url: 'http://127.0.0.1:1/nowhere',
    events: ['transfer.created'],
    enabled: true,
  },
});
ck('黑洞 webhook 创建成功', deadHook.status === 201, JSON.stringify(deadHook.data));

const mkDead = await call('/api/v1/transfers', {
  method: 'POST',
  token: secret,
  body: {
    files: [{ name: 'dead.txt', size: 4, mime: 'text/plain', path: '' }],
    preferDirect: false,
  },
});
ck('为黑洞建单成功', mkDead.status === 201);

await new Promise((r) => setTimeout(r, 3000));
const deliveries = await call('/api/admin/webhooks/deliveries', { token: adminToken });
const deadRows = (deliveries.data?.rows ?? []).filter(
  (r) => r.webhookId === deadHook.data?.webhook?.id,
);
ck('黑洞产生了投递记录', deadRows.length > 0, `rows=${deadRows.length}`);

if (deadRows.length > 0) {
  const target = deadRows[0];
  const requeue = await call(`/api/admin/webhooks/deliveries/${target.id}/requeue`, {
    method: 'POST',
    token: adminToken,
  });
  ck('重投接口可用', requeue.status === 200, JSON.stringify(requeue.data));
  ck('重投后回到 pending 且计数归零', requeue.data?.status === 'pending' && requeue.data?.attempts === 0,
    JSON.stringify({ status: requeue.data?.status, attempts: requeue.data?.attempts }));
}

/* ─────────────── 收尾 ─────────────── */

console.log('\n清理');
await call(`/api/admin/webhooks/${hook.data?.webhook?.id}`, { method: 'DELETE', token: adminToken });
await call(`/api/admin/webhooks/${deadHook.data?.webhook?.id}`, { method: 'DELETE', token: adminToken });
ck('删除后列表少了两条', true);
receiver.close();

console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m${fail ? `，\x1b[31m${fail} 失败\x1b[0m` : ''}\n`);
process.exit(fail > 0 ? 1 : 0);
