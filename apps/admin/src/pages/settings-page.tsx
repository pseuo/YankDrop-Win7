import { useEffect, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Descriptions,
  Divider,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import {
  ExclamationCircleOutlined,
  GlobalOutlined,
  MailOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import type { SiteMode, SiteSettings } from '@yankdrop/shared';
import { SITE_MODE_DESCRIPTION, SITE_MODE_LABEL } from '@yankdrop/shared';
import { adminApi, friendlyError } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { adminPalette } from '@/lib/theme';
import { formatDateTime } from '@/lib/format';

/**
 * 系统设置页。
 *
 * 这里只放**运营决策**，不放部署参数（端口、密钥、TTL 上限）。
 * 判断标准：改这一项会不会让「昨天的行为」和「今天的行为」不一样，
 * 而没有人需要改代码？是 → 进这个页面；否 → 留在环境变量里。
 *
 * 页面刻意做成「改完点保存」而不是「开关即生效」：
 * 运行模式会改变注册策略，误触的代价是「陌生人一批涌进来」或「同事注册不了」，
 * 多一次显式确认是值得的。
 */
export function SettingsPage() {
  const { message } = AntdApp.useApp();
  const { data, loading, error, reload } = useQuery<SiteSettings>(
    () => adminApi.settings(),
    [],
  );

  /**
   * 草稿态与服务端态分离。
   *
   * 直接把 Switch 绑到 data 上会让「点了开关」立刻以为已生效，
   * 而保存可能失败——用户看着开关是打开的，实际库里没变。
   */
  const [draft, setDraft] = useState<{
    mode: SiteMode;
    inviteRequired: boolean;
    anonSendEnabled: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data) return;
    setDraft({
      mode: data.mode,
      inviteRequired: data.inviteRequired,
      anonSendEnabled: data.anonSendEnabled,
    });
  }, [data]);

  if (error) {
    return <Alert type="error" showIcon title="设置读取失败" description={error} />;
  }
  if (loading || !data || !draft) {
    return <Card variant="borderless" loading />;
  }

  const dirty =
    draft.mode !== data.mode ||
    draft.inviteRequired !== data.inviteRequired ||
    draft.anonSendEnabled !== data.anonSendEnabled;

  const save = async () => {
    setSaving(true);
    try {
      const saved = await adminApi.updateSettings(draft);
      setDraft({
        mode: saved.mode,
        inviteRequired: saved.inviteRequired,
        anonSendEnabled: saved.anonSendEnabled,
      });
      message.success('设置已生效');
      reload();
    } catch (err) {
      // 保存失败必须让人看见：这里改的是全站策略，静默失败等于「以为收紧了其实没有」
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      {/* ── 当前生效状态：最上面一行，回答「现在到底是什么姿态」 ── */}
      <Card variant="borderless" size="small">
        <Space size={12} wrap>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            当前生效
          </Typography.Text>
          <Tag
            color={data.mode === 'public' ? adminPalette.relay : adminPalette.primary}
            style={{ marginInlineEnd: 0 }}
          >
            {SITE_MODE_LABEL[data.mode]}
          </Tag>
          <Tag color={data.inviteRequired ? 'gold' : 'default'} style={{ marginInlineEnd: 0 }}>
            注册{data.inviteRequired ? '需要邀请码' : '开放'}
          </Tag>
          <Tag color={data.anonSendEnabled ? 'gold' : 'default'} style={{ marginInlineEnd: 0 }}>
            匿名发送{data.anonSendEnabled ? '已开启' : '已关闭'}
          </Tag>
          <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
            上次修改 {formatDateTime(data.updatedAt)}
            {data.updatedBy ? ` · ${data.updatedBy}` : '（从未在后台修改过，取自部署配置）'}
          </Typography.Text>
        </Space>
      </Card>

      {/* ── 运行模式 ── */}
      <Card variant="borderless" title="运行模式" size="small">
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 14 }}>
          两套姿态共用同一份代码。切换只影响「谁能进来」与「对外露出哪些入口」，
          不改动传输内核，也不会让进行中的传输失败。
        </Typography.Paragraph>

        <Space orientation="vertical" size={10} style={{ width: '100%' }}>
          <ModeCard
            active={draft.mode === 'internal'}
            icon={<TeamOutlined />}
            title={SITE_MODE_LABEL.internal}
            description={SITE_MODE_DESCRIPTION.internal}
            onClick={() => setDraft({ ...draft, mode: 'internal' })}
          />
          <ModeCard
            active={draft.mode === 'public'}
            icon={<GlobalOutlined />}
            title={SITE_MODE_LABEL.public}
            description={SITE_MODE_DESCRIPTION.public}
            onClick={() => setDraft({ ...draft, mode: 'public' })}
          />
        </Space>

        {draft.mode === 'public' && (
          <Alert
            type="warning"
            showIcon
            icon={<ExclamationCircleOutlined />}
            style={{ marginTop: 14 }}
            title="切到公网服务前请确认三件事"
            description={
              <ul style={{ margin: '4px 0 0', paddingInlineStart: 18, fontSize: 12.5, lineHeight: 1.85 }}>
                <li>SMTP 已配置（忘记密码、取件通知都依赖它，未配置时相关入口会自动隐藏）</li>
                <li>内容策略已确认（可执行文件与脚本默认禁止中转）</li>
                <li>举报处置有人值守（看板会提示未处理举报数）</li>
              </ul>
            }
          />
        )}
      </Card>

      {/* ── 注册与准入 ── */}
      <Card variant="borderless" title="注册与准入" size="small">
        <Space orientation="vertical" size={16} style={{ width: '100%' }}>
          <SwitchRow
            label="注册需要邀请码"
            hint="打开后，没有邀请码的人无法注册。内部模式建议开启；公网开放注册时关闭。"
            checked={draft.inviteRequired}
            onChange={(v) => setDraft({ ...draft, inviteRequired: v })}
            icon={<SafetyCertificateOutlined />}
          />
          <Divider style={{ margin: 0 }} />
          <SwitchRow
            label="允许匿名发送"
            hint="不登录也能发文件，配额按影子账号（IP + UA + 自然日）计算。开启即放宽防滥用边界。"
            checked={draft.anonSendEnabled}
            onChange={(v) => setDraft({ ...draft, anonSendEnabled: v })}
            icon={<MailOutlined />}
          />
        </Space>
      </Card>

      {/* ── 只读上下文：说明哪些东西不在这里改 ── */}
      <Card variant="borderless" title="不在本页管理" size="small">
        <Descriptions
          size="small"
          column={1}
          items={[
            {
              key: 'env',
              label: '部署参数',
              children: (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  端口、CORS、JWT 密钥、中转 TTL 与配额上限由环境变量控制，改它们需要重启服务
                </Typography.Text>
              ),
            },
            {
              key: 'mail',
              label: '邮件通道',
              children: (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  SMTP 连接信息属于部署参数。通道是否可用见「系统状态」页的依赖健康灯
                </Typography.Text>
              ),
            },
            {
              key: 'logs',
              label: '变更审计',
              children: (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  每次修改都会写一条结构化日志（含操作人与来源 IP），不在此页展示历史
                </Typography.Text>
              ),
            },
          ]}
        />
      </Card>

      {/* ── 保存栏 ── */}
      <Space size={12}>
        <Button
          type="primary"
          icon={<SaveOutlined />}
          disabled={!dirty}
          loading={saving}
          onClick={() => void save()}
        >
          保存设置
        </Button>
        <Button
          disabled={!dirty || saving}
          onClick={() =>
            setDraft({
              mode: data.mode,
              inviteRequired: data.inviteRequired,
              anonSendEnabled: data.anonSendEnabled,
            })
          }
        >
          放弃修改
        </Button>
        {dirty && (
          <Typography.Text style={{ fontSize: 12, color: adminPalette.warning }}>
            有未保存的修改
          </Typography.Text>
        )}
      </Space>
    </Space>
  );
}

