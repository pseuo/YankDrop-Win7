/**
 * 组织空间（NEW-6）的数据层：列表、成员、建空间、加减成员。
 *
 * 与其它 hooks 的差别只有一处：**成员管理是 owner 专属**，
 * 服务端会拒绝非 owner 的请求（403），前端只负责把失败说成人话。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, friendlyMessage } from '@/lib/api';
import type { CreateOrgInput, Org, OrgMember } from '@yankdrop/shared';

export const orgEndpoints = {
  orgs: '/api/orgs',
  members: (id: string) => `/api/orgs/${id}/members`,
  member: (id: string, userId: string) => `/api/orgs/${id}/members/${userId}`,
} as const;

export interface MyOrg {
  org: Org;
  role: 'owner' | 'member';
}

export function useMyOrgs() {
  return useQuery({
    queryKey: ['orgs', 'mine'],
    queryFn: () => api.get<MyOrg[]>(orgEndpoints.orgs),
    staleTime: 30_000,
  });
}

export function useOrgMembers(orgId: string | null) {
  return useQuery({
    queryKey: ['orgs', 'members', orgId],
    queryFn: () => api.get<OrgMember[]>(orgEndpoints.members(orgId!)),
    enabled: Boolean(orgId),
  });
}

export function useCreateOrg() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrgInput) => api.post<Org>(orgEndpoints.orgs, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['orgs'] });
      toast.success('空间建好了');
    },
    onError: (err) => toast.error('没能创建空间', { description: friendlyMessage(err) }),
  });
}

export function useAddOrgMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { orgId: string; email: string }) =>
      api.post<OrgMember>(orgEndpoints.members(args.orgId), { email: args.email }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['orgs'] });
      toast.success('成员已加入');
    },
    onError: (err) => toast.error('没能邀请', { description: friendlyMessage(err) }),
  });
}

export function useRemoveOrgMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { orgId: string; userId: string }) =>
      api.del<{ ok: true }>(orgEndpoints.member(args.orgId, args.userId)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['orgs'] });
      toast.success('已移出空间');
    },
    onError: (err) => toast.error('没能移除', { description: friendlyMessage(err) }),
  });
}
