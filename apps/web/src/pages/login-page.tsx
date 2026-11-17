import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, AtSign, KeyRound, ShieldCheck, Ticket, User as UserIcon, Zap } from 'lucide-react';
import { LoginInput, RegisterInput } from '@yankdrop/shared';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { useCapabilities } from '@/hooks/use-transfers';
import { api, endpoints, friendlyMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { useI18n } from '@/lib/i18n';

type Mode = 'login' | 'register';

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const location = useLocation();
  const { t } = useI18n();
  const { login, register, status } = useAuth();
  const capabilities = useCapabilities();
  const [mode, setMode] = useState<Mode>('login');
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [forgotOpen, setForgotOpen] = useState(false);
  const [form, setForm] = useState({
    email: '',
    password: '',
    displayName: '',
    inviteCode: '',
  });

  /**
   * 来源页恢复：RequireAuth 把「用户本来要去哪」放在 location.state.from，
   * 邮件重置链接等场景则放在 ?next=。登录成功后回到那里，而不是每次都回首页——
   * 「被踢到登录页、登录后还得重新找入口」是反馈最多的一类小挫败。
   */
  const next =
    (location.state as { from?: string } | null)?.from ??
    (params.get('next')?.startsWith('/') && !params.get('next')?.startsWith('//')
      ? params.get('next')!
      : '/');

  /**
   * 从邀请链接进来时（`/login?invite=xxx`）：
   * 自动切到注册页并预填邀请码。
   * 让用户自己把码复制进输入框，是这类流程里最常见的「明明点对了却卡住」。
   */
  useEffect(() => {
    const invite = params.get('invite');
    if (!invite) return;
    setMode('register');
    setForm((prev) => ({ ...prev, inviteCode: invite }));
  }, [params]);

  const emailEnabled = capabilities.data?.email ?? false;
  const inviteRequired = capabilities.data?.inviteRequired ?? false;
  const ssoEnabled = capabilities.data?.ssoEnabled ?? false;
  const ssoDisplayName = capabilities.data?.ssoDisplayName || t('login.sso');

  // 已登录直接回去——去「来源页」而不是首页（用 Navigate 避免渲染期副作用）
  if (status === 'authenticated') {
    return <Navigate to={next} replace />;
  }

  const setField = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((prev) => ({ ...prev, [key]: e.target.value }));
    setErrors((prev) => ({ ...prev, [key]: '', form: '' }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    const schema = mode === 'login' ? LoginInput : RegisterInput;
    const payload = mode === 'login'
      ? { email: form.email, password: form.password }
      : { email: form.email, password: form.password, displayName: form.displayName };

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }

    // 强制邀请时在提交前就检查，省一次往返（也让错误显示在码的输入框下面）
    if (mode === 'register' && inviteRequired && form.inviteCode.trim().length < 4) {
      setErrors({ inviteCode: '请填写邀请码' });
      return;
    }

    setPending(true);
    try {
      if (mode === 'login') {
        await login(parsed.data as { email: string; password: string });
        toast.success('回来了');
      } else {
        await register(
          {
            ...(parsed.data as { email: string; password: string; displayName: string }),
            // 非强制但用户填了就带上：服务端会校验有效性
            ...(form.inviteCode.trim() ? { inviteCode: form.inviteCode.trim() } : {}),
          },
        );
        toast.success('注册好了，直接开始传');
      }
      // 回到登录前想去的页面；没有来源信息时回首页
      navigate(next, { replace: true });
    } catch (err) {
      setErrors({ form: friendlyMessage(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center px-4 py-12">
      {/* 背景光斑 */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 50% 40% at 50% 20%, var(--color-yank-aura), transparent 70%)',
        }}
      />

      <div className="relative w-full max-w-[420px]">
        <Link
          to="/"
          className="mb-8 flex flex-col items-center gap-3 transition-opacity hover:opacity-80"
        >
          <span className="grid h-11 w-11 place-items-center rounded-lg bg-yank-400 shadow-[0_4px_24px_-4px_rgb(196_248_42/0.65)]">
            <Zap className="h-5 w-5 text-yank-ink" strokeWidth={2.4} />
          </span>
          <div className="text-center">
            <p className="display text-xl text-ink">拽一下</p>
            <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-ink-faint">
              YankDrop
            </p>
          </div>
        </Link>

        <div className="glass rounded-xl p-6 shadow-float">
          <div className="mb-5">
            <Tabs value={mode} onValueChange={(v) => { setMode(v as Mode); setErrors({}); }}>
              <TabsList className="w-full">
                <TabsTrigger value="login" className="flex-1 justify-center">
                  {t('login.title')}
                </TabsTrigger>
                <TabsTrigger value="register" className="flex-1 justify-center">
                  {t('login.register')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <form onSubmit={(e) => void submit(e)} className="space-y-3.5" noValidate>
            {mode === 'register' && (
              <div className="space-y-1.5">
                <Label htmlFor="displayName">{t('login.nickname')}</Label>
                <Input
                  id="displayName"
                  autoComplete="nickname"
                  placeholder={t('login.nicknameHint')}
                  icon={<UserIcon />}
                  value={form.displayName}
                  onChange={setField('displayName')}
                  invalid={Boolean(errors.displayName)}
                />
                <FieldError>{errors.displayName}</FieldError>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="email">{t('login.email')}</Label>
              <Input
                id="email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                icon={<AtSign />}
                value={form.email}
                onChange={setField('email')}
                invalid={Boolean(errors.email)}
              />
              <FieldError>{errors.email}</FieldError>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="password">{t('login.password')}</Label>
                {mode === 'register' ? (
                  <span className="text-[11px] text-ink-faint">{t('login.passwordHint')}</span>
                ) : emailEnabled ? (
                  <button
                    type="button"
                    onClick={() => setForgotOpen(true)}
                    className="text-[11px] text-ink-faint transition-colors hover:text-ink-soft"
                  >
                    {t('login.forgot')}
                  </button>
                ) : null}
              </div>
              <Input
                id="password"
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                placeholder="••••••••"
                icon={<KeyRound />}
                value={form.password}
                onChange={setField('password')}
                invalid={Boolean(errors.password)}
              />
              <FieldError>{errors.password}</FieldError>
            </div>

            {/* 邀请码：强制时必填，非强制时留空也能注册（服务端会校验填了的那个） */}
            {mode === 'register' && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="inviteCode">{t('login.invite')}</Label>
                  <span className="text-[11px] text-ink-faint">
                    {inviteRequired ? t('login.inviteRequired') : t('login.inviteOptional')}
                  </span>
                </div>
                <Input
                  id="inviteCode"
                  autoComplete="off"
                  placeholder={inviteRequired ? t('login.invitePlaceholder') : t('login.optional')}
                  icon={<Ticket />}
                  value={form.inviteCode}
                  onChange={setField('inviteCode')}
                  invalid={Boolean(errors.inviteCode)}
                />
                <FieldError>{errors.inviteCode}</FieldError>
              </div>
            )}

            {errors.form && (
              <div
                className={cn(
                  'rounded-md border border-danger/30 bg-danger/10 px-3 py-2',
                  'animate-pop-in text-[12.5px] leading-relaxed text-danger',
                )}
                role="alert"
              >
                {errors.form}
              </div>
            )}

            <Button
              type="submit"
              variant="primary"
              size="lg"
              block
              loading={pending}
              className="mt-1"
            >
              {mode === 'login' ? t('login.enter') : t('login.registerAndEnter')}
              <ArrowRight className="h-4 w-4" />
            </Button>
          </form>

          {/* SSO 入口：能力接口说启用才显示（与邮件通道同一套「入口即承诺」策略）。
              走整页跳转：state 必须在服务端生成登记，前端拼 authorize URL 会让 CSRF 防护失效 */}
          {ssoEnabled && (
            <>
              <div className="mt-5 flex items-center gap-3">
                <span className="h-px flex-1 bg-line" />
                <span className="text-[11px] text-ink-faint">{t('login.or')}</span>
                <span className="h-px flex-1 bg-line" />
              </div>
              <a
                href={`${(import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '')}/api/auth/sso/start?next=${encodeURIComponent(next)}`}
                className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg border border-line bg-canvas-raised px-4 py-2.5 text-[13.5px] font-medium text-ink transition-colors hover:border-yank-400/60 hover:bg-canvas-hover"
              >
                <ShieldCheck className="h-4 w-4 text-ink-faint" />
                {ssoDisplayName}
              </a>
              {params.get('sso') === 'error' && (
                <p className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] text-danger">
                  {t('login.ssoError')}
                </p>
              )}
            </>
          )}

          <p className="mt-4 text-center text-[11.5px] leading-relaxed text-ink-faint">
            {t('login.tokenNote1')}
            <br />
            {t('login.tokenNote2')}
          </p>
        </div>

        <p className="mt-6 text-center text-[11.5px] text-ink-faint">
          <Link to="/" className="transition-colors hover:text-ink-soft">
            {t('login.lookAround')}
          </Link>
        </p>
      </div>

      <ForgotPasswordDialog open={forgotOpen} onClose={() => setForgotOpen(false)} />
    </div>
  );
}

/**
 * 忘记密码弹窗。
 *
 * 提交后的文案必须与「邮箱是否存在」无关：
 * 说「这个邮箱没注册过」等于把登录页变成账号枚举器。
 * 所以这里固定写「如果这个邮箱在系统里…」，并且成功态与失败态都展示同一句话。
 */
function ForgotPasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);

  const close = () => {
    setEmail('');
    setSent(false);
    onClose();
  };

  const submit = async () => {
    if (!email.includes('@')) {
      toast.error('请填写有效邮箱');
      return;
    }
    setPending(true);
    try {
      await api.post(
        endpoints.forgotPassword,
        { email: email.trim() },
        { anonymous: true },
      );
      setSent(true);
    } catch (err) {
      toast.error('没能发出重置邮件', { description: friendlyMessage(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>重置密码</DialogTitle>
          <DialogDescription>
            填注册时用的邮箱，我们会发一条 30 分钟内有效的重置链接。
          </DialogDescription>
        </DialogHeader>

        {sent ? (
          <div className="mt-2 rounded-lg border border-line bg-canvas-raised px-4 py-3.5">
            <p className="text-[13px] leading-relaxed text-ink-soft">
              如果这个邮箱在我们的系统里，重置链接已经发出，请查收（含垃圾箱）。
            </p>
            <p className="mt-2 text-[11.5px] leading-relaxed text-ink-faint">
              链接只能使用一次。重置成功后，所有设备上的登录都会失效。
            </p>
          </div>
        ) : (
          <div className="mt-2 space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="forgot-email">邮箱</Label>
              <Input
                id="forgot-email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                icon={<AtSign />}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <Button variant="primary" block loading={pending} onClick={() => void submit()}>
              发送重置链接
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
