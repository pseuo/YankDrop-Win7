/**
 * 组织空间服务（NEW-6：团队/部门级的传文件边界）。
 *
 * 设计口径：
 * - **空间是团队自助的东西**：创建、加减成员都由使用者完成，
 *   后台只保留「看得到、能删除」。管理动作都找管理员会把后台变成审批流水线。
 * - **加成员不是注册通道**：被邀请的邮箱必须是本站已有账号。
 *   组织空间的语义是「把已经存在的人组织起来」，不是「替别人开户」。
 * - **最后一个 owner 不可被移除**：没有所有者的空间无法做任何管理动作，
   只能等管理员删除重建——这是一次静默的数据失去治理，必须在入口挡住。
 */
import { config } from '../lib/env.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { maskEmailForAudit } from './audit.service.js';
import { emitAudit } from './audit-bus.js';
import type {
  OrganizationRecord,
  OrgMemberRecord,
  Repos,
} from '../repositories/types.js';
import type { CreateOrgInput, Org, OrgMember, OrgRole } from '@yankdrop/shared';

/** slug 形态：小写字母/数字开头，允许中划线，2~48 位 */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

function toOrg(row: OrganizationRecord): Org {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    maxRelayBytes: row.maxRelayBytes,
    createdAt: row.createdAt,
  };
}

function toMember(row: OrgMemberRecord, user: { email: string; displayName: string } | null): OrgMember {
  return {
    userId: row.userId,
    email: user?.email ?? null,
    displayName: user?.displayName ?? null,
    role: row.role === 'owner' ? 'owner' : 'member',
    createdAt: row.createdAt,
  };
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base.length >= 2 ? base : 'org';
}

export class OrgService {
  constructor(
    private readonly repos: Repos,
    /** 仓储直接暴露给路由层做成员判定（建单时的 orgId 校验走同一口径） */
    public readonly repo = repos.orgs,
  ) {}

  async create(userId: string, input: CreateOrgInput): Promise<Org> {
    const name = input.name.trim();
    if (!SLUG_RE.test(input.slug ?? '') && input.slug) {
      throw Errors.validation('标识只能用小写字母、数字与中划线，2~48 位');
    }

    let slug = input.slug ?? slugify(name);
    if (await this.repo.findBySlug(slug)) {
      if (input.slug) throw Errors.conflict('这个标识已被使用，换一个吧');
      // 自动推导的 slug 撞名时补一段随机后缀，而不是把「起名失败」推给用户
      slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    }

    let record: OrganizationRecord;
    try {
      record = await this.repo.create({
        name,
        slug,
        maxRelayBytes: config.org.maxRelayBytes > 0 ? config.org.maxRelayBytes : null,
        createdBy: userId,
      });
    } catch (err) {
      // 内存实现用 Error('slug-taken') 表达唯一冲突；prisma 版由唯一约束抛 P2002
      if (err instanceof Error && err.message === 'slug-taken') {
        throw Errors.conflict('这个标识已被使用，换一个吧');
      }
      throw err;
    }

    void emitAudit('org.created', {
      orgId: record.id,
      slug: record.slug,
      name: record.name,
      by: userId,
    });

    logger.info('org created', { orgId: record.id, slug: record.slug, by: userId });
    return toOrg(record);
  }

  async mine(userId: string): Promise<Array<{ org: Org; role: OrgRole }>> {
    const rows = await this.repo.listForUser(userId);
    return rows.map((r) => ({ org: toOrg(r.org), role: r.role === 'owner' ? 'owner' : 'member' }));
  }

  /** 成员判定（供建单 / 列成员等多个入口共用）。组织不存在与不在空间里返回不同错误 */
  async assertMember(orgId: string, userId: string): Promise<OrgMemberRecord> {
    const org = await this.repo.findById(orgId);
    if (!org) throw Errors.notFound('组织空间不存在');
    const membership = await this.repo.findMembership(orgId, userId);
    if (!membership) throw Errors.forbidden('你不在这个组织空间里');
    return membership;
  }

  async listMembers(orgId: string, requesterId: string): Promise<OrgMember[]> {
    await this.assertMember(orgId, requesterId);
    const rows = await this.repo.listMembers(orgId);
    return Promise.all(rows.map(async (m) => toMember(m, await this.findUser(m.userId))));
  }

  /** owner 加成员。邮箱必须是已有账号；重复添加幂等返回既有关系 */
  async addMember(orgId: string, requesterId: string, email: string): Promise<OrgMember> {
    await this.assertOwner(orgId, requesterId, '只有空间所有者可以邀请成员');

    const user = await this.repos.users.findByEmail(email.trim().toLowerCase());
    if (!user) {
      throw Errors.validation(
        '这个邮箱还不是本站账号。组织空间不代客注册：请对方先注册，再邀请',
      );
    }

    const existing = await this.repo.findMembership(orgId, user.id);
    if (existing) {
      return toMember(existing, { email: user.email, displayName: user.displayName });
    }

    const record = await this.repo.addMember(orgId, user.id, 'member');
    void emitAudit('org.member.added', {
      orgId,
      memberEmail: maskEmailForAudit(user.email),
      by: requesterId,
    });
    return toMember(record, { email: user.email, displayName: user.displayName });
  }

  /** owner 移除成员。最后一个 owner 不可移除；owner 可以移除自己（前提是还有别的 owner） */
  async removeMember(orgId: string, requesterId: string, targetUserId: string): Promise<{ ok: true }> {
    await this.assertOwner(orgId, requesterId, '只有空间所有者可以移除成员');

    const members = await this.repo.listMembers(orgId);
    const owners = members.filter((m) => m.role === 'owner');
    const target = members.find((m) => m.userId === targetUserId);
    if (!target) throw Errors.notFound('这个人不在这个空间里');
    if (target.role === 'owner' && owners.length <= 1) {
      throw Errors.conflict('最后一个所有者不能被移除。先把所有者交给别人，或者直接删除空间');
    }

    await this.repo.removeMember(orgId, targetUserId);
    void emitAudit('org.member.removed', { orgId, memberUserId: targetUserId, by: requesterId });
    return { ok: true };
  }

  private async assertOwner(orgId: string, userId: string, message: string): Promise<void> {
    const membership = await this.assertMember(orgId, userId);
    if (membership.role !== 'owner') throw Errors.forbidden(message);
  }

  private findUser(userId: string): Promise<{ email: string; displayName: string } | null> {
    return this.repos.users
      .findById(userId)
      .then((u) => (u ? { email: u.email, displayName: u.displayName } : null))
      .catch(() => null);
  }
}
