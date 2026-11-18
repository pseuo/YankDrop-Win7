import { adminPalette } from '@/lib/theme';
import { useMemo, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Avatar, Dropdown, Layout, Menu, Space, Tag, Tooltip, Typography } from 'antd';
import {
  ApiOutlined,
  CloudServerOutlined,
  DashboardOutlined,
  DesktopOutlined,
  ExportOutlined,
  FlagOutlined,
  GiftOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  NotificationOutlined,
  ReloadOutlined,
  SettingOutlined,
  SwapOutlined,
  TeamOutlined,
  ThunderboltFilled,
} from '@ant-design/icons';
import { useAdminAuth } from '@/lib/auth';

const { Header, Sider, Content } = Layout;

const NAV = [
  { key: '/', icon: <DashboardOutlined />, label: '数据看板' },
  { key: '/transfers', icon: <SwapOutlined />, label: '传输记录' },
  { key: '/users', icon: <TeamOutlined />, label: '用户管理' },
  // 邀请码紧跟用户管理：两者是同一件事的两面——一个管「已经进来了的人」，
  // 一个管「谁还能进来」。放在内容类目之前，因为它是准入控制而不是内容
  { key: '/invites', icon: <GiftOutlined />, label: '邀请码' },
  { key: '/reports', icon: <FlagOutlined />, label: '内容举报' },
  // 公告放在「内容」类目里，紧跟举报：两者都是「首页上给访客看的东西」
  { key: '/banners', icon: <NotificationOutlined />, label: '公告 / 广告位' },
  // 客户端公告单独一项：它下发给装了桌面端的人，与首页访客是两拨受众
  { key: '/client-notices', icon: <DesktopOutlined />, label: '客户端公告' },
  // 审计紧跟内容类目：它也是「把数据送出去」，但对象是企业下游系统；
  // 页内分「外送 Webhook / 本地事件」两栏，两者是同一批事件的两种去向
  { key: '/audit', icon: <ExportOutlined />, label: '审计日志' },
  // 对象存储放在「系统设置」旁边：两者都是「改动立即影响全站行为」的控制面
  { key: '/storage', icon: <CloudServerOutlined />, label: '对象存储' },
  { key: '/settings', icon: <SettingOutlined />, label: '系统设置' },
  { key: '/system', icon: <ApiOutlined />, label: '系统状态' },
];

export function AdminShell() {
  const [collapsed, setCollapsed] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const { email, logout } = useAdminAuth();

  // 精确匹配优先：'/' 是前缀匹配的话，任何路径都会把看板点亮
  const selectedKey = useMemo(() => {
    const match = NAV.filter((n) => n.key !== '/').find((n) => location.pathname.startsWith(n.key));
    return match?.key ?? '/';
  }, [location.pathname]);

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider
        collapsible
        collapsed={collapsed}
        onCollapse={setCollapsed}
        trigger={null}
        width={208}
        style={{ position: 'sticky', top: 0, height: '100vh' }}
      >
        <Link to="/" style={{ display: 'block', padding: collapsed ? '18px 0' : '18px 20px' }}>
          <Space size={10} align="center">
            <span
              style={{
                display: 'grid',
                placeItems: 'center',
                width: 30,
                height: 30,
                borderRadius: 8,
                background: adminPalette.accent,
                flex: '0 0 auto',
              }}
            >
              <ThunderboltFilled style={{ color: adminPalette.accentInk, fontSize: 16 }} />
            </span>
            {!collapsed && (
              <span style={{ lineHeight: 1.1 }}>
                <span style={{ display: 'block', color: adminPalette.darkInk, fontWeight: 600, fontSize: 14 }}>
                  拽一下
                </span>
                <span
                  style={{
                    display: 'block',
                    color: adminPalette.darkInkMuted,
                    fontSize: 10,
                    letterSpacing: '0.18em',
                    textTransform: 'uppercase',
                  }}
                >
                  Console
                </span>
              </span>
            )}
          </Space>
        </Link>

        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[selectedKey]}
          items={NAV}
          onClick={({ key }) => navigate(key)}
          style={{ borderInlineEnd: 'none', background: 'transparent' }}
        />
      </Sider>

      <Layout>
        <Header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 20px',
            height: 56,
            lineHeight: '56px',
            borderBottom: '1px solid var(--yd-border-decorative)',
            position: 'sticky',
            top: 0,
            zIndex: 10,
          }}
        >
          <Space size={12}>
            <span
              onClick={() => setCollapsed((v) => !v)}
              style={{ cursor: 'pointer', fontSize: 16, color: adminPalette.textPlaceholder }}
              role="button"
              aria-label={collapsed ? '展开菜单' : '收起菜单'}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') setCollapsed((v) => !v);
              }}
            >
              {collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            </span>
            <Typography.Text strong style={{ fontSize: 14 }}>
              {NAV.find((n) => n.key === selectedKey)?.label ?? '后台'}
            </Typography.Text>
          </Space>

          <Space size={14}>
            <Tooltip title="重新加载当前页面数据">
              <ReloadOutlined
                style={{ cursor: 'pointer', color: adminPalette.textPlaceholder }}
                onClick={() => window.location.reload()}
              />
            </Tooltip>
            <Tag color={adminPalette.primary} style={{ marginInlineEnd: 0 }}>
              管理员
            </Tag>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  {
                    key: 'logout',
                    icon: <LogoutOutlined />,
                    label: '退出登录',
                    onClick: logout,
                  },
                ],
              }}
            >
              <Space size={8} style={{ cursor: 'pointer' }}>
                <Avatar size={26} style={{ background: adminPalette.primary, fontSize: 12 }}>
                  {(email ?? 'A').slice(0, 1).toUpperCase()}
                </Avatar>
                <Typography.Text style={{ fontSize: 12.5, maxWidth: 180 }} ellipsis>
                  {email ?? '管理员'}
                </Typography.Text>
              </Space>
            </Dropdown>
          </Space>
        </Header>

        <Content className="thin-scroll" style={{ padding: 20, overflow: 'auto' }}>
          <Outlet />
        </Content>
      </Layout>
    </Layout>
  );
}
