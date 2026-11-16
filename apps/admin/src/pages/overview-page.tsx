import { adminPalette } from '@/lib/theme';
import {
  Alert,
  Card,
  Col,
  Empty,
  Progress,
  Row,
  Skeleton,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  ArrowUpOutlined,
  CloudServerOutlined,
  DatabaseOutlined,
  FilterOutlined,
  FunnelPlotOutlined,
  SwapOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { AdminOverview } from '@yankdrop/shared';
import { TRANSFER_MODE_LABEL } from '@yankdrop/shared';
import { useQuery } from '@/lib/use-query';
import { adminApi } from '@/lib/api';
import { formatBytes, formatDateTime, percent, STATUS_COLOR, STATUS_LABEL } from '@/lib/format';

export function OverviewPage() {
  const { data, loading, error } = useQuery<AdminOverview>(() => adminApi.overview(), []);

  if (error) {
    return <Alert type="error" showIcon title="看板加载失败" description={error} />;
  }

  if (loading || !data) {
    return (
      <Space orientation="vertical" size={16} style={{ width: '100%' }}>
        <Skeleton active paragraph={{ rows: 2 }} />
        <Skeleton active paragraph={{ rows: 6 }} />
      </Space>
    );
  }

  const { transfers, bytes, users, quota, daily, funnel, cost, moderation } = data;
  const relayShare = percent(transfers.byMode.relay, transfers.total);

  const costStatus = cost.guard.status;
  const showCostAlert = costStatus === 'warn' || costStatus === 'critical';

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      {/* ── 成本告警横幅：压在页面最上方，因为它要求「现在就处理」 ── */}
      {showCostAlert && (
        <Alert
          type={costStatus === 'critical' ? 'error' : 'warning'}
          showIcon
          icon={<WarningOutlined />}
          title={
            costStatus === 'critical'
              ? `中转占用已超过告警阈值（${formatBytes(cost.guard.globalWarnBytes)}）`
              : '中转占用接近告警阈值'
          }
          description={
            <Space size={16} wrap>
              <span>
                当前占用 <strong>{formatBytes(bytes.relayInUse)}</strong>
                {cost.guard.globalUsagePercent !== null &&
                  ` · 水位 ${cost.guard.globalUsagePercent}%`}
              </span>
              {cost.guard.breachedUsers > 0 && (
                <span>
                  {cost.guard.breachedUsers} 个账号超过单账号阈值{' '}
                  {formatBytes(cost.guard.userWarnBytes)}
                </span>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                阈值由 RELAY_WARN_TOTAL_BYTES / RELAY_WARN_USER_BYTES 控制，设为 0 可关闭
              </Typography.Text>
            </Space>
          }
        />
      )}

      {/* ── 待处理举报：合规项，有就必须让人看见 ── */}
      {moderation.openReports > 0 && (
        <Alert
          type="warning"
          showIcon
          icon={<FilterOutlined />}
          title={`有 ${moderation.openReports} 条内容举报待处理`}
          description="公网开放注册后，举报是上线前必须处理的一道。未处置的举报会一直留在这里。"
          action={
            <Typography.Link href="#/reports" style={{ whiteSpace: 'nowrap' }}>
              去处理
            </Typography.Link>
          }
        />
      )}

      {/* ── 四个核心指标 ── */}
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} xl={6}>
          <Card variant="borderless">
            <Statistic
              title="传输总数"
              value={transfers.total}
              prefix={<ThunderboltOutlined style={{ color: adminPalette.primary }} />}
              suffix={
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  24h +{transfers.last24h}
                </Typography.Text>
              }
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              近 7 天 {transfers.last7d} 次，其中局域网房间 {transfers.lanRooms} 个
            </Typography.Text>
          </Card>
        </Col>

        <Col xs={24} sm={12} xl={6}>
          <Card variant="borderless">
            <Statistic
              title="中转占用（真实磁盘 / S3）"
              value={formatBytes(bytes.relayInUse)}
              prefix={<CloudServerOutlined style={{ color: adminPalette.chartRelay }} />}
              styles={{ content: { fontSize: 22 } }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              这是服务器实际要存的量，到期自动回收；永久保存的文件也计入
            </Typography.Text>
          </Card>
        </Col>

        <Col xs={24} sm={12} xl={6}>
          <Card variant="borderless">
            <Statistic
              title="注册用户"
              value={users.total}
              prefix={<TeamOutlined style={{ color: adminPalette.warning }} />}
              suffix={
                users.disabled > 0 ? (
                  <Tag color={adminPalette.error} style={{ marginInlineStart: 4 }}>
                    停用 {users.disabled}
                  </Tag>
                ) : null
              }
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              活跃会话 {users.activeSessions} 个，24h 新增 {users.last24h}
            </Typography.Text>
          </Card>
        </Col>

        <Col xs={24} sm={12} xl={6}>
          <Card variant="borderless">
            <Statistic
              title="直传声称字节"
              value={formatBytes(bytes.lanClaimed)}
              prefix={<ArrowUpOutlined style={{ color: adminPalette.success }} />}
              styles={{ content: { fontSize: 22 } }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              客户端上报值，服务端不核验内容
            </Typography.Text>
          </Card>
        </Col>
      </Row>

      {/* ── 通道占比 + 近 7 天趋势 ── */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <Card variant="borderless" title="近 7 天新建传输" size="small">
            <DailyBars daily={daily} />
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card variant="borderless" title="通道占比" size="small" style={{ height: '100%' }}>
            <Space orientation="vertical" size={14} style={{ width: '100%' }}>
              <div>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Typography.Text>服务器中转</Typography.Text>
                  <Typography.Text className="tabular" strong>
                    {transfers.byMode.relay} · {relayShare}%
                  </Typography.Text>
                </Space>
                <Progress
                  percent={relayShare}
                  showInfo={false}
                  strokeColor={adminPalette.chartRelay}
                  railColor={adminPalette.chartRail}
                  size={['100%', 8]}
                  style={{ marginTop: 4 }}
                />
              </div>
              <div>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Typography.Text>{TRANSFER_MODE_LABEL.lan}</Typography.Text>
                  <Typography.Text className="tabular" strong>
                    {transfers.byMode.lan} · {percent(transfers.byMode.lan, transfers.total)}%
                  </Typography.Text>
                </Space>
                <Progress
                  percent={percent(transfers.byMode.lan, transfers.total)}
                  showInfo={false}
                  strokeColor={adminPalette.chartLan}
                  railColor={adminPalette.chartRail}
                  size={['100%', 8]}
                  style={{ marginTop: 4 }}
                />
              </div>

              <div style={{ borderTop: '1px solid var(--yd-border-decorative)', paddingTop: 12 }}>
                <Space size={[6, 6]} wrap>
                  {(Object.keys(STATUS_LABEL) as Array<keyof typeof STATUS_LABEL>).map((status) => (
                    <Tag key={status} color={STATUS_COLOR[status]}>
                      {STATUS_LABEL[status]} {transfers.byStatus[status] ?? 0}
                    </Tag>
                  ))}
                </Space>
              </div>
            </Space>
          </Card>
        </Col>
      </Row>

      {/* ── 漏斗与成功率（O1）── */}
      <FunnelSection funnel={funnel} />

      {/* ── 成本趋势（O3）── */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={14}>
          <Card variant="borderless" title="近 7 天新增中转字节（成本视图）" size="small">
            <RelayBytesBars rows={cost.dailyRelayBytes} />
          </Card>
        </Col>
        <Col xs={24} lg={10}>
          <Card variant="borderless" title="成本闸门状态" size="small" style={{ height: '100%' }}>
            <Space orientation="vertical" size={12} style={{ width: '100%' }}>
              <GuardRow
                label="全局占用阈值"
                value={cost.guard.globalWarnBytes === 0 ? '未启用' : formatBytes(cost.guard.globalWarnBytes)}
                hint={
                  cost.guard.globalUsagePercent === null
                    ? '设置 RELAY_WARN_TOTAL_BYTES 后可按水位预警'
                    : `当前水位 ${cost.guard.globalUsagePercent}%`
                }
                percent={cost.guard.globalUsagePercent}
                status={costStatus}
              />
              <GuardRow
                label="单账号阈值"
                value={cost.guard.userWarnBytes === 0 ? '未启用' : formatBytes(cost.guard.userWarnBytes)}
                hint={
                  cost.guard.userWarnBytes === 0
                    ? '设置 RELAY_WARN_USER_BYTES 后可按账号预警'
                    : cost.guard.breachedUsers > 0
                      ? `${cost.guard.breachedUsers} 个账号已越线`
                      : '暂无账号越线'
                }
                percent={null}
                status={cost.guard.breachedUsers > 0 ? 'warn' : costStatus}
              />
              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                告警只提醒，不改配额、不封账号——自动处置在成本场景下极容易误伤。
              </Typography.Text>
            </Space>
          </Card>
        </Col>
      </Row>

      {/* ── 配额与占用 Top ── */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={14}>
          <Card
            variant="borderless"
            title="中转占用 Top 5"
            size="small"
            extra={
              <Tooltip title="只统计未过期、未作废的中转记录；同网直传不占服务器空间">
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  当前共 {formatBytes(bytes.relayInUse)}
                </Typography.Text>
              </Tooltip>
            }
          >
            <TopUsersTable rows={quota.topUsers} maxUserBytes={quota.maxUserBytes} />
          </Card>
        </Col>

        <Col xs={24} lg={10}>
          <Card variant="borderless" title="配额与环境" size="small">
            <Table
              size="small"
              pagination={false}
              showHeader={false}
              rowKey="label"
              dataSource={[
                { label: '单文件中转上限', value: formatBytes(quota.maxFileSize) },
                { label: '单次中转总量上限', value: formatBytes(quota.maxRoomBytes) },
                {
                  label: '单账号占用上限',
                  value: quota.maxUserBytes === 0 ? '不限制' : formatBytes(quota.maxUserBytes),
                },
                { label: '全部记录声明字节', value: formatBytes(bytes.declaredTotal) },
                { label: '数据生成时间', value: formatDateTime(data.generatedAt) },
              ]}
              columns={[
                {
                  dataIndex: 'label',
                  width: '58%',
                  render: (v: string) => (
                    <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                      {v}
                    </Typography.Text>
                  ),
                },
                {
                  dataIndex: 'value',
                  align: 'right',
                  render: (v: string) => (
                    <Typography.Text className="tabular" style={{ fontSize: 12.5 }} strong>
                      {v}
                    </Typography.Text>
                  ),
                },
              ]}
            />
          </Card>
        </Col>
      </Row>

      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
        <DatabaseOutlined /> 数据来自服务端实时聚合；直传字节由客户端上报，仅作趋势参考。
      </Typography.Text>
    </Space>
  );
}

/**
 * 近 7 天柱图。
 *
 * 用 div + flex 而不是 SVG：SVG 需要 `preserveAspectRatio="none"` 才能铺满容器，
 * 而那会把柱子横向拉宽——7 天里只有 1 天有数据时，那根柱子会变成一块砖。
 * 这里柱宽由 flex 平均分配，高度用百分比，天然跟随容器。
 */
function DailyBars({ daily }: { daily: AdminOverview['daily'] }) {
  if (daily.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />;

  const max = Math.max(1, ...daily.map((d) => d.transfers));
  const CHART_HEIGHT = 140;

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 10,
          height: CHART_HEIGHT,
          paddingBottom: 1,
          borderBottom: '1px solid var(--yd-border-decorative)',
        }}
      >
        {daily.map((d) => {
          const h = Math.round((d.transfers / max) * (CHART_HEIGHT - 20));
          const relayH = d.transfers ? Math.round((d.relay / d.transfers) * h) : 0;
          return (
            <Tooltip
              key={d.date}
              title={`${d.date}：共 ${d.transfers} 次（中转 ${d.relay} / 直传 ${d.lan}）`}
            >
              <div
                style={{
                  flex: 1,
                  height: '100%',
                  display: 'flex',
                  alignItems: 'flex-end',
                  justifyContent: 'center',
                }}
              >
                {/*
                  0 值不画柱子。之前给它留 2px 底线，结果 7 天里 6 天没数据时
                  图上一排小绿点，读起来像渲染故障而不是「这天没有传输」。
                  日期标签已经能表达「这天存在且为 0」。
                */}
                {d.transfers > 0 && (
                  <div
                    style={{
                      width: '100%',
                      maxWidth: 56,
                      height: h,
                      borderRadius: '4px 4px 0 0',
                      background: adminPalette.chartLanFill,
                      boxShadow: 'inset 0 0 0 1px rgba(11, 116, 136, 0.45)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'flex-end',
                      overflow: 'hidden',
                    }}
                  >
                    <div style={{ height: relayH, background: adminPalette.chartRelay, width: '100%' }} />
                  </div>
                )}
              </div>
            </Tooltip>
          );
        })}
      </div>

      <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
        {daily.map((d) => (
          <div key={d.date} style={{ flex: 1, textAlign: 'center' }}>
            <div className="tabular" style={{ fontSize: 12, fontWeight: 600 }}>
              {d.transfers}
            </div>
            <div style={{ fontSize: 10.5, color: adminPalette.textPlaceholder }}>{d.date.slice(5)}</div>
          </div>
        ))}
      </div>

      <Space size={16} style={{ marginTop: 8 }}>
        <LegendDot color={adminPalette.chartRelay} label="中转" />
        <LegendDot color={adminPalette.chartLanFill} label="局域网直传" />
      </Space>
    </div>
  );
}

/**
 * 漏斗区块。
 *
 * 排版上刻意把「比率」放在大数字位置、把「分子/分母」放在下面小字：
 * 运营要的是「哪一步在掉人」，不是「今天传了几次」。
 * 而分子分母必须同时可见——只看 62.5% 无法判断是「100 里的 62」还是「8 里的 5」。
 */
function FunnelSection({ funnel }: { funnel: AdminOverview['funnel'] }) {
  const steps = [
    {
      key: 'activation',
      title: '注册 → 首次发起',
      rate: funnel.activation.rate,
      numerator: funnel.activation.activatedUsers,
      denominator: funnel.activation.registeredUsers,
      unit: '个账号',
      hint:
        funnel.activation.registeredUsers === 0
          ? '还没有注册用户'
          : `${funnel.activation.activatedUsers} / ${funnel.activation.registeredUsers} 个账号至少发起过一次传输`,
    },
    {
      key: 'success-lan',
      title: '直传成功率',
      rate: funnel.successByMode.lan.rate,
      numerator: funnel.successByMode.lan.completed,
      denominator: funnel.successByMode.lan.started,
      unit: '次',
      hint: `${funnel.successByMode.lan.completed} / ${funnel.successByMode.lan.started} 次局域网直传完成`,
    },
    {
      key: 'success-relay',
      title: '中转成功率',
      rate: funnel.successByMode.relay.rate,
      numerator: funnel.successByMode.relay.completed,
      denominator: funnel.successByMode.relay.started,
      unit: '次',
      hint: `${funnel.successByMode.relay.completed} / ${funnel.successByMode.relay.started} 次服务器中转完成`,
    },
    {
      key: 'pickup',
      title: '完成 → 被取件',
      rate: funnel.pickup.rate,
      numerator: funnel.pickup.pickedUp,
      denominator: funnel.pickup.completed,
      unit: '次',
      hint: `${funnel.pickup.pickedUp} / ${funnel.pickup.completed} 次已取件（对方真的下载了）`,
    },
  ];

  return (
    <Row gutter={[16, 16]}>
      <Col xs={24} xl={16}>
        <Card
          variant="borderless"
          title={
            <Space size={8}>
              <FunnelPlotOutlined />
              转化漏斗
            </Space>
          }
          size="small"
          extra={
            <Tooltip title="全部比率由服务端一次算完下发，分子分母来自同一个数据库快照，不会互相矛盾">
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                口径：全量历史
              </Typography.Text>
            </Tooltip>
          }
        >
          <Row gutter={[12, 12]}>
            {steps.map((s) => (
              <Col xs={12} lg={6} key={s.key}>
                <div
                  style={{
                    border: '1px solid var(--yd-border-decorative)',
                    borderRadius: 8,
                    padding: '12px 14px',
                    height: '100%',
                  }}
                >
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {s.title}
                  </Typography.Text>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4 }}>
                    <span
                      className="tabular"
                      style={{ fontSize: 24, fontWeight: 600, lineHeight: 1.1 }}
                    >
                      {s.denominator === 0 ? '—' : `${s.rate}%`}
                    </span>
                  </div>
                  <Typography.Text
                    type="secondary"
                    style={{ fontSize: 11, display: 'block', marginTop: 4, lineHeight: 1.6 }}
                  >
                    {s.hint}
                  </Typography.Text>
                </div>
              </Col>
            ))}
          </Row>

          {/* 降级率单独一行：它是「省服务器钱」这个卖点的健康度，不该混在成功率里 */}
          <div
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: '1px solid var(--yd-border-decorative)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Tag color={funnel.degradation.rate > 40 ? adminPalette.relay : adminPalette.primary}>
              打洞失败降级率 {funnel.degradation.rate}%
            </Tag>
            <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
              {funnel.degradation.degraded} 次降级 / {funnel.degradation.attemptedDirect}{' '}
              次尝试直连。降级率越高，说明越多本可以不上服务器的流量最终上了服务器。
            </Typography.Text>
          </div>
        </Card>
      </Col>

      <Col xs={24} xl={8}>
        <Card
          variant="borderless"
          title="失败原因分布"
          size="small"
          style={{ height: '100%' }}
          extra={
            <Tooltip title="取自 errorMessage 字段，按原文归一后计数。空原因归到「未填写原因」">
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                前 10
              </Typography.Text>
            </Tooltip>
          }
        >
          {funnel.failureReasons.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有失败记录" />
          ) : (
            <Space orientation="vertical" size={8} style={{ width: '100%' }}>
              {funnel.failureReasons.map((r) => {
                const max = Math.max(...funnel.failureReasons.map((x) => x.count), 1);
                return (
                  <div key={r.reason}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <Typography.Text
                        style={{ fontSize: 12, maxWidth: '76%' }}
                        ellipsis={{ tooltip: r.reason }}
                      >
                        {r.reason}
                      </Typography.Text>
                      <Typography.Text className="tabular" strong style={{ fontSize: 12 }}>
                        {r.count}
                      </Typography.Text>
                    </div>
                    <Progress
                      percent={Math.round((r.count / max) * 100)}
                      showInfo={false}
                      strokeColor={adminPalette.error}
                      railColor={adminPalette.chartRail}
                      size={['100%', 4]}
                      style={{ marginTop: 2 }}
                    />
                  </div>
                );
              })}
            </Space>
          )}
        </Card>
      </Col>
    </Row>
  );
}

/**
 * 按天的中转字节柱图。
 *
 * 与「新建传输数」分开画，是因为两者量级与含义都不同：
 * 传输数看的是活跃度，字节看的是成本。合成一张图会出现
 * 「柱子很高但其实是很多小文件」的误读。
 */
function RelayBytesBars({ rows }: { rows: AdminOverview['cost']['dailyRelayBytes'] }) {
  if (rows.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />;

  const max = Math.max(1, ...rows.map((r) => r.relayBytes));
  const CHART_HEIGHT = 120;
  const total = rows.reduce((s, r) => s + r.relayBytes, 0);

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 10,
          height: CHART_HEIGHT,
          paddingBottom: 1,
          borderBottom: '1px solid var(--yd-border-decorative)',
        }}
      >
        {rows.map((r) => {
          const h = r.relayBytes === 0 ? 0 : Math.max(3, Math.round((r.relayBytes / max) * (CHART_HEIGHT - 16)));
          return (
            <Tooltip
              key={r.date}
              title={`${r.date}：新增中转 ${formatBytes(r.relayBytes)}（${r.relayTransfers} 次）`}
            >
              <div
                style={{
                  flex: 1,
                  height: '100%',
                  display: 'flex',
                  alignItems: 'flex-end',
                  justifyContent: 'center',
                }}
              >
                {h > 0 && (
                  <div
                    style={{
                      width: '100%',
                      maxWidth: 52,
                      height: h,
                      borderRadius: '4px 4px 0 0',
                      background: adminPalette.chartRelay,
                    }}
                  />
                )}
              </div>
            </Tooltip>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
        {rows.map((r) => (
          <div key={r.date} style={{ flex: 1, textAlign: 'center' }}>
            <div className="tabular" style={{ fontSize: 11.5, fontWeight: 600 }}>
              {r.relayBytes === 0 ? '—' : formatBytes(r.relayBytes)}
            </div>
            <div style={{ fontSize: 10.5, color: adminPalette.textPlaceholder }}>
              {r.date.slice(5)}
            </div>
          </div>
        ))}
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 11.5, display: 'block', marginTop: 8 }}>
        <SwapOutlined /> 7 天合计新增 {formatBytes(total)}。按创建日切桶——成本发生在占用被创建时，
        不是过期时。
      </Typography.Text>
    </div>
  );
}

function GuardRow({
  label,
  value,
  hint,
  percent: pct,
  status,
}: {
  label: string;
  value: string;
  hint: string;
  percent: number | null;
  status: 'ok' | 'warn' | 'critical' | 'disabled';
}) {
  const color =
    status === 'critical'
      ? adminPalette.error
      : status === 'warn'
        ? adminPalette.warning
        : adminPalette.primary;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <Typography.Text style={{ fontSize: 12.5 }}>{label}</Typography.Text>
        <Typography.Text className="tabular" strong style={{ fontSize: 12.5 }}>
          {value}
        </Typography.Text>
      </div>
      {pct !== null && (
        <Progress
          percent={Math.min(100, pct)}
          showInfo={false}
          strokeColor={color}
          railColor={adminPalette.chartRail}
          size={['100%', 5]}
          style={{ marginTop: 4 }}
        />
      )}
      <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 2 }}>
        {hint}
      </Typography.Text>
    </div>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <Space size={6}>
      <span style={{ width: 8, height: 8, borderRadius: 2, background: color, display: 'block' }} />
      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
        {label}
      </Typography.Text>
    </Space>
  );
}

