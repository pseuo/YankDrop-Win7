/**
 * 回环地址识别验证。
 *
 * 这个判断看似琐碎，但错一个分支的后果很具体：用户在 localhost 打开页面建房，
 * 二维码里编的是 127.0.0.1，手机扫了永远打不开，而页面还理直气壮地说「扫码进」。
 * 所以对每一种「其实是本机」的写法都必须判对。
 *
 * 同时要保证判对的同时**不误伤**：把 192.168.x.x 判成回环，就会让本来能用的
 * 局域网链接被当成不可用而阻止建房。
 *
 * 运行：npm run test:loopback
 */
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

async function main() {
  const { isLoopbackHost } = await import('../apps/web/src/lib/lan-network.ts');

  console.log('\n▸ 应当判为回环');
  {
    const cases = [
      'localhost',
      'LOCALHOST', // 大小写不该影响判断
      '127.0.0.1',
      '127.0.0.2', // 127/8 整段都是回环
      '127.1.2.3',
      '::1', // 少数环境下 hostname 不带方括号
      '[::1]', // 浏览器 location.hostname 的常见形态
      'myapp.localhost', // 浏览器保留域
      'a.b.localhost',
    ];
    for (const c of cases) {
      check(`${c} → 回环`, isLoopbackHost(c) === true, String(isLoopbackHost(c)));
    }
  }

  console.log('\n▸ 不应判为回环（误判会挡住正常的局域网建房）');
  {
    const cases = [
      '192.168.1.10',
      '10.0.0.5',
      '172.16.31.4',
      '172.32.0.1', // 172.32 已经不在 172.16/12 范围内
      'example.com',
      'yankdrop.lan',
      '127.0.0.1.example.com', // 看着像但不是回环
      'fe80::1',
      'notlocalhost', // 结尾不是 .localhost
      'localhost.evil.com', // 前缀像但不是保留域
      '',
    ];
    for (const c of cases) {
      check(`${JSON.stringify(c)} → 非回环`, isLoopbackHost(c) === false, String(isLoopbackHost(c)));
    }
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`回环识别：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
