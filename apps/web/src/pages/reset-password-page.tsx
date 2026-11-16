import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, Check, KeyRound, Zap } from 'lucide-react';
import { api, endpoints, friendlyMessage } from '@/lib/api';
import { useCapabilities } from '@/hooks/use-transfers';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import { toast } from 'sonner';

/**
 * 重置密码页。
 *
 * 令牌从 URL query 里取（`/reset-password?token=...`），**不做任何持久化**：
 * 它已经在浏览器历史里，再写进 localStorage 只会多一个泄露面。
 *
 * 成功后不自动登录：服务端已经吊销了全部刷新令牌，
 * 这里再签发会话等于绕过那道吊销。让用户重新登录一次，
 * 是「重置」这个动作完整性的最后一步。
 */
export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const capabilities = useCapabilities();
  const token = params.get('token') ?? '';

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  const emailEnabled = capabilities.data?.email ?? false;

  /** 没有令牌 = 直接打开这个地址（或链接被截断），不必让他白填一遍表单 */
  if (!token) {
    return (
      <Shell>
        <h1 className="display text-xl text-ink">这条链接不完整</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
          重置链接里缺少令牌。可能是复制时被截断了，请回到登录页重新发起一次。
        </p>
        <Button asChild variant="secondary" size="md" className="mt-5" block>
          <Link to="/login">回登录页</Link>
        </Button>
      </Shell>
    );
  }

  // 通道都关了的话，这个页面没有存在意义（也不该被搜到）
  if (capabilities.isFetched && !emailEnabled) {
    return (
      <Shell>
        <h1 className="display text-xl text-ink">密码重置未开启</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
          当前部署没有配置邮件通道，无法通过邮件重置密码。请联系管理员协助处理。
        </p>
        <Button asChild variant="secondary" size="md" className="mt-5" block>
          <Link to="/login">回登录页</Link>
        </Button>
      </Shell>
    );
  }

  if (done) {
    return (
      <Shell>
        <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-ok/15 text-ok">
          <Check className="h-5 w-5" strokeWidth={3} />
        </span>
        <h1 className="display mt-3 text-xl text-ink">密码已更新</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
          所有设备上的登录都已失效，请用新密码重新登录。
        </p>
        <Button
          variant="primary"
          size="lg"
          block
          className="mt-5"
          onClick={() => navigate('/login', { replace: true })}
        >
          去登录
          <ArrowRight className="h-4 w-4" />
        </Button>
      </Shell>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (password.length < 8) next.password = '密码至少 8 位';
    if (password !== confirm) next.confirm = '两次输入的密码不一致';
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setPending(true);
    try {
      await api.post(
        endpoints.resetPassword,
        { token, password },
        { anonymous: true },
      );
      setDone(true);
      toast.success('密码已更新');
    } catch (err) {
      // 令牌过期/已用是最常见的两种失败，服务端文案已经足够具体，直接透出
      setErrors({ form: friendlyMessage(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <Shell>
      <h1 className="display text-xl text-ink">设置新密码</h1>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
        链接 30 分钟内有效、只能使用一次。设置完成后，所有设备都需要重新登录。
      </p>

      <form onSubmit={(e) => void submit(e)} className="mt-5 space-y-3.5" noValidate>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="new-password">新密码</Label>
            <span className="text-[11px] text-ink-faint">至少 8 位</span>
          </div>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            placeholder="••••••••"
            icon={<KeyRound />}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setErrors({});
            }}
            invalid={Boolean(errors.password)}
          />
          <FieldError>{errors.password}</FieldError>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="confirm-password">再输一次</Label>
          <Input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            placeholder="••••••••"
            icon={<KeyRound />}
            value={confirm}
            onChange={(e) => {
              setConfirm(e.target.value);
              setErrors({});
            }}
            invalid={Boolean(errors.confirm)}
          />
          <FieldError>{errors.confirm}</FieldError>
        </div>

        <FieldError>{errors.form}</FieldError>

        <Button type="submit" variant="primary" size="lg" block loading={pending}>
          确认修改
          <ArrowRight className="h-4 w-4" />
        </Button>
      </form>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-dvh items-center justify-center px-4 py-12">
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
        <div className="glass rounded-xl p-6 shadow-float">{children}</div>
      </div>
    </div>
  );
}
