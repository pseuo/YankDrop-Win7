import { useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  Download,
  KeyRound,
  LogOut,
  Mail as MailIcon,
  Monitor,
  Pencil,
  ShieldAlert,
  Smartphone,
  Tablet,
  Trash2,
} from 'lucide-react';
import {
  ChangePasswordInput,
  formatRelativeTime,
  PAT_DEFAULT_TTL_DAYS,
  PAT_SCOPE_DESCRIPTION,
  PAT_SCOPE_LABEL,
  type CreatedPersonalAccessToken,
  type PatScope,
  type PersonalAccessToken,
} from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { useProfile, useRevokeSession, useSessions } from '@/hooks/use-transfers';
import {
  SCOPE_SHORT_LABEL,
  tokenStatusLabel,
  useCreateToken,
  usePreviewWeeklyDigest,
  useRevokeToken,
  useTokens,
  useUpdateWeeklyDigest,
  useWeeklyDigestPref,
} from '@/hooks/use-new-entry';
import { api, endpoints, friendlyMessage, getAccessToken } from '@/lib/api';
import { isPushSupported, pushConsent, subscribePush, unsubscribePush } from '@/lib/push';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import { Separator, Skeleton } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { useI18n, type Locale } from '@/lib/i18n';
import { useTheme, type ThemeMode } from '@/lib/theme';
import { OrgsSection } from '@/components/orgs-section';

