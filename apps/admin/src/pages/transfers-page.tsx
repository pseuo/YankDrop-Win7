import { adminPalette } from '@/lib/theme';
import { MODE_TAG_COLOR } from '@/lib/format';
import { useMemo, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Descriptions,
  Drawer,
  Input,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  DeleteOutlined,
  DownloadOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type { AdminTransfer, AdminTransferPage, TransferStatus } from '@yankdrop/shared';
import { ADMIN_PAGE_SIZES, TRANSFER_MODE_LABEL } from '@yankdrop/shared';
import { adminApi, friendlyError, type TransferFilters } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import {
  formatBytes,
  formatDateTime,
  formatRemaining,
  percent,
  STATUS_COLOR,
  STATUS_LABEL,
} from '@/lib/format';

const STATUS_OPTIONS: Array<{ value: TransferStatus; label: string }> = (
  Object.keys(STATUS_LABEL) as TransferStatus[]
).map((s) => ({ value: s, label: STATUS_LABEL[s] }));

export function TransfersPage() {
  const { message } = AntdApp.useApp();

  const [filters, setFilters] = useState<TransferFilters>({
    search: '',
    mode: undefined,
    status: undefined,
    lanOnly: undefined,
    page: 1,
    pageSize: 20,
  });
  /** 输入框的值与真正生效的查询分开：边打字边发请求会把后端打到限流 */
  const [searchDraft, setSearchDraft] = useState('');
  const [detail, setDetail] = useState<AdminTransfer | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const { data, loading, error, reload } = useQuery<AdminTransferPage>(
    () => adminApi.transfers(filters),
    [filters],
  );

  const applySearch = () => {
    setFilters((f) => ({ ...f, search: searchDraft, page: 1 }));
  };

  const revoke = async (row: AdminTransfer) => {
    setRevoking(row.id);
    try {
      await adminApi.revokeTransfer(row.id);
      message.success(`已作废 ${row.code}`);
      // 作废后实体已删、状态已变：必须重取，不能只改本地那一行
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setRevoking(null);
    }
  };

  const exportCsv = async () => {
    try {
      const blob = await adminApi.exportCsv(filters);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `yankdrop-全站审计-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      // 不 revoke 会一直占着内存直到页面关闭
      URL.revokeObjectURL(url);
      message.success('导出已开始下载');
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const columns: ColumnsType<AdminTransfer> = useMemo(
    () => [
      {
        title: '接收码',
        dataIndex: 'code',
        width: 108,
        render: (code: string, row) => (
          <Space orientation="vertical" size={0}>
            <Typography.Link className="mono" onClick={() => setDetail(row)}>
              {code}
            </Typography.Link>
            {row.lanOnly && (
              <Tag color={adminPalette.primary} style={{ fontSize: 10, lineHeight: '15px', marginInlineEnd: 0 }}>
                房间
              </Tag>
            )}
          </Space>
        ),
      },
      {
        title: '通道',
        dataIndex: 'mode',
        width: 104,
        render: (mode: AdminTransfer['mode']) => (
          <Tag color={MODE_TAG_COLOR[mode]}>{TRANSFER_MODE_LABEL[mode]}</Tag>
        ),
      },
      {
        title: '状态',
        dataIndex: 'status',
        width: 92,
        render: (status: TransferStatus) => (
          <Tag color={STATUS_COLOR[status]}>{STATUS_LABEL[status]}</Tag>
        ),
      },
      {
        /*
         * 取件列与状态列分开，因为它们是两个不同的事实：
         * completed 说的是「字节传完了」，这一列说的是「有人真的拿走了」。
         * 合成一列会让「已完成但没人取」这件事彻底看不见，
         * 而发送方最焦虑的恰恰是这一种。
         */
        title: '取件',
        dataIndex: 'firstDownloadedAt',
        width: 118,
        render: (_v, row) => {
          if (row.firstDownloadedAt) {
            return (
              <Space orientation="vertical" size={0}>
                <Tag color={adminPalette.success} style={{ marginInlineEnd: 0 }}>
                  已取件{row.downloadCount > 1 ? ` ×${row.downloadCount}` : ''}
                </Tag>
                <Typography.Text type="secondary" className="tabular" style={{ fontSize: 10.5 }}>
                  {formatDateTime(row.firstDownloadedAt)}
                </Typography.Text>
              </Space>
            );
          }
          return row.status === 'expired' ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              过期未取
            </Typography.Text>
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              未取件
            </Typography.Text>
          );
        },
      },
      {
        title: '发送方',
        dataIndex: 'senderEmail',
        width: 200,
        render: (_v, row) => (
          <div style={{ maxWidth: 190 }}>
            <Typography.Text
              ellipsis={{ tooltip: row.senderName ?? '' }}
              style={{ fontSize: 12.5, display: 'block' }}
            >
              {row.senderName ?? '—'}
            </Typography.Text>
            {/* 邮箱必须单行截断：折成三行会把每行表格撑到不同高度，纵向扫视时很难对齐 */}
            <Typography.Text
              type="secondary"
              className="mono"
              ellipsis={{ tooltip: row.senderEmail ?? row.senderId }}
              style={{ display: 'block' }}
            >
              {row.senderEmail ?? row.senderId.slice(0, 8)}
            </Typography.Text>
          </div>
        ),
      },
      {
        title: '文件',
        dataIndex: 'fileCount',
        width: 200,
        render: (_v, row) => (
          <Tooltip title={row.fileNameSample.join('\n') || '—'}>
            <div>
              <Typography.Text className="cell-ellipsis" style={{ fontSize: 12.5 }}>
                {row.fileNameSample[0] ?? '（无文件）'}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {row.fileCount} 个 · {formatBytes(row.totalBytes)}
              </Typography.Text>
            </div>
          </Tooltip>
        ),
      },
      {
        title: '进度',
        dataIndex: 'transferredBytes',
        width: 96,
        align: 'right',
        render: (_v, row) => {
          const pct = percent(row.transferredBytes, row.totalBytes);
          return (
            <Typography.Text
              className="tabular"
              type={pct >= 100 ? 'success' : 'secondary'}
              style={{ fontSize: 12.5 }}
            >
              {row.totalBytes ? `${pct}%` : '—'}
            </Typography.Text>
          );
        },
      },
      {
        title: '创建时间',
        dataIndex: 'createdAt',
        width: 156,
        render: (iso: string) => (
          <Typography.Text className="tabular" style={{ fontSize: 12 }}>
            {formatDateTime(iso)}
          </Typography.Text>
        ),
      },
      {
        title: '剩余',
        dataIndex: 'expiresAt',
        width: 128,
        render: (iso: string | null, row) => (
          <Typography.Text
            type={row.status === 'expired' ? 'secondary' : 'warning'}
            style={{ fontSize: 12 }}
          >
            {row.mode === 'relay' ? formatRemaining(iso) : '直传无期限'}
          </Typography.Text>
        ),
      },
      {
        title: '操作',
        key: 'actions',
        width: 116,
        fixed: 'right',
        render: (_v, row) => (
          <Space size={4}>
            <Button type="link" size="small" onClick={() => setDetail(row)}>
              详情
            </Button>
            <Popconfirm
              title="强制作废这条传输？"
              description={
                <span style={{ fontSize: 12 }}>
                  中转记录的文件实体会一并从存储删除，且不可恢复。
                </span>
              }
              okText="作废"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              disabled={row.status === 'expired'}
              onConfirm={() => void revoke(row)}
            >
              <Button
                type="link"
                size="small"
                danger
                icon={<DeleteOutlined />}
                loading={revoking === row.id}
                disabled={row.status === 'expired'}
              />
            </Popconfirm>
          </Space>
        ),
      },
    ],
    // revoke 用到 reload，但 reload 是稳定引用；依赖只列 revoking 以避免每帧重建列
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revoking],
  );

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Card variant="borderless" size="small">
        <Space wrap size={10}>
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: adminPalette.textPlaceholder }} />}
            placeholder="接收码 / 文件名 / 对方 / 邮箱"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            onPressEnter={applySearch}
            style={{ width: 268 }}
          />

          <Select
            allowClear
            placeholder="通道"
            style={{ width: 132 }}
            value={filters.mode}
            onChange={(v) => setFilters((f) => ({ ...f, mode: v, page: 1 }))}
            options={[
              { value: 'relay', label: '服务器中转' },
              { value: 'lan', label: '局域网直传' },
            ]}
          />

          <Select
            allowClear
            placeholder="状态"
            style={{ width: 132 }}
            value={filters.status}
            onChange={(v) => setFilters((f) => ({ ...f, status: v, page: 1 }))}
            options={STATUS_OPTIONS}
          />

          <Select
            allowClear
            placeholder="只看局域网房间"
            style={{ width: 156 }}
            value={filters.lanOnly}
            onChange={(v) => setFilters((f) => ({ ...f, lanOnly: v, page: 1 }))}
            options={[
              { value: true, label: '是（房间）' },
              { value: false, label: '否（普通传输）' },
            ]}
          />

          <Button type="primary" onClick={applySearch}>
            查询
          </Button>
          <Button
            onClick={() => {
              setSearchDraft('');
              setFilters({ search: '', mode: undefined, status: undefined, lanOnly: undefined, page: 1, pageSize: 20 });
            }}
          >
            重置
          </Button>

          <Tooltip title="导出当前筛选条件下的全部记录（不受分页影响）">
            <Button icon={<DownloadOutlined />} onClick={() => void exportCsv()}>
              导出审计 CSV
            </Button>
          </Tooltip>

          <Tooltip title="刷新">
            <Button icon={<ReloadOutlined />} onClick={reload} />
          </Tooltip>
        </Space>
      </Card>

      {error && <Alert type="error" showIcon title="列表加载失败" description={error} />}

      <Card variant="borderless" size="small">
        <Table<AdminTransfer>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={data?.items ?? []}
          columns={columns}
          scroll={{ x: 1320 }}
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

      <DetailDrawer row={detail} onClose={() => setDetail(null)} onRevoked={reload} />
    </Space>
  );
}

function DetailDrawer({
  row,
  onClose,
  onRevoked,
}: {
  row: AdminTransfer | null;
  onClose: () => void;
  onRevoked: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [pending, setPending] = useState(false);

  const revoke = async () => {
    if (!row) return;
    setPending(true);
    try {
      await adminApi.revokeTransfer(row.id);
      message.success('已作废');
      onRevoked();
      onClose();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Drawer
      open={row !== null}
      onClose={onClose}
      width={560}
      title={
        <Space>
          <span>传输详情</span>
          {row && <span className="mono">{row.code}</span>}
        </Space>
      }
      extra={
        row && row.status !== 'expired' ? (
          <Popconfirm
            title="强制作废？"
            description="中转文件实体会一并删除，不可恢复。"
            okText="作废"
            okButtonProps={{ danger: true }}
            onConfirm={() => void revoke()}
          >
            <Button danger size="small" loading={pending}>
              作废
            </Button>
          </Popconfirm>
        ) : null
      }
    >
      {row && (
        <Space orientation="vertical" size={18} style={{ width: '100%' }}>
          <Descriptions
            size="small"
            column={1}
            bordered
            items={[
              { key: 'id', label: '记录 ID', children: <span className="mono">{row.id}</span> },
              {
                key: 'state',
                label: '状态',
                children: <Tag color={STATUS_COLOR[row.status]}>{STATUS_LABEL[row.status]}</Tag>,
              },
              {
                key: 'mode',
                label: '通道',
                children: (
                  <Space>
                    <Tag color={MODE_TAG_COLOR[row.mode]}>
                      {TRANSFER_MODE_LABEL[row.mode]}
                    </Tag>
                    {row.lanOnly && <Tag color={adminPalette.primary}>局域网房间</Tag>}
                  </Space>
                ),
              },
              { key: 'sender', label: '发送方', children: `${row.senderName ?? '—'}（${row.senderEmail ?? row.senderId}）` },
              { key: 'recipient', label: '收件邮箱', children: row.recipientEmail ?? '—' },
              { key: 'recipientUserId', label: '接收账号', children: row.recipientUserId ? <span className="mono">{row.recipientUserId}</span> : '—' },
              { key: 'counterpart', label: '对方标签', children: row.counterpartLabel },
              {
                key: 'bytes',
                label: '字节',
                children: `${formatBytes(row.transferredBytes)} / ${formatBytes(row.totalBytes)}（${percent(row.transferredBytes, row.totalBytes)}%）`,
              },
              { key: 'created', label: '创建时间', children: formatDateTime(row.createdAt) },
              { key: 'expires', label: '过期时间', children: formatDateTime(row.expiresAt) },
              { key: 'completed', label: '完成时间', children: formatDateTime(row.completedAt) },
              {
                key: 'pickup',
                label: '取件回执',
                children: row.firstDownloadedAt
                  ? `${formatDateTime(row.firstDownloadedAt)}（共 ${row.downloadCount} 次）`
                  : row.status === 'expired'
                    ? '过期前从未被取件'
                    : '尚未取件',
              },
              {
                key: 'degrade',
                label: '打洞降级',
                children: row.degradedAt
                  ? `${formatDateTime(row.degradedAt)}${row.degradeReason ? `（${row.degradeReason}）` : ''}`
                  : '未发生降级',
              },
              ...(row.errorMessage
                ? [{ key: 'error', label: '备注', children: <Typography.Text type="danger">{row.errorMessage}</Typography.Text> }]
                : []),
            ]}
          />

          <div>
            <Typography.Text strong style={{ fontSize: 13 }}>
              文件清单（{row.fileCount}）
            </Typography.Text>
            <div style={{ marginTop: 8 }}>
              {row.fileNameSample.length === 0 ? (
                <Typography.Text type="secondary">无文件</Typography.Text>
              ) : (
                <Space orientation="vertical" size={4} style={{ width: '100%' }}>
                  {row.fileNameSample.map((name) => (
                    <Typography.Text key={name} className="cell-ellipsis" style={{ fontSize: 12.5 }}>
                      {name}
                    </Typography.Text>
                  ))}
                  {row.fileCount > row.fileNameSample.length && (
                    <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                      仅显示前 {row.fileNameSample.length} 个，完整清单请导出 CSV
                    </Typography.Text>
                  )}
                </Space>
              )}
            </div>
          </div>
        </Space>
      )}
    </Drawer>
  );
}
