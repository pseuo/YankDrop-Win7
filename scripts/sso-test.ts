/**
 * 第三方 SSO（OIDC 授权码模式，NEW-7）单测。
 *
 * 这套测试**不联网**：把 globalThis.fetch 换成假 IdP（discovery / token / userinfo
 * 三个端点都由 stub 应答），测的是服务层自己的逻辑——
 * - state 一次性（重放必须失败）
 * - state TTL 过期（10 分钟）
 * - next 归一化（站内相对路径放行，其余一律回根路径，防开放跳转）
 * - 回调失败路径（token 换取失败 / userinfo 缺邮箱）
 *
 * 运行：npm run test:sso
 */
import { isAppError } from '../apps/api/src/lib/errors.ts';

/**
 * env.ts 在模块加载时解析 SSO_* 环境变量（enabled 是加载期固化的 getter 链）。
 * 所以必须抢在动态 import sso.service → env.ts 之前把三项配齐。
 */
process.env.SSO_ISSUER = 'https://idp.example.test';
process.env.SSO_CLIENT_ID = 'test-client';
process.env.SSO_CLIENT_SECRET = 'test-secret';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/* ── 假 IdP ─────────────────────────────────────────────────────────── */

interface IdpCall {
  url: string;
  init: RequestInit;
}

const DISCOVERY = {
  authorization_endpoint: 'https://idp.example.test/auth',
  token_endpoint: 'https://idp.example.test/token',
  userinfo_endpoint: 'https://idp.example.test/userinfo',
};

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * 可编程假 IdP：
 * - tokenStatus / tokenBody 控制换 token 的成败
 * - userinfo 决定 userinfo 应答（null 则 500）
 * - discoveryHits 记录 discovery 端点被打了几次（验证缓存）
 */
function makeIdp(opts: {
  tokenStatus?: number;
  tokenBody?: unknown;
  userinfo?: unknown | null;
} = {}) {
  const calls: IdpCall[] = [];
  let discoveryHits = 0;
  const stub = async (url: unknown, init: RequestInit = {}): Promise<Response> => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.includes('/.well-known/openid-configuration')) {
      discoveryHits += 1;
      return jsonRes(200, DISCOVERY);
    }
    if (u === DISCOVERY.token_endpoint) {
      const status = opts.tokenStatus ?? 200;
      const body = status === 200 ? opts.tokenBody ?? { access_token: 'at-123' } : opts.tokenBody ?? {};
      return jsonRes(status, body);
    }
    if (u === DISCOVERY.userinfo_endpoint) {
      if (opts.userinfo === null) return jsonRes(500, { error: 'boom' });
      return jsonRes(200, opts.userinfo ?? {});
    }
    return jsonRes(404, {});
  };
  return { stub, calls, hits: () => discoveryHits };
}

function urlParam(authorizeUrl: string, name: string): string | null {
  return new URL(authorizeUrl).searchParams.get(name);
}

