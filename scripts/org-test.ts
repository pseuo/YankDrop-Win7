/**
 * 组织空间单测（NEW-6）。
 *
 * 组织空间的权限模型只有一句话：**成员可见，owner 可管**。
 * 所以测试盯的就是这句话会不会被哪条路径绕过去——尤其是
 * 「最后一个 owner 被移走」这种静默失去治理的口子，和非成员的 403 边界。
 *
 * 纯 service 层：内存仓储直接建 fixture，不起实例、不依赖数据库。
 *
 * 运行：npm run test:org
 */
import { OrgService } from '../apps/api/src/services/org.service.ts';
import { createMemoryRepos } from '../apps/api/src/repositories/memory.ts';
import { AppError, isAppError } from '../apps/api/src/lib/errors.ts';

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

function uniq(label: string): string {
  return `${label}-${Math.random().toString(36).slice(2, 10)}@example.com`;
}

/** 期待抛出 AppError，返回它供逐条断言；没抛则返回 null */
async function expectReject(fn: () => Promise<unknown>): Promise<AppError | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return isAppError(err) ? err : null;
  }
}

interface Fixture {
  repos: ReturnType<typeof createMemoryRepos>;
  service: OrgService;
  owner: { id: string };
  member: { id: string };
  stranger: { id: string };
  orgId: string;
}

/** 一套标准场景：owner 建空间，拉一个成员进来，留一个纯路人 */
async function setup(): Promise<Fixture> {
  const repos = createMemoryRepos();
  const service = new OrgService(repos);
  const owner = await repos.users.create({
    email: uniq('owner'),
    displayName: '空间所有者',
    passwordHash: 'x',
  });
  const member = await repos.users.create({
    email: uniq('member'),
    displayName: '普通成员',
    passwordHash: 'x',
  });
  const stranger = await repos.users.create({
    email: uniq('stranger'),
    displayName: '纯路人',
    passwordHash: 'x',
  });
  const org = await service.create(owner.id, { name: '研发部空间' });
  await service.addMember(org.id, owner.id, member.email);
  return { repos, service, owner, member, stranger, orgId: org.id };
}

