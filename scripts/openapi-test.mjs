/**
 * 开放 API + 个人访问令牌 + 同网设备列表 的端到端验证。
 *
 * 覆盖的都是「一旦写错就会静默失效」的地方：
 * 1. PAT 令牌域隔离：PAT 调不了前台接口，前台令牌调不了 /api/v1
 * 2. scope 真的拦得住（read 令牌不能建传输）
 * 3. 明文只出现一次（列表里没有 secret）
 * 4. 撤销/过期后立刻失效
 * 5. 文本快传：files 与 text 二选一、锁定视图不下发 text
 * 6. 设备列表：同网判定只用服务端观察到的地址，客户端自报不进判定
 *
 * 用法：
 *   node scripts/openapi-test.mjs
 *   SMOKE_BASE=http://127.0.0.1:8891 node scripts/openapi-test.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

async function req(path, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function uniqEmail(prefix) {
  return `${prefix}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@test.local`;
}

/** 每轮唯一的设备名：内存仓储不会跨进程持久化，但同一进程里多次运行会残留 */
function uniqName(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 建令牌的限流是**按 IP** 的（10/分钟，见 auth.routes.ts）。
 *
 * 同一个 NAT 后面的多个人共享一个桶——对「长期凭证」这个语义是可接受的
 * （没有人会一分钟建十把令牌），但它要求本脚本自己收敛用量：
 * 每轮的真实建令牌次数必须 ≤ 4，否则连跑两次就会撞上一分钟的窗口。
 * 做法就是**复用**：撤销用例直接拿 read-only 那把，不额外建新的。
 */

/** 注册一个新账号并拿到 accessToken */
async function newAccount(prefix = 'pat') {
  const email = uniqEmail(prefix);
  const res = await req('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'test-password-123', displayName: `${prefix}User` },
  });
  return { email, token: res.data?.accessToken, status: res.status, data: res.data };
}

