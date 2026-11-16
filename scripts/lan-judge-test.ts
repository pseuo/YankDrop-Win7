/**
 * 局域网同网判定单测。
 *
 * 这层逻辑写错会产生两种真实事故：
 *   - 放宽了判定 → 外网的人也能进房间，用户以为数据只在本网流动
 *   - 判漏了 → 明明同一个 Wi-Fi 却进不去，页面还怪用户
 *
 * 运行：npm run test:lan
 */
import {
  judgeLanMatch,
  normalizeIp,
  isPrivateV4,
  sameSubnetV4,
  LAN_PASS_TTL_MINUTES,
  LAN_ROOM_TTL_HOURS,
} from '../packages/shared/src/index.ts';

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
const none = { localIps: [], publicIp: null };

console.log('\n▸ 公网部署：两端同一 NAT 出口 → 同网');
{
  const v = judgeLanMatch(
    { serverIp: '203.0.113.7', publicIp: '203.0.113.7', localIps: ['192.168.1.10'] },
    { serverIp: '203.0.113.7', publicIp: '203.0.113.7', localIps: ['192.168.1.55'] },
  );
  check('判定同网', v.allowed === true, JSON.stringify(v));
  check('依据是 server-ip', v.basis === 'server-ip', v.basis);
}

console.log('\n▸ 公网部署：出口不同 → 拒绝（即使内网地址都在 192.168.1.x）');
{
  const v = judgeLanMatch(
    { serverIp: '203.0.113.7', publicIp: '203.0.113.7', localIps: ['192.168.1.10'] },
    { serverIp: '198.51.100.42', publicIp: '198.51.100.42', localIps: ['192.168.1.99'] },
  );
  check('判定跨网', v.allowed === false, JSON.stringify(v));
  check('给出可读原因', v.detail.length > 0, v.detail);
}

console.log('\n▸ 内网部署：两台设备内网地址不同但同网段 → 同网');
{
  const v = judgeLanMatch(
    { serverIp: '192.168.1.10', ...none },
    { serverIp: '192.168.1.55', ...none },
  );
  check('判定同网', v.allowed === true, JSON.stringify(v));
  check('依据是 server-ip', v.basis === 'server-ip', v.basis);
}

console.log('\n▸ 内网部署：不同网段 → 拒绝');
{
  const v = judgeLanMatch({ serverIp: '192.168.1.10', ...none }, { serverIp: '10.0.0.5', ...none });
  check('判定跨网', v.allowed === false, JSON.stringify(v));
  check('文案说明网段不同', v.detail.includes('网段'), v.detail);
}

console.log('\n▸ 一个在服务端局域网、一个来自外网 → 拒绝');
{
  const v = judgeLanMatch(
    { serverIp: '192.168.1.10', ...none },
    { serverIp: '203.0.113.7', ...none },
  );
  check('判定跨网', v.allowed === false, JSON.stringify(v));
  check('文案点明一端是外网', v.detail.includes('外网'), v.detail);
}

console.log('\n▸ IPv6 部署：同一 /64 前缀 → 同网');
{
  const v = judgeLanMatch(
    { serverIp: '2408:8207:1234:5678:aaaa::1', ...none },
    { serverIp: '2408:8207:1234:5678:bbbb::2', ...none },
  );
  check('判定同网', v.allowed === true, JSON.stringify(v));

  const v2 = judgeLanMatch(
    { serverIp: '2408:8207:1234:5678::1', ...none },
    { serverIp: '2408:8207:9999:0000::2', ...none },
  );
  check('不同 /64 → 拒绝', v2.allowed === false, JSON.stringify(v2));
}

console.log('\n▸ 服务端拿不到地址时退回自报证据');
{
  const v = judgeLanMatch(
    { serverIp: null, publicIp: '203.0.113.7', localIps: [] },
    { serverIp: null, publicIp: '203.0.113.7', localIps: [] },
  );
  check('反射地址一致 → 同网', v.allowed === true, JSON.stringify(v));
  check('标注为 stun 证据', v.basis === 'stun', v.basis);

  const v2 = judgeLanMatch(
    { serverIp: null, publicIp: null, localIps: ['192.168.1.10'] },
    { serverIp: null, publicIp: null, localIps: ['192.168.1.10'] },
  );
  check('内网地址完全相同 → 同网', v2.allowed === true, JSON.stringify(v2));

  const v3 = judgeLanMatch(
    { serverIp: null, publicIp: null, localIps: ['192.168.1.10'] },
    { serverIp: null, publicIp: null, localIps: ['192.168.1.20'] },
  );
  check('只有网段相同 → 不判同网（自报数据不作强证据）', v3.allowed === false, JSON.stringify(v3));
}

console.log('\n▸ 完全没证据时不硬猜');
{
  const v = judgeLanMatch(
    { serverIp: null, ...none },
    { serverIp: null, ...none },
  );
  check('保守拒绝', v.allowed === false, JSON.stringify(v));
  check('basis = none', v.basis === 'none', v.basis);
}

console.log('\n▸ 伪造 X-Forwarded-For 不影响判定（服务端只取可信链尾）');
{
  // 客户端自称和发送方同网，但服务端看到的是不同公网出口
  const v = judgeLanMatch(
    { serverIp: '203.0.113.7', publicIp: '203.0.113.7', localIps: ['192.168.1.10'] },
    { serverIp: '198.51.100.42', publicIp: '203.0.113.7', localIps: ['192.168.1.10'] },
  );
  check('自报字段一致也不能翻案', v.allowed === false, JSON.stringify(v));
}

console.log('\n▸ 地址归一化');
{
  check('IPv4-mapped IPv6 去前缀', normalizeIp('::ffff:192.168.1.10') === '192.168.1.10');
  check('去端口', normalizeIp('192.168.1.10:54321') === '192.168.1.10');
  check('去 zone', normalizeIp('fe80::1%eth0') === 'fe80::1');
  check('空值返回 null', normalizeIp('') === null);
  check('192.168 是私网', isPrivateV4('192.168.1.1') === true);
  check('8.8.8.8 不是私网', isPrivateV4('8.8.8.8') === false);
  check('同 /24 判 true', sameSubnetV4('192.168.1.2', '192.168.1.200') === true);
  check('跨 /24 判 false', sameSubnetV4('192.168.1.2', '192.168.2.2') === false);
  check('公网地址不参与子网判断', sameSubnetV4('8.8.8.8', '8.8.8.9') === false);
}

console.log('\n▸ 生命周期常量');
{
  check('通行证 30 分钟', LAN_PASS_TTL_MINUTES === 30);
  check('房间 2 小时', LAN_ROOM_TTL_HOURS === 2);
}

console.log('\n' + '─'.repeat(46));
console.log(`局域网同网判定：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
