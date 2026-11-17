/**
 * 组织空间路由（NEW-6）。
 *
 * 所有接口都要求登录。成员可见性：名单对成员可见（不然没人知道自己和谁共处一室），
 * 管理动作（邀请/移除）只有 owner 能做——服务层 assertOwner 是唯一判据，
 * 路由层不复制一份角色判断。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AddOrgMemberInput, CreateOrgInput, type Org, type OrgMember } from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { OrgService } from '../services/org.service.js';
import { requireAuth } from '../lib/auth-guard.js';
import { parseBody, parseParams, pickUserId } from '../lib/validate.js';

const OrgIdParams = z.object({ id: z.string().min(1).max(64) });
const MemberParams = OrgIdParams.extend({ userId: z.string().min(1).max(64) });

export async function orgRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const service = new OrgService(repos);

  /* ── 建空间（创建者成为 owner）── */
  app.post('/api/orgs', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = parseBody(CreateOrgInput, req.body);
    const org = await service.create(pickUserId(req), body);
    reply.status(201);
    return org satisfies Org;
  });

  /* ── 我所在的空间 ── */
  app.get('/api/orgs', { preHandler: requireAuth }, async (req) => {
    return service.mine(pickUserId(req));
  });

  /* ── 成员名单（成员可见）── */
  app.get('/api/orgs/:id/members', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(OrgIdParams, req.params);
    return service.listMembers(id, pickUserId(req)) satisfies Promise<OrgMember[]>;
  });

  /* ── 邀请成员（owner）── */
  app.post('/api/orgs/:id/members', {
    preHandler: requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = parseParams(OrgIdParams, req.params);
    const body = parseBody(AddOrgMemberInput, req.body);
    const member = await service.addMember(id, pickUserId(req), body.email);
    reply.status(201);
    return member satisfies OrgMember;
  });

  /* ── 移除成员（owner；最后一个 owner 受保护）── */
  app.delete('/api/orgs/:id/members/:userId', { preHandler: requireAuth }, async (req) => {
    const { id, userId } = parseParams(MemberParams, req.params);
    return service.removeMember(id, pickUserId(req), userId);
  });
}
