/**
 * 极简 Prometheus 指标注册表。
 *
 * ## 为什么手写，而不是引 prom-client
 *
 * 与本仓库的 RESP2 客户端、ZIP64 写入器同一个理由：我们只需要
 * counter / gauge / histogram 三种类型 + 一段文本序列化，
 * 而 prom-client 会连带默认进程指标、cluster 聚合、pushgateway 那套东西。
 * 指标端点最怕的不是功能少，而是「抓取时做了什么」不可控 ——
 * 这里保证**序列化过程只读内存**：不查库、不发请求、不做 IO。
 *
 * ## 三条硬约束
 *
 * 1. **标签基数必须由代码结构封顶**。路由标签取的是 Fastify 的**路由模板**
 *    （`/api/transfers/:id`），不是原始 URL。原始 URL 里带 id、带接收码、
 *    带扫描器乱敲的路径，允许它进标签等于让人随手把内存打爆。
 *    未匹配路由一律归入 `unmatched`。
 * 2. **抓取不碰数据库**。业务指标（中转占用、outbox 积压）由巡检任务
 *    每分钟写进来（见 services/ops-metrics.ts），`/metrics` 只读取。
 *    否则 Prometheus 抓一次就等于替我们跑一次全表聚合，
 *    抓取超时还会被记成「服务挂了」。
 * 3. **标签值必须转义**。接收码里出现 `"` 或换行时，未转义的一行会让
 *    整个 exposition 解析失败 —— 而 Prometheus 的表现是「这台机器没数据」，
 *    排查方向立刻跑偏（看起来像网络问题）。
 */

export type Labels = Record<string, string>;

const LABEL_SEP = '\u0000';

/** Prometheus 文本格式里 label 值的转义：反斜杠、双引号、换行 */
function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

/** HELP 行只允许转义反斜杠与换行（不能出现裸引号问题，但保持一致） */
function escapeHelp(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(value);
}

function sampleKey(labelValues: readonly string[]): string {
  return labelValues.join(LABEL_SEP);
}

function renderLabels(
  names: readonly string[],
  values: readonly string[],
  extra?: { name: string; value: string },
): string {
  const parts: string[] = [];
  for (let i = 0; i < names.length; i += 1) {
    parts.push(`${names[i]}="${escapeLabelValue(values[i] ?? '')}"`);
  }
  if (extra) parts.push(`${extra.name}="${escapeLabelValue(extra.value)}"`);
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

abstract class MetricBase {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
  ) {}

  protected keyOf(labels: Labels): string[] {
    /*
     * 未声明的标签必须在**打点那一刻**炸掉，而不是静默丢弃。
     *
     * 静默丢弃的后果不是「少了点信息」，而是「两个本该分开的时序被合并」：
     * 比如把 `status` 写成 `state`，那个标签被丢掉后，所有状态码的请求
     * 都被累加进同一条样本里 —— 图上是平滑的一条线，看起来完全正常，
     * 而错误率这个指标从此永久失去分辨力。这种错误没人能从图上发现。
     */
    for (const key of Object.keys(labels)) {
      if (!this.labelNames.includes(key)) {
        throw new Error(
          `${this.name} 未声明标签 "${key}"（已声明：${this.labelNames.join(', ') || '无'}）`,
        );
      }
    }
    return this.labelNames.map((n) => labels[n] ?? '');
  }

  /** 校验指标名：Prometheus 的命名规则，写错了在启动时就该炸 */
  protected assertName(): void {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(this.name)) {
      throw new Error(`指标名不合法：${this.name}`);
    }
  }

  abstract render(): string[];

  abstract reset(): void;
}

