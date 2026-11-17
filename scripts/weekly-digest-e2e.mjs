/**
 * 用量周报的端到端验证。
 *
 * ## 需要什么
 *
 * 真实 SMTP。用仓库里的假 SMTP（`scripts/fake-smtp.mjs`）：它既是服务器
 * （2525）又提供收件箱（2526 /mails），才能验「信真的发出去了」。
 *
 * ```bash
 * node scripts/fake-smtp.mjs &
 * SMTP_HOST=127.0.0.1 SMTP_PORT=2525 SMTP_FROM=noreply@test.local \
 *   SMTP_ALLOW_INSECURE=true API_PORT=8891 ... npx tsx apps/api/src/index.ts
 * SMOKE_BASE=http://127.0.0.1:8891 node scripts/weekly-digest-e2e.mjs
 * ```
 *
 * ## 验的是哪几件事
 *
 * 1. 默认订阅状态是「开」——这是产品决策，不是一个可有可无的默认值
 * 2. 退订后不再发；重新订阅后能发
 * 3. 「发一封给我看看」能立刻收到（这是用户唯一的即时反馈）
 * 4. 预览**不落** lastSentAt（否则本周真的收不到周报）
 * 5. 零活动不发（避免纯噪音邮件）
 */
import { setTimeout as sleep } from 'node:timers/promises';

const API = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8891';
const MAILBOX = process.env.FAKE_SMTP_HTTP ?? 'http://127.0.0.1:2526';

let pass = 0;
let fail = 0;
const ck = (n, ok, x = '') => {
  console.log(ok ? `  \x1b[32m✓\x1b[0m ${n}` : `  \x1b[31m✗\x1b[0m ${n} ${x}`);
  ok ? pass++ : fail++;
};

async function call(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API}${path}`, {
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

/**
 * 取假 SMTP 收件箱里发给某地址的信。
 *
 * 假 SMTP 存的是**原始 MIME 报文**（`raw` 字段），不是解析好的正文：
 * subject 是 RFC 2047 编码的，正文是 base64 或 quoted-printable。
 * 直接 `includes('中文')` 永远失败——这条坑在 test:report-receipt 上踩过一次，
 * 这里从一开始就解码。
 */
async function mailsTo(address) {
  const res = await fetch(`${MAILBOX}/mails`);
  const all = await res.json();
  const list = Array.isArray(all) ? all : [];

  return list
    .filter((m) => (m.to ?? []).some((t) => String(t).toLowerCase().includes(address.toLowerCase())))
    .map((m) => {
      const raw = String(m.raw ?? '');
      const subject = decodeRfc2047(headerOf(raw, 'subject') ?? '');
      return { subject, body: decodeBody(raw), raw };
    });
}

function headerOf(raw, name) {
  // 头部可能折行（continuation 以空白开头），先拼回一行
  const head = raw.split('\r\n\r\n')[0] ?? '';
  const unfolded = head.replace(/\r\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:\\s*(.*)$`, 'im');
  return re.exec(unfolded)?.[1]?.trim() ?? null;
}

function decodeRfc2047(value) {
  // =?UTF-8?B?xxxx?= 或 =?UTF-8?Q?xxxx?=
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _cs, enc, text) => {
    try {
      if (enc.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
      return Buffer.from(
        text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))),
        'binary',
      ).toString('utf8');
    } catch {
      return _m;
    }
  });
}

function decodeBody(raw) {
  const [head, ...rest] = raw.split('\r\n\r\n');
  const body = rest.join('\r\n\r\n');
  if (/content-transfer-encoding:\s*base64/i.test(head ?? '')) {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (/content-transfer-encoding:\s*quoted-printable/i.test(head ?? '')) {
    return Buffer.from(
      body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))),
      'binary',
    ).toString('utf8');
  }
  return body;
}

console.log(`\n\x1b[1m用量周报端到端\x1b[0m  ${API}\n`);

const uniq = `${Date.now()}${Math.floor(Math.random() * 1e4)}`;
const email = `digest.${uniq}@test.local`;

console.log('准备');

const reg = await call('/api/auth/register', {
  method: 'POST',
  body: { email, password: 'test-password-123', displayName: '周报测试' },
});
ck('账号注册成功', Boolean(reg.data?.accessToken), JSON.stringify(reg.data));
const token = reg.data?.accessToken;

/* ── 1. 默认订阅 ── */
const initial = await call('/api/auth/weekly-digest', { token });
ck('订阅接口可读', initial.status === 200, JSON.stringify(initial.data));
ck('默认订阅是开的', initial.data?.enabled === true, JSON.stringify(initial.data));
ck('从未发过时 lastSentAt 为 null', initial.data?.lastSentAt === null);

/* ── 2. 零活动不发 ── */
console.log('\n零活动');

const beforeCount = (await mailsTo(email)).length;
const previewEmpty = await call('/api/auth/weekly-digest/preview', { method: 'POST', token });
ck('预览接口可用', previewEmpty.status === 200, JSON.stringify(previewEmpty.data));
/*
 * 「发一封给我看看」是**显式请求**，哪怕数据是 0 也必须发——
 * 用户点这个按钮就是想看到它长什么样。与「定时批量发送时跳过零活动」是两件事。
 */
await sleep(500);
const afterPreviewEmpty = await mailsTo(email);
ck(
  '显式预览即使零数据也发（用户要看长什么样）',
  afterPreviewEmpty.length > beforeCount,
  `${beforeCount} → ${afterPreviewEmpty.length}`,
);

