import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Empty,
  Modal,
  Radio,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CheckCircleOutlined, CloseCircleOutlined, FilterOutlined } from '@ant-design/icons';
import {
  REPORT_CATEGORY_LABEL,
  REPORT_KIND_ACTION_HINT,
  REPORT_KIND_LABEL,
  REPORT_STATUS_LABEL,
  type AdminReport,
  type AdminReportPage,
  type ReportKind,
  type ReportStatus,
} from '@yankdrop/shared';
import { useQuery } from '@/lib/use-query';
import { adminApi, friendlyError } from '@/lib/api';
import { formatBytes, formatDateTime, STATUS_COLOR, STATUS_LABEL } from '@/lib/format';
import { adminPalette } from '@/lib/theme';

/**
 * 举报处置台。
 *
 * 排序只提供「新的在前」，筛选只给两个维度：
 * - **状态**：合规处置永远只有一条流水线（待处理 → 处理中 → 处置/驳回）
 * - **类型（kind）**：举报 / 反馈 / 申诉的处置动作**完全不同**
 *   （下架 / 修故障 / 恢复），混在一张表里最容易点错那个危险按钮。
 *   多给几个筛选框只会让人先做数据分析，但这一维度是真的会改错东西。
 *
 * 处置动作必须显式打勾「同时封禁发送方」——把封号做成默认勾选，
 * 会让误判的代价从「这条内容下架」变成「这个人用不了工具」。
 */
export function ReportsPage() {
  const [status, setStatus] = useState<ReportStatus | 'all'>('open');
  const [kind, setKind] = useState<ReportKind | 'all'>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [active, setActive] = useState<AdminReport | null>(null);

  const { data, loading, error, reload } = useQuery<AdminReportPage>(
    () =>
      adminApi.reports({
        status: status === 'all' ? undefined : status,
        kind: kind === 'all' ? undefined : kind,
        page,
        pageSize,
      }),
    [status, kind, page, pageSize],
  );

  const columns: ColumnsType<AdminReport> = useMemo(
    () => [
      {
        title: '票据',
        dataIndex: 'category',
        width: 210,
        render: (_v, row) => (
          <Space orientation="vertical" size={2}>
            {/*
              类型标签必须在这里，而不是只在筛选框里：
              同一个分类文案（尤其「其他」）在三种票据下含义完全不同，
              看不到类型就无法判断这个「其他」该下架还是该修。
            */}
            <Tag
              color={
                row.kind === 'report'
                  ? adminPalette.error
                  : row.kind === 'appeal'
                    ? adminPalette.primary
                    : adminPalette.warning
              }
            >
              {REPORT_KIND_LABEL[row.kind]}
            </Tag>
            <Tag color={row.category === 'malware' || row.category === 'illegal' ? adminPalette.error : adminPalette.warning}>
              {REPORT_CATEGORY_LABEL[row.category]}
            </Tag>
            <Typography.Text type="secondary" className="mono" style={{ fontSize: 11 }}>
              {row.transferCode}
            </Typography.Text>
            {row.detail && (
              <Typography.Text style={{ fontSize: 11.5 }} ellipsis={{ tooltip: row.detail }}>
                {row.detail}
              </Typography.Text>
            )}
          </Space>
        ),
      },
      {
        title: '关联传输',
        dataIndex: 'transfer',
        render: (_v, row) =>
          row.transfer ? (
            <Space orientation="vertical" size={2}>
              <Space size={6}>
                <Tag color={STATUS_COLOR[row.transfer.status]}>{STATUS_LABEL[row.transfer.status]}</Tag>
                <Typography.Text style={{ fontSize: 12 }}>
                  {formatBytes(row.transfer.totalBytes)} · {row.transfer.fileCount} 个文件
                </Typography.Text>
              </Space>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {row.transfer.fileNameSample.join(' | ') || '（无文件名）'}
              </Typography.Text>
              <Typography.Text type="secondary" className="mono" style={{ fontSize: 11 }}>
                {row.transfer.senderName ?? '未知'} · {row.transfer.senderEmail ?? '—'}
              </Typography.Text>
            </Space>
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              记录已被清理
            </Typography.Text>
          ),
      },
      {
        title: '状态',
        dataIndex: 'status',
        width: 110,
        render: (v: ReportStatus) => (
          <Tag
            color={
              v === 'open'
                ? adminPalette.warning
                : v === 'resolved'
                  ? adminPalette.success
                  : v === 'rejected'
                    ? adminPalette.textPlaceholder
                    : adminPalette.primary
            }
          >
            {REPORT_STATUS_LABEL[v]}
          </Tag>
        ),
      },
      {
        title: '时间',
        dataIndex: 'createdAt',
        width: 165,
        render: (v: string, row) => (
          <Space orientation="vertical" size={0}>
            <Typography.Text className="tabular" style={{ fontSize: 12 }}>
              {formatDateTime(v)}
            </Typography.Text>
            {row.resolvedAt && (
              <Typography.Text type="secondary" className="tabular" style={{ fontSize: 11 }}>
                处置 {formatDateTime(row.resolvedAt)}
              </Typography.Text>
            )}
          </Space>
        ),
      },
      {
        title: '',
        width: 90,
        align: 'right',
        render: (_v, row) => (
          <Button size="small" onClick={() => setActive(row)}>
            处置
          </Button>
        ),
      },
    ],
    [],
  );

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        icon={<FilterOutlined />}
        title="票据处置：举报 / 反馈 / 申诉"
        description="文件按发送方选定的保留档到期销毁（默认 6 小时，最长 7 天），但票据记录永久留存——它是合规证据。注意三种票据的处置动作不同：举报通过 = 下架并删除实体（不可撤销）；反馈通过 = 只记录，不动传输；申诉通过 = 恢复被下架的传输（实体已删，恢复的只是状态与可访问性）。"
      />

      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ marginBottom: 12 }}>
          <Segmented
            value={kind}
            onChange={(v) => {
              setKind(v as ReportKind | 'all');
              setPage(1);
            }}
            options={[
              { label: '全部类型', value: 'all' },
              { label: REPORT_KIND_LABEL.report, value: 'report' },
              { label: REPORT_KIND_LABEL.feedback, value: 'feedback' },
              { label: REPORT_KIND_LABEL.appeal, value: 'appeal' },
            ]}
          />
          <Segmented
            value={status}
            onChange={(v) => {
              setStatus(v as ReportStatus | 'all');
              setPage(1);
            }}
            options={[
              { label: '待处理', value: 'open' },
              { label: '处理中', value: 'reviewing' },
              { label: '已处置', value: 'resolved' },
              { label: '已驳回', value: 'rejected' },
              { label: '全部', value: 'all' },
            ]}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {data?.total ?? 0} 条
          </Typography.Text>
        </Space>

        {error ? (
          <Alert type="error" showIcon title="加载失败" description={error} />
        ) : (
          <Table
            size="small"
            rowKey="id"
            loading={loading}
            dataSource={data?.items ?? []}
            columns={columns}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有待处理的票据" /> }}
            pagination={{
              current: page,
              pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
          />
        )}
      </Card>

      <ResolveDialog
        report={active}
        onClose={() => setActive(null)}
        onDone={() => {
          setActive(null);
          reload();
        }}
      />
    </Space>
  );
}