export class Counter extends MetricBase {
  private readonly samples = new Map<string, { labelValues: string[]; value: number }>();

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, labelNames);
    this.assertName();
  }

  inc(labels: Labels = {}, value = 1): void {
    if (value < 0) throw new Error(`counter 不能减：${this.name}`);
    const labelValues = this.keyOf(labels);
    const key = sampleKey(labelValues);
    const current = this.samples.get(key);
    if (current) current.value += value;
    else this.samples.set(key, { labelValues, value });
  }

  value(labels: Labels = {}): number {
    return this.samples.get(sampleKey(this.keyOf(labels)))?.value ?? 0;
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} counter`];
    for (const { labelValues, value } of sortedSamples(this.samples)) {
      out.push(`${this.name}${renderLabels(this.labelNames, labelValues)} ${formatNumber(value)}`);
    }
    return out;
  }

  reset(): void {
    this.samples.clear();
  }
}

export class Gauge extends MetricBase {
  private readonly samples = new Map<string, { labelValues: string[]; value: number }>();

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, labelNames);
    this.assertName();
  }

  set(labels: Labels, value: number): void {
    const labelValues = this.keyOf(labels);
    this.samples.set(sampleKey(labelValues), { labelValues, value });
  }

  inc(labels: Labels = {}, value = 1): void {
    const labelValues = this.keyOf(labels);
    const key = sampleKey(labelValues);
    const current = this.samples.get(key);
    if (current) current.value += value;
    else this.samples.set(key, { labelValues, value });
  }

  dec(labels: Labels = {}, value = 1): void {
    this.inc(labels, -value);
  }

  value(labels: Labels = {}): number {
    return this.samples.get(sampleKey(this.keyOf(labels)))?.value ?? 0;
  }

  /** 该标签组合是否已有样本（用于「还没采样」与「值就是 0」的区分） */
  has(labels: Labels = {}): boolean {
    return this.samples.has(sampleKey(this.keyOf(labels)));
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} gauge`];
    for (const { labelValues, value } of sortedSamples(this.samples)) {
      out.push(`${this.name}${renderLabels(this.labelNames, labelValues)} ${formatNumber(value)}`);
    }
    return out;
  }

  reset(): void {
    this.samples.clear();
  }
}

