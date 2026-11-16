/**
 * 同网判断单测：验证 STUN 反射地址比对确实取代了网段前缀匹配。
 *
 * 这层逻辑写错会导致两种生产事故：
 *   - 误判同网 → 跨网用户走直传，打洞必然失败，白等十几秒
 *   - 误判跨网 → 明明同一个办公室却强制中转，白耗流量与 6 小时保留期
 *
 * 运行：node scripts/route-judge-test.ts（用 tsx 跑，直接 import 源码）
 *   npx tsx scripts/route-judge-test.ts
 */
import { judgeSameNetwork, sameSubnet } from '../apps/web/src/lib/route-probe.ts';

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

console.log('\n▸ 核心场景：同一 NAT 出口 → 同网');
{
  const v = judgeSameNetwork({
    mine: { localIps: ['192.168.1.10'], publicIp: '203.0.113.7' },
    theirs: { localIps: ['192.168.1.55'], publicIp: '203.0.113.7' },
  });
  check('判定同网', v.same === true, JSON.stringify(v));
  check('依据是 stun', v.basis === 'stun', v.basis);
}

console.log('\n▸ 关键改进：内网同网段但公网出口不同 → 跨网');
{
  // 第一版前缀匹配会在这里误判：两台设备都恰好是 192.168.1.x
  const v = judgeSameNetwork({
    mine: { localIps: ['192.168.1.10'], publicIp: '203.0.113.7' },
    theirs: { localIps: ['192.168.1.99'], publicIp: '198.51.100.42' },
  });
  check('判定跨网（前缀匹配会错判为同网）', v.same === false, JSON.stringify(v));
  check('依据是 stun', v.basis === 'stun', v.basis);
}

console.log('\n▸ 公网出口不同时，即使内网地址相同也判跨网（出口证据优先）');
{
  const v = judgeSameNetwork({
    mine: { localIps: ['10.0.0.5'], publicIp: '203.0.113.7' },
    theirs: { localIps: ['10.0.0.5'], publicIp: '203.0.113.9' },
  });
  check('判定跨网', v.same === false, JSON.stringify(v));
}

console.log('\n▸ STUN 不可用时退回内网地址比对');
{
  const v = judgeSameNetwork({
    mine: { localIps: ['192.168.1.10'], publicIp: null },
    theirs: { localIps: ['192.168.1.10'], publicIp: null },
  });
  check('内网地址完全相同 → 同网', v.same === true, JSON.stringify(v));

  const v2 = judgeSameNetwork({
    mine: { localIps: ['192.168.1.10'], publicIp: null },
    theirs: { localIps: ['192.168.1.20'], publicIp: null },
  });
  check(
    '同网段但地址不同 → 不判同网（不再用 /24 前缀）',
    v2.same === false,
    JSON.stringify(v2),
  );
}

console.log('\n▸ 信息不足时不硬猜');
{
  const v = judgeSameNetwork({
    mine: { localIps: [], publicIp: null },
    theirs: { localIps: [], publicIp: null },
  });
  check('保守判为跨网', v.same === false, JSON.stringify(v));
  check('basis = none', v.basis === 'none', v.basis);
  check('给出可读原因', typeof v.detail === 'string' && v.detail.length > 0, v.detail);
}

console.log('\n▸ 旧函数保留（标注了 deprecated，仅作兜底）');
{
  check(
    'sameSubnet 仍按 /24 前缀判断（已知会误判）',
    sameSubnet(['192.168.1.10'], ['192.168.1.99']) === true,
  );
  check('sameSubnet 跨段不误判', sameSubnet(['192.168.1.10'], ['10.0.0.5']) === false);
}

console.log('\n' + '─'.repeat(46));
console.log(`同网判断：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
