/**
 * 首页公告 / 广告位接口冒烟。
 *
 * 覆盖的不是「接口能返回 200」，而是那些**一旦写错就只能靠人眼发现**的语义：
 *
 * 1. 匿名可读（首屏不能要求登录才能看到通知）
 * 2. HTML 净化：script / 事件属性 / javascript: 必须被剔除（这是 XSS 面）
 * 3. 跨字段校验：图片形态没有图必须被拒（单字段校验挡不住）
 * 4. 排期过滤：未开始 / 已结束 / 停用都不许出现在公开接口
 * 5. 图片上传的魔数校验：声明 image/png 但内容是 HTML 时必须拒
 * 6. 后台令牌与前台令牌互不相通（沿用既有的域隔离原则）
 *
 * 运行前：
 *   ADMIN_EMAIL=admin@test.local ADMIN_PASSWORD=test-admin-password-123 \
 *   API_PORT=8899 npm run dev:api   （在 apps/api 下）
 *   SMOKE_BASE=http://127.0.0.1:8899 node scripts/banner-smoke.mjs
 */
const BASE = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8899';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@test.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin-password-123';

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

async function req(path, { method = 'GET', body, token, contentType, rawBody } = {}) {
  /**
   * 429 自动退避重试一次。
   *
   * 为什么需要：脚本会在一分钟内连发十几次写请求，而后台的创建限流是 30/分钟
   * ——那是**防滥用**的闸门，不该为了测试把它调宽（调宽就等于把线上保护也放宽了）。
   * 这里退让一次，让断言真正打到业务校验而不是撞在限流上；
   * 若重试后仍是 429，就如实失败，不掩盖问题。
   */
  const send = async () => {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (contentType) headers['Content-Type'] = contentType;
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };

  let out = await send();
  if (out.status === 429) {
    // 限流窗口是 1 分钟，等 3 秒足够让脚本的突发请求分散开
    await new Promise((r) => setTimeout(r, 3000));
    out = await send();
  }
  return out;
}

