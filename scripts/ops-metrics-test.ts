/**
 * O1 / O4 回归：取件回执、降级归因、漏斗聚合、内容黑名单。
 *
 * 这四件事有一个共同点：**都只在数据层面留下痕迹**，界面上不显眼。
 * 也就是说，写错了不会有人立刻发现——只会在三个月后有人问
 * 「为什么取件率是 0」时才开始排查。所以必须有断言把它们钉住。
 *
 * 运行：npm run test:ops-metrics
 */
import { TransferService } from '../apps/api/src/services/transfer.service.ts';
import { createMemoryRepos } from '../apps/api/src/repositories/memory.ts';
import {
  allowSend,
  classifyUsage,
} from '../apps/api/src/services/cost-guard.ts';
import { isBlockedFileName, BLOCKED_EXTENSIONS } from '../packages/shared/src/index.ts';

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

function file(name: string, size = 1024) {
  return { name, size, mime: 'application/octet-stream', path: '' };
}

const LAN_PROBE = {
  mode: 'lan' as const,
  rttMs: null,
  reason: '同网',
  basis: 'stun' as const,
  publicIp: '203.0.113.7',
};
const RELAY_PROBE = {
  mode: 'relay' as const,
  rttMs: null,
  reason: '跨网',
  basis: 'none' as const,
  publicIp: null,
};

async function newUser(repos: ReturnType<typeof createMemoryRepos>, tag = 'u') {
  return repos.users.create({
    email: `${tag}${Math.random().toString(36).slice(2)}@example.com`,
    displayName: '测试用户',
    passwordHash: 'x',
  });
}