function TopUsersTable({
  rows,
  maxUserBytes,
}: {
  rows: AdminOverview['quota']['topUsers'];
  maxUserBytes: number;
}) {
  const columns: ColumnsType<AdminOverview['quota']['topUsers'][number]> = [
    {
      title: '账号',
      dataIndex: 'email',
      render: (_v, row) => (
        <Space orientation="vertical" size={0}>
          <Typography.Text style={{ fontSize: 12.5 }}>{row.displayName ?? '（已删除）'}</Typography.Text>
          <Typography.Text type="secondary" className="mono">
            {row.email ?? row.userId.slice(0, 8)}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: '占用',
      dataIndex: 'relayBytes',
      align: 'right',
      width: 150,
      render: (v: number) => {
        // 上限 0 = 不限制，此时只显示绝对值，不画进度
        const pct = maxUserBytes > 0 ? percent(v, maxUserBytes) : 0;
        return (
          <Space orientation="vertical" size={0} style={{ width: '100%' }}>
            <Typography.Text className="tabular" strong style={{ fontSize: 12.5 }}>
              {formatBytes(v)}
            </Typography.Text>
            {maxUserBytes > 0 && (
              <Progress
                percent={Math.min(100, pct)}
                showInfo={false}
                strokeColor={pct > 80 ? adminPalette.error : adminPalette.primary}
                railColor={adminPalette.chartRail}
                size={['100%', 4]}
              />
            )}
          </Space>
        );
      },
    },
  ];

  if (rows.length === 0) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前没有占用中转空间的账号" />;
  }

  return (
    <Table
      size="small"
      pagination={false}
      rowKey="userId"
      dataSource={rows}
      columns={columns}
    />
  );
}
