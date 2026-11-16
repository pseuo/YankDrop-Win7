/**
 * 过期清理单测：局域网房间与中转记录的过期语义必须区分。
 *
 * 两者都靠同一套 `findExpired` 扫描，但语义完全不同：
 * - 中转：真有文件实体，必须先把分片删干净再标记过期
 * - 局域网房间：字节从没落过盘，只是「见面凭据」到期，不该说「文件已销毁」
 *
 * 这种共用一套清理逻辑的地方最容易写错文案与顺序，
 * 而顺序错了会导致「记录说删了、文件还在」这种最不能接受的状态。
 *
 * 运行：npm run test:sweep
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

const PAST = new Date(Date.now() - 60_000).toISOString();
const FUTURE = new Date(Date.now() + 3600_000).toISOString();

async function makeRepos() {
  const repos = createMemoryRepos();
  const user = await repos.users.create({
    email: `sweep${Math.random()}@example.com`,
    displayName: '测试',
    passwordHash: 'x',
  });

  const base = {
    senderId: user.id,
    recipientEmail: null,
    recipientUserId: null,
    files: [{ name: 'a.bin', size: 10, mime: 'application/octet-stream' }],
    totalBytes: 10,
    transferredBytes: 0,
    counterpartLabel: '测试',
  };

  // 已过期的中转
  const relay = await repos.transfers.create({
    ...base,
    code: `relay${Math.floor(Math.random() * 1e6)}`,
    mode: 'relay',
    status: 'completed',
    lanOnly: false,
    expiresAt: PAST,
    lanMeta: null,
    /* 保留档要显式给：文案按它生成（「已超过 6 小时保留期」） */
    retentionHours: 6,
  });

  // 已过期的局域网房间
  const lan = await repos.transfers.create({
    ...base,
    code: `lan${Math.floor(Math.random() * 1e6)}`,
    mode: 'lan',
    status: 'pending',
    lanOnly: true,
    expiresAt: PAST,
    lanMeta: { hostServerIp: '203.0.113.7', guestVerifiedAt: null },
  });

  // 还没过期的房间：不该被扫到
  const alive = await repos.transfers.create({
    ...base,
    code: `live${Math.floor(Math.random() * 1e6)}`,
    mode: 'lan',
    status: 'pending',
    lanOnly: true,
    expiresAt: FUTURE,
    lanMeta: null,
  });

  return { repos, relay, lan, alive };
}

async function main() {
  console.log('\n▸ 中转：先删实体，再标记过期');
{
  const { repos, relay } = await makeRepos();
  const service = new TransferService(repos);

  const purged: string[] = [];
  const cleaned = await service.sweepExpired(async (row) => {
    purged.push(row.id);
  });

    check('两条过期记录都被清理', cleaned.length === 2, String(cleaned.length));
    check('删实体被调用', purged.length === 1 && purged[0] === relay.id, JSON.stringify(purged));

  const after = await repos.transfers.findById(relay.id);
  check('状态置为 expired', after?.status === 'expired', String(after?.status));
  check(
    '文案提到 6 小时与销毁',
    Boolean(after?.errorMessage?.includes('6 小时')),
    String(after?.errorMessage),
  );
}

console.log('\n▸ 中转删实体失败 → 不标记过期（下一轮重试）');
{
  const { repos, relay } = await makeRepos();
  const service = new TransferService(repos);

  const cleaned = await service.sweepExpired(async () => {
    throw new Error('对象存储暂时不可用');
  });

  check(
    '中转被跳过，房间仍可独立过期',
    !cleaned.some((r) => r.id === relay.id),
    JSON.stringify(cleaned.map((r) => r.id)),
  );
  const after = await repos.transfers.findById(relay.id);
  check(
    '状态保持原样，等待重试',
    after?.status === 'completed',
    String(after?.status),
  );
}

console.log('\n▸ 局域网房间：不删实体、文案不说「文件已销毁」');
{
  const { repos, lan } = await makeRepos();
  const service = new TransferService(repos);

  const purged = [];
  const cleaned = await service.sweepExpired(async (row) => {
    purged.push(row.id);
  });

  check('清理了两条过期记录（中转 + 房间）', cleaned.length === 2, String(cleaned.length));
  check('只为中转调了删实体', !purged.includes(lan.id), JSON.stringify(purged));

  const after = await repos.transfers.findById(lan.id);
  check('房间状态置为 expired', after?.status === 'expired', String(after?.status));
  check(
    '文案是房间到期，不是文件销毁',
    Boolean(after?.errorMessage?.includes('房间')) && !after?.errorMessage?.includes('销毁'),
    String(after?.errorMessage),
  );
}

console.log('\n▸ 未过期的记录不受影响');
{
  const { repos, alive } = await makeRepos();
  const service = new TransferService(repos);
  await service.sweepExpired(async () => undefined);

  const after = await repos.transfers.findById(alive.id);
  check('仍在等待中', after?.status === 'pending', String(after?.status));
}

console.log('\n▸ 幂等：重复清理不会重复处理');
{
  const { repos } = await makeRepos();
  const service = new TransferService(repos);

    const first = await service.sweepExpired(async () => undefined);
    const second = await service.sweepExpired(async () => undefined);

    // 两个用例数据里各有一个过期中转 + 一个过期房间，共 2 条
    check('首次清理 2 条', first.length === 2, String(first.length));
    check('再次清理 0 条', second.length === 0, String(second.length));
}

  console.log('\n' + '─'.repeat(46));
  console.log(`过期清理：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