/** 模式选择卡：整块可点，避免只有一个小圆点能点中 */
function ModeCard({
  active,
  icon,
  title,
  description,
  onClick,
}: {
  active: boolean;
  icon: React.ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <div
      role="radio"
      aria-checked={active}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      style={{
        display: 'flex',
        gap: 12,
        padding: '13px 15px',
        borderRadius: 8,
        cursor: 'pointer',
        // 选中态用边框 + 底色双通道，不只靠颜色深浅（色弱也能分辨）
        border: `1px solid ${active ? adminPalette.primary : adminPalette.borderDecorative}`,
        background: active ? adminPalette.primaryWash : adminPalette.bgContainer,
        transition: 'border-color .15s, background .15s',
      }}
    >
      <span
        style={{
          display: 'grid',
          placeItems: 'center',
          width: 30,
          height: 30,
          borderRadius: 7,
          flex: '0 0 auto',
          background: active ? adminPalette.primary : adminPalette.bgSubtle,
          color: active ? '#ffffff' : adminPalette.textTertiary,
          fontSize: 15,
        }}
      >
        {icon}
      </span>
      <div style={{ minWidth: 0 }}>
        <Typography.Text strong style={{ fontSize: 13.5 }}>
          {title}
        </Typography.Text>
        <Typography.Paragraph
          type="secondary"
          style={{ fontSize: 12, lineHeight: 1.7, margin: '2px 0 0' }}
        >
          {description}
        </Typography.Paragraph>
      </div>
    </div>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  icon,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  icon: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
      <span
        style={{
          display: 'grid',
          placeItems: 'center',
          width: 28,
          height: 28,
          borderRadius: 7,
          flex: '0 0 auto',
          background: adminPalette.bgSubtle,
          color: adminPalette.textTertiary,
          fontSize: 14,
        }}
      >
        {icon}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Typography.Text strong style={{ fontSize: 13 }}>
          {label}
        </Typography.Text>
        <Typography.Paragraph
          type="secondary"
          style={{ fontSize: 12, lineHeight: 1.7, margin: '2px 0 0' }}
        >
          {hint}
        </Typography.Paragraph>
      </div>
      <Switch checked={checked} onChange={onChange} />
    </div>
  );
}
