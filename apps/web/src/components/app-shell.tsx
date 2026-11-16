import { Link, NavLink, useLocation } from 'react-router-dom';
import { ArrowLeftRight, Download, LogOut, Settings, Wifi, Zap } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useState } from 'react';

const NAV = [
  { to: '/', label: '发送', icon: Zap },
  { to: '/lan', label: '局域网', icon: Wifi },
  { to: '/transfers', label: '记录', icon: ArrowLeftRight },
  { to: '/receive', label: '收件', icon: Download },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, logout, status } = useAuth();
  const location = useLocation();
  const [confirmLogout, setConfirmLogout] = useState(false);

  return (
    <div className="relative flex min-h-dvh flex-col">
      {/* ── 顶栏 ── */}
      <header className="sticky top-0 z-40 border-b border-line/60 bg-canvas/80 backdrop-blur-xl">
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center gap-4 px-4 sm:px-6">
          <Link to="/" className="group flex items-center gap-2.5 shrink-0">
            <Wordmark />
            <span className="hidden flex-col leading-none sm:flex">
              <span className="display text-[15px] tracking-tight text-ink">拽一下</span>
              <span className="font-mono text-[9.5px] uppercase tracking-[0.2em] text-ink-faint">
                YankDrop
              </span>
            </span>
          </Link>

          <nav className="ml-2 flex items-center gap-0.5">
            {NAV.map((item) => {
              const active =
                item.to === '/'
                  ? location.pathname === '/'
                  : location.pathname.startsWith(item.to);
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={cn(
                    'relative flex h-8 items-center gap-1.5 rounded-sm px-2.5 text-[13px] font-medium transition-colors',
                    active
                      ? 'bg-white/[0.07] text-ink'
                      : 'text-ink-muted hover:bg-white/[0.04] hover:text-ink-soft',
                  )}
                >
                  <item.icon className="h-3.5 w-3.5" strokeWidth={2} />
                  <span className="hidden sm:inline">{item.label}</span>
                  {active && (
                    <span className="absolute inset-x-2.5 -bottom-[9px] h-px bg-yank-400" />
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-1.5">
            {status === 'authenticated' && user ? (
              <>
                <Link
                  to="/settings"
                  className={cn(
                    'hidden h-8 items-center gap-1.5 rounded-sm px-2.5 text-[13px] text-ink-muted',
                    'transition-colors hover:bg-white/[0.04] hover:text-ink-soft sm:flex',
                  )}
                >
                  <Settings className="h-3.5 w-3.5" />
                  设置
                </Link>
                <div className="mx-1 hidden h-4 w-px bg-line sm:block" />
                <span className="hidden max-w-28 truncate text-[13px] text-ink-soft sm:inline">
                  {user.displayName}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="退出登录"
                  onClick={() => setConfirmLogout(true)}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              </>
            ) : (
              <Button asChild variant="primary" size="sm">
                <Link to="/login">登录 / 注册</Link>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-12">{children}</main>

      {/* ── 页脚 ── */}
      <footer className="border-t border-line/50">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-2 px-4 py-5 text-[11.5px] text-ink-faint sm:flex-row sm:px-6">
          <p className="font-mono tracking-wide">
            猛拽过来，最野的一个 最脆的一声 · 啪一下
          </p>
          <p>
            {/*
              全局页脚，首页与局域网页共用。
              两阶段之后首页也真的会直传（链接先给出、对方同网扫码进来就走直传），
              所以这句话对两个页面都成立。
            */}
            同网直传不经过服务器 · 中转到点销毁
          </p>
        </div>
      </footer>

      <Dialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>要退出吗？</DialogTitle>
            <DialogDescription>
              退出后这台设备需要重新登录才能继续传输。进行中的传输会被取消。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmLogout(false)}>
              再想想
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmLogout(false);
                void logout();
              }}
            >
              退出登录
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 品牌标：一道被「拽出来」的拖影 */
function Wordmark() {
  return (
    <span className="relative grid h-8 w-8 place-items-center rounded-md bg-yank-400 shadow-[0_2px_12px_-2px_rgb(196_248_42/0.6)]">
      <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" aria-hidden>
        <path
          d="M5 12h11M12 7l5 5-5 5"
          stroke="#0a1200"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M5 6v12"
          stroke="#0a1200"
          strokeWidth="2.4"
          strokeLinecap="round"
          opacity="0.35"
        />
      </svg>
    </span>
  );
}

export function EmptyState({
  title,
  description,
  action,
  icon: Icon,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line py-14 text-center">
      {Icon && (
        <span className="grid h-11 w-11 place-items-center rounded-lg bg-white/[0.04]">
          <Icon className="h-5 w-5 text-ink-faint" />
        </span>
      )}
      <div className="space-y-1">
        <p className="text-[14px] font-medium text-ink-soft">{title}</p>
        <p className="mx-auto max-w-xs text-[12.5px] leading-relaxed text-ink-faint">
          {description}
        </p>
      </div>
      {action}
    </div>
  );
}
