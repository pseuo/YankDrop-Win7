import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AuthProvider } from '@/hooks/use-auth';
import { AppShell } from '@/components/app-shell';
import { SendPage } from '@/pages/send-page';
import { TransfersPage } from '@/pages/transfers-page';
import { ReceivePage } from '@/pages/receive-page';
import { LanPage } from '@/pages/lan-page';
import { LanGuestPage } from '@/pages/lan-guest-page';
import { LoginPage } from '@/pages/login-page';
import { ResetPasswordPage } from '@/pages/reset-password-page';
import { SettingsPage } from '@/pages/settings-page';
import { ShareTargetPage } from '@/pages/share-target-page';
import { DownloadPage } from '@/pages/download-page';
import { NotFoundPage } from '@/pages/not-found-page';
import { RequireAuth } from '@/components/require-auth';
import { I18nProvider } from '@/lib/i18n';
import { ThemeProvider } from '@/lib/theme';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        // 4xx 不重试；5xx / 网络错误最多 2 次
        const status = (error as { status?: number } | null)?.status;
        if (status && status >= 400 && status < 500) return false;
        return failureCount < 2;
      },
      staleTime: 20_000,
      refetchOnWindowFocus: false,
    },
    mutations: { retry: false },
  },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
      <I18nProvider>
      <TooltipProvider delayDuration={300}>
        <AuthProvider>
          <BrowserRouter>
            <Routes>
              {/* 登录页不要 AppShell */}
              <Route path="/login" element={<LoginPage />} />
              {/* 重置密码：从邮件链接直达，不需要 AppShell（也不需要登录） */}
              <Route path="/reset-password" element={<ResetPasswordPage />} />
              {/* 桌面客户端下载页：邀请同事的扫码落点，匿名可达、可离线缓存 */}
              <Route path="/download" element={<DownloadPage />} />

              {/* 收件页可达但不需要登录（零安装） */}
              <Route
                path="/receive"
                element={
                  <AppShell>
                    <ReceivePage />
                  </AppShell>
                }
              />
              <Route
                path="/receive/:code"
                element={
                  <AppShell>
                    <ReceivePage />
                  </AppShell>
                }
              />

              <Route
                path="/lan"
                element={
                  <AppShell>
                    <LanPage />
                  </AppShell>
                }
              />
              {/* 访客端：扫码进来，先过同网校验才看得到文件 */}
              <Route
                path="/lan/:code"
                element={
                  <AppShell>
                    <LanGuestPage />
                  </AppShell>
                }
              />

              <Route
                path="/"
                element={
                  <AppShell>
                    <SendPage />
                  </AppShell>
                }
              />
              <Route
                path="/transfers"
                element={
                  <AppShell>
                    <RequireAuth>
                      <TransfersPage />
                    </RequireAuth>
                  </AppShell>
                }
              />
              <Route
                path="/settings"
                element={
                  <AppShell>
                    <RequireAuth>
                      <SettingsPage />
                    </RequireAuth>
                  </AppShell>
                }
              />
              {/*
                系统分享目标的落地页（PWA share_target）。
                由 Service Worker 把 POST 转成 GET 跳到这里，内容从临时缓存取。
                不需要 AppShell？需要——用户可能要当场登录再发。
              */}
              <Route
                path="/share-target"
                element={
                  <AppShell>
                    <ShareTargetPage />
                  </AppShell>
                }
              />

              <Route
                path="*"
                element={
                  <AppShell>
                    <NotFoundPage />
                  </AppShell>
                }
              />
            </Routes>
          </BrowserRouter>
          <Toaster
            position="bottom-center"
            toastOptions={{
              style: {
                background: 'rgb(18 20 23 / 0.96)',
                border: '1px solid #33383f',
                color: '#f2f4f5',
                backdropFilter: 'blur(16px)',
                fontSize: '13px',
                borderRadius: '10px',
              },
            }}
          />
        </AuthProvider>
      </TooltipProvider>
      </I18nProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
