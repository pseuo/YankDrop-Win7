import { useMemo, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Badge,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Divider,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  ApiOutlined,
  CopyOutlined,
  DeleteOutlined,
  FileSearchOutlined,
  KeyOutlined,
  ReloadOutlined,
  SendOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import {
  AUDIT_EVENT_LABEL,
  AUDIT_MASK_NOTE,
  AUDIT_SECRET_PREFIX,
  AuditEventType,
  type AuditDelivery,
  type AuditWebhook,
  type CreatedAuditWebhook,
} from '@yankdrop/shared';
import {
  adminApi,
  friendlyError,
  type LocalAuditEvent,
  type LocalAuditEventFilters,
  type LocalAuditEventPage,
} from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { adminPalette } from '@/lib/theme';
import { formatBytes, formatDateTime } from '@/lib/format';

const EVENT_OPTIONS = AuditEventType.options.map((value) => ({
  value,
  label: AUDIT_EVENT_LABEL[value],
}));

/**
 * 审计页。
 *
 * 一页两件事，对应「本地留存 vs 外送」的两面：
 * 1. **外送 Webhook**（第一个 Tab）——把关键事件 POST 给下游 SIEM
 * 2. **本地事件**（第二个 Tab）——服务端自己留的那份底账
 *
 * 它们本来就是同一批事件的两种去向：外送失败不影响本地留存，
 * 本地留存也不需要任何下游配合。拆成两个页面反而会让人以为
 * 「配了 webhook 才有审计」，而实际上没配 webhook 的部署
 * **同样有本地审计**（合规的最低要求）。
 */
export function AuditPage() {
  const [tab, setTab] = useState<string>('webhook');

  return (
    <Tabs
      activeKey={tab}
      onChange={setTab}
      items={[
        { key: 'webhook', label: '外送 Webhook', children: <WebhookSection /> },
        { key: 'local', label: '本地事件', children: <LocalEventsSection /> },
      ]}
    />
  );
}

/**
 * 外送 Webhook。
 *
 * 三块内容，对应运维在排障时的三个问题：
 * 1. **有哪些外送目的地**（列表）—— 「我配了几条、还通不通」
 * 2. **投递历史**（抽屉）—— 「为什么我这边没收到」
 * 3. **密钥**（创建 / 轮换）—— 「下游验签失败，是不是密钥对不上」
 *
 * 页面刻意把「危险动作」收进抽屉与二次确认里：轮换密钥会让下游**立刻**
 * 验签失败，而症状出现在对方的告警管道里、不在我们的界面上——
 * 顺手点一下的代价是一次跨团队的排障。
 */
function WebhookSection() {
  const { message } = AntdApp.useApp();
  const hooks = useQuery<AuditWebhook[]>(() => adminApi.webhooks(), []);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AuditWebhook | null>(null);
  const [secretOnce, setSecretOnce] = useState<CreatedAuditWebhook | null>(null);
  const [deliveryOf, setDeliveryOf] = useState<AuditWebhook | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const rows = hooks.data ?? [];

  const toggle = async (row: AuditWebhook, enabled: boolean) => {
    setBusy(row.id);
    try {
      await adminApi.updateWebhook(row.id, { enabled });
      message.success(enabled ? '已启用' : '已停用（积压事件会在重新启用后补发）');
      hooks.reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const rotate = async (row: AuditWebhook) => {
    setBusy(row.id);
    try {
      const res = await adminApi.rotateWebhookSecret(row.id);
      setSecretOnce(res);
      hooks.reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (row: AuditWebhook) => {
    setBusy(row.id);
    try {
      await adminApi.deleteWebhook(row.id);
      message.success('已删除');
      hooks.reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        icon={<ApiOutlined />}
        title="审计外送会把关键事件 POST 给你的下游系统"
        description={
          <Typography.Text style={{ fontSize: 12.5 }}>
            {AUDIT_MASK_NOTE}。签名算法 <code>HMAC-SHA256(secret, timestamp + '.' + body)</code>，
            请求头 <code>x-yankdrop-signature</code> / <code>x-yankdrop-timestamp</code>。
            发送是异步的：下游超时不会影响用户传文件。
          </Typography.Text>
        }
      />

      <Card
        variant="borderless"
        size="small"
        title={`外送目的地（${rows.length}）`}
        extra={
          <Space size={8}>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => hooks.reload()}>
              刷新
            </Button>
            <Button
              size="small"
              type="primary"
              onClick={() => {
                setEditing(null);
                setFormOpen(true);
              }}
            >
              新建订阅
            </Button>
          </Space>
        }
      >
        {hooks.error ? (
          <Alert type="error" showIcon title="读取失败" description={hooks.error} />
        ) : (
          <Table<AuditWebhook>
            size="small"
            rowKey="id"
            loading={hooks.loading}
            dataSource={rows}
            pagination={false}
            locale={{ emptyText: '还没有配置。新建一条后，事件会被异步投递过去。' }}
            columns={[
              {
                title: '名称',
                dataIndex: 'name',
                render: (name: string, row) => (
                  <Space size={6}>
                    <Typography.Text strong>{name}</Typography.Text>
                    {row.enabled ? (
                      <Tag color="green" style={{ marginInlineEnd: 0 }}>
                        启用
                      </Tag>
                    ) : (
                      <Tag style={{ marginInlineEnd: 0 }}>停用</Tag>
                    )}
                  </Space>
                ),
              },
              {
                title: '地址',
                dataIndex: 'url',
                render: (url: string) => (
                  <Typography.Text style={{ fontSize: 12 }} copyable={{ text: url }}>
                    {url.length > 52 ? `${url.slice(0, 52)}…` : url}
                  </Typography.Text>
                ),
              },
              {
                title: '订阅事件',
                dataIndex: 'events',
                width: 260,
                render: (events: string[]) =>
                  events.length === 0 ? (
                    <Typography.Text type="secondary">未订阅任何事件</Typography.Text>
                  ) : (
                    <Space size={4} wrap>
                      {events.slice(0, 3).map((e) => (
                        <Tag key={e} style={{ marginInlineEnd: 0, fontSize: 11 }}>
                          {AUDIT_EVENT_LABEL[e as keyof typeof AUDIT_EVENT_LABEL] ?? e}
                        </Tag>
                      ))}
                      {events.length > 3 && (
                        <Tooltip title={events.map((e) => AUDIT_EVENT_LABEL[e as keyof typeof AUDIT_EVENT_LABEL] ?? e).join('、')}>
                          <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>+{events.length - 3}</Tag>
                        </Tooltip>
                      )}
                    </Space>
                  ),
              },
              {
                title: '最近投递',
                dataIndex: 'lastDeliveryAt',
                width: 190,
                render: (at: string | null, row) => {
                  if (!at) return <Typography.Text type="secondary">从未投递</Typography.Text>;
                  return (
                    <Space size={6}>
                      {row.lastDeliveryOk ? (
                        <Badge status="success" />
                      ) : (
                        <Tooltip title={row.lastDeliveryError ?? '投递失败'}>
                          <Badge status="error" />
                        </Tooltip>
                      )}
                      <Typography.Text style={{ fontSize: 12 }}>
                        {formatDateTime(at)}
                      </Typography.Text>
                    </Space>
                  );
                },
              },
              {
                title: '操作',
                width: 260,
                render: (_, row) => (
                  <Space size={4} wrap>
                    <Button size="small" type="link" onClick={() => setDeliveryOf(row)}>
                      投递记录
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => {
                        setEditing(row);
                        setFormOpen(true);
                      }}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="轮换签名密钥？"
                      description="下游必须立刻换成新密钥，否则验签会全部失败。"
                      okText="轮换"
                      cancelText="取消"
                      onConfirm={() => void rotate(row)}
                    >
                      <Button size="small" type="link" loading={busy === row.id}>
                        轮换密钥
                      </Button>
                    </Popconfirm>
                    <Switch
                      size="small"
                      checked={row.enabled}
                      loading={busy === row.id}
                      onChange={(v) => void toggle(row, v)}
                    />
                    <Popconfirm
                      title="删除这条订阅？"
                      description="投递历史会一并删除，且不可恢复。"
                      okText="删除"
                      okButtonProps={{ danger: true }}
                      cancelText="取消"
                      onConfirm={() => void remove(row)}
                    >
                      <Button size="small" type="link" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        )}
      </Card>

      <WebhookForm
        open={formOpen}
        editing={editing}
        onClose={() => setFormOpen(false)}
        onSaved={(created) => {
          setFormOpen(false);
          hooks.reload();
          if (created) setSecretOnce(created);
        }}
      />

      <SecretModal data={secretOnce} onClose={() => setSecretOnce(null)} />

      <DeliveryDrawer webhook={deliveryOf} onClose={() => setDeliveryOf(null)} />
    </Space>
  );
}

/* ─────────────── 本地审计事件 ─────────────── */

/**
 * 本地留存的事件流。
 *
 * 这一页回答的是「这台服务器上发生过什么」，而不是「下游收到了什么」——
 * 后者是投递记录那一栏的事。
 *
 * 载荷已经是脱敏快照（服务端落库前就脱敏过了），所以这里直接展示即可：
 * 不含文件名、不含 IP 全量、邮箱只给到域。
 *
 * 事件类型用下拉筛而不是自由输入：服务端 `AuditEventType` 是枚举，
 * 自由输入只会让人拼错一个事件名然后看到空列表。
 */
function LocalEventsSection() {
  const [eventType, setEventType] = useState<string | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const filters: LocalAuditEventFilters = { eventType, page, pageSize };

  const { data, loading, error, reload } = useQuery<LocalAuditEventPage>(
    () => adminApi.localAuditEvents(filters),
    [eventType, page, pageSize],
  );

  const rows = data?.rows ?? [];

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        icon={<FileSearchOutlined />}
        title="本地留存不依赖任何 webhook"
        description={
          <Typography.Text style={{ fontSize: 12.5 }}>
            这份底账由服务端自己写入，<strong>没配外送订阅也照样记</strong>：
            合规留存是下限，下游 SIEM 是加分项。{AUDIT_MASK_NOTE}。
            保留期 90 天，过期由巡检自动清理。
          </Typography.Text>
        }
      />

      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ marginBottom: 12 }}>
          <Select
            allowClear
            value={eventType}
            placeholder="全部事件类型"
            style={{ width: 220 }}
            options={EVENT_OPTIONS}
            onChange={(v) => {
              setEventType(v);
              setPage(1);
            }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {data?.total ?? 0} 条
          </Typography.Text>
          <Button size="small" icon={<ReloadOutlined />} onClick={reload}>
            刷新
          </Button>
        </Space>

        {error ? (
          <Alert type="error" showIcon title="读取失败" description={error} />
        ) : (
          <Table<LocalAuditEvent>
            size="small"
            rowKey="id"
            loading={loading}
            dataSource={rows}
            scroll={{ x: 900 }}
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="本地还没有审计事件。事件在业务动作发生的那一刻写入，不是定时补的。"
                />
              ),
            }}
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
            columns={[
              {
                title: '时间',
                dataIndex: 'createdAt',
                width: 165,
                render: (v: string) => (
                  <Typography.Text className="tabular" style={{ fontSize: 12 }}>
                    {formatDateTime(v)}
                  </Typography.Text>
                ),
              },
              {
                title: '事件类型',
                dataIndex: 'eventType',
                width: 150,
                render: (t: string) => (
                  <Space size={6}>
                    <Tag color={adminPalette.info} style={{ marginInlineEnd: 0 }}>
                      {AUDIT_EVENT_LABEL[t as keyof typeof AUDIT_EVENT_LABEL] ?? t}
                    </Tag>
                  </Space>
                ),
              },
              {
                title: '事件 ID',
                dataIndex: 'id',
                width: 210,
                render: (v: string) => (
                  <Typography.Text className="mono" style={{ fontSize: 11 }} ellipsis={{ tooltip: v }}>
                    {v}
                  </Typography.Text>
                ),
              },
              {
                title: '载荷',
                dataIndex: 'payload',
                render: (payload: Record<string, unknown>) => (
                  <PayloadView payload={payload} />
                ),
              },
            ]}
          />
        )}
      </Card>
    </Space>
  );
}

/**
 * 载荷展示。
 *
 * 不同事件的载荷字段完全不同（传输类有 transferId / totalBytes，
 * 举报类有 reportId / status……），所以这里不写死字段表，
 * 而是按「键: 值」逐条列出来：新增事件类型时不用回来改这个组件。
 *
 * 用 Descriptions 的两列网格而不是「一行一个键」：
 * 一条事件有十来个字段，逐行排下来会让表格高到一屏放不下两条，
 * 而审计场景恰恰要**一屏能对比多条事件**。
 */
function PayloadView({ payload }: { payload: Record<string, unknown> }) {
  const entries = Object.entries(payload);
  if (entries.length === 0) {
    return (
      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
        （无载荷）
      </Typography.Text>
    );
  }

  return (
    <Descriptions
      size="small"
      column={2}
      colon={false}
      styles={{
        label: { fontSize: 11, color: adminPalette.textPlaceholder, whiteSpace: 'nowrap' },
        content: { fontSize: 11.5 },
      }}
      items={entries.map(([key, value]) => ({
        key,
        label: key,
        children: (
          <Typography.Text className="tabular" style={{ fontSize: 11.5 }} ellipsis={{ tooltip: String(value) }}>
            {formatPayloadValue(key, value)}
          </Typography.Text>
        ),
      }))}
    />
  );
}

/** 几个高频字段给个像样的呈现，其余原样 JSON 化 */
function formatPayloadValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (key === 'totalBytes' && typeof value === 'number') return formatBytes(value);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/* ─────────────── 新建 / 编辑 ─────────────── */

function WebhookForm({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: AuditWebhook | null;
  onClose: () => void;
  onSaved: (created: CreatedAuditWebhook | null) => void;
}) {
  const { message } = AntdApp.useApp();
  // events 用 AuditEventType[] 而不是 string[]：契约是枚举，
  // 用 string 会让「拼错一个事件名」在提交时才炸，而不是在类型层就红
  const [form] = Form.useForm<{
    name: string;
    url: string;
    events: AuditEventType[];
    enabled: boolean;
  }>();
  const [saving, setSaving] = useState(false);

  // 打开时灌入初值：编辑走现有值，新建给「最常用的三个事件」
  // ——全选会让人收到一堆他并不关心的事件，而全不选等于建了个空订阅
  useMemo(() => {
    if (!open) return;
    form.setFieldsValue(
      editing
        ? {
            name: editing.name,
            url: editing.url,
            events: editing.events,
            enabled: editing.enabled,
          }
        : {
            name: '',
            url: '',
            events: ['transfer.completed', 'transfer.failed', 'report.resolved'],
            enabled: true,
          },
    );
  }, [open, editing, form]);

  const submit = async () => {
    const values = await form.validateFields();
    setSaving(true);
    try {
      if (editing) {
        await adminApi.updateWebhook(editing.id, values);
        message.success('已保存');
        onSaved(null);
      } else {
        const created = await adminApi.createWebhook(values);
        onSaved(created);
      }
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={editing ? '编辑订阅' : '新建审计外送'}
      onCancel={onClose}
      onOk={() => void submit()}
      okText={editing ? '保存' : '创建'}
      confirmLoading={saving}
      width={560}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" requiredMark={false}>
        <Form.Item
          name="name"
          label="名称"
          rules={[{ required: true, message: '给这条订阅起个名字，便于排障时认出来' }]}
        >
          <Input placeholder="SIEM 生产环境" maxLength={48} />
        </Form.Item>

        <Form.Item
          name="url"
          label="投递地址"
          rules={[{ required: true, message: '请填投递地址' }]}
          extra="必须是 https（http 会把审计数据明文发到链路上）。仅 localhost 允许 http，供自建测试。"
        >
          <Input placeholder="https://siem.corp.example/hooks/yankdrop" />
        </Form.Item>

        <Form.Item
          name="events"
          label="订阅事件"
          rules={[{ required: true, message: '至少订阅一个事件' }]}
          extra="只投递「已发生的事实」类事件；过程态（传输中）不会外送。"
        >
          <Checkbox.Group style={{ display: 'grid', gap: 6 }}>
            {EVENT_OPTIONS.map((o) => (
              <Checkbox key={o.value} value={o.value}>
                <span style={{ fontSize: 12.5 }}>{o.label}</span>
                <span className="mono" style={{ marginInlineStart: 8, fontSize: 11, opacity: 0.55 }}>
                  {o.value}
                </span>
              </Checkbox>
            ))}
          </Checkbox.Group>
        </Form.Item>

        <Form.Item name="enabled" label="启用" valuePropName="checked">
          <Switch />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/* ─────────────── 明文密钥（只出现一次） ─────────────── */

/**
 * 密钥只在这一处出现。
 *
 * 文案必须明确说清「关掉就再也看不到了」——不说清楚，用户会以为
 * 「以后还能在这里复制」，然后在下游配置到一半时回来找，发现没有。
 */
function SecretModal({
  data,
  onClose,
}: {
  data: CreatedAuditWebhook | null;
  onClose: () => void;
}) {
  const { message } = AntdApp.useApp();
  if (!data) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(data.secret);
      message.success('已复制');
    } catch {
      message.warning('复制失败，请手动选中');
    }
  };

  return (
    <Modal
      open
      title="签名密钥（只显示这一次）"
      onCancel={onClose}
      footer={
        <Space>
          <Button onClick={onClose}>我已保存</Button>
          <Button type="primary" icon={<CopyOutlined />} onClick={() => void copy()}>
            复制密钥
          </Button>
        </Space>
      }
      width={560}
    >
      <Alert
        type="warning"
        showIcon
        icon={<WarningOutlined />}
        style={{ marginBottom: 14 }}
        title="关掉这个窗口就再也看不到这串密钥了"
        description={
          <Typography.Text style={{ fontSize: 12.5 }}>
            把它填进下游的验签配置。如果丢了，只能回来「轮换密钥」重新生成一把
            —— 那会让下游在换好之前验签全部失败。
          </Typography.Text>
        }
      />

      <Input.TextArea
        value={data.secret}
        readOnly
        autoSize={{ minRows: 2, maxRows: 3 }}
        className="mono"
        onFocus={(e) => e.currentTarget.select()}
      />

      <Divider style={{ margin: '16px 0 12px' }} />

      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'name', label: '名称', children: data.webhook.name },
          { key: 'url', label: '地址', children: <span className="mono">{data.webhook.url}</span> },
          {
            key: 'hint',
            label: '密钥指纹',
            children: <span className="mono">{data.webhook.secretHint}</span>,
          },
          {
            key: 'sig',
            label: '验签方式',
            children: (
              <Typography.Text style={{ fontSize: 12 }}>
                HMAC-SHA256(secret, <code>timestamp + &apos;.&apos; + body</code>)，
                与请求头 <code>x-yankdrop-signature</code> 的 <code>sha256=</code> 后缀比对
              </Typography.Text>
            ),
          },
        ]}
      />

      <Typography.Paragraph type="secondary" style={{ fontSize: 11.5, marginTop: 12, marginBottom: 0 }}>
        密钥前缀是 <code>{AUDIT_SECRET_PREFIX}</code>，便于密钥扫描工具识别。
      </Typography.Paragraph>
    </Modal>
  );
}

/* ─────────────── 投递记录 ─────────────── */

/**
 * 投递历史。
 *
 * 这是本页最重要的排障入口：运维接到「你们没把事件发过来」的反馈时，
 * 要能在这三十秒内回答「是我们没发、还是发了对方拒了」。
 * 因此每行都带 HTTP 状态码与错误原文（已截断），而不是只有成功/失败。
 */
function DeliveryDrawer({
  webhook,
  onClose,
}: {
  webhook: AuditWebhook | null;
  onClose: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [status, setStatus] = useState<'all' | 'pending' | 'delivered' | 'dead'>('all');
  const [page, setPage] = useState(1);

  const query = useQuery<{ rows: AuditDelivery[]; total: number }>(
    () =>
      adminApi.webhookDeliveries({
        webhookId: webhook?.id,
        page,
        pageSize: 20,
      }),
    [webhook?.id, page],
  );

  const rows = (query.data?.rows ?? []).filter((r) => (status === 'all' ? true : r.status === status));

  const requeue = async (row: AuditDelivery) => {
    try {
      await adminApi.requeueDelivery(row.id);
      message.success('已重新入队，下一轮巡检会重投');
      query.reload();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  return (
    <Drawer
      open={webhook !== null}
      onClose={onClose}
      width={720}
      title={
        <Space size={8}>
          <SendOutlined />
          投递记录 · {webhook?.name ?? ''}
        </Space>
      }
      extra={
        <Button size="small" icon={<ReloadOutlined />} onClick={() => query.reload()}>
          刷新
        </Button>
      }
    >
      <Space orientation="vertical" size={12} style={{ width: '100%' }}>
        <Space size={12} wrap>
          <Segmented
            value={status}
            onChange={(v) => setStatus(v as typeof status)}
            options={[
              { value: 'all', label: '全部' },
              { value: 'pending', label: '待投递' },
              { value: 'delivered', label: '已送达' },
              { value: 'dead', label: '死信' },
            ]}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {query.data?.total ?? 0} 条
          </Typography.Text>
        </Space>

        {query.error && <Alert type="error" showIcon title="读取失败" description={query.error} />}

        <Table<AuditDelivery>
          size="small"
          rowKey="id"
          loading={query.loading}
          dataSource={rows}
          pagination={{
            current: page,
            pageSize: 20,
            total: query.data?.total ?? 0,
            onChange: setPage,
            showSizeChanger: false,
          }}
          locale={{ emptyText: '还没有投递记录' }}
          columns={[
            {
              title: '事件',
              dataIndex: 'eventType',
              width: 150,
              render: (t: string) => (
                <Typography.Text style={{ fontSize: 12 }}>
                  {AUDIT_EVENT_LABEL[t as keyof typeof AUDIT_EVENT_LABEL] ?? t}
                </Typography.Text>
              ),
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 110,
              render: (s: AuditDelivery['status']) => {
                const map = {
                  pending: { color: 'gold', text: '待投递' },
                  delivered: { color: 'green', text: '已送达' },
                  failed: { color: 'orange', text: '失败待重试' },
                  dead: { color: 'red', text: '死信' },
                } as const;
                const it = map[s];
                return (
                  <Tag color={it.color} style={{ marginInlineEnd: 0 }}>
                    {it.text}
                  </Tag>
                );
              },
            },
            {
              title: '尝试',
              dataIndex: 'attempts',
              width: 64,
              render: (n: number) => <span className="tabular">{n}</span>,
            },
            {
              title: 'HTTP',
              dataIndex: 'responseStatus',
              width: 70,
              render: (s: number | null) =>
                s === null ? (
                  <Typography.Text type="secondary">—</Typography.Text>
                ) : (
                  <span className="tabular">{s}</span>
                ),
            },
            {
              title: '详情',
              dataIndex: 'error',
              render: (err: string | null) =>
                err ? (
                  <Typography.Text
                    style={{ fontSize: 11.5, color: adminPalette.warning }}
                    ellipsis={{ tooltip: err }}
                  >
                    {err}
                  </Typography.Text>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                    —
                  </Typography.Text>
                ),
            },
            {
              title: '时间',
              dataIndex: 'createdAt',
              width: 150,
              render: (at: string) => (
                <Typography.Text style={{ fontSize: 11.5 }}>{formatDateTime(at)}</Typography.Text>
              ),
            },
            {
              title: '',
              width: 80,
              render: (_, row) =>
                row.status === 'dead' || row.status === 'failed' ? (
                  <Popconfirm
                    title="重新投递？"
                    description="会清零重试计数，下一轮巡检立刻投一次。"
                    okText="重投"
                    cancelText="取消"
                    onConfirm={() => void requeue(row)}
                  >
                    <Button size="small" type="link" icon={<KeyOutlined />}>
                      重投
                    </Button>
                  </Popconfirm>
                ) : null,
            },
          ]}
        />

        <Card size="small" variant="borderless" style={{ background: adminPalette.bgSubtle }}>
          <Typography.Text type="secondary" style={{ fontSize: 11.5, lineHeight: 1.8 }}>
            <strong>重试策略</strong>：失败后按 1 分钟 → 5 分钟 → 30 分钟 → 2 小时 → 6 小时 → 8 小时
            指数退避，最多 6 次后进死信。4xx（除 408/429）不重试——那是请求本身不被接受，
            重试一百次也是同样结果。停用订阅不会丢事件，重新启用后会补发。
          </Typography.Text>
        </Card>
      </Space>
    </Drawer>
  );
}