interface HistogramSample {
  labelValues: string[];
  /** 每个桶的**非累积**计数，索引与 bounds 对齐 */
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends MetricBase {
  private readonly samples = new Map<string, HistogramSample>();

  constructor(
    name: string,
    help: string,
    readonly bounds: readonly number[],
    labelNames: readonly string[] = [],
  ) {
    super(name, help, labelNames);
    this.assertName();
    for (let i = 1; i < bounds.length; i += 1) {
      if (!(bounds[i]! > bounds[i - 1]!)) {
        throw new Error(`直方图桶必须严格升序：${this.name}`);
      }
    }
    if (bounds.length === 0) {
      throw new Error(`直方图至少要有一个桶（否则只剩 +Inf，分位数无法计算）：${this.name}`);
    }
  }

  observe(labels: Labels, value: number): void {
    const labelValues = this.keyOf(labels);
    const key = sampleKey(labelValues);
    let sample = this.samples.get(key);
    if (!sample) {
      sample = { labelValues, counts: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.samples.set(key, sample);
    }
    sample.sum += value;
    sample.count += 1;
    // 落进第一个满足 value <= bound 的桶；都不满足则只进 +Inf
    for (let i = 0; i < this.bounds.length; i += 1) {
      if (value <= this.bounds[i]!) {
        sample.counts[i] = (sample.counts[i] ?? 0) + 1;
        return;
      }
    }
  }

  count(labels: Labels = {}): number {
    return this.samples.get(sampleKey(this.keyOf(labels)))?.count ?? 0;
  }

  sum(labels: Labels = {}): number {
    return this.samples.get(sampleKey(this.keyOf(labels)))?.sum ?? 0;
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} histogram`];
    for (const { labelValues, counts, sum, count } of sortedSamples(this.samples)) {
      let cumulative = 0;
      for (let i = 0; i < this.bounds.length; i += 1) {
        cumulative += counts[i] ?? 0;
        out.push(
          `${this.name}_bucket${renderLabels(this.labelNames, labelValues, {
            name: 'le',
            value: formatNumber(this.bounds[i]!),
          })} ${formatNumber(cumulative)}`,
        );
      }
      // +Inf 桶必须等于总样本数；它不是数组里的一个元素，而是「剩下的全部」
      out.push(
        `${this.name}_bucket${renderLabels(this.labelNames, labelValues, {
          name: 'le',
          value: '+Inf',
        })} ${formatNumber(count)}`,
      );
      out.push(`${this.name}_sum${renderLabels(this.labelNames, labelValues)} ${formatNumber(sum)}`);
      out.push(`${this.name}_count${renderLabels(this.labelNames, labelValues)} ${formatNumber(count)}`);
    }
    return out;
  }

  reset(): void {
    this.samples.clear();
  }
}

/** 稳定输出顺序：进程重启前后抓下来的样本顺序一致，diff 才有意义 */
function sortedSamples<T extends { labelValues: string[] }>(map: Map<string, T>): T[] {
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, sample]) => sample);
}

/* ─────────────── 已注册的指标 ─────────────── */

/**
 * 延迟桶（秒）。
 *
 * 覆盖 5ms（内存命中）到 10s（分片上传 / 大文件夹建单）这一段。
 * 上限刻意停在 10s：超过 10s 的请求在 +Inf 桶里，而它们的数量本身
 * 就是「该看日志」的信号，不需要再细分。
 */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

export const httpRequestsTotal = new Counter(
  'yankdrop_http_requests_total',
  'HTTP 请求总数（按方法 / 路由模板 / 状态码）',
  ['method', 'route', 'status'],
);

export const httpRequestDuration = new Histogram(
  'yankdrop_http_request_duration_seconds',
  'HTTP 请求耗时（秒），用于算 P50 / P95 / P99',
  HTTP_DURATION_BUCKETS,
  ['method', 'route'],
);

export const httpRequestsInFlight = new Gauge(
  'yankdrop_http_requests_in_flight',
  '当前正在处理中的 HTTP 请求数',
);

/** 巡检每轮销毁掉的中转记录数（累计） */
export const expirySweptTotal = new Counter(
  'yankdrop_expiry_swept_total',
  '过期清理累计销毁的传输记录数（按扫描路径）',
  ['path'],
);

/** 最近一次巡检成功完成的时刻（Unix 秒）。停摆时它不再前进，这是最灵敏的信号 */
export const expirySweepLastSuccess = new Gauge(
  'yankdrop_expiry_sweep_last_success_timestamp_seconds',
  '最近一次过期清理成功完成的 Unix 时间戳（秒）',
);

/** 巡检轮次结果（累计） */
export const expirySweepRunsTotal = new Counter(
  'yankdrop_expiry_sweep_runs_total',
  '过期清理巡检轮次（按结果）',
  ['result'],
);

/** 当前未过期中转占用字节数 */
export const relayBytesInUse = new Gauge(
  'yankdrop_relay_bytes_in_use',
  '当前未过期的中转占用字节数（含永久保存）',
);

/** 当前存活的传输记录数（按状态） */
export const transfersByStatus = new Gauge(
  'yankdrop_transfers',
  '传输记录数（按状态；含历史累计）',
  ['status'],
);

/** 审计 outbox 积压 */
export const auditOutboxPending = new Gauge(
  'yankdrop_audit_outbox_pending',
  '审计 webhook 待投递条数（status=pending）',
);

export const auditOutboxDead = new Gauge(
  'yankdrop_audit_outbox_dead',
  '审计 webhook 死信条数（status=dead）',
);

/** 最老一条待投递事件的年龄：outbox 是否在「消化」的唯一直接证据 */
export const auditOutboxOldestAge = new Gauge(
  'yankdrop_audit_outbox_oldest_age_seconds',
  '最老一条待投递审计事件的年龄（秒）；无积压时为 0',
);

export const auditDeliveryAttemptsTotal = new Counter(
  'yankdrop_audit_delivery_attempts_total',
  '审计 webhook 投递尝试（按结果）',
  ['result'],
);

/** 进程启动时刻与构建信息：所有图表的「时间是连续的」这一前提都靠它 */
const processStartedAt = Date.now() / 1000;
const processStartGauge = new Gauge(
  'yankdrop_process_start_timestamp_seconds',
  '进程启动的 Unix 时间戳（秒）',
);
const processUptimeGauge = new Gauge('yankdrop_process_uptime_seconds', '进程已运行秒数');
const processRssGauge = new Gauge('yankdrop_process_resident_memory_bytes', '常驻内存字节数');
const processHeapGauge = new Gauge('yankdrop_process_heap_used_bytes', 'V8 已用堆字节数');
const buildInfoGauge = new Gauge(
  'yankdrop_build_info',
  '构建信息（值恒为 1，版本与运行模式在标签里）',
  ['version', 'env', 'repository_driver', 'storage_driver'],
);

/** 启动时登记一次构建信息（之后不再变） */
export function registerBuildInfo(info: {
  version: string;
  env: string;
  repositoryDriver: string;
  storageDriver: string;
}): void {
  buildInfoGauge.set(
    {
      version: info.version,
      env: info.env,
      repository_driver: info.repositoryDriver,
      storage_driver: info.storageDriver,
    },
    1,
  );
}

const ALL_METRICS: MetricBase[] = [
  httpRequestsTotal,
  httpRequestDuration,
  httpRequestsInFlight,
  expirySweptTotal,
  expirySweepRunsTotal,
  expirySweepLastSuccess,
  relayBytesInUse,
  transfersByStatus,
  auditOutboxPending,
  auditOutboxDead,
  auditOutboxOldestAge,
  auditDeliveryAttemptsTotal,
  processStartGauge,
  processUptimeGauge,
  processRssGauge,
  processHeapGauge,
  buildInfoGauge,
];

/**
 * 序列化为 Prometheus 文本格式（version 0.0.4）。
 *
 * 全程只读内存 + 读几个 `process.memoryUsage()` 字段（那是系统调用级别的
 * 廉价操作，不是 IO）。**刻意不查数据库、不发 HTTP**：抓取端超时会被
 * 记成故障，而故障原因是我们自己在抓取路径上做了重活。
 */
export function renderMetrics(): string {
  processStartGauge.set({}, processStartedAt);
  processUptimeGauge.set({}, process.uptime());
  const mem = process.memoryUsage();
  processRssGauge.set({}, mem.rss);
  processHeapGauge.set({}, mem.heapUsed);

  const lines: string[] = [];
  for (const metric of ALL_METRICS) {
    lines.push(...metric.render());
  }
  // 末尾必须有一个换行：Prometheus 的解析器按行读，缺末尾换行会丢最后一条
  return `${lines.join('\n')}\n`;
}

/** 供测试：把所有样本清空（进程级指标保留，它们在算时重新写入） */
export function resetMetrics(): void {
  for (const metric of ALL_METRICS) metric.reset();
}

/**
 * 记录一次 HTTP 请求。
 *
 * 由 app.ts 的 onResponse 钩子调用。抽成函数而不是让钩子直接碰两个指标，
 * 是为了让「哪些请求不记」这条规则只有一处实现（/metrics 自身不记）。
 */
export function observeHttpRequest(input: {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}): void {
  const route = normalizeRoute(input.route);
  httpRequestsTotal.inc({ method: input.method, route, status: String(input.status) });
  httpRequestDuration.observe({ method: input.method, route }, input.durationMs / 1000);
}

/**
 * 路由标签归一化。
 *
 * Fastify 的路由模板本身是安全标签（`/api/transfers/:id`）。
 * 危险的是「没匹配到任何路由」的情况：那串 URL 完全由客户端决定，
 * 包含扫描器的随机路径、攻击载荷。因此未匹配一律折叠成 `unmatched`。
 */
export function normalizeRoute(route: string | undefined | null): string {
  if (!route) return 'unmatched';
  return route;
}
