import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { AdminAuthProvider, useAdminAuth } from '@/lib/auth';
import { adminTheme } from '@/lib/theme';
import { AdminShell } from '@/components/admin-shell';
import { LoginPage } from '@/pages/login-page';
import { OverviewPage } from '@/pages/overview-page';
import { TransfersPage } from '@/pages/transfers-page';
import { UsersPage } from '@/pages/users-page';
import { InvitesPage } from '@/pages/invites-page';
import { ReportsPage } from '@/pages/reports-page';
import { BannersPage } from '@/pages/banners-page';
import { ClientNoticesPage } from '@/pages/client-notices-page';
import { AuditPage } from '@/pages/audit-page';
import { SettingsPage } from '@/pages/settings-page';
import { StoragePage } from '@/pages/storage-page';
import { SystemPage } from '@/pages/system-page';
import { NotFoundPage } from '@/pages/not-found-page';

/**
 * 路由基线。
 *
 * 生产环境整个后台挂在 Caddy 的 /admin 下，所以 basename 要跟着 base 走：
 * 不设的话，刷新 /admin/transfers 会被当成前端路由 `/transfers` 处理，
 * 而浏览器地址栏是 /admin/...，两者对不上就会白屏。
 */
const BASENAME = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '') || '/';

export function App() {
  return (
    <ConfigProvider
      locale={zhCN}
      theme={adminTheme}
      // 表格、下拉都塞在滚动容器里，弹出层跟着滚比飞到视口角落更好用
      componentSize="middle"
    >
      <AntdApp>
        <AdminAuthProvider>
          <BrowserRouter basename={BASENAME}>
            <Gate />
          </BrowserRouter>
        </AdminAuthProvider>
      </AntdApp>
    </ConfigProvider>
  );
}

function Gate() {
  const { status } = useAdminAuth();

  if (status === 'checking') {
    // 不做骨架屏：自检只是一次 ping，闪一下骨架反而更吵
    return <div className="login-backdrop" />;
  }

  if (status !== 'authenticated') {
    return (
      <Routes>
        <Route path="*" element={<LoginPage />} />
      </Routes>
    );
  }

  return (
    <Routes>
      <Route element={<AdminShell />}>
        <Route index element={<OverviewPage />} />
        <Route path="transfers" element={<TransfersPage />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="invites" element={<InvitesPage />} />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="banners" element={<BannersPage />} />
        <Route path="client-notices" element={<ClientNoticesPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="storage" element={<StoragePage />} />
        <Route path="system" element={<SystemPage />} />
        {/* 兜底放在 shell 内：未知地址也要保留侧边栏，否则用户点错就只能后退 */}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