async function main() {
  /* ── 0. 状态转换并发保护 ── */
  console.log('\n▸ 状态转换：并发更新必须基于同一旧状态 CAS');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);
    const t = await service.create(
      { files: [file('race.pdf')], preferDirect: true, lanOnly: false },
      { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
    );
    await service.updateStatus(t.id, user.id, 'transferring');

    const outcomes = await Promise.allSettled([
      service.updateStatus(t.id, user.id, 'completed'),
      service.updateStatus(t.id, user.id, 'canceled'),
    ]);
    const succeeded = outcomes.filter((result) => result.status === 'fulfilled');
    const rejected = outcomes.filter((result) => result.status === 'rejected');
    const row = await repos.transfers.findById(t.id);
    check('并发终态转换仅一个请求成功', succeeded.length === 1 && rejected.length === 1);
    check('终态不会被并发请求覆盖', row?.status === 'completed' || row?.status === 'canceled');
  }

  /* ── 1. 内容黑名单 ── */
  console.log('\n▸ 内容合规：可执行 / 脚本 / 宏文档一律拒绝');
  {
    // 正例：这些必须被拦
    const mustBlock = [
      'setup.exe',
      'image.jpg.exe', // 双扩展名伪装：只看最后一段
      'run.BAT',
      'macro.docm',
      'book.xlsm',
      'installer.msi',
      'tool.apk',
      'disk.iso',
      'script.ps1',
      'lib.dll',
      'app.jar',
    ];
    for (const name of mustBlock) {
      check(`拦截 ${name}`, isBlockedFileName(name));
    }

    // 反例：正常文件不能被误伤，否则这功能就是在给用户添堵
    const mustAllow = [
      'report.pdf',
      'photo.jpeg',
      'archive.zip',
      'data.csv',
      'notes.txt',
      'design.fig',
      'project.sketch',
      'no-extension',
      'weird.name.with.dots.psd',
      '.gitignore',
    ];
    for (const name of mustAllow) {
      check(`放行 ${name}`, !isBlockedFileName(name), `（误伤）`);
    }

    check('黑名单非空', BLOCKED_EXTENSIONS.length > 20);
  }

  /* ── 2. 建房时拒绝可执行文件 ── */
  console.log('\n▸ 建房时拒绝：错误必须发生在落盘之前');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    let rejected = false;
    try {
      await service.create(
        { files: [file('trojan.exe')], preferDirect: true, lanOnly: false },
        { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
      );
    } catch (err) {
      rejected = true;
      const msg = err instanceof Error ? err.message : '';
      check('拒绝信息指明是哪个文件', msg.includes('trojan.exe'), msg.slice(0, 80));
      check('拒绝信息说明了原因与出路', msg.includes('不允许') && msg.includes('压缩'));
    }
    check('可执行文件被拒绝', rejected);

    // 混合批次：只要有命中就整批拒绝，不能「过滤掉坏的那一个继续传」
    let mixedRejected = false;
    try {
      await service.create(
        { files: [file('ok.pdf'), file('bad.exe')], preferDirect: true, lanOnly: false },
        { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
      );
    } catch {
      mixedRejected = true;
    }
    check('混合批次整批拒绝（不静默丢弃）', mixedRejected);

    // 正常文件仍然可传
    const okTransfer = await service.create(
      { files: [file('report.pdf')], preferDirect: true, lanOnly: false },
      { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
    );
    check('正常文件可建房', Boolean(okTransfer.id));
  }

  /* ── 3. 取件回执 ── */
  console.log('\n▸ 取件回执：只能由下载动作触发，且首次时刻只钉一次');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.pdf')], preferDirect: true, lanOnly: false },
      { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
    );

    check('新建时 downloadCount 为 0', t.downloadCount === 0);
    check('新建时 firstDownloadedAt 为 null', t.firstDownloadedAt === null);

    const first = await service.recordDownload(t.code);
    check('首次下载 firstTime=true', first.firstTime === true);
    check('首次下载后 count=1', first.count === 1);

    const row1 = await repos.transfers.findById(t.id);
    const firstAt = row1?.firstDownloadedAt;
    check('落库了首次取件时刻', typeof firstAt === 'string' && firstAt.length > 0);

    // 第二次下载：时刻不能变，计数要涨
    await new Promise((r) => setTimeout(r, 10));
    const second = await service.recordDownload(t.code);
    check('第二次下载 firstTime=false', second.firstTime === false);
    check('第二次下载后 count=2', second.count === 2);
    const row2 = await repos.transfers.findById(t.id);
    check('首次取件时刻未被覆盖', row2?.firstDownloadedAt === firstAt);
    check('downloadCount 落库为 2', row2?.downloadCount === 2);
  }

  /* ── 4. 降级归因 ── */
  console.log('\n▸ 降级归因：mode 说谎，degradedAt 才说实话');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('b.dat')], preferDirect: true, lanOnly: false },
      { userId: user.id, senderLabel: 'T', probe: LAN_PROBE },
    );
    check('初建为 lan 通道', t.mode === 'lan');
    check('初建无降级标记', t.degradedAt === null);

    const degraded = await service.degradeToRelay(t.id, user.id, 'ice-failed');
    check('降级后 mode=relay', degraded.mode === 'relay');
    check('降级后写入 degradedAt', typeof degraded.degradedAt === 'string');
    check('降级后写入原因', degraded.degradeReason === 'ice-failed');
    check('降级后补上过期时间', Boolean(degraded.expiresAt));

    // 局域网房间绝不允许降级。房间由 lan.service 建房（本脚本不走那条路），
    // 这里直接写一条 lanOnly 记录，验证的是 degradeToRelay 的守卫本身。
    const room = await repos.transfers.create({
      code: 'roomtest',
      senderId: user.id,
      recipientEmail: null,
      recipientUserId: null,
      mode: 'lan',
      status: 'pending',
      lanOnly: true,
      files: [file('c.pdf')],
      totalBytes: 1024,
      transferredBytes: 0,
      counterpartLabel: '房间',
      expiresAt: null,
      lanMeta: null,
      pinHash: null,
      maxDownloads: null,
      notifiedAt: null,
      extendedCount: 0,
    });
    let roomRefused = false;
    try {
      await service.degradeToRelay(room.id, user.id, 'ice-failed');
    } catch {
      roomRefused = true;
    }
    check('局域网房间拒绝降级', roomRefused);
    const roomAfter = await repos.transfers.findById(room.id);
    check('房间被拒后 mode 仍是 lan', roomAfter?.mode === 'lan');
    check('房间被拒后没有降级标记', roomAfter?.degradedAt === null);
  }

  /* ── 5. 漏斗聚合 ── */
  console.log('\n▸ 漏斗聚合：分子分母必须自洽');
  {
    const repos = createMemoryRepos();
    const u1 = await newUser(repos, 'a');
    const u2 = await newUser(repos, 'b');
    await newUser(repos, 'c'); // 注册了但从不发起 → 不进入 activatedUsers

    const service = new TransferService(repos);

    // u1: 2 次直传（1 完成、1 降级后完成）+ 1 次中转完成且被取件
    const a1 = await service.create(
      { files: [file('a1.pdf')], preferDirect: true, lanOnly: false },
      { userId: u1.id, senderLabel: 'A', probe: LAN_PROBE },
    );
    await service.updateStatus(a1.id, u1.id, 'connecting');
    await service.updateStatus(a1.id, u1.id, 'transferring');
    await service.updateStatus(a1.id, u1.id, 'completed');

    const a2 = await service.create(
      { files: [file('a2.pdf')], preferDirect: true, lanOnly: false },
      { userId: u1.id, senderLabel: 'A', probe: LAN_PROBE },
    );
    await service.degradeToRelay(a2.id, u1.id, 'timeout');
    await service.updateStatus(a2.id, u1.id, 'connecting');
    await service.updateStatus(a2.id, u1.id, 'transferring');
    await service.updateStatus(a2.id, u1.id, 'completed');

    const a3 = await service.create(
      { files: [file('a3.pdf')], preferDirect: true, lanOnly: false },
      { userId: u1.id, senderLabel: 'A', probe: RELAY_PROBE },
    );
    await service.updateStatus(a3.id, u1.id, 'connecting');
    await service.updateStatus(a3.id, u1.id, 'transferring');
    await service.updateStatus(a3.id, u1.id, 'completed');
    await service.recordDownload(a3.code);

    // u2: 1 次中转失败
    const b1 = await service.create(
      { files: [file('b1.pdf')], preferDirect: true, lanOnly: false },
      { userId: u2.id, senderLabel: 'B', probe: RELAY_PROBE },
    );
    await service.updateStatus(b1.id, u2.id, 'connecting');
    await service.updateStatus(b1.id, u2.id, 'failed', {
      errorMessage: 'ice connection failed',
    });

    const agg = await repos.transfers.funnel(new Date().toISOString());

    check('注册 3 人 / 激活 2 人', agg.activation.registeredUsers === 3 && agg.activation.activatedUsers === 2,
      `got ${agg.activation.registeredUsers}/${agg.activation.activatedUsers}`);

    // 直传：a1 完成；a2 原本是直传但已降级（现在算 relay）。
    // 所以 lan started=1 completed=1
    check('直传 1/1 完成', agg.successByMode.lan.started === 1 && agg.successByMode.lan.completed === 1,
      `got ${agg.successByMode.lan.completed}/${agg.successByMode.lan.started}`);
    // 中转：a2、a3、b1 → 3 次，完成 2 次
    check('中转 2/3 完成', agg.successByMode.relay.started === 3 && agg.successByMode.relay.completed === 2,
      `got ${agg.successByMode.relay.completed}/${agg.successByMode.relay.started}`);

    // 降级率分母 = 现在是直传的(1) + 曾降级的(1) = 2；分子 = 1 → 50%
    check('降级率分母只含尝试过直连的', agg.degradation.attemptedDirect === 2,
      `got ${agg.degradation.attemptedDirect}`);
    check('降级次数 1', agg.degradation.degraded === 1, `got ${agg.degradation.degraded}`);

    // 取件率：完成 3 次（a1/a2/a3），取件 1 次
    check('完成 3 次 / 取件 1 次', agg.pickup.completed === 3 && agg.pickup.pickedUp === 1,
      `got ${agg.pickup.pickedUp}/${agg.pickup.completed}`);

    // 失败原因分布要能抓到那条
    const reason = agg.failureReasons.find((r) => r.reason.includes('ice connection failed'));
    check('失败原因被归集', Boolean(reason) && reason?.count === 1);
  }

  /* ── 6. 成本聚合 ── */
  console.log('\n▸ 成本聚合：按创建日切桶，越线账号可数');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    // 一笔 600 KB 的中转（用 file size 控制）
    await service.create(
      { files: [file('big.bin', 600 * 1024)], preferDirect: true, lanOnly: false },
      { userId: user.id, senderLabel: 'T', probe: RELAY_PROBE },
    );

    const cost = await repos.transfers.cost(new Date().toISOString(), 512 * 1024);
    check('7 天桶齐全', cost.dailyRelayBytes.length === 7);
    check('今天的桶里有这笔字节', cost.dailyRelayBytes.at(-1)!.relayBytes === 600 * 1024,
      `got ${cost.dailyRelayBytes.at(-1)!.relayBytes}`);
    check('占用达 600 KB', cost.relayInUse === 600 * 1024);
    check('阈值 512 KB 时该账号越线', cost.breachedUsers === 1);
  }

  /* ── 7. 成本告警阈值分级与静默 ── */
  console.log('\n▸ 成本告警：阈值 0 关闭、80% 预警、100% 告警、升级不受静默限制');
  {
    const GB = 1024 ** 3;

    check('阈值 0 = 关闭', classifyUsage(999 * GB, 0) === null);
    check('水位 50% 不告警', classifyUsage(0.5 * GB, GB) === null);
    check('水位 79% 不告警', classifyUsage(0.79 * GB, GB) === null);
    check('水位 80% 触发 warn', classifyUsage(0.8 * GB, GB)?.level === 'warn');
    check('水位 95% 仍是 warn', classifyUsage(0.95 * GB, GB)?.level === 'warn');
    check('水位 100% 触发 critical', classifyUsage(GB, GB)?.level === 'critical');
    check('超阈值仍是 critical 且比率正确',
      classifyUsage(2 * GB, GB)?.ratio === 2);

    const HOUR = 3600_000;
    const t0 = 1_000_000;
    check('首次必发', allowSend(undefined, 'warn', t0));
    check('静默期内不重发', !allowSend({ level: 'warn', at: t0 }, 'warn', t0 + 10 * 60_000));
    check('静默期后可重发', allowSend({ level: 'warn', at: t0 }, 'warn', t0 + HOUR + 1));
    check('warn→critical 立即放行（不受静默限制）',
      allowSend({ level: 'warn', at: t0 }, 'critical', t0 + 60_000));
    check('critical→critical 仍受静默限制',
      !allowSend({ level: 'critical', at: t0 }, 'critical', t0 + 60_000));
  }

  console.log(`\n${fail === 0 ? '\x1b[32m全部通过\x1b[0m' : '\x1b[31m有失败\x1b[0m'}：${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