async function main() {
  console.log('\n▸ 创建空间');
  {
    const repos = createMemoryRepos();
    const service = new OrgService(repos);
    const owner = await repos.users.create({
      email: uniq('creator'),
      displayName: '创建者',
      passwordHash: 'x',
    });

    const org = await service.create(owner.id, { name: '研发部', slug: 'rd-team' });
    check('返回 slug 与名称', org.slug === 'rd-team' && org.name === '研发部', org.slug);

    const mine = await service.mine(owner.id);
    check('创建者立即成为 owner', mine.length === 1 && mine[0].role === 'owner', JSON.stringify(mine));

    const members = await service.listMembers(org.id, owner.id);
    check(
      '名单里只有创建者一人且角色 owner',
      members.length === 1 && members[0].userId === owner.id && members[0].role === 'owner',
      JSON.stringify(members),
    );

    // 创建时允许不带 slug：自动推导，撞名时补随机后缀而不是报错
    const auto1 = await service.create(owner.id, { name: 'autosluga' });
    const auto2 = await service.create(owner.id, { name: 'autosluga' });
    check('自动推导 slug 撞名时自动加后缀', auto1.slug !== auto2.slug, `${auto1.slug} vs ${auto2.slug}`);
  }

  console.log('\n▸ 创建空间：入参校验与 slug 冲突');
  {
    const repos = createMemoryRepos();
    const service = new OrgService(repos);
    const owner = await repos.users.create({
      email: uniq('creator'),
      displayName: '创建者',
      passwordHash: 'x',
    });
    await service.create(owner.id, { name: '先到先得', slug: 'taken-slug' });

    const badSlug = await expectReject(() =>
      service.create(owner.id, { name: '非法', slug: 'Bad_Slug!' }),
    );
    check('非法 slug 被拒（400）', badSlug?.code === 'VALIDATION_FAILED', String(badSlug));

    const dupSlug = await expectReject(() =>
      service.create(owner.id, { name: '后来者', slug: 'taken-slug' }),
    );
    check('显式 slug 撞名被拒（409）', dupSlug?.code === 'CONFLICT', String(dupSlug));
  }

  console.log('\n▸ 加成员');
  {
    const fx = await setup();

    // 邮箱大小写不敏感：库里的邮箱是小写存的，邀请时大小写混合也要命中
    const newcomer = await fx.repos.users.create({
      email: uniq('newcomer'),
      displayName: '新同事',
      passwordHash: 'x',
    });
    const upper = await fx.service.addMember(fx.orgId, fx.owner.id, newcomer.email.toUpperCase());
    check('邀请邮箱大小写不敏感', upper.userId === newcomer.id, JSON.stringify(upper));
    check('新成员默认是 member 不是 owner', upper.role === 'member', upper.role);

    const again = await fx.service.addMember(fx.orgId, fx.owner.id, newcomer.email);
    check('重复邀请幂等（返回既有关系）', again.userId === newcomer.id && again.role === 'member', JSON.stringify(again));

    const ghost = await expectReject(() =>
      fx.service.addMember(fx.orgId, fx.owner.id, `ghost-${Math.random()}@example.com`),
    );
    check(
      '邀请未注册邮箱被拒，且文案要求对方先注册（不代客开户）',
      ghost?.code === 'VALIDATION_FAILED' && Boolean(ghost.message.includes('先注册')),
      String(ghost),
    );

    const notOwner = await expectReject(() =>
      fx.service.addMember(fx.orgId, fx.member.id, newcomer.email),
    );
    check('普通成员不能邀请（403）', notOwner?.code === 'FORBIDDEN' && notOwner.status === 403, String(notOwner));
  }

  console.log('\n▸ 移除成员');
  {
    const fx = await setup();

    const removed = await fx.service.removeMember(fx.orgId, fx.owner.id, fx.member.id);
    check('owner 移除普通成员成功', removed.ok === true, JSON.stringify(removed));

    const members = await fx.service.listMembers(fx.orgId, fx.owner.id);
    check('名单里不再有被移除的人', !members.some((m) => m.userId === fx.member.id), JSON.stringify(members));

    const mine = await fx.service.mine(fx.member.id);
    check('被移除者「我的空间」里不再出现该组织', !mine.some((r) => r.org.id === fx.orgId), JSON.stringify(mine));

    const gone = await expectReject(() =>
      fx.service.removeMember(fx.orgId, fx.owner.id, fx.member.id),
    );
    check('移除不在空间里的人报 404', gone?.code === 'NOT_FOUND', String(gone));

    const selfRemove = await expectReject(() =>
      fx.service.removeMember(fx.orgId, fx.owner.id, fx.owner.id),
    );
    check(
      '最后一个 owner 连自己都移不掉（末代 owner 保护）',
      selfRemove?.code === 'CONFLICT' && Boolean(selfRemove.message.includes('最后一个所有者')),
      String(selfRemove),
    );
  }

  console.log('\n▸ 末代 owner 保护：多个 owner 时才放行');
  {
    const fx = await setup();
    const backup = await fx.repos.users.create({
      email: uniq('backup'),
      displayName: '备份所有者',
      passwordHash: 'x',
    });

    // 加第二个人并直升 owner（走仓储层直写，owner 权限转移本来就不经 invite）
    await fx.repos.orgs.addMember(fx.orgId, backup.id, 'owner');

    // 现在有两个 owner：普通成员仍不能移人，但 owner 之间可以互相移
    const memberKick = await expectReject(() =>
      fx.service.removeMember(fx.orgId, fx.member.id, backup.id),
    );
    check('普通成员依然不能移人（403）', memberKick?.code === 'FORBIDDEN', String(memberKick));

    const removed = await fx.service.removeMember(fx.orgId, fx.owner.id, backup.id);
    check('owner 移除另一个 owner 成功', removed.ok === true, JSON.stringify(removed));

    const again = await expectReject(() =>
      fx.service.removeMember(fx.orgId, fx.owner.id, fx.owner.id),
    );
    check('移走备份 owner 后又回到末代保护', again?.code === 'CONFLICT', String(again));
  }

  console.log('\n▸ 非成员 403 / 组织不存在 404');
  {
    const fx = await setup();

    const peek = await expectReject(() => fx.service.listMembers(fx.orgId, fx.stranger.id));
    check(
      '在组织里但不是 owner 的管理动作 / 不在组织里的访问都是 403',
      peek?.code === 'FORBIDDEN' && peek.status === 403,
      String(peek),
    );

    const addByStranger = await expectReject(() =>
      fx.service.addMember(fx.orgId, fx.stranger.id, fx.stranger.email),
    );
    check('非成员不能邀请（403）', addByStranger?.status === 403, String(addByStranger));

    const kickByStranger = await expectReject(() =>
      fx.service.removeMember(fx.orgId, fx.stranger.id, fx.member.id),
    );
    check('非成员不能移人（403）', kickByStranger?.status === 403, String(kickByStranger));

    const ghostOrg = await expectReject(() => fx.service.listMembers('no-such-org', fx.owner.id));
    check('组织不存在是 404', ghostOrg?.code === 'NOT_FOUND' && ghostOrg.status === 404, String(ghostOrg));

    // 路人视角：别人的空间不该出现在「我的空间」里
    const strangerMine = await fx.service.mine(fx.stranger.id);
    check('非成员的「我的空间」为空', strangerMine.length === 0, JSON.stringify(strangerMine));
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`组织空间：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

void main();
