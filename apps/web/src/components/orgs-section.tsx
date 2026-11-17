/**
 * 组织空间（NEW-6）的设置页区块：我所在的空间、建空间、成员管理。
 *
 * 为什么放在设置页而不是独立页面：组织在这里只做「加入与归属」这一件事——
 * 它不是网盘，没有自己的文件视图；传输页按组织筛选、发送页选空间
 * 才是它真正的入口。独立页面会让「组织」看起来比它实际承载的更大。
 */
import { useState } from 'react';
import { Building2, ChevronDown, Plus, UserMinus, UserPlus } from 'lucide-react';
import { formatBytes } from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  useAddOrgMember,
  useCreateOrg,
  useMyOrgs,
  useOrgMembers,
  useRemoveOrgMember,
  type MyOrg,
} from '@/hooks/use-orgs';

export function OrgsSection() {
  const orgs = useMyOrgs();
  const [createOpen, setCreateOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const rows = orgs.data ?? [];

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[13.5px] font-semibold text-ink">组织空间</h2>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
            团队共用的传输边界：发送时选一个空间，字节归属与中转额度一起按空间算。
          </p>
        </div>
        <Button variant="secondary" size="sm" className="h-8 shrink-0" onClick={() => setCreateOpen((v) => !v)}>
          <Plus className="h-3.5 w-3.5" />
          新建空间
        </Button>
      </div>

      {createOpen && <CreateOrgForm onDone={() => setCreateOpen(false)} />}

      {orgs.isLoading ? (
        <p className="mt-4 text-[12px] text-ink-faint">加载中……</p>
      ) : rows.length === 0 ? (
        <p className="mt-4 text-[12px] leading-relaxed text-ink-faint">
          还没有加入任何空间。自己建一个，或者让空间的所有者用你的注册邮箱把你加进去。
        </p>
      ) : (
        <ul className="mt-4 space-y-2">
          {rows.map((row) => (
            <OrgRow
              key={row.org.id}
              row={row}
              expanded={expanded === row.org.id}
              onToggle={() => setExpanded((v) => (v === row.org.id ? null : row.org.id))}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function OrgRow({ row, expanded, onToggle }: { row: MyOrg; expanded: boolean; onToggle: () => void }) {
  const { org, role } = row;
  return (
    <li className="rounded-lg border border-line">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
        aria-expanded={expanded}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <Building2 className="h-4 w-4 shrink-0 text-ink-faint" />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium text-ink">{org.name}</span>
            <span className="block text-[11px] text-ink-faint">
              {org.slug}
              {org.maxRelayBytes !== null ? ` · 空间额度 ${formatBytes(org.maxRelayBytes)}` : ''}
            </span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <Badge tone={role === 'owner' ? 'yank' : 'neutral'}>{role === 'owner' ? '所有者' : '成员'}</Badge>
          <ChevronDown className={cn('h-3.5 w-3.5 text-ink-faint transition-transform', expanded && 'rotate-180')} />
        </span>
      </button>
      {expanded && <MemberPanel orgId={org.id} canManage={role === 'owner'} />}
    </li>
  );
}

function MemberPanel({ orgId, canManage }: { orgId: string; canManage: boolean }) {
  const members = useOrgMembers(orgId);
  const add = useAddOrgMember();
  const remove = useRemoveOrgMember();
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');

  const submit = () => {
    const value = email.trim();
    if (!value.includes('@')) {
      setError('请填一个邮箱');
      return;
    }
    setError('');
    void add
      .mutateAsync({ orgId, email: value })
      .then(() => setEmail(''))
      .catch(() => undefined);
  };

  return (
    <div className="border-t border-line px-3.5 py-3">
      {canManage && (
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor={`invite-${orgId}`}>邀请成员（须已是本站账号）</Label>
            <Input
              id={`invite-${orgId}`}
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setError('');
              }}
              invalid={Boolean(error)}
            />
            <FieldError>{error}</FieldError>
          </div>
          <Button variant="secondary" size="sm" className="h-9" loading={add.isPending} onClick={submit}>
            <UserPlus className="h-3.5 w-3.5" />
            加入
          </Button>
        </div>
      )}

      <ul className="mt-3 space-y-1.5">
        {(members.data ?? []).map((m) => (
          <li key={m.userId} className="flex items-center justify-between gap-2 text-[12.5px]">
            <span className="min-w-0 truncate text-ink-soft">
              {m.displayName || m.email || m.userId}
              {m.email ? <span className="ml-1.5 text-ink-faint">{m.email}</span> : null}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {m.role === 'owner' && <Badge tone="yank">所有者</Badge>}
              {canManage && m.role !== 'owner' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5 text-[11px] text-ink-faint hover:text-danger"
                  loading={remove.isPending}
                  onClick={() => void remove.mutateAsync({ orgId, userId: m.userId }).catch(() => undefined)}
                >
                  <UserMinus className="h-3 w-3" />
                  移除
                </Button>
              )}
            </span>
          </li>
        ))}
        {members.isLoading && <li className="text-[12px] text-ink-faint">成员加载中……</li>}
      </ul>
    </div>
  );
}

function CreateOrgForm({ onDone }: { onDone: () => void }) {
  const create = useCreateOrg();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [error, setError] = useState('');

  const submit = () => {
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      setError('空间名至少 2 个字符');
      return;
    }
    setError('');
    void create
      .mutateAsync({ name: trimmed, ...(slug.trim() ? { slug: slug.trim().toLowerCase() } : {}) })
      .then(() => {
        setName('');
        setSlug('');
        onDone();
      })
      .catch(() => undefined);
  };

  return (
    <div className="mt-4 space-y-3 rounded-lg border border-line bg-canvas-raised p-3.5">
      <div className="space-y-1">
        <Label htmlFor="org-name">空间名</Label>
        <Input
          id="org-name"
          placeholder="例如：研发中心"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError('');
          }}
          invalid={Boolean(error)}
        />
        <FieldError>{error}</FieldError>
      </div>
      <div className="space-y-1">
        <Label htmlFor="org-slug">标识（选填，小写字母/数字/中划线）</Label>
        <Input
          id="org-slug"
          placeholder="例如：rd-center"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
        />
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          取消
        </Button>
        <Button variant="primary" size="sm" loading={create.isPending} onClick={submit}>
          创建
        </Button>
      </div>
    </div>
  );
}