function ResolveDialog({
  report,
  onClose,
  onDone,
}: {
  report: AdminReport | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [status, setStatus] = useState<ReportStatus>('resolved');
  const [resolution, setResolution] = useState('');
  const [disableSender, setDisableSender] = useState(false);
  const [pending, setPending] = useState(false);

  /** 每次换一条举报都要把表单重置：否则上一条的封号勾选会带到下一条 */
  const resetAndClose = () => {
    setStatus('resolved');
    setResolution('');
    setDisableSender(false);
    onClose();
  };

  const submit = async () => {
    if (!report) return;
    setPending(true);
    try {
      await adminApi.resolveReport(report.id, {
        status,
        resolution: resolution.trim() || undefined,
        disableSender,
      });
      message.success(disableSender ? '已处置，发送方已停用' : '已处置');
      setStatus('resolved');
      setResolution('');
      setDisableSender(false);
      onDone();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPending(false);
    }
  };

  /**
   * 三种票据的按钮文案与危险色必须分开。
   *
   * 尤其「申诉通过」：如果沿用举报的红色「下架并处置」，
   * 运维在给一个被误杀的内容平反时，看到的是一个「下架」按钮——
   * 那一下点下去的心理预期与真实后果完全相反。
   */
  const kind = report?.kind ?? 'report';
  const okLabel =
    status !== 'resolved'
      ? '保存状态'
      : kind === 'report'
        ? '下架并处置'
        : kind === 'appeal'
          ? '申诉成立，恢复传输'
          : '标记为已处理';

  return (
    <Modal
      open={Boolean(report)}
      title={`处置${REPORT_KIND_LABEL[kind]}`}
      onCancel={resetAndClose}
      onOk={() => void submit()}
      okText={okLabel}
      okButtonProps={{
        // 只有「下架」是破坏性动作；恢复与记录都不是，不该染成红色
        danger: status === 'resolved' && kind === 'report',
        loading: pending,
      }}
      cancelText="取消"
      destroyOnHidden
      width={560}
    >
      {report && (
        <Space orientation="vertical" size={14} style={{ width: '100%' }}>
          <Alert
            type={kind === 'report' ? 'warning' : 'info'}
            showIcon
            style={{ marginBottom: 2 }}
            title={REPORT_KIND_LABEL[kind]}
            description={REPORT_KIND_ACTION_HINT[kind]}
          />
          <Descriptions size="small" column={1} bordered>
            <Descriptions.Item label="接收码">
              <span className="mono">{report.transferCode}</span>
            </Descriptions.Item>
            <Descriptions.Item label="分类">
              {REPORT_CATEGORY_LABEL[report.category]}
            </Descriptions.Item>
            <Descriptions.Item label={kind === 'appeal' ? '申诉说明' : '说明'}>
              {report.detail ?? '—'}
            </Descriptions.Item>
            <Descriptions.Item label="联系邮箱">{report.contactEmail ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="来源地址">{report.ip ?? '—'}</Descriptions.Item>
            {/* 申诉必须能看到它在为哪一条举报申辩，否则上下文要自己翻记录拼 */}
            {report.appealOfId && (
              <Descriptions.Item label="原举报">
                <span className="mono">{report.appealOfId}</span>
              </Descriptions.Item>
            )}
            {report.transfer && (
              <Descriptions.Item label="发送方">
                {report.transfer.senderName ?? '未知'} · {report.transfer.senderEmail ?? '—'}
              </Descriptions.Item>
            )}
            {report.transfer && (
              <Descriptions.Item label="传输当前状态">
                <Tag color={STATUS_COLOR[report.transfer.status]}>
                  {STATUS_LABEL[report.transfer.status]}
                </Tag>
              </Descriptions.Item>
            )}
          </Descriptions>

          <div>
            <Typography.Text strong style={{ fontSize: 12.5, display: 'block', marginBottom: 6 }}>
              处置结果
            </Typography.Text>
            <Radio.Group value={status} onChange={(e) => setStatus(e.target.value as ReportStatus)}>
              <Space orientation="vertical" size={6}>
                <Radio value="reviewing">标为处理中（先看着，不改动传输）</Radio>
                <Radio value="resolved">
                  {kind === 'report' ? '已处置' : kind === 'appeal' ? '申诉成立' : '已处理'}
                  <Typography.Text type="secondary" style={{ fontSize: 11.5, marginLeft: 6 }}>
                    {kind === 'report'
                      ? '同时下架传输并删除服务器上的实体'
                      : kind === 'appeal'
                        ? '把被下架的传输恢复为已完成（实体已删除，无法找回文件）'
                        : '只记录处理结论，不动传输状态'}
                  </Typography.Text>
                </Radio>
                <Radio value="rejected">
                  驳回
                  <Typography.Text type="secondary" style={{ fontSize: 11.5, marginLeft: 6 }}>
                    {kind === 'report'
                      ? '举报不成立，传输保持原样'
                      : kind === 'appeal'
                        ? '维持原处置，传输仍是下架状态'
                        : '反馈不成立，传输保持原样'}
                  </Typography.Text>
                </Radio>
              </Space>
            </Radio.Group>
          </div>

          <div>
            <Typography.Text strong style={{ fontSize: 12.5, display: 'block', marginBottom: 6 }}>
              处置备注（留档）
            </Typography.Text>
            <Select
              mode="tags"
              value={resolution ? [resolution] : []}
              onChange={(v) => setResolution(String(v[v.length - 1] ?? ''))}
              placeholder="例如：确认含木马，已下架并停用发送方"
              style={{ width: '100%' }}
              maxCount={1}
            />
          </div>

          <div>
            <Typography.Text strong style={{ fontSize: 12.5, display: 'block', marginBottom: 6 }}>
              附带动作
            </Typography.Text>
            <Tooltip title="默认不勾选：误判的代价从「下架一条内容」变成「这个人用不了工具」">
              <Radio.Group
                value={disableSender ? 'yes' : 'no'}
                onChange={(e) => setDisableSender(e.target.value === 'yes')}
              >
                <Space>
                  <Radio value="no">
                    <CheckCircleOutlined style={{ color: adminPalette.success }} /> 不封禁
                  </Radio>
                  <Radio value="yes">
                    <CloseCircleOutlined style={{ color: adminPalette.error }} /> 同时停用发送方账号
                  </Radio>
                </Space>
              </Radio.Group>
            </Tooltip>
          </div>
        </Space>
      )}
    </Modal>
  );
}
