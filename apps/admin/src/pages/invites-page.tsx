import { useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import type { Invite } from '@yankdrop/shared';
import { adminApi, friendlyError } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { formatDateTime } from '@/lib/format';
import { adminPalette } from '@/lib/theme';

/**
 * 邀请码管理。
 *
 * 邀请码是「内部工具」模式的注册准入：一个人一张码，可以限次数、限有效期，
 * 也可以只发给指定邮箱（一人一码，别人拿到也用不了）。
 *
 * 页面上刻意只给三个输入项，因为这三个正好是服务端 `CreateInviteInput` 的全部：
 * - **邮箱**：绑定后这张码只认这个邮箱。填了它，服务端会把默认次数压到 1 次
 *   （一人一码的语义由服务端兜住，前端不替它决定）。
 * - **最大使用次数**：不填 = 不限次（内部通用码）。
 * - **有效天数**：不填 = 永不过期。
 *
 * 「是否可用」直接用服务端算好的 `usable`，前端不自己拼条件：
 * 服务端的判定口径是「未撤销 ∧ 未过期 ∧ 次数没用完」，三个条件里
 * 任何一个的口径变了，前端自己拼出来的判断就会和真正能不能注册对不上。
 */
export function InvitesPage() {
  const { message } = AntdApp.useApp();
  const { data, loading, error, reload } = useQuery<Invite[]>(() => adminApi.invites(), []);

  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  /**
   * 撤销。
   *
   * 撤销是**单向**的：服务端只写 `revokedAt`，没有恢复接口。
   * 撤销后这张码立刻作废——已经用它注册的人不受影响，但还没注册的人再也进不来，
   * 所以二次确认里要说清「已经注册的账号不受影响」，
   * 否则运维会以为撤销能把人踢出去。
   */
  const revoke = async (row: Invite) => {
    setBusyId(row.id);
    try {
      await adminApi.revokeInvite(row.id);
      message.success(`已撤销 ${row.code}`);
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const columns: ColumnsType<Invite> = [
    {
      title: '邀请码',
      dataIndex: 'code',
      width: 190,
      render: (code: string) => (
        <Typography.Text className="mono" copyable={{ text: code }} style={{ fontSize: 12.5 }}>
          {code}
        </Typography.Text>
      ),
    },
    {
      title: '绑定邮箱',
      dataIndex: 'email',
      width: 210,
      render: (email: string | null) =>
        email ? (
          <Typography.Text style={{ fontSize: 12.5 }}>{email}</Typography.Text>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            不限（通用码）
          </Typography.Text>
        ),
    },
    {
      title: '已用 / 上限',
      dataIndex: 'usedCount',
      width: 110,
      align: 'right',
      render: (used: number, row) => (
        <Typography.Text className="tabular" style={{ fontSize: 12.5 }}>
          {used} / {row.maxUses ?? '不限'}
        </Typography.Text>
      ),
    },
    {
      title: '过期时间',
      dataIndex: 'expiresAt',
      width: 170,
      render: (iso: string | null) =>
        iso ? (
          <Typography.Text className="tabular" style={{ fontSize: 12 }}>
            {formatDateTime(iso)}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            长期有效
          </Typography.Text>
        ),
    },
    {
      /*
       * 可用性：只读服务端的 `usable`，不自己判断。
       * 「为什么不可用」由左边三列（撤销时间 / 过期时间 / 已用次数）解释，
       * 前端不再复制一份判定逻辑。
       */
      title: '状态',
      dataIndex: 'usable',
      width: 92,
      render: (usable: boolean) =>
        usable ? (
          <Tag color={adminPalette.success} style={{ marginInlineEnd: 0 }}>
            可用
          </Tag>
        ) : (
          <Tag color={adminPalette.textPlaceholder} style={{ marginInlineEnd: 0 }}>
            不可用
          </Tag>
        ),
    },
    {
      title: '撤销时间',
      dataIndex: 'revokedAt',
      width: 170,
      render: (iso: string | null) =>
        iso ? (
          <Typography.Text className="tabular" style={{ fontSize: 12, color: adminPalette.error }}>
            {formatDateTime(iso)}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            —
          </Typography.Text>
        ),
    },
    {
      title: '创建',
      dataIndex: 'createdAt',
      width: 200,
      render: (iso: string, row) => (
        <Space orientation="vertical" size={0}>
          <Typography.Text className="tabular" style={{ fontSize: 12 }}>
            {formatDateTime(iso)}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {row.createdBy ?? '未知操作人'}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: '',
      width: 92,
      align: 'right',
      render: (_v, row) =>
        row.revokedAt ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已撤销
          </Typography.Text>
        ) : (
          <Popconfirm
            title="撤销这张邀请码？"
            description={
              <span style={{ fontSize: 12 }}>
                撤销后它立刻作废，持有者将无法用它注册。
                <br />
                已经用它注册的账号不受影响（撤销不会踢人）。
              </span>
            }
            okText="撤销"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => void revoke(row)}
          >
            <Button
              type="link"
              size="small"
              danger
              icon={<StopOutlined />}
              loading={busyId === row.id}
            >
              撤销
            </Button>
          </Popconfirm>
        ),
    },
  ];

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12, maxWidth: 660 }}>
            邀请码是「内部工具」模式下的注册准入：一张码一个人用。
            填了邮箱就是<strong>一人一码</strong>（别人拿到也注册不了），
            不填邮箱则是通用码。是否需要邀请码由「系统设置」里的
            <strong>注册需要邀请码</strong>开关决定。
          </Typography.Text>
          <Space size={8}>
            <Button icon={<ReloadOutlined />} size="small" onClick={reload}>
              刷新
            </Button>
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => setCreating(true)}
            >
              新建邀请码
            </Button>
          </Space>
        </Space>
      </Card>

      {error && <Alert type="error" showIcon title="读取失败" description={error} />}

      <Card variant="borderless" size="small" styles={{ body: { padding: 0 } }}>
        <Table<Invite>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={data ?? []}
          columns={columns}
          pagination={false}
          scroll={{ x: 1180 }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有邀请码。新建一张发给同事，他们注册时填在「邀请码」一栏即可。"
              />
            ),
          }}
        />
      </Card>

      <InviteEditor
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={() => {
          setCreating(false);
          reload();
        }}
      />
    </Space>
  );
}