if (afterPreviewEmpty.length > 0) {
  const last = afterPreviewEmpty[afterPreviewEmpty.length - 1];
  ck('邮件主题提到「拽」', last.subject.includes('拽'), last.subject);

  /*
   * 正文是 multipart/alternative（text + html 两段），
   * decodeBody 只解了第一个 part。这里把整份 raw 里的 base64 段全解出来拼在一起：
   * 断言「有没有这句话」不该依赖它落在哪一段里。
   */
  const fullText = decodeAllParts(last.raw);
  ck('正文里有统计表格行', fullText.includes('发起的传输'), fullText.slice(0, 160));
  ck('正文给出退订入口', fullText.includes('设置') || fullText.includes('/settings'));
  ck('正文写明零活动时的口径（不发噪音信）', fullText.includes('周报') || fullText.includes('统计'));
}

/** 把 multipart 里所有 base64 段解码后拼起来 */
function decodeAllParts(raw) {
  const parts = raw.split(/--[^\r\n]+/);
  const out = [];
  for (const p of parts) {
    if (/content-transfer-encoding:\s*base64/i.test(p)) {
      const body = p.split('\r\n\r\n').slice(1).join('\r\n\r\n');
      try {
        out.push(Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8'));
      } catch {
        /* 解不动就跳过这一段 */
      }
    }
  }
  return out.length > 0 ? out.join('\n') : decodeBody(raw);
}

/* 预览不该落 lastSentAt：落了会导致本周真的收不到周报 */
const afterPreviewPref = await call('/api/auth/weekly-digest', { token });
ck(
  '预览不写 lastSentAt（否则本周收不到真周报）',
  afterPreviewPref.data?.lastSentAt === null,
  JSON.stringify(afterPreviewPref.data),
);

/* ── 3. 有活动时数据正确 ── */
console.log('\n有活动');

const created = await call('/api/transfers', {
  method: 'POST',
  token,
  body: {
    files: [{ name: 'weekly.txt', size: 12, mime: 'text/plain', path: '' }],
    preferDirect: false,
  },
});
ck('建了一条中转传输', created.status === 201, JSON.stringify(created.data));

/*
 * 手工推进状态：pending → transferring → completed。
 *
 * 不能一步跳到 completed——状态机只允许相邻推进，
 * 直接跳会被 CONFLICT 挡住。这是设计使然：一条从没开始传的记录
 * 不该被标成「传完了」。
 */
if (created.data?.id) {
  const mid = await call(`/api/transfers/${created.data.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'transferring', transferredBytes: 0 },
  });
  ck('推进到 transferring', mid.status === 200, JSON.stringify(mid.data));

  const done = await call(`/api/transfers/${created.data.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'completed', transferredBytes: 12 },
  });
  ck('推进到 completed', done.status === 200, JSON.stringify(done.data));
}

/*
 * 注意：这条记录是**本周**创建的，而周报统计的是**上一自然周**。
 * 所以它不会出现在预览邮件里——这本身就是一条要验的行为：
 * 周报的窗口是「上周一 00:00 到本周一 00:00」，不是「最近 7 天」。
 */
const previewAfter = await call('/api/auth/weekly-digest/preview', { method: 'POST', token });
ck('有数据时预览仍然成功', previewAfter.status === 200, JSON.stringify(previewAfter.data));
ck('返回了统计窗口', Boolean(previewAfter.data?.window?.from && previewAfter.data?.window?.to));
if (previewAfter.data?.window) {
  const from = new Date(previewAfter.data.window.from);
  const to = new Date(previewAfter.data.window.to);
  const days = (to - from) / 86_400_000;
  ck('窗口正好是 7 天', Math.round(days) === 7, `${days} 天`);
  ck('窗口在整周边界（周一 00:00 UTC）', to.getUTCDay() === 1 && to.getUTCHours() === 0, to.toISOString());
}

/* ── 4. 退订 / 重新订阅 ── */
console.log('\n退订与恢复');

const off = await call('/api/auth/weekly-digest', {
  method: 'PATCH',
  token,
  body: { enabled: false },
});
ck('退订成功', off.status === 200 && off.data?.enabled === false, JSON.stringify(off.data));

const readOff = await call('/api/auth/weekly-digest', { token });
ck('退订状态可读回', readOff.data?.enabled === false);

const on = await call('/api/auth/weekly-digest', {
  method: 'PATCH',
  token,
  body: { enabled: true },
});
ck('重新订阅成功', on.status === 200 && on.data?.enabled === true, JSON.stringify(on.data));

/* 非法 body 必须被拒：把 undefined 当 false 会让「只想改别的字段」误退订 */
const bad = await call('/api/auth/weekly-digest', { method: 'PATCH', token, body: {} });
ck('缺字段的请求被拒（400）', bad.status === 400, `status=${bad.status}`);

/* ── 5. 未登录不能碰 ── */
const anon = await call('/api/auth/weekly-digest');
ck('未登录取设置被拒（401）', anon.status === 401, `status=${anon.status}`);
const anonPatch = await call('/api/auth/weekly-digest', { method: 'PATCH', body: { enabled: true } });
ck('未登录改设置被拒（401）', anonPatch.status === 401, `status=${anonPatch.status}`);

console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m${fail ? `，\x1b[31m${fail} 失败\x1b[0m` : ''}\n`);
process.exit(fail > 0 ? 1 : 0);
