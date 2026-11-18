import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  DatePicker,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import {
  CLIENT_NOTICE_BODY_MAX,
  CLIENT_NOTICE_DISPLAY_LABEL,
  CLIENT_NOTICE_LEVEL_DESCRIPTION,
  CLIENT_NOTICE_LEVEL_LABEL,
  CLIENT_NOTICE_STATE_LABEL,
  CLIENT_NOTICE_TITLE_MAX,
  type AdminClientNotice,
  type ClientNoticeDisplay,
  type ClientNoticeLevel,
  type UpsertClientNoticeInput,
} from '@yankdrop/shared';
import { adminApi, friendlyError } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { formatDateTime } from '@/lib/format';
import { adminPalette } from '@/lib/theme';

/**
 * 桌面客户端公告管理。
 *
 * 与「公告 / 广告位」是两条独立的产品线：
 * - 站点公告面向浏览器首页，可以富文本、图片、跳转；
 * - 客户端公告面向装了桌面端的人，只有纯文本 + 可选按钮，因为它要
 *   在 WebView2 里渲染，而那个页面能直接调用本机能力（发文件、读剪贴板）。
 *
 * 页面上做的三个约束，都在替服务端省一次报错：
 * 1. 只有「紧急」才能选弹窗——弹窗会抢焦点，不该是个随手勾的选项；
 * 2. 选弹窗时强制要求结束时间——没有结束时间的弹窗在用户看来就是 bug；
 * 3. 版本区间用两个输入框并给同一行提示，避免运营填反后调试半天。
 */
