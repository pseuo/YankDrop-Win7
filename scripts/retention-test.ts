/**
 * 保留期档位 / 永久保存权限 / 单次续约 —— 服务层单测。
 *
 * 这三件事是同一条需求的三个面，所以放在一个脚本里验证：
 * - 保留档：只接受固定档位，默认 6 小时，到期时刻按档位算
 * - 永久：只有被授予权限的账号能用，否则 403（而不是静默降级成长档）
 * - 续约：每条只能一次、固定 3 小时、不可指定时长
 *
 * 为什么必须测「不可指定时长」：它是唯一一处「接口收下参数但并不采纳」的地方，
 * 最容易在后来某次重构中被"顺手修好"，于是又变回「续期 = 重选保留期」。
 *
 * 运行：npm run test:retention
 */
import { TransferService } from '../apps/api/src/services/transfer.service.ts';
import { createMemoryRepos } from '../apps/api/src/repositories/memory.ts';
import {
  DEFAULT_RETENTION_HOURS,
  formatRemaining,
  MAX_RENEWALS,
  RENEWAL_HOURS,
  RETENTION_OPTION_HOURS,
  retentionLabel,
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

function file(name: string, size = 1024) {
  return { name, size, mime: 'application/octet-stream', path: '' };
}

/** 强制走中转：preferDirect=false 且探测结论为 relay */
const RELAY_PROBE = { mode: 'relay' as const, rttMs: null, reason: '跨网', basis: 'none' as const, publicIp: null };

async function newUser(repos: ReturnType<typeof createMemoryRepos>, tag: string) {
  return repos.users.create({
    email: `${tag}-${Math.random().toString(36).slice(2)}@example.com`,
    displayName: tag,
    passwordHash: 'x',
  });
}

/** 期望抛错，返回错误文案；没抛则返回 null */
async function expectReject(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function hoursFromNow(iso: string | null): number {
  if (!iso) return Number.NaN;
  return (new Date(iso).getTime() - Date.now()) / 3600_000;
}

/**
 * 档位标签与剩余时间的单位口径。
 *
 * 这两者必须**用同一把尺**：选了「2 天」档的记录，剩余时间若显示
 * 「47 小时 59 分后销毁」，用户看到的是两个不同的数，会怀疑自己选错了档。
 * 单位的一致性不是排版问题，是正确性问题——所以单独测。
 */
function testLabels() {
  console.log('\n▸ 档位标签：24 小时以上统一用「天」');
  const expected: Array<[number, string]> = [
    [1, '1 小时'],
    [3, '3 小时'],
    [6, '6 小时'],
    [12, '12 小时'],
    [24, '1 天'],
    // 不是整天的一律「X 天 Y 小时」：小数要心算，「1 天 12 小时」直接就是答案
    [36, '1 天 12 小时'],
    [48, '2 天'],
    [168, '7 天'],
  ];
  for (const [hours, want] of expected) {
    const got = retentionLabel(hours);
    check(`${hours} 小时 → 「${want}」`, got === want, got);
  }
  check('null → 永久保存', retentionLabel(null) === '永久保存', String(retentionLabel(null)));

  // 任何非整天档都必须是「X 天 Y 小时」，绝不出现小数点
  for (const h of [25, 30, 36, 50, 100]) {
    const got = retentionLabel(h);
    check(
      `${h} 小时 → 「${got}」无小数点且含「天」`,
      !got.includes('.') && got.includes('天') && got.includes('小时'),
      got,
    );
  }

  console.log('\n▸ 剩余时间：与档位标签用同一把尺（24 小时换天）');
  const now = Date.now();
  const inHours = (h: number) => new Date(now + h * 3600_000).toISOString();

  /*
   * 最关键的一格：**刚建单**的 48 小时档记录该读作什么。
   *
   * 真实剩余是 47 小时 59 分（建单那几毫秒已经过去）。
   * 如果按小时向下拆，会说成「1 天 23 小时后销毁」，
   * 而同一行旁边的档位写着「2 天」——用户会以为文件被提前扣了时间。
   * 取整到最近整点后这里读作「2 天后销毁」，与档位一致。
   */
  check(
    '48 小时档刚建单 → 「2 天后销毁」',
    formatRemaining(inHours(47.98), now) === '2 天后销毁',
    formatRemaining(inHours(47.98), now),
  );
  check(
    '整 24 小时 → 「1 天后销毁」',
    formatRemaining(inHours(24), now) === '1 天后销毁',
    formatRemaining(inHours(24), now),
  );
  check(
    '7 天档刚建单 → 「7 天后销毁」',
    formatRemaining(inHours(167.98), now) === '7 天后销毁',
    formatRemaining(inHours(167.98), now),
  );
  // 明显不足一天时才回到「天 + 小时」，此时小时数是真的信息
  check(
    '36 小时后 → 「1 天 12 小时后销毁」',
    formatRemaining(inHours(36), now) === '1 天 12 小时后销毁',
    formatRemaining(inHours(36), now),
  );
  /*
   * 显示精度是「整点」，所以换口径的位置落在 23.5 小时，而不是 24 小时整：
   * 23.5 小时四舍五入就是 24 小时，读作「1 天」；
   * 23.4 小时不足半天进位，仍是「23 小时 X 分」。
   * 这一点刻意写进断言——否则以后有人把 Math.round 改回 Math.floor，
   * 「2 天档刚建单显示 1 天 23 小时」那个 bug 就悄悄回来了。
   */
  check(
    '23.5 小时已进位到「1 天」',
    formatRemaining(inHours(23.5), now) === '1 天后销毁',
    formatRemaining(inHours(23.5), now),
  );
  check(
    '23.4 小时仍是「23 小时 24 分」',
    formatRemaining(inHours(23.4), now) === '23 小时 24 分后销毁',
    formatRemaining(inHours(23.4), now),
  );

  /*
   * 最关键的一致性断言：档位标签与剩余时间的单位必须能对上。
   * 48 小时档的说法是「2 天」，那它在刚建单时的剩余时间也必须以天表述——
   * 否则同一条记录的两个数字会互相矛盾。
   */
  const label48 = retentionLabel(48);
  const remaining48 = formatRemaining(inHours(48), now);
  check(
    '48 小时档：标签与剩余时间同为「天」口径',
    label48.includes('天') && remaining48.includes('天'),
    `标签=${label48} 剩余=${remaining48}`,
  );
}

async function main() {
  testLabels();

  console.log('\n▸ 不选档位 → 默认 6 小时');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'default');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: false },
      { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
    );

    check('默认档是 6 小时', t.retentionHours === DEFAULT_RETENTION_HOURS, String(t.retentionHours));
    const hours = hoursFromNow(t.expiresAt);
    check(
      '到期时刻 ≈ 6 小时后',
      hours > 5.99 && hours <= 6.01,
      `${hours.toFixed(3)}h`,
    );
    check('默认记录可以续约', t.canRenew === true, String(t.canRenew));
    check('续约时长由服务端给出（3 小时）', t.renewalHours === RENEWAL_HOURS, String(t.renewalHours));
  }

  console.log('\n▸ 选定档位 → 到期时刻按档位算');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'picked');
    const service = new TransferService(repos);

    for (const hours of RETENTION_OPTION_HOURS) {
      const t = await service.create(
        {
          files: [file(`a-${hours}.bin`)],
          preferDirect: false,
          lanOnly: false,
          retentionHours: hours,
          permanent: false,
        },
        { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
      );
      const actual = hoursFromNow(t.expiresAt);
      check(
        `${retentionLabel(hours)}档：到期时刻正确`,
        t.retentionHours === hours && Math.abs(actual - hours) < 0.01,
        `档=${t.retentionHours} 实际=${actual.toFixed(3)}h`,
      );
    }
  }

  console.log('\n▸ 非法档位 → 400（不静默取整）');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'illegal');
    const service = new TransferService(repos);

    for (const bad of [2, 5, 100, 0]) {
      const msg = await expectReject(() =>
        service.create(
          {
            files: [file('a.bin')],
            preferDirect: false,
            lanOnly: false,
            retentionHours: bad,
            permanent: false,
          },
          { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
        ),
      );
      check(`${bad} 小时被拒`, msg !== null, String(msg));
    }
  }

  console.log('\n▸ 永久保存：无权限 403，有权限不写 expiresAt');
  {
    const repos = createMemoryRepos();
    const normal = await newUser(repos, 'normal');
    const privileged = await newUser(repos, 'vip');
    await repos.users.setCanUploadPermanent(privileged.id, true);
    const service = new TransferService(repos);

    const denied = await expectReject(() =>
      service.create(
        { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: true },
        { userId: normal.id, senderLabel: 'N', probe: RELAY_PROBE, senderKind: 'member', canUploadPermanent: false },
      ),
    );
    check('无权限要求永久 → 被拒', denied !== null, String(denied));
    check('拒绝文案说明可选的替代方案', Boolean(denied?.includes('7 天')), String(denied));

    const ok = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: true },
      { userId: privileged.id, senderLabel: 'V', probe: RELAY_PROBE, senderKind: 'member', canUploadPermanent: true },
    );
    check('有权限 → 创建成功', ok.id.length > 0);
    check('永久记录没有到期时刻', ok.expiresAt === null, String(ok.expiresAt));
    check('保留档为 null', ok.retentionHours === null, String(ok.retentionHours));
    /*
     * permanent 这个标记不能省：直传记录的 expiresAt / retentionHours 也是 null，
     * 只靠 null 判断会把直传说成永久。这个断言把「意图必须显式落库」钉住。
     */
    check('永久意图被显式记录', ok.permanent === true, String(ok.permanent));
    check('永久记录不可续约（本来就不过期）', ok.canRenew === false, String(ok.canRenew));

    // 永久记录照样占配额：否则特权账号可以无限堆字节
    const inUse = await repos.transfers.sumRelayBytesForUser(privileged.id, new Date().toISOString());
    check('永久记录计入中转占用', inUse === 1024, String(inUse));
  }

  console.log('\n▸ 续约：固定 3 小时、只能一次');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'renew');
    const service = new TransferService(repos);

    const t = await service.create(
      {
        files: [file('a.bin')],
        preferDirect: false,
        lanOnly: false,
        retentionHours: 1,
        permanent: false,
      },
      { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
    );
    const before = hoursFromNow(t.expiresAt);

    const renewed = await service.extendExpiry(t.id, user.id);
    const after = hoursFromNow(renewed.expiresAt);
    check('续约后到期时间 +3 小时', Math.abs(after - (before + RENEWAL_HOURS)) < 0.02, `前=${before.toFixed(2)} 后=${after.toFixed(2)}`);
    check('续约次数记为 1', renewed.extendedCount === 1, String(renewed.extendedCount));
    check('续约后不能再续', renewed.canRenew === false, String(renewed.canRenew));

    const second = await expectReject(() => service.extendExpiry(t.id, user.id));
    check(
      `第二次续约被拒（上限 ${MAX_RENEWALS} 次）`,
      second !== null && second.includes('只能续约'),
      String(second),
    );
  }

  console.log('\n▸ 续约：不接受时长参数');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'noargs');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, retentionHours: 1, permanent: false },
      { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
    );
    const before = hoursFromNow(t.expiresAt);

    /*
     * 服务层的 extendExpiry 只接受 (id, userId)，没有 hours 参数——
     * 这里用一个「强行多塞第三个参数」的调用把规则钉住：
     * 即便有人后来给签名加回 hours，这条断言也会因为增量不是 3 而失败。
     *
     * 用 Reflect.apply 而不是类型断言后直接调用：后者会丢掉 this，
     * 而 extendExpiry 依赖实例上的仓储。
     */
    const renewed = (await Reflect.apply(service.extendExpiry, service, [
      t.id,
      user.id,
      48,
    ])) as Awaited<ReturnType<TransferService['extendExpiry']>>;
    const delta = hoursFromNow(renewed.expiresAt) - before;
    check('传 48 小时也只会加 3 小时', Math.abs(delta - RENEWAL_HOURS) < 0.02, `实际增量=${delta.toFixed(2)}h`);
  }

  console.log('\n▸ 续约：别人的记录不能续');
  {
    const repos = createMemoryRepos();
    const owner = await newUser(repos, 'owner');
    const other = await newUser(repos, 'other');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: false },
      { userId: owner.id, senderLabel: 'O', probe: RELAY_PROBE, senderKind: 'member' },
    );
    const msg = await expectReject(() => service.extendExpiry(t.id, other.id));
    check('非发送方续约被拒', msg !== null && msg.includes('发送方'), String(msg));
  }

  console.log('\n▸ 永久记录不能续约');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'permrenew');
    await repos.users.setCanUploadPermanent(user.id, true);
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: true },
      { userId: user.id, senderLabel: 'P', probe: RELAY_PROBE, senderKind: 'member', canUploadPermanent: true },
    );
    const msg = await expectReject(() => service.extendExpiry(t.id, user.id));
    check('永久记录续约被拒（并说明原因）', msg !== null && msg.includes('永久'), String(msg));
  }

  console.log('\n▸ 提前删除：先删实体、状态转 canceled、幂等');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'del');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: false },
      { userId: user.id, senderLabel: 'A', probe: RELAY_PROBE, senderKind: 'member' },
    );

    const purged: string[] = [];
    const deleted = await service.deleteMine(t.id, user.id, async (row) => {
      purged.push(row.id);
    });
    check('删除后状态是 canceled', deleted.status === 'canceled', String(deleted.status));
    check('删除时调用了实体清理', purged.length === 1 && purged[0] === t.id, JSON.stringify(purged));

    // 收件页凭接收码查不到内容（已取消 → NOT_FOUND）
    const codeMsg = await expectReject(() => service.getByCode(t.code));
    check('已删除的链接取不到元数据', codeMsg !== null, String(codeMsg));

    // 再删一次：幂等，且不会重复删实体
    const again = await service.deleteMine(t.id, user.id, async (row) => {
      purged.push(row.id);
    });
    check('重复删除幂等（仍返回 canceled）', again.status === 'canceled', String(again.status));
    check('重复删除不会再次清实体', purged.length === 1, JSON.stringify(purged));
  }

  console.log('\n▸ 提前删除：非发送方 403');
  {
    const repos = createMemoryRepos();
    const owner = await newUser(repos, 'delowner');
    const other = await newUser(repos, 'delother');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: false, lanOnly: false, permanent: false },
      { userId: owner.id, senderLabel: 'O', probe: RELAY_PROBE, senderKind: 'member' },
    );
    const msg = await expectReject(() => service.deleteMine(t.id, other.id));
    check('非发送方删除被拒', msg !== null && msg.includes('发送方'), String(msg));
  }

  console.log('\n▸ 直传记录：没有保留期，也不进档位');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'lan');
    const service = new TransferService(repos);

    const t = await service.create(
      { files: [file('a.bin')], preferDirect: true, lanOnly: false, permanent: false },
      { userId: user.id, senderLabel: 'A', probe: { ...RELAY_PROBE, mode: 'lan' }, senderKind: 'member' },
    );
    check('直传模式', t.mode === 'lan', String(t.mode));
    check('直传没有到期时刻', t.expiresAt === null, String(t.expiresAt));
    check('直传不可续约', t.canRenew === false, String(t.canRenew));
    // 关键区分：直传的 null 不是「永久」，这个标记必须是 false
    check('直传不是永久（null 不等于永久）', t.permanent === false, String(t.permanent));
  }

  console.log('\n▸ 降级沿用原保留档（不被悄悄改回 6 小时）');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'degrade');
    const service = new TransferService(repos);

    const t = await service.create(
      {
        files: [file('a.bin')],
        preferDirect: true,
        lanOnly: false,
        retentionHours: 48,
        permanent: false,
      },
      { userId: user.id, senderLabel: 'A', probe: { ...RELAY_PROBE, mode: 'lan' }, senderKind: 'member' },
    );
    check('建房时是直传且无到期时刻', t.mode === 'lan' && t.expiresAt === null);

    const degraded = await service.degradeToRelay(t.id, user.id, 'ice-failed');
    const hours = hoursFromNow(degraded.expiresAt);
    check('降级后变成中转', degraded.mode === 'relay', String(degraded.mode));
    check('降级没有把它变成永久', degraded.permanent === false, String(degraded.permanent));
    check(
      '降级后仍是 48 小时档（不是默认 6 小时）',
      degraded.retentionHours === 48 && Math.abs(hours - 48) < 0.02,
      `档=${degraded.retentionHours} 实际=${hours.toFixed(2)}h`,
    );
  }

  console.log('\n▸ 历史直传记录降级：补默认档，不能被当成永久');
  {
    /*
     * 这条覆盖的是一个「数据上看起来一样、语义完全不同」的坑：
     * 引入档位之前的直传记录，retentionHours 与 expiresAt 都是 null，
     * 与「用户明确选了永久」在字段上无法区分。
     * 如果降级时用 `retentionHours === null` 判断永久，
     * 那么每一条历史直传记录降级后都会变成永不清理——
     * 一批本该 6 小时后销毁的文件会永远占着磁盘。
     */
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'legacy');
    const service = new TransferService(repos);

    // 直接写库模拟历史记录：没有档位、没有到期时刻、permanent = false
    const legacy = await repos.transfers.create({
      code: `legacy${Math.floor(Math.random() * 1e6)}`,
      senderId: user.id,
      recipientEmail: null,
      recipientUserId: null,
      mode: 'lan',
      status: 'pending',
      lanOnly: false,
      files: [file('old.bin')],
      totalBytes: 1024,
      transferredBytes: 0,
      counterpartLabel: '同网',
      expiresAt: null,
      lanMeta: null,
      pinHash: null,
      maxDownloads: null,
      retentionHours: null,
      permanent: false,
    });

    const degraded = await service.degradeToRelay(legacy.id, user.id, 'ice-failed');
    check('降级后拿到默认档', degraded.retentionHours === DEFAULT_RETENTION_HOURS, String(degraded.retentionHours));
    check('降级后有过期时刻', degraded.expiresAt !== null, String(degraded.expiresAt));
    check('降级后仍不是永久', degraded.permanent === false, String(degraded.permanent));
  }

  console.log('\n▸ 明确的永久直传降级：保持永久');
  {
    const repos = createMemoryRepos();
    const user = await newUser(repos, 'permdegrade');
    await repos.users.setCanUploadPermanent(user.id, true);
    const service = new TransferService(repos);

    // 建房时就要求永久，但探测判成直传（同网）
    const t = await service.create(
      { files: [file('a.bin')], preferDirect: true, lanOnly: false, permanent: true },
      {
        userId: user.id,
        senderLabel: 'A',
        probe: { ...RELAY_PROBE, mode: 'lan' },
        senderKind: 'member',
        canUploadPermanent: true,
      },
    );
    check('永久直传创建成功', t.mode === 'lan' && t.permanent === true, `${t.mode}/${t.permanent}`);

    const degraded = await service.degradeToRelay(t.id, user.id, 'ice-failed');
    check('降级为中转', degraded.mode === 'relay', String(degraded.mode));
    check('仍然保持永久（不被补上期限）', degraded.expiresAt === null, String(degraded.expiresAt));
    check('永久意图仍然为 true', degraded.permanent === true, String(degraded.permanent));
  }

  console.log('\n──────────────────────────────────────────────');
  const total = pass + fail;
  const tone = fail === 0 ? '\x1b[32m' : '\x1b[31m';
  console.log(`保留期 / 永久权限 / 续约：${tone}通过 ${pass} / ${total}\x1b[0m`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
