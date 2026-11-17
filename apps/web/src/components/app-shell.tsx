import { Link, NavLink, useLocation } from 'react-router-dom';
import { ArrowLeftRight, Download, LogOut, Moon, Settings, Sun, UserPlus, Wifi, Zap } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useAuth } from '@/hooks/use-auth';
import { QrCode } from '@/components/qr-code';
import { toast } from 'sonner';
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
import { useI18n } from '@/lib/i18n';
import { useTheme } from '@/lib/theme';

const NAV = [
  { to: '/', labelKey: 'nav.send', icon: Zap },
  { to: '/lan', labelKey: 'nav.lan', icon: Wifi },
  { to: '/transfers', labelKey: 'nav.transfers', icon: ArrowLeftRight },
  { to: '/receive', labelKey: 'nav.receive', icon: Download },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, logout, status } = useAuth();
  const location = useLocation();
  const { t } = useI18n();
  const { resolved, toggle } = useTheme();
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  // 扫码进来的访客：这是「收一个文件」的一次性任务，不该顶着发送/记录/设置
  // 那一整排导航和登录按钮——手机上会把真正的主行动挤出首屏。
  const isGuestRoom = /^\/lan\/[^/]+$/.test(location.pathname);
  // 邀请二维码指向下载页，而不是某个具体 zip：更新后链接依旧有效。
  const downloadPageUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/download` : '/download';

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(downloadPageUrl);
      toast.success('下载页链接已复制，发给同事就能装');
    } catch {
      toast.error('复制失败，请手动复制地址栏里的 /download 链接');
    }
  };

  if (isGuestRoom) {
    return (
      <div className="relative flex min-h-dvh flex-col">
        <header className="sticky top-0 z-40 border-b border-line bg-[#080b10]/70 backdrop-blur-xl">
          <div className="mx-auto flex h-13 w-full max-w-6xl items-center gap-2.5 px-5">
            <Wordmark />
            <span className="display text-[15px] tracking-tight text-[#e8eef7]">拽一下</span>
            <button
              type="button"
              onClick={toggle}
              aria-label={t('settings.theme')}
              title={t('settings.theme')}
              className="ml-auto grid h-8 w-8 place-items-center rounded-sm text-[#93a2b5] transition-colors hover:bg-white/10 hover:text-[#e8eef7]"
            >
              {resolved === 'light' ? (
                <Moon className="h-4 w-4" strokeWidth={1.9} />
              ) : (
                <Sun className="h-4 w-4" strokeWidth={1.9} />
              )}
            </button>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-yank-400/25 bg-yank-400/10 px-2.5 py-1 text-[11px] font-medium text-yank-300">
              <Wifi className="h-3 w-3" />
              同网直传
            </span>
          </div>
        </header>
        <main className="flex-1">{children}</main>
      </div>
    );
  }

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

          <nav className="ml-0 flex items-center gap-0.5 sm:ml-2">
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
                      ? 'bg-wash-strong text-ink'
                      : 'text-ink-muted hover:bg-wash hover:text-ink-soft',
                  )}
                >
                  <item.icon className="h-3.5 w-3.5" strokeWidth={2} />
                  <span className="hidden sm:inline">{t(item.labelKey)}</span>
                  {active && (
                    <span className="absolute inset-x-2.5 -bottom-[9px] h-px bg-yank-400" />
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-1 sm:gap-1.5">
            {/* 主题快捷切换：跟桌面客户端标题栏一致，不必钻进设置页 */}
            <button
              type="button"
              onClick={toggle}
              aria-label={t('settings.theme')}
              title={t('settings.theme')}
              className="grid h-8 w-8 place-items-center rounded-sm text-ink-muted transition-colors hover:bg-wash hover:text-ink"
            >
              {resolved === 'light' ? (
                <Moon className="h-4 w-4" strokeWidth={1.9} />
              ) : (
                <Sun className="h-4 w-4" strokeWidth={1.9} />
              )}
            </button>
            {/* 装机率抓手：局域网工具冷启动的唯一解是「让同事也装上」。
                放在全局顶栏，任何页面都能一键邀请；不必等发完文件才想起来。 */}
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5 text-ink-muted"
              onClick={() => setInviteOpen(true)}
              title={t('nav.inviteTitle')}
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t('nav.invite')}</span>
            </Button>
            {status === 'authenticated' && user ? (
              <>
                <Link
                  to="/settings"
                  className={cn(
                    'hidden h-8 items-center gap-1.5 rounded-sm px-2.5 text-[13px] text-ink-muted',
                    'transition-colors hover:bg-wash hover:text-ink-soft sm:flex',
                  )}
                >
                  <Settings className="h-3.5 w-3.5" />
                  {t('nav.settings')}
                </Link>
                <div className="mx-1 hidden h-4 w-px bg-line sm:block" />
                <span className="hidden max-w-28 truncate text-[13px] text-ink-soft sm:inline">
                  {user.displayName}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('nav.logout')}
                  onClick={() => setConfirmLogout(true)}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              </>
            ) : (
              <Button asChild variant="primary" size="sm" className="px-2 sm:px-3">
                <Link to="/login">{t('nav.login')}</Link>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-12">{children}</main>

      {/* ── 页脚 ── */}
      <footer className="border-t border-line/50">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-2 px-4 py-5 text-[11.5px] text-ink-faint sm:flex-row sm:px-6">
          {/*
            全局页脚，首页与局域网页共用。
            两阶段之后首页也真的会直传（链接先给出、对方同网扫码进来就走直传），
            所以这句话对两个页面都成立。
          */}
          <p className="font-mono tracking-wide">{t('app.slogan')}</p>
          <p>{t('app.tagline')}</p>
        </div>
      </footer>

      {/* 邀请同事：装机率的核心入口。局域网工具的冷启动没有捷径，
          你装了、同事没装 = 白装。把下载页做成二维码/短链发到群里是唯一解。 */}
      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('invite.title')}</DialogTitle>
            <DialogDescription>{t('invite.desc')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-2">
            <QrCode value={downloadPageUrl} size={176} label={t('invite.qrLabel')} />
            <div className="w-full rounded-sm border border-line bg-canvas-raised px-3 py-2 text-center font-mono text-[11px] text-ink-muted">
              {downloadPageUrl}
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setInviteOpen(false)}>{t('action.close')}</Button>
            <Button variant="primary" onClick={copyInvite}>
              <UserPlus className="h-3.5 w-3.5" />
              {t('invite.copyLink')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('logout.title')}</DialogTitle>
            <DialogDescription>{t('logout.desc')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmLogout(false)}>
              {t('logout.stay')}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmLogout(false);
                void logout();
              }}
            >
              {t('nav.logout')}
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
        <span className="grid h-11 w-11 place-items-center rounded-lg bg-wash">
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