export function SettingsPage() {
  const { t, locale, setLocale } = useI18n();
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const { logout } = useAuth();
  const profile = useProfile();
  const sessions = useSessions();
  const revoke = useRevokeSession();
  /** 改昵称用内联编辑：一个字段跳一次弹窗太重 */
  const [editingName, setEditingName] = useState(false);

  return (
    <div className="mx-auto max-w-2xl space-y-8">
      <header className="animate-yank-in">
        <p className="eyebrow">{t('settings.title')}</p>
        <h1 className="display mt-1.5 text-3xl text-ink">{t('settings.account')}</h1>
      </header>

      {/* 语言：默认中文，可切英文。切换立即生效并持久化（见 lib/i18n） */}
      <section className="card-surface animate-slide-up rounded-xl p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[13.5px] font-semibold text-ink">{t('settings.language')}</h2>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
              {t('settings.languageDesc')}
            </p>
          </div>
          <div className="flex shrink-0 rounded-md border border-line p-0.5" role="group" aria-label={t('settings.language')}>
            {(['zh-CN', 'en-US'] as Locale[]).map((l) => (
              <button
                key={l}
                type="button"
                aria-pressed={locale === l}
                onClick={() => setLocale(l)}
                className={cn(
                  'rounded px-2.5 py-1 text-[11.5px] transition-colors',
                  locale === l
                    ? 'bg-yank-400 text-yank-ink'
                    : 'text-ink-muted hover:text-ink',
                )}
              >
                {t(l === 'zh-CN' ? 'settings.languageZh' : 'settings.languageEn')}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 外观：与顶栏快捷按钮共享同一份 ThemeProvider 状态 */}
      <section className="card-surface animate-slide-up rounded-xl p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[13.5px] font-semibold text-ink">{t('settings.appearance')}</h2>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
              {t('settings.appearanceDesc')}
            </p>
          </div>
          <div className="flex shrink-0 rounded-md border border-line p-0.5" role="group" aria-label={t('settings.appearance')}>
            {(['system', 'light', 'dark'] as ThemeMode[]).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={themeMode === m}
                onClick={() => setThemeMode(m)}
                className={cn(
                  'rounded px-2.5 py-1 text-[11.5px] transition-colors',
                  themeMode === m
                    ? 'bg-yank-400 text-yank-ink'
                    : 'text-ink-muted hover:text-ink',
                )}
              >
                {t(m === 'system' ? 'settings.themeSystem' : m === 'light' ? 'settings.themeLight' : 'settings.themeDark')}
              </button>
            ))}
          </div>
        </div>
      </section>

      {editingName && (
        <ProfileNameDialog
          initial={profile.data?.displayName ?? ''}
          onClose={() => setEditingName(false)}
        />
      )}

      {/* 组织空间：加入/建空间/成员管理（发送页选空间后，额度与归属按空间算） */}
      <OrgsSection />

      {/* 账号 */}
      <section className="card-surface animate-slide-up rounded-xl p-5">
        <h2 className="text-[13.5px] font-semibold text-ink">账号</h2>
        {profile.isLoading ? (
          <div className="mt-3 space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-56" />
          </div>
        ) : (
          <dl className="mt-3 space-y-2.5">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-[12.5px] text-ink-muted">昵称</dt>
              <dd className="flex items-center gap-2">
                <span className="text-[13px] text-ink">{profile.data?.displayName ?? '—'}</span>
                <button
                  type="button"
                  aria-label="修改昵称"
                  onClick={() => setEditingName(true)}
                  className="grid h-6 w-6 place-items-center rounded-xs text-ink-faint transition-colors hover:bg-wash-strong hover:text-ink-soft"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-[12.5px] text-ink-muted">邮箱</dt>
              <dd className="font-mono text-[12.5px] text-ink-soft">{profile.data?.email ?? '—'}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-[12.5px] text-ink-muted">注册时间</dt>
              <dd className="tabular text-[12.5px] text-ink-soft">
                {profile.data ? formatRelativeTime(profile.data.createdAt) : '—'}
              </dd>
            </div>
          </dl>
        )}
      </section>

      {/* 修改密码 */}
      <PasswordSection onDone={() => void logout()} />

      {/* 设备会话 */}
      <section className="card-surface animate-slide-up rounded-xl p-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-[13.5px] font-semibold text-ink">登录的设备</h2>
            <p className="mt-0.5 text-[11.5px] text-ink-faint">
              令牌存服务端，这里随时可以踢掉不认识的设备。
            </p>
          </div>
          <Badge tone="neutral">{sessions.data?.length ?? 0} 台</Badge>
        </div>

        <Separator className="my-4" />

        {sessions.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-14 rounded-lg" />
            <Skeleton className="h-14 rounded-lg" />
          </div>
        ) : (
          <ul className="space-y-1.5">
            {(sessions.data ?? []).map((s, index) => (
              <li
                key={s.id}
                className={cn(
                  'flex items-center gap-3 rounded-lg border border-line/70 bg-canvas-raised/40 px-3.5 py-2.5',
                  'transition-colors hover:border-line-strong',
                )}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-sm bg-wash text-ink-muted">
                  {deviceIcon(s.userAgent)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] font-medium text-ink">
                    {deviceLabel(s.userAgent)}
                    {index === 0 && (
                      <span className="ml-2 rounded-xs bg-yank-400/15 px-1.5 py-0.5 text-[10px] text-yank-300">
                        当前
                      </span>
                    )}
                  </p>
                  <p className="tabular mt-0.5 truncate text-[11px] text-ink-faint">
                    {s.ip ?? '未知地址'} · {formatRelativeTime(s.createdAt)}登录
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="退出这台设备"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(s.id)}
                  className="text-ink-faint hover:bg-danger/12 hover:text-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 我的数据（U7）：个人信息合规里最常被问到的两项之一 */}
      <DataSection />

      {/* 用量周报（C 组） */}
      <WeeklyDigestSection />

      {/* 浏览器推送（取件回执 / 到期提醒的第二通道） */}
      <PushNotificationSection />

      {/* 访问令牌（B 组：开放 API） */}
      <TokenSection />

      {/* 危险区 */}
      <section className="animate-slide-up rounded-xl border border-danger/20 bg-danger/[0.04] p-5">
        <h2 className="text-[13.5px] font-semibold text-ink">危险操作</h2>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] leading-relaxed text-ink-muted">
            退出会吊销这台设备的刷新令牌，进行中的传输会被取消。
          </p>
          <Button variant="secondary" size="sm" onClick={() => void logout()} className="shrink-0">
            <LogOut className="h-3.5 w-3.5" />
            退出当前账号
          </Button>
        </div>

        <Separator className="my-4 border-danger/15" />

        {/* 注销：与退出分成两件事，避免「想换个设备」的人误触 */}
        <DeleteAccountBlock email={profile.data?.email ?? ''} onDone={() => void logout()} />
      </section>
    </div>
  );
}

/* ── 改昵称弹窗 ── */
function ProfileNameDialog({ initial, onClose }: { initial: string; onClose: () => void }) {
  const [value, setValue] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    const next = value.trim();
    if (!next) {
      setError('昵称不能为空');
      return;
    }
    setPending(true);
    try {
      await api.patch(endpoints.profile, { displayName: next });
      toast.success('昵称已更新');
      onClose();
    } catch (err) {
      setError(friendlyMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>修改昵称</DialogTitle>
          <DialogDescription>
            昵称会显示在对方的收件页上（「来自 XX」）。邮箱不能改，它是登录标识。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-1.5">
          <Label htmlFor="profile-name">昵称</Label>
          <Input
            id="profile-name"
            value={value}
            maxLength={32}
            autoFocus
            onChange={(e) => {
              setValue(e.target.value);
              setError('');
            }}
          />
          <FieldError>{error}</FieldError>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={pending} onClick={() => void submit()}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── 我的数据导出 ── */
function DataSection() {
  const [pending, setPending] = useState(false);

  const download = async () => {
    setPending(true);
    try {
      const token = getAccessToken();
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const res = await fetch(endpoints.exportData, { credentials: 'include', headers });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error?.message ?? '导出失败');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `yankdrop-我的数据-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast.success('已导出');
    } catch (err) {
      toast.error('导出失败', {
        description: err instanceof Error ? err.message : '请稍后重试',
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-center gap-2">
        <Download className="h-3.5 w-3.5 text-ink-muted" />
        <h2 className="text-[13.5px] font-semibold text-ink">我的数据</h2>
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
        导出你的账号信息、当前有效的登录会话，以及你发起的全部传输记录（JSON）。
        中转文件的实体在到期后已销毁，导出内容只有元数据；他人发给你的传输不在范围内。
      </p>
      <Button variant="secondary" size="sm" className="mt-4" loading={pending} onClick={() => void download()}>
        <Download className="h-3.5 w-3.5" />
        导出我的数据
      </Button>
    </section>
  );
}

/* ─────────────── 访问令牌（B 组：开放 API）─────────────── */

/**
 * 访问令牌管理。
 *
 * 这一块存在的意义是：让「脚本 / CI / NAS」能用一条**可撤销、权限受限**的通道
 * 调 /api/v1，而不必把账号密码塞进配置文件。
 *
 * 两条文案上的硬要求（都是踩过坑才写上去的）：
 * 1. 明文**只出现一次**，并且必须明确告诉用户「关掉就再也看不到」——
 *    不说清楚，用户会以为「以后还能在这里复制」。
 * 2. 必须写明「它只能调开放 API，调不了网页接口」。这是令牌域隔离的
 *    用户可见面：不说，用户会以为拿到一把万能钥匙。
 */
function TokenSection() {
  const tokens = useTokens();
  const revoke = useRevokeToken();
  const [createOpen, setCreateOpen] = useState(false);
  /** 刚创建的那把（含明文）。只在创建成功后短暂存在，关掉即丢弃 */
  const [justCreated, setJustCreated] = useState<CreatedPersonalAccessToken | null>(null);
  const [revoking, setRevoking] = useState<PersonalAccessToken | null>(null);

  const active = (tokens.data ?? []).filter((t) => t.active);

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[13.5px] font-semibold text-ink">访问令牌</h2>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
            给脚本 / CI / NAS 用的钥匙。它只能调<strong className="text-ink-muted">开放 API（/api/v1）</strong>
            ，调不了网页接口，随时可以撤销。
          </p>
        </div>
        <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setCreateOpen(true)}>
          <KeyRound className="h-3.5 w-3.5" />
          新建
        </Button>
      </div>

      <Separator className="my-4" />

      {tokens.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-12 rounded-lg" />
        </div>
      ) : (tokens.data ?? []).length === 0 ? (
        <p className="py-3 text-center text-[12px] text-ink-faint">
          还没有令牌。写脚本要读传输记录、或者让 NAS 自动上传时，再建一把。
        </p>
      ) : (
        <ul className="space-y-1.5">
          {(tokens.data ?? []).map((t) => {
            const status = tokenStatusLabel(t);
            return (
              <li
                key={t.id}
                className={cn(
                  'flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-line/70 bg-canvas-raised/40 px-3.5 py-2.5',
                  !t.active && 'opacity-60',
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] text-ink">{t.name}</span>
                    <Badge tone={status.tone === 'ok' ? 'ok' : status.tone === 'danger' ? 'danger' : 'neutral'}>
                      {status.text}
                    </Badge>
                  </div>
                  <p className="mt-0.5 font-mono text-[11px] text-ink-faint">
                    {t.hint}
                    <span className="ml-2 font-sans">
                      {t.scopes.map((s) => SCOPE_SHORT_LABEL[s] ?? s).join(' · ')}
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-ink-faint">
                    {t.lastUsedAt ? `最近使用 ${formatRelativeTime(t.lastUsedAt)}` : '从未使用'}
                    {t.expiresAt ? ` · ${new Date(t.expiresAt).toLocaleDateString('zh-CN')} 过期` : ' · 不过期'}
                  </p>
                </div>
                {t.active && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="shrink-0 text-danger hover:text-danger"
                    onClick={() => setRevoking(t)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    撤销
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {active.length > 0 && (
        <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
          当前有 {active.length} 把可用的令牌。长期不用的建议撤掉——
          一把没人记得的钥匙，是最容易被忘在配置文件里的那种。
        </p>
      )}

      {/* 新建 */}
      <CreateTokenDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(created) => {
          setCreateOpen(false);
          setJustCreated(created);
        }}
      />

      {/* 明文只出现一次 */}
      <TokenSecretDialog created={justCreated} onClose={() => setJustCreated(null)} />

      {/* 撤销二次确认：误点一下就让生产脚本停摆，代价太大 */}
      <Dialog open={Boolean(revoking)} onOpenChange={(v) => !v && setRevoking(null)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>撤销「{revoking?.name}」？</DialogTitle>
            <DialogDescription>
              撤销后下一次请求就会 401，而且<strong className="text-ink-soft">无法恢复</strong>——
              要用只能重新建一把。正在跑它的脚本会立刻失败。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRevoking(null)}>
              再想想
            </Button>
            <Button
              variant="danger"
              loading={revoke.isPending}
              onClick={() => {
                if (!revoking) return;
                void revoke.mutateAsync(revoking.id).then(() => setRevoking(null));
              }}
            >
              撤销
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** 新建令牌：名字 + 权限 + 有效期 */
function CreateTokenDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (created: CreatedPersonalAccessToken) => void;
}) {
  const create = useCreateToken();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<PatScope[]>(['transfers:read']);
  const [ttlDays, setTtlDays] = useState(PAT_DEFAULT_TTL_DAYS);

  const reset = () => {
    setName('');
    setScopes(['transfers:read']);
    setTtlDays(PAT_DEFAULT_TTL_DAYS);
  };

  const toggle = (scope: PatScope) => {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  };

  const submit = async () => {
    if (!name.trim() || scopes.length === 0) return;
    try {
      const created = await create.mutateAsync({ name: name.trim(), scopes, ttlDays });
      reset();
      onCreated(created);
    } catch {
      /* 提示已在 mutation 层处理 */
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && (reset(), onClose())}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>新建访问令牌</DialogTitle>
          <DialogDescription>
            给它起个能认出来的名字（比如 nas-backup / ci-deploy），并只勾它真正需要的权限。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="token-name">名字</Label>
            <Input
              id="token-name"
              placeholder="nas-backup"
              value={name}
              maxLength={48}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>权限</Label>
            <div className="space-y-1.5">
              {(['transfers:read', 'transfers:write', 'upload:relay'] as PatScope[]).map((scope) => (
                <button
                  key={scope}
                  type="button"
                  onClick={() => toggle(scope)}
                  className={cn(
                    'flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors',
                    scopes.includes(scope)
                      ? 'border-yank-400/50 bg-yank-400/[0.07]'
                      : 'border-line hover:border-line-strong',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-xs border',
                      scopes.includes(scope)
                        ? 'border-yank-400 bg-yank-400 text-[#0a1200]'
                        : 'border-line-strong',
                    )}
                  >
                    {scopes.includes(scope) && <Check className="h-3 w-3" strokeWidth={3} />}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12.5px] text-ink">{PAT_SCOPE_LABEL[scope]}</span>
                    <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-faint">
                      {PAT_SCOPE_DESCRIPTION[scope]}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>有效期</Label>
            <div className="flex flex-wrap gap-1.5">
              {[
                { days: 7, label: '7 天' },
                { days: 30, label: '30 天' },
                { days: 90, label: '90 天' },
                { days: 365, label: '1 年' },
                { days: 0, label: '不过期' },
              ].map((opt) => (
                <button
                  key={opt.days}
                  type="button"
                  onClick={() => setTtlDays(opt.days)}
                  className={cn(
                    'rounded-md border px-2.5 py-1.5 text-[11.5px] transition-colors',
                    ttlDays === opt.days
                      ? 'border-yank-400/50 bg-yank-400/12 text-yank-300'
                      : 'border-line text-ink-muted hover:border-line-strong hover:text-ink-soft',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {ttlDays === 0 && (
              <p className="text-[11px] leading-relaxed text-warn">
                不过期的令牌不会自己失效。放在常驻机器上很省事，但请务必记住它放在哪——
                真出事时，撤销是唯一的手段。
              </p>
            )}
          </div>

          <Button
            variant="primary"
            block
            loading={create.isPending}
            disabled={!name.trim() || scopes.length === 0}
            onClick={() => void submit()}
          >
            创建
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 明文展示（只有这一次）。
 *
 * 关掉这个弹窗，明文就彻底消失——服务端只存哈希。
 * 所以这里刻意**不**提供「稍后再看」，只提供「复制」。
 */
function TokenSecretDialog({
  created,
  onClose,
}: {
  created: CreatedPersonalAccessToken | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <Dialog
      open={Boolean(created)}
      onOpenChange={(v) => {
        if (!v) {
          setCopied(false);
          onClose();
        }
      }}
    >
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>令牌已创建</DialogTitle>
          <DialogDescription>
            这串东西<strong className="text-danger">只会显示这一次</strong>。
            关掉就再也拿不回来了，只能重新建一把——请现在复制走。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="rounded-lg border border-warn/30 bg-warn/[0.06] p-3">
            <code className="block break-all font-mono text-[11.5px] leading-relaxed text-ink-soft">
              {created?.secret}
            </code>
          </div>

          <Button variant="primary" block onClick={() => void copy()}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? '已复制' : '复制令牌'}
          </Button>

          <div className="rounded-lg border border-line/70 bg-canvas-raised/40 p-3">
            <p className="text-[11.5px] leading-relaxed text-ink-muted">
              用法：把它放进 <code className="font-mono text-ink-soft">Authorization</code> 头。
            </p>
            <code className="mt-1.5 block break-all font-mono text-[11px] leading-relaxed text-ink-faint">
              curl -H "Authorization: Bearer {created?.secret.slice(0, 12)}…" {apiV1Origin()}/api/v1/me
            </code>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 当前站点的 origin（给用法示例用）。同源部署时就是 location.origin */
function apiV1Origin(): string {
  const base = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
  return base.replace(/\/$/, '') || window.location.origin;
}

/* ── 注销账号 ── */
function DeleteAccountBlock({ email, onDone }: { email: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [pending, setPending] = useState(false);

  const ok = email.length > 0 && confirm.trim().toLowerCase() === email.trim().toLowerCase();

  const submit = async () => {
    setPending(true);
    try {
      await api.post(endpoints.deleteAccount, { confirmEmail: confirm.trim() });
      toast.success('账号已注销');
      setOpen(false);
      onDone();
    } catch (err) {
      toast.error('注销失败', {
        description: friendlyMessage(err),
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="text-[12.5px] text-ink-soft">注销账号</p>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
          永久删除账号、全部登录会话与传输记录，并把仍在服务器上的中转文件一并清掉。不可撤销。
        </p>
      </div>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)} className="shrink-0">
        <Trash2 className="h-3.5 w-3.5" />
        注销
      </Button>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!v) {
            setConfirm('');
            setOpen(false);
          }
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>确定要注销吗？</DialogTitle>
            <DialogDescription>
              账号、登录会话、传输记录都会被永久删除，服务器上的中转文件也会被清掉。这一步无法撤销。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger/[0.06] px-3 py-2">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />
              <p className="text-[11.5px] leading-relaxed text-ink-muted">
                只是想换台设备用？请用上面的「退出当前账号」，不要注销。
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="delete-confirm">
                输入账号邮箱 <span className="font-mono text-ink-soft">{email}</span> 以确认
              </Label>
              <Input
                id="delete-confirm"
                value={confirm}
                placeholder="输入后「确认注销」才会亮起"
                onChange={(e) => setConfirm(e.target.value)}
              />
            </div>

            <Button
              variant="danger"
              block
              disabled={!ok}
              loading={pending}
              onClick={() => void submit()}
            >
              <Trash2 className="h-3.5 w-3.5" />
              确认注销
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * 修改密码。
 *
 * 成功后服务端会吊销**全部**刷新令牌（含当前这台），因此这里必须把用户送回登录页，
 * 而不是留在原地说「改好了」——否则下一次刷新悄悄失败，用户会以为是产品坏了。
 */
function PasswordSection({ onDone }: { onDone: () => void }) {
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);

  const setField = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((prev) => ({ ...prev, [key]: e.target.value }));
    setErrors((prev) => ({ ...prev, [key]: '', form: '' }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    const parsed = ChangePasswordInput.safeParse({
      currentPassword: form.currentPassword,
      newPassword: form.newPassword,
    });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }
    if (form.newPassword !== form.confirm) {
      setErrors({ confirm: '两次输入的密码不一致' });
      return;
    }

    setPending(true);
    try {
      await api.post(endpoints.changePassword, parsed.data);
      toast.success('密码已修改，请用新密码重新登录');
      onDone();
    } catch (err) {
      setErrors({ form: friendlyMessage(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-center gap-2">
        <KeyRound className="h-3.5 w-3.5 text-ink-muted" />
        <h2 className="text-[13.5px] font-semibold text-ink">修改密码</h2>
      </div>
      <p className="mt-0.5 text-[11.5px] text-ink-faint">
        改完会退出所有设备，需要用新密码重新登录——这是防止旧密码泄露后被继续使用。
      </p>

      <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="current-password">当前密码</Label>
          <Input
            id="current-password"
            type="password"
            autoComplete="current-password"
            value={form.currentPassword}
            onChange={setField('currentPassword')}
            invalid={Boolean(errors.currentPassword)}
          />
          <FieldError>{errors.currentPassword}</FieldError>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="new-password">新密码</Label>
            <Input
              id="new-password"
              type="password"
              autoComplete="new-password"
              placeholder="至少 8 位"
              value={form.newPassword}
              onChange={setField('newPassword')}
              invalid={Boolean(errors.newPassword)}
            />
            <FieldError>{errors.newPassword}</FieldError>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="confirm-password">再输一次</Label>
            <Input
              id="confirm-password"
              type="password"
              autoComplete="new-password"
              value={form.confirm}
              onChange={setField('confirm')}
              invalid={Boolean(errors.confirm)}
            />
            <FieldError>{errors.confirm}</FieldError>
          </div>
        </div>

        {errors.form && (
          <div
            className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] leading-relaxed text-danger"
            role="alert"
          >
            {errors.form}
          </div>
        )}

        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          更新密码
        </Button>
      </form>
    </section>
  );
}

function deviceIcon(ua: string | null) {
  const s = ua ?? '';
  if (/iPad/i.test(s)) return <Tablet className="h-4 w-4" />;
  if (/Mobile|iPhone|Android/i.test(s)) return <Smartphone className="h-4 w-4" />;
  return <Monitor className="h-4 w-4" />;
}

function deviceLabel(ua: string | null) {
  const s = ua ?? '';
  if (/Edg/i.test(s)) return 'Edge 浏览器';
  if (/Chrome/i.test(s)) return 'Chrome 浏览器';
  if (/Safari/i.test(s) && !/Chrome/i.test(s)) return 'Safari 浏览器';
  if (/Firefox/i.test(s)) return 'Firefox 浏览器';
  if (/iPad/i.test(s)) return 'iPad';
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/Android/i.test(s)) return 'Android 设备';
  return '未知设备';
}

/* ─────────────── 用量周报（C 组）─────────────── */

/**
 * 周报订阅开关。
 *
 * 三条 UI 决策，都是为了「别让这封信变成垃圾邮件」：
 *
 * 1. **默认是开的，但开关就摆在设置页**，而且写明「随时可关」。
 *    做不到的可撤销性不该卖，做得到的就该说清楚。
 * 2. **给一个「发一封给我看看」**。周报只在周一发，改完设置没有任何即时反馈，
 *    用户只能等一周才知道自己点了个什么——那时候他已经忘了。
 * 3. **不放在危险区、不用红色**。它不是营销邮件，是「你自己发出去的东西的回执」，
 *    语气应当与「设备会话」同一档。
 */
function WeeklyDigestSection() {
  const pref = useWeeklyDigestPref();
  const update = useUpdateWeeklyDigest();
  const preview = usePreviewWeeklyDigest();

  const enabled = pref.data?.enabled ?? false;

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[13.5px] font-semibold text-ink">用量周报</h2>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
            每周一给你发一封：上周发了多少、对方取走多少、走中转占了多少字节。
            只统计你自己发出去的东西。
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="用量周报开关"
          disabled={pref.isLoading || update.isPending}
          onClick={() => update.mutate(!enabled)}
          className={cn(
            'relative mt-1 h-6 w-11 shrink-0 rounded-full transition-colors',
            enabled ? 'bg-yank-400' : 'bg-white/12',
            (pref.isLoading || update.isPending) && 'opacity-50',
          )}
        >
          <span
            className={cn(
              'absolute top-0.5 h-5 w-5 rounded-full bg-ink transition-transform',
              enabled ? 'translate-x-5.5' : 'translate-x-0.5',
            )}
          />
        </button>
      </div>

      <Separator className="my-4" />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11.5px] leading-relaxed text-ink-muted">
          {pref.isLoading
            ? '正在读取…'
            : enabled
              ? pref.data?.lastSentAt
                ? `上次发送：${formatRelativeTime(pref.data.lastSentAt)}`
                : '还没发过第一封——下周一你会收到。'
              : '已关闭。想看了随时打开，不会补发历史周报。'}
        </p>
        <Button
          variant="ghost"
          size="sm"
          disabled={preview.isPending}
          onClick={() => preview.mutate()}
          className="shrink-0"
        >
          <MailIcon className="h-3.5 w-3.5" />
          {preview.isPending ? '发送中…' : '发一封给我看看'}
        </Button>
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
        上周没有任何传输时不发信——零数据的周报只是噪音。
      </p>
    </section>
  );
}

/**
 * 浏览器推送开关。
 *
 * 三条设计判断：
 * 1. **只服务登录用户**：匿名收件人没有账号、无法持有订阅，所以这里明确写清
 *    「接收方是匿名的，收不到推送」——与其让用户困惑「为什么对方没收到」，
 *    不如 upfront 说清它是「你自己发出去的东西的回执」通道。
 * 2. **权限弹窗由点击触发**：subscribePush 内部才 requestPermission，
 *    进设置页不弹窗。拒绝过的人浏览器会记住，这里给出「去浏览器设置放行」的提示。
 * 3. **不支持就整块隐藏**：iOS Safari / 未装 SW 的环境看不到这块，
 *    而不是显示一个点了没反应的开关。
 */
function PushNotificationSection() {
  const [enabled, setEnabled] = useState(pushConsent);
  const [busy, setBusy] = useState(false);
  const supported = isPushSupported();

  if (!supported) return null;

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (enabled) {
        await unsubscribePush((path, body) => api.post(path, body));
        setEnabled(false);
        toast.success('已关闭浏览器推送');
      } else {
        const result = await subscribePush((path, body) => api.post(path, body));
        if (result === 'subscribed') {
          setEnabled(true);
          toast.success('已开启浏览器推送');
        } else if (result === 'permission-denied') {
          toast.error('浏览器通知权限被拒绝，请在浏览器设置里允许后重试');
        } else if (result === 'disabled') {
          toast.error('服务端未开启推送通道，请联系管理员');
        } else if (result === 'unsupported') {
          toast.error('当前浏览器不支持推送通知');
        } else {
          toast.error('订阅失败，请稍后重试');
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card-surface animate-slide-up rounded-xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[13.5px] font-semibold text-ink">浏览器推送</h2>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
            对方取件、或文件快到期时，直接在设备上提醒你——不用等邮件。
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="浏览器推送开关"
          disabled={busy}
          onClick={() => void toggle()}
          className={cn(
            'relative mt-1 h-6 w-11 shrink-0 rounded-full transition-colors',
            enabled ? 'bg-yank-400' : 'bg-white/12',
            busy && 'opacity-50',
          )}
        >
          <span
            className={cn(
              'absolute top-0.5 h-5 w-5 rounded-full bg-ink transition-transform',
              enabled ? 'translate-x-5.5' : 'translate-x-0.5',
            )}
          />
        </button>
      </div>

      <Separator className="my-4" />

      <div className="flex items-start gap-2.5">
        <Bell className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-faint" />
        <p className="text-[11px] leading-relaxed text-ink-muted">
          推送发给<strong className="font-medium text-ink">登录的发送方</strong>
          。接收方用取件码就能下载，无需账号，因此收不到推送——这是刻意的零门槛设计。
          关闭后邮件通道仍然照常工作。
        </p>
      </div>
    </section>
  );
}