/** 1×1 PNG（带正确魔数，用来验证上传路径） */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function adminToken() {
  const r = await req('/api/admin/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (r.status !== 200) throw new Error(`后台登录失败：${r.status} ${JSON.stringify(r.data)}`);
  // 注意字段名是 token 而不是 accessToken：后台没有刷新令牌，所以不叫 access*
  if (!r.data?.token) throw new Error(`登录响应缺少 token：${JSON.stringify(r.data)}`);
  return r.data.token;
}

async function main() {
  console.log('\n▸ 公开读接口');
  {
    // 不需要任何令牌
    const r = await req('/api/site/banners');
    check('匿名可读', r.status === 200, `${r.status} ${JSON.stringify(r.data)}`);
    check('返回 notice 数组', Array.isArray(r.data?.notice), JSON.stringify(r.data));
    check('返回 promo 数组', Array.isArray(r.data?.promo));
    check(
      '带 must-revalidate（改完能立刻生效）',
      /must-revalidate/.test(String(r.headers.get('cache-control') ?? '')),
      String(r.headers.get('cache-control')),
    );
  }

  const token = await adminToken();
  const created = [];

  console.log('\n▸ 后台鉴权隔离');
  {
    const r = await req('/api/admin/banners');
    check('无令牌 401', r.status === 401, String(r.status));
  }

  console.log('\n▸ 新建：纯文字公告');
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'notice', format: 'text', body: '今晚 22:00 维护', tone: 'warning' },
    });
    check('创建成功 201', r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
    check('状态是展示中', r.data?.state === 'live', r.data?.state);
    check('未开始/未结束时 startsAt 为 null', r.data?.startsAt === null);
    if (r.data?.id) created.push(r.data.id);
  }

  console.log('\n▸ 纯文字形态：标签必须不解析');
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'notice', format: 'text', body: '<b>粗体</b> 与 <script>alert(1)</script>' },
    });
    check('创建成功', r.status === 201, JSON.stringify(r.data));
    check(
      '标签被剥成纯文本',
      typeof r.data?.body === 'string' &&
        !r.data.body.includes('<b>') &&
        !r.data.body.includes('<script'),
      JSON.stringify(r.data?.body),
    );
    check('文字内容保留', /粗体/.test(r.data?.body ?? ''), r.data?.body);
    if (r.data?.id) created.push(r.data.id);
  }

  console.log('\n▸ 富文本形态：净化白名单');
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'promo',
        format: 'html',
        body:
          '<p>保留<strong>加粗</strong></p>' +
          '<script>alert(1)</script>' +
          '<a href="javascript:alert(2)">坏链接</a>' +
          '<a href="https://ok.example.com" onclick="evil()">好链接</a>' +
          '<img src=x onerror=alert(3)>' +
          '<iframe src="https://evil"></iframe>',
      },
    });
    check('创建成功', r.status === 201, JSON.stringify(r.data));
    const body = String(r.data?.body ?? '');
    check('保留 <strong>', body.includes('<strong>'), body);
    check('剔除 <script>', !body.includes('<script'), body);
    check('剔除 javascript: 协议', !body.includes('javascript:'), body);
    check('剔除事件属性 onclick', !body.includes('onclick'), body);
    check('剔除 <img>（不在白名单）', !body.includes('<img'), body);
    check('剔除 <iframe>', !body.includes('<iframe'), body);
    check('保留合法 https 链接', body.includes('https://ok.example.com'), body);
    if (r.data?.id) created.push(r.data.id);
  }

  console.log('\n▸ 跨字段校验');
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'promo', format: 'image' },
    });
    check(
      '图片形态缺图被拒 400',
      r.status === 400,
      `${r.status} ${JSON.stringify(r.data)}`,
    );
    check('错误文案指明要图', /图片/.test(String(r.data?.error?.message ?? '')), JSON.stringify(r.data));
  }

  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'notice',
        format: 'text',
        body: '排期反了',
        startsAt: '2026-12-02T00:00:00.000Z',
        endsAt: '2026-12-01T00:00:00.000Z',
      },
    });
    check('结束早于开始被拒 400', r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'notice',
        format: 'text',
        body: '恶意跳转',
        linkUrl: 'javascript:alert(1)',
      },
    });
    check('javascript: 跳转地址被拒 400', r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'notice', format: 'text', body: '   ' },
    });
    check('空白正文被拒 400', r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  console.log('\n▸ 排期过滤（公开接口只看得到该看的）');
  let scheduledId = null;
  {
    // 未来的排期：状态应为 scheduled，且不出现在公开接口
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'notice',
        format: 'text',
        body: '未来才上线的公告',
        startsAt: new Date(Date.now() + 86400_000).toISOString(),
      },
    });
    check('创建成功', r.status === 201, JSON.stringify(r.data));
    check('状态为待开始', r.data?.state === 'scheduled', r.data?.state);
    scheduledId = r.data?.id ?? null;
    if (scheduledId) created.push(scheduledId);
  }

  let endedId = null;
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'notice',
        format: 'text',
        body: '已经结束的公告',
        endsAt: new Date(Date.now() - 3600_000).toISOString(),
      },
    });
    check('创建成功（允许只有结束时间）', r.status === 201, JSON.stringify(r.data));
    check('状态为已结束', r.data?.state === 'ended', r.data?.state);
    endedId = r.data?.id ?? null;
    if (endedId) created.push(endedId);
  }

  {
    const pub = await req('/api/site/banners');
    const noticeIds = (pub.data?.notice ?? []).map((b) => b.id);
    check('未开始的公告不对外', scheduledId ? !noticeIds.includes(scheduledId) : true, JSON.stringify(noticeIds));
    check('已结束的公告不对外', endedId ? !noticeIds.includes(endedId) : true, JSON.stringify(noticeIds));
    check('公开接口不泄露 createdBy', (pub.data?.notice ?? []).every((b) => !('createdBy' in b)));
    check('公开接口不泄露 enabled', (pub.data?.notice ?? []).every((b) => !('enabled' in b)));
  }

  console.log('\n▸ 停用与恢复');
  {
    const list = await req('/api/admin/banners?slot=notice', { token });
    const liveOne = (list.data ?? []).find((b) => b.state === 'live');
    check('列表里能找到一条展示中的', Boolean(liveOne), JSON.stringify(list.data?.map((b) => b.state)));

    if (liveOne) {
      const off = await req(`/api/admin/banners/${liveOne.id}`, {
        method: 'PATCH',
        token,
        body: { enabled: false },
      });
      check('停用成功', off.status === 200, `${off.status} ${JSON.stringify(off.data)}`);
      check('状态变为已停用', off.data?.state === 'disabled', off.data?.state);

      const pub = await req('/api/site/banners');
      const ids = (pub.data?.notice ?? []).map((b) => b.id);
      check('停用后不对外展示', !ids.includes(liveOne.id), JSON.stringify(ids));

      // 顺便验证「只改 enabled 不会顺手清掉别的字段」
      check('正文未被顺带清空', typeof off.data?.body === 'string' && off.data.body.length > 0, off.data?.body);
      check('基调未被顺带重置', off.data?.tone === liveOne.tone, `${off.data?.tone} vs ${liveOne.tone}`);
    }
  }

  console.log('\n▸ 图片上传');
  let assetUrl = null;
  {
    const r = await req('/api/admin/banners/upload?filename=dot.png', {
      method: 'POST',
      token,
      contentType: 'image/png',
      rawBody: TINY_PNG,
    });
    check('上传成功 201', r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
    check('返回站内相对路径', String(r.data?.url ?? '').startsWith('/api/site/assets/'), r.data?.url);
    check('返回字节数', r.data?.bytes === TINY_PNG.length, String(r.data?.bytes));
    assetUrl = r.data?.url ?? null;
  }

  if (assetUrl) {
    const img = await fetch(`${BASE}${assetUrl}`);
    check('图片可取回 200', img.status === 200, String(img.status));
    check('Content-Type 为 image/png', img.headers.get('content-type') === 'image/png', String(img.headers.get('content-type')));
    check('带 nosniff', img.headers.get('x-content-type-options') === 'nosniff', String(img.headers.get('x-content-type-options')));
    const bytes = Buffer.from(await img.arrayBuffer());
    check('字节与上传一致', bytes.equals(TINY_PNG), `len=${bytes.length} vs ${TINY_PNG.length}`);
  }

  console.log('\n▸ 上传的魔数校验（声明与实际必须一致）');
  {
    // 声明 PNG，内容却是 HTML —— 这是最典型的绕过尝试
    const r = await req('/api/admin/banners/upload', {
      method: 'POST',
      token,
      contentType: 'image/png',
      rawBody: Buffer.from('<html><script>alert(1)</script></html>'),
    });
    check('伪装成 PNG 的 HTML 被拒 400', r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);

    const r2 = await req('/api/admin/banners/upload', {
      method: 'POST',
      token,
      contentType: 'text/html',
      rawBody: Buffer.from('<html></html>'),
    });
    /**
     * 这里期望的是「被拒」，不锁定具体状态码：
     * 非图片 Content-Type 在 Fastify 的**解析层**就被挡掉了（415），
     * 比进到 handler 里的白名单判断更早。哪个更早不重要，
     * 重要的是它进不来——断言锁死 400 会把「更早拒绝」误报成回归。
     */
    check(
      '非图片 Content-Type 被拒（415/400 均可）',
      r2.status === 415 || r2.status === 400,
      `${r2.status} ${JSON.stringify(r2.data)}`,
    );

    const r3 = await req('/api/admin/banners/upload', {
      method: 'POST',
      token,
      contentType: 'image/svg+xml',
      rawBody: Buffer.from('<svg onload="alert(1)"></svg>'),
    });
    check(
      'SVG 被拒（可执行文档，未注册解析器）',
      r3.status === 415 || r3.status === 400,
      `${r3.status} ${JSON.stringify(r3.data)}`,
    );
  }

  console.log('\n▸ 图片形态完整链路');
  let imageBannerId = null;
  if (assetUrl) {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'promo',
        format: 'image',
        imageUrl: assetUrl,
        imageAlt: '测试图',
        body: '图片下方说明',
        linkUrl: 'https://example.com/promo',
        linkExternal: true,
      },
    });
    check('图片广告创建成功', r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
    check('图片地址保存正确', r.data?.imageUrl === assetUrl, r.data?.imageUrl);
    check('外链自动判为新标签', r.data?.linkExternal === true, String(r.data?.linkExternal));
    imageBannerId = r.data?.id ?? null;
    if (imageBannerId) created.push(imageBannerId);

    const pub = await req('/api/site/banners');
    const promo = (pub.data?.promo ?? []).find((b) => b.id === imageBannerId);
    check('图片广告出现在 promo 分组', Boolean(promo), JSON.stringify(pub.data?.promo?.map((b) => b.id)));
    check('图片广告不混进 notice', !(pub.data?.notice ?? []).some((b) => b.id === imageBannerId));
  }

  console.log('\n▸ 站内图片地址限制');
  {
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'promo', format: 'image', imageUrl: '/internal/admin/secret' },
    });
    check('任意站内路径被拒 400', r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  console.log('\n▸ 修改位置（公告条 ↔ 广告位）');
  if (imageBannerId) {
    const r = await req(`/api/admin/banners/${imageBannerId}`, {
      method: 'PATCH',
      token,
      body: { slot: 'notice' },
    });
    check('可改 slot', r.status === 200 && r.data?.slot === 'notice', `${r.status} ${r.data?.slot}`);
  }

  console.log('\n▸ 外链默认新标签打开（回归：曾被默认值吞掉推断）');
  {
    /**
     * 这条断言抓的是一个真实发生过的 bug：
     * CREATE_DEFAULTS 里写了 linkExternal:false，导致 normalizeFields
     * 永远看不到 undefined，「外链自动新标签」的推断被静默跳过——
     * 表现是外链在当前标签打开、把用户甩出站点，而接口返回 201 一切正常。
     */
    const r = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'promo',
        format: 'text',
        body: '外链推断测试',
        linkUrl: 'https://example.com/landing',
      },
    });
    check('创建成功', r.status === 201, JSON.stringify(r.data));
    check('外链自动 linkExternal=true', r.data?.linkExternal === true, String(r.data?.linkExternal));
    if (r.data?.id) created.push(r.data.id);

    const inner = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'promo', format: 'text', body: '站内链接测试', linkUrl: '/settings' },
    });
    check('站内路径自动 linkExternal=false', inner.data?.linkExternal === false, String(inner.data?.linkExternal));
    if (inner.data?.id) created.push(inner.data.id);

    // 显式覆盖仍然生效
    const forced = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: {
        slot: 'promo',
        format: 'text',
        body: '显式覆盖',
        linkUrl: 'https://example.com/x',
        linkExternal: false,
      },
    });
    check('显式 linkExternal 可覆盖推断', forced.data?.linkExternal === false, String(forced.data?.linkExternal));
    if (forced.data?.id) created.push(forced.data.id);
  }

  console.log('\n▸ 修改链接时会重新推断打开方式');
  {
    const made = await req('/api/admin/banners', {
      method: 'POST',
      token,
      body: { slot: 'promo', format: 'text', body: '站内→外链', linkUrl: '/settings' },
    });
    check('初始为站内（同标签）', made.data?.linkExternal === false, String(made.data?.linkExternal));
    const id = made.data?.id;
    if (id) {
      created.push(id);
      // 只改链接，不给 linkExternal：应重新推断成外链
      const changed = await req(`/api/admin/banners/${id}`, {
        method: 'PATCH',
        token,
        body: { linkUrl: 'https://example.com/moved' },
      });
      check(
        '链接改成外链后自动重新推断',
        changed.data?.linkExternal === true,
        String(changed.data?.linkExternal),
      );
    }
  }

  console.log('\n▸ 删除');
  {
    const target = created[0];
    if (target) {
      const r = await req(`/api/admin/banners/${target}`, { method: 'DELETE', token });
      check('删除返回 204', r.status === 204, String(r.status));

      const list = await req('/api/admin/banners', { token });
      check('列表里已不存在', !(list.data ?? []).some((b) => b.id === target));

      const again = await req(`/api/admin/banners/${target}`, { method: 'DELETE', token });
      check('重复删除返回 404', again.status === 404, String(again.status));
    }
  }

  console.log('\n▸ 清理测试数据');
  {
    let removed = 0;
    for (const id of created.slice(1)) {
      const r = await req(`/api/admin/banners/${id}`, { method: 'DELETE', token });
      if (r.status === 204) removed += 1;
    }
    console.log(`  （清理了 ${removed} 条）`);
    const final = await req('/api/site/banners');
    check('清理后公开接口仍正常', final.status === 200, String(final.status));
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`公告接口冒烟：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n冒烟脚本异常：', err);
  process.exit(1);
});
