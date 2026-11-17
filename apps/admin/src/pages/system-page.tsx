import {
  Alert,
  Badge,
  Card,
  Col,
  Descriptions,
  Row,
  Space,
  Skeleton,
  Tag,
  Typography,
} from 'antd';
import type { AdminSystem } from '@yankdrop/shared';
import { formatBytes, retentionLabel } from '@yankdrop/shared';
import { useQuery } from '@/lib/use-query';
import { adminApi } from '@/lib/api';
import { formatDateTime, formatUptime } from '@/lib/format';

export function SystemPage() {
  const { data, loading, error, reload } = useQuery<AdminSystem>(() => adminApi.system(), []);

  if (error) {
    return <Alert type="error" showIcon title="系统状态获取失败" description={error} />;
  }
  if (loading || !data) {
    return <Skeleton active paragraph={{ rows: 8 }} />;
  }

  const { app, repository, storage, expiryIndex, config } = data;

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      {/* 三个健康灯：一眼判断「哪个依赖坏了」 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} md={8}>
          <HealthCard
            title="数据仓储"
            ok={repository.ready}
            main={repository.driver === 'prisma' ? 'PostgreSQL (Prisma)' : '内存仓储'}
            note={
              repository.driver === 'memory'
                ? '内存模式：重启即丢数据，仅适合本地开发'
                : '连接正常'
            }
          />
        </Col>
        <Col xs={24} md={8}>
          <HealthCard
            title="中转存储"
            ok={storage.ready}
            main={
              // 后端未带 provider 字段（旧版本）时回退旧文案；s3-compatible 单独叫法更贴切
              storage.providerLabel ??
              (storage.driver === 's3'
                ? storage.provider === 's3-compatible'
                  ? 'S3 兼容存储'
                  : 'S3 / MinIO'
                : '本地磁盘')
            }
            note={storage.detail ?? (storage.driver === 's3' ? '分片对象存储可用' : '容器内本地目录')}
          />
        </Col>
        <Col xs={24} md={8}>
          <HealthCard
            title="过期索引"
            ok={expiryIndex.available}
            main={expiryIndex.backend === 'redis' ? 'Redis ZSET' : '未配置'}
            note={
              expiryIndex.available
                ? `索引内 ${expiryIndex.size} 条待清理记录`
                : '退回 60 秒全表巡检（功能完整，成本随历史增长）'
            }
          />
        </Col>
      </Row>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card variant="borderless" title="运行信息" size="small">
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: 'env', label: '运行环境', children: <Tag color={app.env === 'production' ? 'green' : 'orange'}>{app.env}</Tag> },
                { key: 'uptime', label: '已运行', children: <span className="tabular">{formatUptime(app.uptimeSeconds)}</span> },
                { key: 'node', label: 'Node 版本', children: <span className="mono">{app.nodeVersion}</span> },
                { key: 'now', label: '服务端时间', children: <span className="tabular">{formatDateTime(app.now)}</span> },
              ]}
            />
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card variant="borderless" title="部署配置（只读）" size="small">
            <Descriptions
              size="small"
              column={1}
              items={[
                {
                  key: 'trustProxy',
                  label: 'TRUST_PROXY',
                  children: (
                    <Space size={6}>
                      <Tag color={config.trustProxy ? 'blue' : 'default'}>
                        {config.trustProxy ? 'true' : 'false'}
                      </Tag>
                      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                        同网判定的前提
                      </Typography.Text>
                    </Space>
                  ),
                },
                {
                  key: 'origin',
                  label: 'PUBLIC_ORIGIN',
                  children: config.publicOrigin ? (
                    <span className="mono">{config.publicOrigin}</span>
                  ) : (
                    <Typography.Text type="secondary">未配置（按请求 Host 推导）</Typography.Text>
                  ),
                },
                {
                  key: 'cors',
                  label: 'CORS 白名单',
                  children: (
                    <Space size={[4, 4]} wrap>
                      {config.corsOrigins.map((origin) => (
                        <Tag key={origin} className="mono">
                          {origin}
                        </Tag>
                      ))}
                    </Space>
                  ),
                },
                {
                  key: 'deps',
                  label: '外部依赖',
                  children: (
                    <Space size={6}>
                      <Tag color={config.redisConfigured ? 'green' : 'default'}>
                        Redis {config.redisConfigured ? '已配置' : '未配置'}
                      </Tag>
                      <Tag color={config.s3Configured ? 'green' : 'default'}>
                        S3 {config.s3Configured ? '已配置' : '本地磁盘'}
                      </Tag>
                    </Space>
                  ),
                },
              ]}
            />
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card variant="borderless" title="配额与生命周期" size="small">
            <Descriptions
              size="small"
              column={1}
              items={[
                {
                  key: 'ttl',
                  label: '默认保留档',
                  /*
                   * 用 retentionLabel 而不是直接拼「${hours} 小时」：
                   * 默认档被配成 24 或 48 时，直接拼会显示「24 小时」，
                   * 而下面「可选保留档」那行同一条配置显示的是「1 天」——
                   * 同一个数字在同一个卡片里两种口径，运维第一反应是配错了。
                   */
                  children: retentionLabel(config.relayTtlHours),
                },
                {
                  key: 'retentionOptions',
                  label: '可选保留档',
                  children:
                    config.retentionOptions.length > 0
                      ? config.retentionOptions.map((h) => retentionLabel(h)).join(' / ')
                      : '—',
                },
                {
                  key: 'renewal',
                  label: '续约一次',
                  children: `+${config.renewalHours ?? 3} 小时（每条记录仅一次）`,
                },
                { key: 'file', label: '单文件上限', children: <span className="tabular">{formatBytes(config.maxFileSize)}</span> },
                { key: 'count', label: '单次最多文件数', children: config.maxFilesPerTransfer },
                { key: 'access', label: '访问令牌有效期', children: <span className="mono">{config.accessTtl}</span> },
                { key: 'refresh', label: '刷新令牌有效期', children: `${config.refreshTtlDays} 天` },
              ]}
            />
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card variant="borderless" title="限流" size="small">
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: 'auth', label: '注册 / 登录（每 IP 每分钟）', children: <span className="tabular">{config.authRateLimitPerMin}（登录为其 2 倍）</span> },
                { key: 'global', label: '全局兜底（每 IP 每分钟）', children: <span className="tabular">{config.globalRateLimitPerMin}</span> },
              ]}
            />
            <Typography.Paragraph type="secondary" style={{ fontSize: 11.5, marginTop: 12, marginBottom: 0 }}>
              后台自身的登录限流为 8 次/分钟，审计导出为 5 次/分钟，均按来源 IP 计数。
            </Typography.Paragraph>
          </Card>
        </Col>
      </Row>

      <Space size={8}>
        <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
          状态为只读快照，不提供任何写入入口。
        </Typography.Text>
        <Typography.Link style={{ fontSize: 11.5 }} onClick={reload}>
          重新检测
        </Typography.Link>
      </Space>
    </Space>
  );
}

function HealthCard({
  title,
  ok,
  main,
  note,
}: {
  title: string;
  ok: boolean;
  main: string;
  note: string;
}) {
  return (
    <Card variant="borderless" size="small" style={{ height: '100%' }}>
      <Space orientation="vertical" size={6} style={{ width: '100%' }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {title}
          </Typography.Text>
          <Badge status={ok ? 'success' : 'error'} text={ok ? '正常' : '异常'} />
        </Space>
        <Typography.Text strong style={{ fontSize: 15 }}>
          {main}
        </Typography.Text>
        <Typography.Text type={ok ? 'secondary' : 'danger'} style={{ fontSize: 11.5 }}>
          {note}
        </Typography.Text>
      </Space>
    </Card>
  );
}