/* ── 新建抽屉 ── */

/** 邮箱格式：与服务端 zod 的 `.email()` 口径接近即可，不必逐条对齐 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 新建邀请码。
 *
 * 表单用受控 state 而不是 antd Form 实例：
 * 这里只有三个字段，且「不填」与「填了 0」语义不同
 * （次数 0 是非法值，不填才是「不限」），
 * 受控写法能把这层「空 = 不传」表达得更直接。
 */
function InviteEditor({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [email, setEmail] = useState('');
  const [maxUses, setMaxUses] = useState<number | null>(null);
  const [ttlDays, setTtlDays] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setEmail('');
    setMaxUses(null);
    setTtlDays(null);
  };

  const close = () => {
    reset();
    onClose();
  };

  const submit = async () => {
    const trimmed = email.trim();
    if (trimmed && !EMAIL_RE.test(trimmed)) {
      message.error('邮箱格式不对');
      return;
    }
    if (maxUses !== null && maxUses < 1) {
      message.error('最大使用次数至少为 1');
      return;
    }
    if (ttlDays !== null && ttlDays < 1) {
      message.error('有效天数至少为 1');
      return;
    }

    /*
     * 邮箱既作为「绑定邮箱」传 `email`，也作为「寄给谁」传 `sendTo`：
     * 服务端把这两件事拆成两个字段——`email` 决定「谁能用这张码」，
     * `sendTo` 决定「邀请信寄给谁」——但这里只有一个邮箱输入框，
     * 两者填同一个地址语义才不打架。
     * 顺带说明：邮件通道没启用时 `mailed` 会是 false，
     * 那时邀请码依然有效，只是没寄出去，需要人工把码发过去。
     */
    const body: {
      email?: string;
      maxUses?: number;
      ttlHours?: number;
      sendTo?: string;
    } = {};
    if (trimmed) {
      body.email = trimmed;
      body.sendTo = trimmed;
    }
    if (maxUses !== null) body.maxUses = maxUses;
    if (ttlDays !== null) body.ttlHours = ttlDays * 24;

    setSaving(true);
    try {
      const res = await adminApi.createInvite(body);
      if (!trimmed) {
        message.success(`已创建邀请码 ${res.invite.code}`);
      } else if (res.mailed) {
        message.success(`已创建邀请码 ${res.invite.code}，邀请邮件已发出`);
      } else {
        message.warning(`已创建邀请码 ${res.invite.code}，但邮件未发出，请在列表中复制后手动发送`);
      }
      reset();
      onCreated();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={close}
      /*
       * 关闭后销毁抽屉内容（与 client-notices-page 同一套做法）：
       * antd 的 Button 在 loading 结束时会留下一个宽度为 0 的
       * `aria-label="loading"` 图标节点——它看不见，却会被读屏软件
       * 当成按钮名的一部分念出来（「loading 创建」）。
       * 销毁内容同时保证每次打开都是干净的一份表单状态。
       */
      destroyOnHidden
      title="新建邀请码"
      extra={
        <Space>
          <Button onClick={close}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void submit()}>
            创建
          </Button>
        </Space>
      }
    >
      <Form layout="vertical" requiredMark={false}>
        <Form.Item
          label="绑定邮箱（可选）"
          extra="填了就是一人一码：只有这个邮箱能注册，并且会尝试把邀请信寄到该地址。邮件没寄出去也不影响码本身可用。"
          style={{ marginBottom: 16 }}
        >
          <Input
            value={email}
            maxLength={120}
            placeholder="对方邮箱，例如 zhang@example.com"
            onChange={(e) => setEmail(e.target.value)}
          />
        </Form.Item>

        <Form.Item
          label="最大使用次数（可选）"
          extra="不填 = 不限次（通用码）；但填了绑定邮箱又不填次数时，服务端按一人一码的语义算 1 次。"
          style={{ marginBottom: 16 }}
        >
          <InputNumber
            value={maxUses}
            onChange={(v) => setMaxUses(v)}
            min={1}
            max={1000}
            precision={0}
            style={{ width: '100%' }}
            placeholder="不限"
          />
        </Form.Item>

        <Form.Item
          label="有效天数（可选）"
          extra="不填 = 长期有效。服务端上限 365 天。"
          style={{ marginBottom: 16 }}
        >
          <InputNumber
            value={ttlDays}
            onChange={(v) => setTtlDays(v)}
            min={1}
            max={365}
            precision={0}
            style={{ width: '100%' }}
            placeholder="长期有效"
          />
        </Form.Item>

        <Typography.Text type="secondary" style={{ fontSize: 11.5, lineHeight: 1.8 }}>
          <strong>怎么用</strong>：把邀请码发给对方，对方在注册页的「邀请码」一栏填它即可。
          邀请码只在<strong>注册那一刻</strong>被消耗一次，注册成功后这张码仍会留在列表里，
          直到过期或被撤销。
        </Typography.Text>
      </Form>
    </Drawer>
  );
}
