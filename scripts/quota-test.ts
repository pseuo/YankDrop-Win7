/**
 * 中转配额单测。
 *
 * 配额的目的不是「限制用户」，而是「别让服务器被当成网盘」。
 * 所以最关键的边界是：**同网直传绝不能受配额影响**。
 * 一旦这里写错，用户在公司里传个大文件也会被拒，而这恰好是产品最想鼓励的路径。
 *
 * 运行：npm run test:quota
 */
import { TransferService } from '../apps/api/src/services/transfer.service.ts';
import { createMemoryRepos } from '../apps/api/src/repositories/memory.ts';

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

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function file(name: string, size: number) {
  return { name, size, mime: 'application/octet-stream' };
}

async function newUser(repos: ReturnType<typeof createMemoryRepos>) {
  return repos.users.create({
    email: `quota${Math.random()}@example.com`,
    displayName: '配额测试',
    passwordHash: 'x',
  });
}

/** 直传探测结论：让 create 走 lan 分支 */
const LAN_PROBE = { mode: 'lan' as const, rttMs: null, reason: '同网', basis: 'stun' as const, publicIp: '203.0.113.7' };
/** 跨网探测结论：让 create 走 relay 分支 */
const RELAY_PROBE = { mode: 'relay' as const, rttMs: null, reason: '跨网', basis: 'none' as const, publicIp: null };

async function expectReject(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function main() {
  console.log('\n▸ 关键边界：同网直传不受配额限制');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    // 单文件 3GB，超过中转单文件上限 2GB；但走直传，不该被拦
    const msg = await expectReject(() =>
      service.create(
        { files: [file('大素材.mov', 3 * GB)], preferDirect: true, lanOnly: false },
        { userId: user.id, senderLabel: '本机', probe: LAN_PROBE },
      ),
    );
    check('直传 3GB 文件不被配额拦', msg === null, String(msg));
  }

  console.log('\n▸ 关卡一：中转单文件上限');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    const msg = await expectReject(() =>
      service.create(
        { files: [file('超大.psd', 3 * GB)], preferDirect: false, lanOnly: false },
        { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
      ),
    );
    check('被拒', msg !== null, '居然通过了');
    check('错误里点名了那个文件', Boolean(msg?.includes('超大.psd')), String(msg));
    check('提到单文件上限', Boolean(msg?.includes('单文件上限')), String(msg));
    check('给出局域网这条出路', Boolean(msg?.includes('局域网')), String(msg));
  }

  console.log('\n▸ 关卡二：单房间总量上限');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    // 每个 1.9GB（未超单文件上限），4 个共 7.6GB；再用 1.5GB 顶到 9.1GB 仍不超，
    // 直接造 6 个 1.9GB = 11.4GB 超过 10GB 房间上限
    const files = Array.from({ length: 6 }, (_, i) => file(`part-${i}.bin`, Math.round(1.9 * GB)));
    const msg = await expectReject(() =>
      service.create(
        { files, preferDirect: false, lanOnly: false },
        { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
      ),
    );
    check('被拒', msg !== null, '居然通过了');
    check('提到单次中转上限', Boolean(msg?.includes('单次中转上限')), String(msg));
  }

  console.log('\n▸ 关卡三：账号在途额度');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    /**
     * 注意：每次传输同时受三道限制约束——
     * 单文件 2GB（中转）、单房间 10GB、账号在途 20GB，外加全局单文件 5GB。
     * 所以要把额度顶满，得用「多个 1.9GB 文件凑一单」而不是单个大文件。
     */
    const bulk = (prefix: string) =>
      Array.from({ length: 5 }, (_, i) => file(`${prefix}-${i}.bin`, Math.round(1.9 * GB)));

    // 第一单 5×1.9GB = 9.5GB
    const first = await service.create(
      { files: bulk('a'), preferDirect: false, lanOnly: false },
      { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
    );
    check('第一单 9.5GB 建房成功', first.mode === 'relay', first.mode);

    // 第二单 9.5GB：累计 19GB，仍在 20GB 内
    const second = await service.create(
      { files: bulk('b'), preferDirect: false, lanOnly: false },
      { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
    );
    check('第二单 9.5GB 仍在额度内', second.mode === 'relay', second.mode);

    // 第三单：累计会到 28.5GB，应被拒
    const msg = await expectReject(() =>
      service.create(
        { files: bulk('c'), preferDirect: false, lanOnly: false },
        { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
      ),
    );
    check('第三单被拒（额度不足）', msg !== null, '居然通过了');
    check('文案说明剩余额度', Boolean(msg?.includes('剩余额度')), String(msg));
    check('文案点明同网不占额度', Boolean(msg?.includes('同网')), String(msg));
  }

  console.log('\n▸ 额度按账号隔离');
  {
    const repos = createMemoryRepos();
    const alice = await newUser(repos);
    const bob = await newUser(repos);
    const service = new TransferService(repos);

    const bulk = (prefix: string) =>
      Array.from({ length: 5 }, (_, i) => file(`${prefix}-${i}.bin`, Math.round(1.9 * GB)));

    // Alice 占满两单（19GB）
    await service.create(
      { files: bulk('alice'), preferDirect: false, lanOnly: false },
      { userId: alice.id, senderLabel: 'A', probe: RELAY_PROBE },
    );
    await service.create(
      { files: bulk('alice2'), preferDirect: false, lanOnly: false },
      { userId: alice.id, senderLabel: 'A', probe: RELAY_PROBE },
    );

    // Bob 一分没占，应当畅通
    const bobOk = await expectReject(() =>
      service.create(
        { files: bulk('bob'), preferDirect: false, lanOnly: false },
        { userId: bob.id, senderLabel: 'B', probe: RELAY_PROBE },
      ),
    );
    check('别人的额度不被我的用量影响', bobOk === null, String(bobOk));
  }

  console.log('\n▸ 过期记录不占额度');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    // 造一条已过期的大额中转记录（15GB 已超单房间上限，但只是历史数据，直接写库）
    await repos.transfers.create({
      code: 'expired1',
      senderId: user.id,
      recipientEmail: null,
      recipientUserId: null,
      mode: 'relay',
      status: 'completed',
      lanOnly: false,
      files: [file('old.bin', 15 * GB)],
      totalBytes: 15 * GB,
      transferredBytes: 15 * GB,
      counterpartLabel: '过期了',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      lanMeta: null,
    });

    // 已过期的 15GB 不该计入，5×1.9GB 的新单应能建
    const msg = await expectReject(() =>
      service.create(
        {
          files: Array.from({ length: 5 }, (_, i) => file(`new-${i}.bin`, Math.round(1.9 * GB))),
          preferDirect: false,
          lanOnly: false,
        },
        { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
      ),
    );
    check('过期记录不占额度', msg === null, String(msg));
  }

  console.log('\n▸ 小文件正常放行（配额不能误伤日常使用）');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos);
    const service = new TransferService(repos);

    const msg = await expectReject(() =>
      service.create(
        {
          files: [file('合同.pdf', 5 * MB), file('报价单.xlsx', 1 * MB)],
          preferDirect: false,
          lanOnly: false,
        },
        { userId: user.id, senderLabel: '本机', probe: RELAY_PROBE },
      ),
    );
    check('几 MB 的文件畅通', msg === null, String(msg));
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`中转配额：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