export function ClientNoticesPage() {
  const { message } = AntdApp.useApp();
  const { data, loading, error, reload } = useQuery<AdminClientNotice[]>(
    () => adminApi.clientNotices(),
    [],
  );

  const [editing, setEditing] = useState<AdminClientNotice | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const toggleEnabled = async (row: AdminClientNotice, enabled: boolean) => {
    setBusyId(row.id);
    try {
      await adminApi.updateClientNotice(row.id, { enabled });
      message.success(enabled ? '已上线' : '已下线');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (row: AdminClientNotice) => {
    setBusyId(row.id);
    try {
      await adminApi.deleteClientNotice(row.id);
      message.success('已删除');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const columns: ColumnsType<AdminClientNotice> = useMemo(
    () => [
      {
        title: '内容',
        dataIndex: 'title',
        render: (_v, row) => (
          <div style={{ minWidth: 0, maxWidth: 460 }}>
            <Space size={6} wrap>
              <Tag
                color={
                  row.level === 'critical'
                    ? adminPalette.error
                    : row.level === 'warning'
                      ? adminPalette.warning
                      : adminPalette.info
                }
                style={{ marginInlineEnd: 0 }}
              >
                {CLIENT_NOTICE_LEVEL_LABEL[row.level]}
              </Tag>
              <Tag style={{ marginInlineEnd: 0 }}>{CLIENT_NOTICE_DISPLAY_LABEL[row.display]}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                排序 {row.sortOrder}
              </Typography.Text>
            </Space>
            <Typography.Text strong style={{ display: 'block', fontSize: 13, marginTop: 4 }}>
              {row.title}
            </Typography.Text>
            <Typography.Paragraph
              type="secondary"
              style={{ fontSize: 12, margin: '2px 0 0' }}
              ellipsis={{ rows: 2, tooltip: row.body }}
            >
              {row.body}
            </Typography.Paragraph>
            {row.actionUrl && (
              <Typography.Text type="secondary" style={{ fontSize: 11 }} ellipsis>
                {row.actionLabel} → {row.actionUrl}
              </Typography.Text>
            )}
          </div>
        ),
      },
      {
        title: '版本区间',
        dataIndex: 'minVersion',
        width: 150,
        render: (_v, row) =>
          row.minVersion || row.maxVersion ? (
            <Typography.Text className="tabular" style={{ fontSize: 11.5 }}>
              {row.minVersion ?? '不限'} ~ {row.maxVersion ?? '不限'}
            </Typography.Text>
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
              全部版本
            </Typography.Text>
          ),
      },
      {
        title: '状态',
        dataIndex: 'state',
        width: 96,
        render: (state: AdminClientNotice['state']) => (
          <Tag
            color={
              state === 'live'
                ? adminPalette.success
                : state === 'scheduled'
                  ? adminPalette.info
                  : state === 'ended'
                    ? adminPalette.textPlaceholder
                    : adminPalette.warning
            }
          >
            {CLIENT_NOTICE_STATE_LABEL[state]}
          </Tag>
        ),
      },
      {
        title: '排期',
        dataIndex: 'startsAt',
        width: 186,
        render: (_v, row) => (
          <Space orientation="vertical" size={0}>
            <Typography.Text className="tabular" style={{ fontSize: 11.5 }}>
              起 {formatDateTime(row.startsAt)}
            </Typography.Text>
            <Typography.Text className="tabular" type="secondary" style={{ fontSize: 11.5 }}>
              止 {formatDateTime(row.endsAt)}
            </Typography.Text>
          </Space>
        ),
      },
      {
        title: '开启',
        dataIndex: 'enabled',
        width: 72,
        render: (enabled: boolean, row) => (
          <Switch
            size="small"
            checked={enabled}
            loading={busyId === row.id}
            onChange={(next) => void toggleEnabled(row, next)}
          />
        ),
      },
      {
        title: '',
        width: 92,
        align: 'right',
        render: (_v, row) => (
          <Space size={2}>
            <Tooltip title="编辑">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                onClick={() => setEditing(row)}
              />
            </Tooltip>
            <Popconfirm
              title="删除这条？"
              description="删除后在线客户端下次刷新就看不到它了。只想临时下线请用开关。"
              okText="删除"
              okButtonProps={{ danger: true }}
              onConfirm={() => void remove(row)}
            >
              <Button type="text" size="small" danger icon={<DeleteOutlined />} />
            </Popconfirm>
          </Space>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busyId, data],
  );

  return (
    <Space orientation="vertical" size={14} style={{ width: '100%' }}>
      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Space size={8} align="start">
            <Typography.Text type="secondary" style={{ fontSize: 12, maxWidth: 620 }}>
              这里发布的内容只会出现在<strong>桌面客户端</strong>（填了服务地址的用户）。
              普通公告随客户端每 30 分钟拉一次；紧急公告会立刻推给在线客户端。
              正文是纯文本，换行保留，不支持 HTML。
            </Typography.Text>
          </Space>
          <Space size={8}>
            <Button icon={<ReloadOutlined />} size="small" onClick={reload}>
              刷新
            </Button>
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => setEditing('new')}
            >
              新增
            </Button>
          </Space>
        </Space>
      </Card>

      {error && <Alert type="error" showIcon title="读取失败" description={error} />}

      <Card variant="borderless" size="small" styles={{ body: { padding: 0 } }}>
        <Table<AdminClientNotice>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={data ?? []}
          columns={columns}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有客户端公告。客户端此刻什么都不显示。"
              />
            ),
          }}
        />
      </Card>

      <NoticeEditor
        target={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          reload();
        }}
      />
    </Space>
  );
}

/* ── 编辑抽屉 ── */

interface Draft {
  level: ClientNoticeLevel;
  display: ClientNoticeDisplay;
  title: string;
  body: string;
  actionLabel: string | null;
  actionUrl: string | null;
  minVersion: string | null;
  maxVersion: string | null;
  enabled: boolean;
  sortOrder: number;
  startsAt: string | null;
  endsAt: string | null;
}

function toDraft(target: AdminClientNotice | 'new'): Draft {
  if (target === 'new') {
    return {
      level: 'info',
      display: 'bar',
      title: '',
      body: '',
      actionLabel: null,
      actionUrl: null,
      minVersion: null,
      maxVersion: null,
      enabled: true,
      sortOrder: 0,
      startsAt: null,
      endsAt: null,
    };
  }
  return {
    level: target.level,
    display: target.display,
    title: target.title,
    body: target.body,
    actionLabel: target.actionLabel,
    actionUrl: target.actionUrl,
    minVersion: target.minVersion,
    maxVersion: target.maxVersion,
    enabled: target.enabled,
    sortOrder: target.sortOrder,
    startsAt: target.startsAt,
    endsAt: target.endsAt,
  };
}

function NoticeEditor({
  target,
  onClose,
  onSaved,
}: {
  target: AdminClientNotice | 'new' | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [draft, setDraft] = useState<Draft>(() => toDraft('new'));
  const [saving, setSaving] = useState(false);

  /**
   * 只依赖 target 的身份而不是整个对象：列表每次刷新都会产生新引用，
   * 用对象做依赖会把用户正在打的字冲回原值。
   */
  const targetId = target === 'new' ? '__new__' : target?.id ?? null;
  const open = target !== null;

  useEffect(() => {
    if (!target) return;
    setDraft(toDraft(target));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId]);

  const patch = (next: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...next }));

  /** 级别降下来时顺手把弹窗改回公告条：留着 modal 只会被服务端拒一次 */
  const changeLevel = (level: ClientNoticeLevel) => {
    patch(level === 'critical' ? { level } : { level, display: 'bar' });
  };

  const save = async () => {
    setSaving(true);
    try {
      const payload: UpsertClientNoticeInput = {
        level: draft.level,
        display: draft.display,
        title: draft.title,
        body: draft.body,
        actionLabel: draft.actionLabel,
        actionUrl: draft.actionUrl,
        minVersion: draft.minVersion,
        maxVersion: draft.maxVersion,
        enabled: draft.enabled,
        sortOrder: draft.sortOrder,
        startsAt: draft.startsAt,
        endsAt: draft.endsAt,
      };

      if (target === 'new') {
        await adminApi.createClientNotice(payload);
        message.success('已创建，客户端下一次拉取就会看到');
      } else if (target) {
        await adminApi.updateClientNotice(target.id, payload);
        message.success('已保存');
      }
      onSaved();
    } catch (err) {
      // 服务端文案是照着改的（「弹窗公告必须设置结束时间」），原样透出
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  const isModal = draft.display === 'modal';

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="large"
      destroyOnHidden
      title={target === 'new' ? '新增客户端公告' : '编辑客户端公告'}
      extra={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void save()}>
            保存
          </Button>
        </Space>
      }
    >
      <Form layout="vertical" requiredMark={false}>
        <Form.Item label="级别" extra={CLIENT_NOTICE_LEVEL_DESCRIPTION[draft.level]} style={{ marginBottom: 16 }}>
          <Radio.Group
            value={draft.level}
            onChange={(e) => changeLevel(e.target.value as ClientNoticeLevel)}
            optionType="button"
            buttonStyle="solid"
            options={[
              { label: CLIENT_NOTICE_LEVEL_LABEL.info, value: 'info' },
              { label: CLIENT_NOTICE_LEVEL_LABEL.warning, value: 'warning' },
              { label: CLIENT_NOTICE_LEVEL_LABEL.critical, value: 'critical' },
            ]}
          />
        </Form.Item>

        <Form.Item
          label="展示形态"
          extra={isModal ? '弹窗会盖住客户端界面，只在「不知道就会白忙」时使用。' : undefined}
          style={{ marginBottom: 16 }}
        >
          <Radio.Group
            value={draft.display}
            onChange={(e) => patch({ display: e.target.value as ClientNoticeDisplay })}
            options={[
              { label: CLIENT_NOTICE_DISPLAY_LABEL.bar, value: 'bar' },
              {
                label: CLIENT_NOTICE_DISPLAY_LABEL.modal,
                value: 'modal',
                disabled: draft.level !== 'critical',
              },
            ]}
          />
        </Form.Item>

        <Form.Item label="标题" style={{ marginBottom: 14 }}>
          <Input
            value={draft.title}
            maxLength={CLIENT_NOTICE_TITLE_MAX}
            showCount
            placeholder="一句话说清是什么事，例如：今晚 23:00 服务端维护"
            onChange={(e) => patch({ title: e.target.value })}
          />
        </Form.Item>

        <Form.Item
          label="正文"
          extra="纯文本，换行保留。客户端不渲染 HTML——桌面端页面能调用本机能力，不能有注入面。"
          style={{ marginBottom: 14 }}
        >
          <Input.TextArea
            value={draft.body}
            rows={5}
            maxLength={CLIENT_NOTICE_BODY_MAX}
            showCount
            placeholder={'补充影响范围与用户该做什么。\n例如：维护期间无法使用服务器中转，局域网直传不受影响。'}
            onChange={(e) => patch({ body: e.target.value })}
          />
        </Form.Item>

        <Form.Item label="行动按钮（可选）" style={{ marginBottom: 14 }}>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              style={{ width: 180 }}
              value={draft.actionLabel ?? ''}
              maxLength={24}
              placeholder="按钮文案"
              onChange={(e) => patch({ actionLabel: e.target.value || null })}
            />
            <Input
              value={draft.actionUrl ?? ''}
              placeholder="https://example.com/status（用系统浏览器打开）"
              onChange={(e) => patch({ actionUrl: e.target.value || null })}
            />
          </Space.Compact>
        </Form.Item>

        <Form.Item
          label="版本区间（可选）"
          extra="留空 = 所有版本。填了区间就只发给区间内的客户端，避免给老版本推它们没有的功能。"
          style={{ marginBottom: 14 }}
        >
          <Space>
            <Input
              style={{ width: 140 }}
              className="tabular"
              value={draft.minVersion ?? ''}
              placeholder="最低版本 0.6.0"
              onChange={(e) => patch({ minVersion: e.target.value || null })}
            />
            <span style={{ color: adminPalette.textPlaceholder }}>→</span>
            <Input
              style={{ width: 140 }}
              className="tabular"
              value={draft.maxVersion ?? ''}
              placeholder="最高版本 0.7.9"
              onChange={(e) => patch({ maxVersion: e.target.value || null })}
            />
          </Space>
        </Form.Item>

        <Form.Item label="排期" style={{ marginBottom: 14 }}>
          <Space wrap>
            <DatePicker
              showTime
              placeholder="开始时间"
              value={draft.startsAt ? dayjs(draft.startsAt) : null}
              onChange={(v) => patch({ startsAt: v ? v.toISOString() : null })}
              style={{ width: 210 }}
            />
            <span style={{ color: adminPalette.textPlaceholder }}>→</span>
            <DatePicker
              showTime
              placeholder={isModal ? '结束时间（弹窗必填）' : '结束时间'}
              value={draft.endsAt ? dayjs(draft.endsAt) : null}
              onChange={(v) => patch({ endsAt: v ? v.toISOString() : null })}
              style={{ width: 210 }}
              status={isModal && !draft.endsAt ? 'error' : undefined}
            />
          </Space>
          {isModal && (
            <Typography.Text type="warning" style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
              弹窗必须设置结束时间，最长 7 天——否则它会变成关不掉的遮挡。
            </Typography.Text>
          )}
        </Form.Item>

        <Form.Item label="排序（小的在前）" style={{ marginBottom: 14 }}>
          <InputNumber
            value={draft.sortOrder}
            onChange={(v) => patch({ sortOrder: v ?? 0 })}
            min={-9999}
            max={9999}
            style={{ width: 140 }}
          />
        </Form.Item>

        <Form.Item label="上线" style={{ marginBottom: 0 }}>
          <Space size={10}>
            <Switch checked={draft.enabled} onChange={(v) => patch({ enabled: v })} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              关闭后客户端下次拉取就会把它从列表里摘掉。
            </Typography.Text>
          </Space>
        </Form.Item>
      </Form>
    </Drawer>
  );
}
