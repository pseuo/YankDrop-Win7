import { adminPalette } from '@/lib/theme';
import { useState } from 'react';
import { Alert, Button, Card, Form, Input, Typography, App as AntdApp } from 'antd';
import { LockOutlined, MailOutlined, ThunderboltFilled } from '@ant-design/icons';
import { useAdminAuth } from '@/lib/auth';
import { friendlyError } from '@/lib/api';

interface FormValues {
  email: string;
  password: string;
}

export function LoginPage() {
  const { login, unavailableReason, checkWarning } = useAdminAuth();
  const { message } = AntdApp.useApp();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * 表单只在服务端明确说「后台未启用」时才禁用。
   * 自检失败（网络抖动、代理没起）不能锁表单——那种情况下密码可能是对的，
   * 禁掉等于让人无从下手。
   */
  const hardDisabled = Boolean(unavailableReason);

  const onFinish = async (values: FormValues) => {
    setPending(true);
    setError(null);
    try {
      await login(values.email.trim(), values.password);
      message.success('欢迎回来');
    } catch (err) {
      // 失败原因写进 Alert 而不是 toast：密码错了要能边看边改，toast 三秒就没了
      setError(friendlyError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="login-backdrop">
      <div style={{ width: '100%', maxWidth: 400 }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <span
            style={{
              display: 'inline-grid',
              placeItems: 'center',
              width: 44,
              height: 44,
              borderRadius: 10,
              background: adminPalette.accent,
              marginBottom: 12,
            }}
          >
            <ThunderboltFilled style={{ color: adminPalette.accentInk, fontSize: 20 }} />
          </span>
          <Typography.Title level={4} style={{ color: adminPalette.darkInk, margin: 0 }}>
            拽一下 · 后台
          </Typography.Title>
          <Typography.Text style={{ color: adminPalette.darkInkMuted, fontSize: 12 }}>
            YankDrop Admin Console
          </Typography.Text>
        </div>

        <Card variant="borderless" style={{ borderRadius: 12 }}>
          {unavailableReason && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 16, fontSize: 12 }}
              title={unavailableReason}
            />
          )}

          {checkWarning && !unavailableReason && (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16, fontSize: 12 }}
              title={checkWarning}
            />
          )}

          {error && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16, fontSize: 12 }}
              title={error}
            />
          )}

          <Form<FormValues>
            layout="vertical"
            requiredMark={false}
            onFinish={(v) => void onFinish(v)}
            autoComplete="off"
            disabled={hardDisabled}
          >
            <Form.Item
              name="email"
              label="管理员账号"
              rules={[{ required: true, message: '请输入账号' }]}
            >
              <Input
                prefix={<MailOutlined style={{ color: adminPalette.darkInkMuted }} />}
                placeholder="ADMIN_EMAIL"
                autoComplete="username"
                size="large"
              />
            </Form.Item>

            <Form.Item
              name="password"
              label="密码"
              rules={[{ required: true, message: '请输入密码' }]}
            >
              <Input.Password
                prefix={<LockOutlined style={{ color: adminPalette.darkInkMuted }} />}
                placeholder="ADMIN_PASSWORD"
                autoComplete="current-password"
                size="large"
              />
            </Form.Item>

            <Button
              type="primary"
              htmlType="submit"
              size="large"
              block
              loading={pending}
              disabled={hardDisabled}
              style={{ marginTop: 4 }}
            >
              进入后台
            </Button>
          </Form>
        </Card>

        <Typography.Paragraph
          style={{
            color: adminPalette.darkInkFaint,
            fontSize: 11.5,
            textAlign: 'center',
            marginTop: 16,
            lineHeight: 1.7,
          }}
        >
          后台账号来自服务端的 ADMIN_EMAIL / ADMIN_PASSWORD，
          <br />
          与前台用户体系完全独立。
        </Typography.Paragraph>
      </div>
    </div>
  );
}