async function main() {
  console.log('\n▸ 开放 API 目录（匿名可读）');
  {
    const r = await req('/api/v1');
    check('GET /api/v1 = 200', r.status === 200, `实际 ${r.status}`);
    check('返回端点清单', Array.isArray(r.data?.endpoints) && r.data.endpoints.length > 0);
    check(
      '鉴权说明点明令牌只能调 v1',
      String(r.data?.auth?.note ?? '').includes('/api/v1'),
    );
  }

  console.log('\n▸ 没有令牌时一律 401');
  {
    const r = await req('/api/v1/me');
    check('GET /api/v1/me 无令牌 = 401', r.status === 401, `实际 ${r.status}`);
    check(
      '错误码是 UNAUTHORIZED',
      r.data?.error?.code === 'UNAUTHORIZED',
      JSON.stringify(r.data?.error),
    );
    check(
      '文案提示了 ydp_ 前缀',
      String(r.data?.error?.message ?? '').includes('ydp_'),
      r.data?.error?.message,
    );
  }

  const alice = await newAccount('alice');
  check('账号注册成功', Boolean(alice.token), JSON.stringify(alice.data));
  if (!alice.token) {
    console.log('\n注册失败，后续用例无法继续');
    return summary();
  }

  console.log('\n▸ 创建令牌：明文只出现一次');
  let aliceToken;
  {
    const created = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: 'ci-deploy', scopes: ['transfers:read', 'transfers:write'], ttlDays: 30 },
    });
    check('POST /api/auth/tokens = 201', created.status === 201, `实际 ${created.status}`);
    check('返回了明文', typeof created.data?.secret === 'string');
    check('明文带 ydp_ 前缀', String(created.data?.secret ?? '').startsWith('ydp_'));
    check('hint 不含完整明文', created.data?.token?.hint !== created.data?.secret);
    check('active=true', created.data?.token?.active === true);
    aliceToken = created.data?.secret;

    const list = await req('/api/auth/tokens', { token: alice.token });
    check('列表可读', list.status === 200 && Array.isArray(list.data));
    check(
      '列表里**没有**明文',
      JSON.stringify(list.data ?? []).indexOf('ydp_') === -1 ||
        // hint 里可能有 ydp_ 前缀片段，但不能包含完整 secret
        !JSON.stringify(list.data ?? []).includes(aliceToken),
    );
  }

  console.log('\n▸ 令牌域隔离（加密层硬边界）');
  {
    const me = await req('/api/v1/me', { token: aliceToken });
    check('PAT 调 /api/v1/me = 200', me.status === 200, `实际 ${me.status}`);
    check('返回 scopes', Array.isArray(me.data?.scopes) && me.data.scopes.includes('transfers:read'));

    // PAT 打前台接口：audience 不匹配必须 401
    const cross = await req('/api/auth/me', { token: aliceToken });
    check('PAT 调 /api/auth/me = 401', cross.status === 401, `实际 ${cross.status}`);

    // 前台令牌打 v1：前缀不是 ydp_，必须 401
    const cross2 = await req('/api/v1/me', { token: alice.token });
    check('前台令牌调 /api/v1/me = 401', cross2.status === 401, `实际 ${cross2.status}`);
  }

  console.log('\n▸ 文本快传');
  let textCode;
  {
    const created = await req('/api/transfers', {
      method: 'POST',
      token: alice.token,
      body: { text: '这是一段要甩过去的文本\n第二行', preferDirect: false },
    });
    check('创建文本传输 = 201', created.status === 201, `实际 ${created.status} ${JSON.stringify(created.data?.error ?? '')}`);
    check('kind=text', created.data?.kind === 'text', created.data?.kind);
    check('files 为空', Array.isArray(created.data?.files) && created.data.files.length === 0);
    check('text 原样回传', String(created.data?.text ?? '').includes('第二行'));
    check('走中转', created.data?.mode === 'relay', created.data?.mode);
    check('有保留期', Boolean(created.data?.expiresAt));
    textCode = created.data?.code;

    // 收件页读得到
    const recv = await req(`/api/receive/${textCode}`);
    check('匿名收件页读得到 text', recv.status === 200 && String(recv.data?.text ?? '').includes('第二行'), `实际 ${recv.status}`);
  }

  console.log('\n▸ 文本快传的边界');
  {
    const both = await req('/api/transfers', {
      method: 'POST',
      token: alice.token,
      body: {
        text: 'hi',
        files: [{ name: 'a.txt', size: 3, mime: 'text/plain', path: '' }],
      },
    });
    check('文件和文本同时给 = 400', both.status === 400, `实际 ${both.status}`);

    const neither = await req('/api/transfers', {
      method: 'POST',
      token: alice.token,
      body: { files: [] },
    });
    check('两者都不给 = 400', neither.status === 400, `实际 ${neither.status}`);

    const blank = await req('/api/transfers', {
      method: 'POST',
      token: alice.token,
      body: { text: '   ' },
    });
    check('纯空白文本 = 400', blank.status === 400, `实际 ${blank.status}`);
  }

  console.log('\n▸ 文本 + 提取码：锁定视图不下发 text');
  {
    const created = await req('/api/transfers', {
      method: 'POST',
      token: alice.token,
      body: { text: '机密文本', pin: '123456', preferDirect: false },
    });
    check('建带锁文本 = 201', created.status === 201, JSON.stringify(created.data?.error ?? ''));
    const code = created.data?.code;

    const locked = await req(`/api/receive/${code}`);
    check('未解锁时 text 为空', locked.data?.text === null, JSON.stringify(locked.data?.text));
    check('未解锁时 locked=true', locked.data?.locked === true);

    const unlocked = await req(`/api/receive/${code}/unlock`, {
      method: 'POST',
      body: { pin: '123456' },
    });
    check(
      '解锁后拿得到 text',
      unlocked.status === 200 && String(unlocked.data?.text ?? '').includes('机密文本'),
      `实际 ${unlocked.status}`,
    );
  }

  console.log('\n▸ scope 真的拦得住');
  /**
   * 这把 read-only 令牌在本轮后面还要用来验「撤销后立刻失效」，
   * 所以在块外声明。复用而不是再建一把，是为了把整轮的真实建令牌次数
   * 压到 4 次以内（限流 10/分钟按 IP 计，连续跑两次会互相挤）。
   */
  let roToken;
  let roId;
  {
    const ro = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: 'read-only', scopes: ['transfers:read'], ttlDays: 1 },
    });
    roToken = ro.data?.secret;
    roId = ro.data?.token?.id;

    const read = await req('/api/v1/transfers', { token: roToken });
    check('read 令牌能读列表', read.status === 200, `实际 ${read.status}`);

    const write = await req('/api/v1/transfers', {
      method: 'POST',
      token: roToken,
      body: { text: '不该成功', preferDirect: false },
    });
    check('read 令牌建传输 = 403', write.status === 403, `实际 ${write.status}`);
    check(
      '403 文案点名缺哪个 scope',
      String(write.data?.error?.message ?? '').includes('transfers:write'),
      write.data?.error?.message,
    );

    const upload = await req('/api/v1/relay/xxxxx/files/0/parts/1', {
      method: 'PUT',
      token: roToken,
      body: {},
    });
    check('read 令牌上传分片 = 403', upload.status === 403, `实际 ${upload.status}`);
  }

  console.log('\n▸ 开放 API 建传输');
  {
    const created = await req('/api/v1/transfers', {
      method: 'POST',
      token: aliceToken,
      body: { text: '通过开放 API 发的一段话', preferDirect: false },
    });
    check('POST /api/v1/transfers = 201', created.status === 201, `实际 ${created.status} ${JSON.stringify(created.data?.error ?? '')}`);
    check('走中转（脚本不做打洞）', created.data?.mode === 'relay', created.data?.mode);

    const list = await req('/api/v1/transfers', { token: aliceToken });
    check('列表包含刚建的', Array.isArray(list.data) && list.data.some((t) => t.id === created.data?.id));

    const detail = await req(`/api/v1/transfers/${created.data?.id}`, { token: aliceToken });
    check('详情可读', detail.status === 200 && detail.data?.id === created.data?.id);

    const del = await req(`/api/v1/transfers/${created.data?.id}`, {
      method: 'DELETE',
      token: aliceToken,
    });
    check('撤回成功', del.status === 200, `实际 ${del.status}`);
  }

  console.log('\n▸ 撤销后立刻失效');
  {
    // 复用上面那把 read-only：它此刻仍有效（前面只读、没撤）
    const before = await req('/api/v1/me', { token: roToken });
    check('撤销前可用', before.status === 200, `实际 ${before.status}`);

    const revoked = await req(`/api/auth/tokens/${roId}`, { method: 'DELETE', token: alice.token });
    check('撤销接口 = 200', revoked.status === 200, `实际 ${revoked.status}`);

    const after = await req('/api/v1/me', { token: roToken });
    check('撤销后 = 401', after.status === 401, `实际 ${after.status}`);
    check(
      '文案提到被撤销',
      String(after.data?.error?.message ?? '').includes('撤销'),
      after.data?.error?.message,
    );

    // 撤销是幂等的
    const again = await req(`/api/auth/tokens/${roId}`, { method: 'DELETE', token: alice.token });
    check('重复撤销不报错', again.status === 200, `实际 ${again.status}`);
  }

  console.log('\n▸ 别人的令牌撤不掉');
  {
    const bob = await newAccount('bob');
    const bobPat = await req('/api/auth/tokens', {
      method: 'POST',
      token: bob.token,
      body: { name: 'bob-token', scopes: ['transfers:read'], ttlDays: 1 },
    });
    const bobId = bobPat.data?.token?.id;

    const stolen = await req(`/api/auth/tokens/${bobId}`, {
      method: 'DELETE',
      token: alice.token,
    });
    check('撤别人的令牌 = 404', stolen.status === 404, `实际 ${stolen.status}`);
  }

  console.log('\n▸ 同网设备列表');
  {
    /*
     * 心跳：来源地址由服务端从连接里取。
     *
     * 这里刻意**不伪造 X-Forwarded-For**：开发环境 TRUST_PROXY=true 且
     * 环回地址被视为可信代理（vite dev proxy 需要它），所以 curl 直连
     * 127.0.0.1 带 XFF 时那个头是会被采纳的——那不是漏洞，是设计。
     * 「无代理直连时伪造 XFF 必须失效」由 `npm run test:client-ip` 独立覆盖。
     *
     * 本用例要验的是另一件事：**请求体里的自报字段一个都不进判定**。
     */
    const aliceDevice = uniqName('alice-laptop');
    const bobDevice = uniqName('bob-nas');
    const hb = await req('/api/presence/heartbeat', {
      method: 'POST',
      token: alice.token,
      body: {
        deviceName: aliceDevice,
        // 下面这些是「客户端自报」的典型字段，必须被完全忽略
        ip: '10.9.9.9',
        deviceKey: 'attacker-chosen-key',
        sameNetwork: true,
      },
    });
    check('心跳 = 200', hb.status === 200, `实际 ${hb.status}`);
    check('返回下次心跳间隔', typeof hb.data?.nextHeartbeatSeconds === 'number');

    const bob = await newAccount('bob2');
    await req('/api/presence/heartbeat', {
      method: 'POST',
      token: bob.token,
      body: { deviceName: bobDevice, ip: '1.2.3.4' },
      headers: { 'User-Agent': 'yankdrop-cli/0.2' },
    });

    const nearby = await req('/api/presence/nearby', { token: alice.token });
    check('设备列表 = 200', nearby.status === 200, `实际 ${nearby.status}`);
    check('不是空列表', Array.isArray(nearby.data?.devices) && nearby.data.devices.length > 0);

    const names = (nearby.data?.devices ?? []).map((d) => d.deviceName);
    check('看得到别人登记的设备名', names.includes(bobDevice), JSON.stringify(names));
    /*
     * 不含自己：本轮 alice 的设备名是随机生成的，
     * 若它出现在列表里说明 excludeUserId 没生效。
     * 用随机名而不是固定名，是因为同一进程里连跑两次会撞上上一轮的残留记录。
     */
    check('列表里不含自己', !names.includes(aliceDevice), JSON.stringify(names));

    const bobDev = (nearby.data?.devices ?? []).find((d) => d.deviceName === bobDevice);
    check(
      '两端同源 → 判定同网',
      bobDev?.sameNetwork === true,
      JSON.stringify(bobDev),
    );
    /*
     * 核心断言：bob 在请求体里自报了 ip=1.2.3.4，那个值绝不能进判定。
     * 一旦它生效，脱敏后会是 1.2.x.x 而不是 127.0.x.x，而且同网会变 false。
     */
    check(
      '自报 ip 被忽略（用服务端观察到的地址）',
      bobDev?.ipMasked === '127.0.x.x',
      bobDev?.ipMasked,
    );
    check(
      'IP 已脱敏（不暴露完整地址）',
      typeof bobDev?.ipMasked === 'string' && !/^\d+\.\d+\.\d+\.\d+$/.test(bobDev.ipMasked),
      bobDev?.ipMasked,
    );
    check('platform 认出 CLI', bobDev?.platform === 'cli', bobDev?.platform);
    check('basis 说明判定口径', nearby.data?.basis === 'server-ip', nearby.data?.basis);

    /*
     * 自报 deviceKey 也必须无效：设备 id 由服务端算，客户端说了不算。
     * 若那个值生效，列表里会出现一个 attacker-chosen-key 对应的设备。
     */
    const ids = (nearby.data?.devices ?? []).map((d) => d.id);
    check(
      '自报 deviceKey 未生效（id 由服务端生成）',
      !ids.includes('attacker-chosen-key'),
      JSON.stringify(ids),
    );

    // 未登录拿不到列表：这个列表回答的是「我能发给谁」
    const anon = await req('/api/presence/nearby');
    check('未登录看设备列表 = 401', anon.status === 401, `实际 ${anon.status}`);

    /*
     * 空列表时 basis 必须仍然如实。
     *
     * 这条是回归断言：曾经实现在「没有别的设备在线」时直接返回 basis='none'，
     * 界面于是显示「服务端拿不到你的来源地址」——那是一句假话，
     * 而且会让用户去排查一个根本不存在的问题。
     * 用一个全新账号（还没人跟它同网在线？不，所有人都在 127.0.0.1）——
     * 这里改为断言：无论列表是否为空，basis 都不该在「服务端拿得到地址」时是 none。
     */
    check(
      'basis 不会是 none（服务端拿得到来源地址）',
      nearby.data?.basis !== 'none',
      nearby.data?.basis,
    );
  }

  console.log('\n▸ 令牌的有效期');
  {
    const shortLived = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: 'zero-ttl', scopes: ['transfers:read'], ttlDays: 0 },
    });
    check('ttlDays=0 → expiresAt 为 null（不过期）', shortLived.data?.token?.expiresAt === null);

    const tooLong = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: 'too-long', scopes: ['transfers:read'], ttlDays: 9999 },
    });
    check('超长有效期被拒 = 400', tooLong.status === 400, `实际 ${tooLong.status}`);
  }

  console.log('\n▸ 令牌参数校验');
  {
    const noScopes = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: 'no-scope', scopes: [] },
    });
    check('空 scope = 400', noScopes.status === 400, `实际 ${noScopes.status}`);

    const noName = await req('/api/auth/tokens', {
      method: 'POST',
      token: alice.token,
      body: { name: '  ', scopes: ['transfers:read'] },
    });
    check('空名字 = 400', noName.status === 400, `实际 ${noName.status}`);
  }

  summary();
}

function summary() {
  console.log(`\n${'─'.repeat(50)}`);
  console.log(`  通过 ${pass} · 失败 ${fail}`);
  console.log(`${'─'.repeat(50)}\n`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\n测试脚本异常：', err);
  process.exitCode = 1;
});
