/**
 * 来源地址解析单测。
 *
 * 这是局域网房间的安全基石：同网判定完全建立在「服务端认为你是谁」之上。
 * 一旦 X-Forwarded-For 被无条件采信，访客自己就能决定自己算不算同网。
 *
 * 运行：npm run test:client-ip
 */
import { clientIp } from '../apps/api/src/lib/client-ip.ts';
import { config } from '../apps/api/src/lib/env.ts';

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

/** 造一个最小可用的 FastifyRequest 形状 */
function fakeReq(remoteAddress: string | undefined, xff?: string) {
  return {
    socket: { remoteAddress },
    ip: remoteAddress,
    headers: xff ? { 'x-forwarded-for': xff } : {},
  };
}

console.log(`\n▸ 当前环境：NODE_ENV=${config.env}，trustProxy=${config.http.trustProxy}`);

console.log('\n▸ 无 XFF 时取 socket 地址');
{
  check('直连 192.168.1.10', clientIp(fakeReq('192.168.1.10')) === '192.168.1.10');
  check('IPv4-mapped 归一化', clientIp(fakeReq('::ffff:192.168.1.10')) === '192.168.1.10');
}

console.log('\n▸ 公网来源带伪造 XFF → 必须忽略');
{
  const ip = clientIp(fakeReq('203.0.113.99', '203.0.113.7'));
  check('公网直连不采信 XFF', ip === '203.0.113.99', String(ip));
}

console.log('\n▸ 私网来源带伪造 XFF → 开发环境必须忽略');
{
  const ip = clientIp(fakeReq('192.168.1.66', '203.0.113.7'));
  if (config.http.trustProxy && !config.isProd) {
    // 开发环境只信任环回，私网直连不采信
    check('私网直连不采信 XFF', ip === '192.168.1.66', String(ip));
  } else {
    check('私网直连不采信 XFF', ip === '192.168.1.66', String(ip));
  }
}

console.log('\n▸ 环回代理转发的链路：取最右项（代理写入的真实客户端）');
{
  const ip = clientIp(fakeReq('127.0.0.1', '1.2.3.4, 203.0.113.7'));
  if (config.http.trustProxy) {
    check('从右往左取到 203.0.113.7', ip === '203.0.113.7', String(ip));
  } else {
    check('未开 trustProxy 时退回 127.0.0.1', ip === '127.0.0.1', String(ip));
  }
}

console.log('\n▸ 环回代理但没带 XFF');
{
  check('回落到 127.0.0.1', clientIp(fakeReq('127.0.0.1')) === '127.0.0.1');
}

console.log('\n' + '─'.repeat(46));
console.log(`来源地址解析：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