async function main() {
  // sso.service 静态依赖 env.ts，必须等环境变量就位后再加载
  const sso = await import('../apps/api/src/services/sso.service.ts');
  const realFetch = globalThis.fetch;
  const install = (stub: typeof realFetch) => {
    globalThis.fetch = stub;
  };
  const restore = () => {
    globalThis.fetch = realFetch;
    sso.resetSsoForTest();
  };

  try {
    console.log('\n▸ authorize URL 与 state 登记');
    {
      const idp = makeIdp();
      install(idp.stub);
      const url = await sso.buildAuthorizeUrl('https://app.example.test/api/auth/sso/callback', '/records');
      check('跳转地址指向 IdP 的 authorization_endpoint', url.startsWith(DISCOVERY.authorization_endpoint), url);
      check('client_id 来自配置', urlParam(url, 'client_id') === 'test-client', String(urlParam(url, 'client_id')));
      check('redirect_uri 原样带给 IdP', urlParam(url, 'redirect_uri') === 'https://app.example.test/api/auth/sso/callback');
      check('response_type=code（授权码模式）', urlParam(url, 'response_type') === 'code');
      check('scope 默认带 openid email profile', urlParam(url, 'scope') === 'openid email profile', String(urlParam(url, 'scope')));
      const state = urlParam(url, 'state');
      check('state 是两段 UUID 拼接的高熵值', Boolean(state && state.length >= 64), String(state));
    }

    console.log('\n▸ state 一次性（重放必须失败）');
    {
      const idp = makeIdp();
      install(idp.stub);
      const url = await sso.buildAuthorizeUrl('https://app.example.test/cb', '/records');
      const state = urlParam(url, 'state')!;

      const first = sso.consumeState(state);
      check('第一次消费：返回登记的 next', first === '/records', String(first));

      const replay = sso.consumeState(state);
      check('同一个 state 第二次消费：null（重放被拒）', replay === null, String(replay));

      const unknown = sso.consumeState(`not-a-state-${Math.random()}`);
      check('完全未知的 state：null', unknown === null, String(unknown));
      check('空字符串 state：null', sso.consumeState('') === null);
    }

    console.log('\n▸ next 归一化（只放行站内相对路径，防开放跳转）');
    {
      const idp = makeIdp();
      install(idp.stub);
      const cases: Array<[string, string]> = [
        ['/records', '/records'],
        ['/records?id=7', '/records?id=7'],
        ['https://evil.example.test/phish', '/'],
        ['//evil.example.test', '/'],
        ['javascript:alert(1)', '/'],
        ['', '/'],
        ['records', '/'],
      ];
      for (const [input, want] of cases) {
        const url = await sso.buildAuthorizeUrl('https://app.example.test/cb', input);
        const got = sso.consumeState(urlParam(url, 'state')!);
        check(`next=${JSON.stringify(input)} → ${JSON.stringify(want)}`, got === want, String(got));
      }
    }

    console.log('\n▸ state TTL 过期（10 分钟）');
    {
      const idp = makeIdp();
      install(idp.stub);
      const url = await sso.buildAuthorizeUrl('https://app.example.test/cb', '/records');
      const state = urlParam(url, 'state')!;

      // 把时钟拨快 11 分钟再消费：超过 TTL 必须按失败处理
      const realNow = Date.now;
      Date.now = () => realNow() + 11 * 60_000;
      let expired: string | null;
      try {
        expired = sso.consumeState(state);
      } finally {
        Date.now = realNow;
      }
      check('超过 TTL 的 state：null（过期即拒）', expired === null, String(expired));
    }

    console.log('\n▸ 回调失败路径：code 换 token');
    {
      const idp = makeIdp({ tokenStatus: 500 });
      install(idp.stub);
      let msg = '';
      try {
        await sso.exchangeCode('bad-code', 'https://app.example.test/cb');
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      check('token endpoint 500 → 抛错并点出状态码', msg.includes('HTTP 500'), msg);

      const idp2 = makeIdp({ tokenBody: { error: 'no_token_here' } });
      sso.resetSsoForTest();
      install(idp2.stub);
      let msg2 = '';
      try {
        await sso.exchangeCode('ok-code', 'https://app.example.test/cb');
      } catch (err) {
        msg2 = err instanceof Error ? err.message : String(err);
      }
      check('token 响应缺 access_token → 抛错', msg2.includes('access_token'), msg2);
      restore();
    }

    console.log('\n▸ 换 token 请求带上完整凭证（client_secret 只发给 token 端点）');
    {
      const idp = makeIdp({ tokenBody: { access_token: 'at-xyz' } });
      install(idp.stub);
      const { accessToken } = await sso.exchangeCode('the-code', 'https://app.example.test/cb');
      check('返回 token 端点给的 access_token', accessToken === 'at-xyz', accessToken);
      const tokenCall = idp.calls.find((c) => c.url === DISCOVERY.token_endpoint)!;
      const body = new URLSearchParams(String(tokenCall.init.body));
      check('grant_type=authorization_code', body.get('grant_type') === 'authorization_code');
      check('code 原样上送', body.get('code') === 'the-code');
      check('client_id / client_secret 齐全', body.get('client_id') === 'test-client' && body.get('client_secret') === 'test-secret');
      check('redirect_uri 与发起时一致（OIDC 要求逐字匹配）', body.get('redirect_uri') === 'https://app.example.test/cb');
      restore();
    }

    console.log('\n▸ 回调失败路径：userinfo 取不到可用邮箱');
    {
      const noEmail = makeIdp({ userinfo: { sub: 'u-1', name: '无名氏' } });
      install(noEmail.stub);
      let msg = '';
      try {
        await sso.fetchUserInfo('at-123');
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      check('缺 email → 抛错并提示检查 SSO_SCOPES', msg.includes('email'), msg);

      const badEmail = makeIdp({ userinfo: { email: '不是邮箱', sub: 'u-1' } });
      sso.resetSsoForTest();
      install(badEmail.stub);
      let msg2 = '';
      try {
        await sso.fetchUserInfo('at-123');
      } catch (err) {
        msg2 = err instanceof Error ? err.message : String(err);
      }
      check('email 不含 @ → 抛错', msg2.includes('邮箱'), msg2);
      restore();
    }

    console.log('\n▸ userinfo 归一化（SSO 建账号的唯一锚点是 email）');
    {
      const idp = makeIdp({
        userinfo: { email: '  User@Example.COM  ', name: '  张三  ', sub: 424242 },
      });
      install(idp.stub);
      const info = await sso.fetchUserInfo('at-123');
      check('email 去空白并转小写', info.email === 'user@example.com', info.email);
      check('name 去首尾空白', info.name === '张三', String(info.name));
      check('sub 转成字符串', info.sub === '424242', info.sub);

      const noName = makeIdp({ userinfo: { email: 'plain@example.com' } });
      sso.resetSsoForTest();
      install(noName.stub);
      const info2 = await sso.fetchUserInfo('at-123');
      check('name 缺失/空白 → null（显示名兜底由调用方做）', info2.name === null, String(info2.name));
      restore();
    }

    console.log('\n▸ discovery 缓存（同一进程只打一次 IdP 元数据端点）');
    {
      const idp = makeIdp({ userinfo: { email: 'user@example.com', sub: 'u-1' } });
      install(idp.stub);
      const url = await sso.buildAuthorizeUrl('https://app.example.test/cb', '/');
      await sso.exchangeCode('c1', 'https://app.example.test/cb');
      await sso.fetchUserInfo('at-123');
      sso.consumeState(urlParam(url, 'state')!);
      check('四次服务调用只触发一次 discovery 请求', idp.hits() === 1, String(idp.hits()));
      restore();
    }

    console.log('\n▸ reset 后 state 表彻底清空（测试隔离的兜底）');
    {
      sso.resetSsoForTest();
      check('reset 后任意 state 都无效', sso.consumeState('whatever') === null);
    }
  } finally {
    restore();
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`第三方 SSO：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
