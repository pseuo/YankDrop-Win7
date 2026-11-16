import { adminPalette } from '@/lib/theme';
import { useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Avatar,
  Button,
  Card,
  Descriptions,
  Drawer,
  Input,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CheckCircleOutlined,
  CrownOutlined,
  ReloadOutlined,
  SearchOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { AdminUser, AdminUserDetail, AdminUserPage } from '@yankdrop/shared';
import { ADMIN_PAGE_SIZES, TRANSFER_MODE_LABEL, formatBytes } from '@yankdrop/shared';
import { adminApi, friendlyError, type UserFilters } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { formatDateTime, percent, STATUS_COLOR, STATUS_LABEL } from '@/lib/format';

export function UsersPage() {
  const { message } = AntdApp.useApp();

  const [filters, setFilters] = useState<UserFilters>({ search: '', page: 1, pageSize: 20 });
  const [searchDraft, setSearchDraft] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const { data, loading, error, reload } = useQuery<AdminUserPage>(
    () => adminApi.users(filters),
    [filters],
  );

  const toggleDisabled = async (row: AdminUser, disabled: boolean) => {
    setPendingId(row.id);
    try {
      await adminApi.setUserDisabled(row.id, disabled);
      message.success(disabled ? `已停用 ${row.email}` : `已恢复 ${row.email}`);
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPendingId(null);
    }
  };

  /**
   * 授予 / 收回「永久保存」权限。
   *
   * 收回时**不删已有文件**：那些永久记录仍然留着。
   * 这也是为什么这个动作不需要二次确认里的「会删掉他的文件」警告——
   * 它只影响「今后还能不能再传永久文件」。
   */
  const togglePermanent = async (row: AdminUser, allowed: boolean) => {
    setPendingId(row.id);
    try {
      await adminApi.setUserCanUploadPermanent(row.id, allowed);
      message.success(
        allowed
          ? `已为 ${row.email} 开启永久保存上传权限`
          : `已收回 ${row.email} 的永久保存权限（已有文件不受影响）`,
      );
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPendingId(null);
    }
  };

  const columns: ColumnsType<AdminUser> = [
    {
      title: '用户',
      dataIndex: 'displayName',
      width: 240,
      render: (_v, row) => (
        <Space size={10}>
          <Avatar
            size={30}
            style={{ background: row.disabledAt ? adminPalette.avatarDisabled : adminPalette.primary, fontSize: 12 }}
          >
            {row.displayName.slice(0, 1).toUpperCase()}
          </Avatar>
          <Space orientation="vertical" size={0}>
            <Typography.Link style={{ fontSize: 12.5 }} onClick={() => setDetailId(row.id)}>
              {row.displayName}
            </Typography.Link>
            <Typography.Text type="secondary" className="mono">
              {row.email}
            </Typography.Text>
          </Space>
        </Space>
      ),
    },
    {
      title: '状态',
      dataIndex: 'disabledAt',
      width: 96,
      render: (v: string | null) =>
        v ? <Tag color={adminPalette.error}>已停用</Tag> : <Tag color={adminPalette.success}>正常</Tag>,
    },
    {
      /*
       * 永久上传权限。
       *
       * 摆在列表里而不是藏在详情里：这是「谁能把文件永远留在服务器上」，
       * 运维需要一眼看完，而不是逐行点开抽屉确认。
       */
      title: '永久上传',
      dataIndex: 'canUploadPermanent',
      width: 100,
      render: (v: boolean) =>
        v ? (
          <Tooltip title="该账号上传文件时可选择「永久保存」，不会自动过期">
            <Tag color={adminPalette.info} icon={<CrownOutlined />}>
              已授予
            </Tag>
          </Tooltip>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            —
          </Typography.Text>
        ),
    },
    {
      title: '传输数',
      dataIndex: 'transferCount',
      width: 88,
      align: 'right',
      render: (v: number) => (
        <Typography.Text className="tabular" style={{ fontSize: 12.5 }}>
          {v}
        </Typography.Text>
      ),
    },
    {
      title: '中转占用',
      dataIndex: 'relayBytesInUse',
      width: 180,
      render: (v: number) => (
        <Tooltip title="未过期、未作废的中转字节；同网直传不占服务器空间">
          <Space orientation="vertical" size={0} style={{ width: '100%' }}>
            <Typography.Text className="tabular" style={{ fontSize: 12.5 }}>
              {v > 0 ? formatBytes(v) : '—'}
            </Typography.Text>
            {v > 0 && (
              <div
                style={{
                  height: 3,
                  width: '100%',
                  background: adminPalette.chartRail,
                  borderRadius: 2,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${Math.min(100, percent(v, 20 * 1024 ** 3))}%`,
                    background: adminPalette.primary,
                  }}
                />
              </div>
            )}
          </Space>
        </Tooltip>
      ),
    },
    {
      title: '活跃会话',
      dataIndex: 'activeSessionCount',
      width: 96,
      align: 'right',
      render: (v: number) => (
        <Typography.Text className="tabular" type={v > 0 ? undefined : 'secondary'} style={{ fontSize: 12.5 }}>
          {v}
        </Typography.Text>
      ),
    },
    {
      title: '注册时间',
      dataIndex: 'createdAt',
      width: 156,
      render: (iso: string) => (
        <Typography.Text className="tabular" style={{ fontSize: 12 }}>
          {formatDateTime(iso)}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 210,
      fixed: 'right',
      render: (_v, row) => (
        <Space size={4}>
          <Button type="link" size="small" onClick={() => setDetailId(row.id)}>
            详情
          </Button>

          {/**
           * 永久上传开关。
           *
           * 用 Popconfirm 而不是直接点：这是「无限期占用服务器」的授权，
           * 误点一次就可能让某人的文件永远留在磁盘上（且不占客户端可见的配额感）。
           * 收回方向不需要确认（它不删任何数据），但授予需要。
           */}
          {row.canUploadPermanent ? (
            <Popconfirm
              title="收回永久上传权限？"
              description={
                <span style={{ fontSize: 12 }}>
                  该账号将只能选 1 小时 ~ 7 天的保留档。已上传的永久文件不受影响。
                </span>
              }
              okText="收回"
              onConfirm={() => void togglePermanent(row, false)}
            >
              <Button type="link" size="small" loading={pendingId === row.id}>
                收回永久
              </Button>
            </Popconfirm>
          ) : (
            <Popconfirm
              title="授予永久上传权限？"
              description={
                <span style={{ fontSize: 12 }}>
                  该账号上传的文件可选择「永久保存」，不会自动过期，会一直占用服务器磁盘。
                </span>
              }
              okText="授予"
              onConfirm={() => void togglePermanent(row, true)}
            >
              <Button
                type="link"
                size="small"
                icon={<CrownOutlined />}
                loading={pendingId === row.id}
              >
                授予永久
              </Button>
            </Popconfirm>
          )}

          {row.disabledAt ? (
            <Popconfirm
              title="恢复该账号？"
              description="恢复后用户可以重新登录。"
              okText="恢复"
              onConfirm={() => void toggleDisabled(row, false)}
            >
              <Button
                type="link"
                size="small"
                icon={<CheckCircleOutlined />}
                loading={pendingId === row.id}
              >
                恢复
              </Button>
            </Popconfirm>
          ) : (
            <Popconfirm
              title="停用该账号？"
              description={
                <span style={{ fontSize: 12 }}>
                  会立即吊销其全部登录会话；已签发的访问令牌最多再存活 15 分钟。
                </span>
              }
              okText="停用"
              okButtonProps={{ danger: true }}
              onConfirm={() => void toggleDisabled(row, true)}
            >
              <Button
                type="link"
                size="small"
                danger
                icon={<StopOutlined />}
                loading={pendingId === row.id}
              >
                停用
              </Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Card variant="borderless" size="small">
        <Space wrap size={10}>
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: adminPalette.textPlaceholder }} />}
            placeholder="邮箱 / 昵称 / 用户 ID"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            onPressEnter={() => setFilters((f) => ({ ...f, search: searchDraft, page: 1 }))}
            style={{ width: 288 }}
          />
          <Segmented
            value={filters.state ?? 'all'}
            onChange={(v) =>
              setFilters((f) => ({
                ...f,
                state: v === 'all' ? undefined : (v as 'active' | 'disabled'),
                page: 1,
              }))
            }
            options={[
              { value: 'all', label: '全部' },
              { value: 'active', label: '正常' },
              { value: 'disabled', label: '已停用' },
            ]}
          />
          <Button
            type="primary"
            onClick={() => setFilters((f) => ({ ...f, search: searchDraft, page: 1 }))}
          >
            查询
          </Button>
          <Button
            onClick={() => {
              setSearchDraft('');
              setFilters({ search: '', state: undefined, page: 1, pageSize: 20 });
            }}
          >
            重置
          </Button>
          <Tooltip title="刷新">
            <Button icon={<ReloadOutlined />} onClick={reload} />
          </Tooltip>
        </Space>
      </Card>

      {error && <Alert type="error" showIcon title="用户列表加载失败" description={error} />}

      <Card variant="borderless" size="small">
        <Table<AdminUser>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={data?.items ?? []}
          columns={columns}
          scroll={{ x: 1120 }}
          pagination={{
            current: filters.page,
            pageSize: filters.pageSize,
            total: data?.total ?? 0,
            showSizeChanger: true,
            pageSizeOptions: [...ADMIN_PAGE_SIZES],
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条 / 共 ${total} 条`,
            onChange: (page, pageSize) => setFilters((f) => ({ ...f, page, pageSize })),
          }}
        />
      </Card>

      <UserDetailDrawer
        userId={detailId}
        onClose={() => setDetailId(null)}
        onChanged={reload}
      />
    </Space>
  );
}

function UserDetailDrawer({
  userId,
  onClose,
  onChanged,
}: {
  userId: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [pending, setPending] = useState(false);
  const [permanentPending, setPermanentPending] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const { data, loading } = useQuery<AdminUserDetail | null>(
    () => (userId ? adminApi.user(userId) : Promise.resolve(null)),
    [userId, reloadKey],
  );

  const toggle = async (disabled: boolean) => {
    if (!data) return;
    setPending(true);
    try {
      await adminApi.setUserDisabled(data.user.id, disabled);
      message.success(disabled ? '已停用' : '已恢复');
      onChanged();
      onClose();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPending(false);
    }
  };

  /**
   * 抽屉里的永久权限开关。
   *
   * 改完不关抽屉（与停用不同）：这是一个可能反复调整的授权，
   * 管理员往往要顺手核对旁边的「最近传输」再决定。
   * 因此只刷新数据，让开关的新状态立刻可见。
   */
  const togglePermanentInDrawer = async (allowed: boolean) => {
    if (!data) return;
    setPermanentPending(true);
    try {
      await adminApi.setUserCanUploadPermanent(data.user.id, allowed);
      message.success(allowed ? '已授予永久上传权限' : '已收回永久上传权限');
      onChanged();
      setReloadKey((k) => k + 1);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPermanentPending(false);
    }
  };

  return (
    <Drawer
      open={userId !== null}
      onClose={onClose}
      width={620}
      loading={loading}
      title="用户详情"
      extra={
        data ? (
          data.user.disabledAt ? (
            <Button size="small" loading={pending} onClick={() => void toggle(false)}>
              恢复账号
            </Button>
          ) : (
            <Popconfirm
              title="停用该账号？"
              okText="停用"
              okButtonProps={{ danger: true }}
              onConfirm={() => void toggle(true)}
            >
              <Button danger size="small" loading={pending}>
                停用账号
              </Button>
            </Popconfirm>
          )
        ) : null
      }
    >
      {data && (
        <Space orientation="vertical" size={18} style={{ width: '100%' }}>
          <Descriptions
            size="small"
            column={1}
            bordered
            items={[
              { key: 'id', label: '用户 ID', children: <span className="mono">{data.user.id}</span> },
              { key: 'name', label: '昵称', children: data.user.displayName },
              { key: 'email', label: '邮箱', children: data.user.email },
              {
                key: 'state',
                label: '状态',
                children: data.user.disabledAt ? (
                  <Tag color="red">已停用（{formatDateTime(data.user.disabledAt)}）</Tag>
                ) : (
                  <Tag color="green">正常</Tag>
                ),
              },
              { key: 'created', label: '注册时间', children: formatDateTime(data.user.createdAt) },
              {
                key: 'permanent',
                /*
                 * 永久上传权限放在详情最上面几行，而不是列表里那一个标签的复述：
                 * 运维点开详情通常就是为了决定「这个人要不要开」，
                 * 所以这里给的是可以直接操作的开关，而不是只读状态。
                 */
                label: '永久上传',
                children: (
                  <Space size={8}>
                    <Switch
                      size="small"
                      checked={data.user.canUploadPermanent}
                      loading={permanentPending}
                      onChange={(v) => void togglePermanentInDrawer(v)}
                    />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {data.user.canUploadPermanent
                        ? '可选择「永久保存」，文件不会自动过期'
                        : '只能选 1 小时 ~ 7 天的保留档'}
                    </Typography.Text>
                  </Space>
                ),
              },
              { key: 'transfers', label: '传输总数', children: data.user.transferCount },
              {
                key: 'relay',
                label: '中转占用',
                children: data.user.relayBytesInUse > 0 ? formatBytes(data.user.relayBytesInUse) : '无',
              },
              { key: 'sessions', label: '活跃会话', children: data.user.activeSessionCount },
            ]}
          />

          <div>
            <Typography.Text strong style={{ fontSize: 13 }}>
              活跃设备会话（{data.sessions.length}）
            </Typography.Text>
            <Table
              style={{ marginTop: 8 }}
              size="small"
              pagination={false}
              rowKey="id"
              dataSource={data.sessions}
              locale={{ emptyText: '该账号当前没有活跃会话' }}
              columns={[
                {
                  title: '设备 / UA',
                  dataIndex: 'userAgent',
                  ellipsis: true,
                  render: (v: string | null) => (
                    <Typography.Text style={{ fontSize: 11.5 }} ellipsis>
                      {v ? summarizeUa(v) : '未知设备'}
                    </Typography.Text>
                  ),
                },
                {
                  title: 'IP',
                  dataIndex: 'ip',
                  width: 130,
                  render: (v: string | null) => <span className="mono">{v ?? '—'}</span>,
                },
                {
                  title: '过期',
                  dataIndex: 'expiresAt',
                  width: 150,
                  render: (v: string) => (
                    <Typography.Text style={{ fontSize: 11.5 }} className="tabular">
                      {formatDateTime(v)}
                    </Typography.Text>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <Typography.Text strong style={{ fontSize: 13 }}>
              最近传输（{data.recentTransfers.length}）
            </Typography.Text>
            <Table
              style={{ marginTop: 8 }}
              size="small"
              pagination={false}
              rowKey="id"
              dataSource={data.recentTransfers}
              locale={{ emptyText: '该账号还没有发起过传输' }}
              columns={[
                {
                  title: '接收码',
                  dataIndex: 'code',
                  width: 100,
                  render: (v: string) => <span className="mono">{v}</span>,
                },
                {
                  title: '通道',
                  dataIndex: 'mode',
                  width: 100,
                  render: (v: AdminUserDetail['recentTransfers'][number]['mode']) => (
                    <Tag color={v === 'relay' ? 'blue' : 'green'}>{TRANSFER_MODE_LABEL[v]}</Tag>
                  ),
                },
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 90,
                  render: (v: AdminUserDetail['recentTransfers'][number]['status']) => (
                    <Tag color={STATUS_COLOR[v]}>{STATUS_LABEL[v]}</Tag>
                  ),
                },
                {
                  title: '大小',
                  dataIndex: 'totalBytes',
                  width: 90,
                  align: 'right',
                  render: (v: number) => (
                    <Typography.Text className="tabular" style={{ fontSize: 12 }}>
                      {formatBytes(v)}
                    </Typography.Text>
                  ),
                },
                {
                  title: '时间',
                  dataIndex: 'createdAt',
                  render: (v: string) => (
                    <Typography.Text className="tabular" style={{ fontSize: 11.5 }}>
                      {formatDateTime(v)}
                    </Typography.Text>
                  ),
                },
              ]}
            />
          </div>
        </Space>
      )}
    </Drawer>
  );
}

/** UA 太长会把列撑开：只取「浏览器 + 主版本 + 平台」三段 */
function summarizeUa(ua: string): string {
  const browser =
    /Edg\/(\d+)/.exec(ua)?.[0] ??
    /Chrome\/(\d+)/.exec(ua)?.[0] ??
    /Firefox\/(\d+)/.exec(ua)?.[0] ??
    /Version\/(\d+).*Safari/.exec(ua)?.[0] ??
    ua.slice(0, 24);
  const platform = /Windows/.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return platform ? `${browser} · ${platform}` : browser;
}
