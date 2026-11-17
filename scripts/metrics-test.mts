/**
 * /metrics 契约与序列化验证。
 *
 * 这个端点的问题不是「能不能返回 200」，而是四条会让人在事故当天
 * 做出错误判断的细节：
 *
 *   1. **标签基数**：路由标签若取原始 URL，扫描器一次就能塞进上万个时序
 *   2. **转义**：标签值里一个 `"` 或换行就让整个 exposition 解析失败，
 *      而 Prometheus 的表现是「这台机器没有数据」——看起来像网络问题
 *   3. **自我指涉**：把 /metrics 自身也计入请求量，抓取频率一变，
 *      用户流量曲线就跟着变
 *   4. **权限**：公网来源 + 没配令牌时必须拒绝，否则内网水位图等于挂在首页
 *
 * 运行：npm run test:metrics
 */
import { buildApp } from '../apps/api/src/app.ts';
import {
  Counter,
  Gauge,
  Histogram,
  renderMetrics,
  resetMetrics,
} from '../apps/api/src/lib/metrics.ts';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/**
 * 极简 exposition 解析器（只认我们发出去的行形态）。
 *
 * 用另一份实现把文本读回来，而不是复用写出逻辑——否则「写错了但自己也读得回来」
 * 这类问题永远发现不了。这跟 CSV 导出测试里的做法一致。
 */
interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

function parseExposition(text: string): { samples: ParsedSample[]; types: Record<string, string> } {
  const samples: ParsedSample[] = [];
  const types: Record<string, string> = {};

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('# TYPE ')) {
      const [, , name, type] = line.split(/\s+/);
      if (name && type) types[name] = type;
      continue;
    }
    if (line.startsWith('#')) continue;

    // 形如 name{a="b",c="d"} 12.5 / name 3
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)$/.exec(line);
    if (!match) throw new Error(`无法解析的样本行：${line}`);

    const [, name, , labelBody, valueText] = match;
    const labels: Record<string, string> = {};

    if (labelBody) {
      // 逐字符扫描：label 值里的逗号与转义引号不能用 split(',') 处理
      let i = 0;
      while (i < labelBody.length) {
        const eq = labelBody.indexOf('=', i);
        if (eq < 0) break;
        const key = labelBody.slice(i, eq).trim();
        let j = eq + 1;
        if (labelBody[j] !== '"') throw new Error(`label 值未加引号：${line}`);
        j += 1;
        let value = '';
        while (j < labelBody.length && labelBody[j] !== '"') {
          if (labelBody[j] === '\\') {
            const next = labelBody[j + 1];
            value += next === 'n' ? '\n' : (next ?? '');
            j += 2;
            continue;
          }
          value += labelBody[j];
          j += 1;
        }
        labels[key] = value;
        i = j + 2; // 跳过收尾引号与逗号
      }
    }

    const value = valueText === '+Inf' ? Infinity : Number(valueText);
    samples.push({ name: name!, labels, value });
  }

  return { samples, types };
}

function find(samples: ParsedSample[], name: string, labels: Record<string, string> = {}) {
  return samples.find(
    (s) =>
      s.name === name &&
      Object.entries(labels).every(([k, v]) => s.labels[k] === v) &&
      Object.keys(s.labels).length === Object.keys(labels).length + (s.labels.le !== undefined ? 1 : 0),
  );
}

async function main() {
  /* ── 1. 序列化与转义 ── */
  console.log('\n▸ 序列化：转义 / 顺序 / 类型声明');
  {
    resetMetrics();
    const c = new Counter('test_escape_total', 'help \\ 反斜杠', ['route']);
    // 标签值里同时放双引号、反斜杠、换行——这三样是 exposition 的唯一致命字符
    c.inc({ route: 'a"b\\c\nd' });
    c.inc({ route: 'a"b\\c\nd' }, 2);
    const out = c.render().join('\n');

    check('转义后不含裸换行（会截断成两行）', !/a"b/.test(out));
    check('标签值里的换行变成 \\n', out.includes('a\\"b\\\\c\\nd'));
    // HELP 行里的一个反斜杠要写成两个（否则解析器会吃掉下一个字符）
    check('HELP 里的反斜杠被转义', out.includes('# HELP test_escape_total help \\\\ 反斜杠'));
    check('累计三次', c.value({ route: 'a"b\\c\nd' }) === 3);

    // 整份文本能不能被独立实现的解析器完整读回来
    let parsedOk = false;
    try {
      const { samples } = parseExposition(`${out}\n`);
      parsedOk = samples.length === 1 && samples[0]!.value === 3;
    } catch {
      parsedOk = false;
    }
    check('转义后的文本能被独立解析器读回', parsedOk);

    // 顺序稳定性：同一批样本重复渲染必须逐字节一致（否则 diff 全红）
    const h = new Histogram('test_order_seconds', 'help', [0.1, 1, 10], ['route']);
    h.observe({ route: 'z' }, 0.05);
    h.observe({ route: 'a' }, 0.5);
    h.observe({ route: 'm' }, 5);
    const first = h.render().join('\n');
    const second = h.render().join('\n');
    check('样本输出顺序稳定', first === second);
    check('按 label 值排序（a → m → z）',
      first.indexOf('route="a"') < first.indexOf('route="m"') &&
      first.indexOf('route="m"') < first.indexOf('route="z"'));
  }

  /* ── 2. 直方图语义 ── */
  console.log('\n▸ 直方图：桶是累积的，+Inf 必须等于总数');
  {
    const h = new Histogram('test_latency_seconds', 'help', [0.1, 1, 10]);
    h.observe({}, 0.05); // le=0.1
    h.observe({}, 0.5); //  le=1
    h.observe({}, 5); //    le=10
    h.observe({}, 60); //   只进 +Inf

    const { samples, types } = parseExposition(h.render().join('\n') + '\n');
    check('TYPE 声明为 histogram', types['test_latency_seconds'] === 'histogram');

    const bucket = (le: string) =>
      samples.find((s) => s.name === 'test_latency_seconds_bucket' && s.labels.le === le)?.value;

    check('le=0.1 累积 1', bucket('0.1') === 1);
    check('le=1 累积 2（含前一个桶）', bucket('1') === 2);
    check('le=10 累积 3', bucket('10') === 3);
    check('+Inf 等于总样本数 4', bucket('+Inf') === 4);
    check('_count 等于总样本数', samples.find((s) => s.name === 'test_latency_seconds_count')?.value === 4);
    check(
      '_sum 是求和而不是计数',
      Math.abs((samples.find((s) => s.name === 'test_latency_seconds_sum')?.value ?? 0) - 65.55) < 1e-9,
    );

    // 边界：正好落在桶上界时应当进这个桶（Prometheus 语义是 le，含等号）
    const edge = new Histogram('test_edge_seconds', 'help', [1]);
    edge.observe({}, 1);
    const edgeParsed = parseExposition(edge.render().join('\n') + '\n');
    check(
      '正好等于上界时进入该桶（不是 +Inf）',
      edgeParsed.samples.find((s) => s.name === 'test_edge_seconds_bucket' && s.labels.le === '1')?.value === 1,
    );
  }

  /* ── 3. 命名与桶校验（写错了要在启动时炸） ── */
  console.log('\n▸ 构造期校验：非法指标名 / 非升序桶');
  {
    let threw = false;
    try {
      new Counter('bad-name', 'help');
    } catch {
      threw = true;
    }
    check('非法指标名构造即抛', threw);

    threw = false;
    try {
      new Histogram('test_bad_buckets_seconds', 'help', [1, 0.5]);
    } catch {
      threw = true;
    }
    check('非升序桶构造即抛', threw);

    threw = false;
    try {
      const c = new Counter('test_negative_total', 'help');
      c.inc({}, -1);
    } catch {
      threw = true;
    }
    check('counter 减一即抛', threw);

    check(
      '未声明的标签在打点即抛（静默丢弃会合并两条本该分开的时序）',
      (() => {
        try {
          const g2 = new Gauge('test_undeclared', 'help', ['known']);
          g2.set({ typo: 'x' }, 1);
          return false;
        } catch {
          return true;
        }
      })(),
    );

    const g = new Gauge('test_gauge', 'help');
    g.set({}, 5);
    g.dec({}, 2);
    check('gauge 可以减', g.value({}) === 3);
  }

  /* ── 4. 真实端点 ── */
  console.log('\n▸ 端到端：GET /metrics');
  const app = await buildApp();
  try {
    // 打几个不同类型的请求，制造可观测的样本
    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/ready' });
    // 404：路由不存在 → 标签必须是 unmatched 而不是那条 URL
    await app.inject({ method: 'GET', url: '/wp-login.php?scan=1' });

    const res = await app.inject({ method: 'GET', url: '/metrics' });
    check('/metrics 返回 200', res.statusCode === 200, String(res.statusCode));
    check(
      'content-type 是 exposition 格式',
      (res.headers['content-type'] ?? '').toString().startsWith('text/plain; version=0.0.4'),
      String(res.headers['content-type']),
    );
    check('禁止缓存（否则抓取重试会拿回旧快照）', res.headers['cache-control'] === 'no-store');

    const { samples, types } = parseExposition(res.body);

    check('声明了 http_requests_total 为 counter', types['yankdrop_http_requests_total'] === 'counter');
    check(
      '声明了耗时直方图',
      types['yankdrop_http_request_duration_seconds'] === 'histogram',
    );

    const health = find(samples, 'yankdrop_http_requests_total', {
      method: 'GET',
      route: '/health',
      status: '200',
    });
    check('GET /health 被计数（2 次）', health?.value === 2, String(health?.value));

    const notFound = samples.find(
      (s) => s.name === 'yankdrop_http_requests_total' && s.labels.status === '404',
    );
    check('404 也计数', notFound !== undefined);
    check(
      '未匹配路由折叠成 unmatched（标签里不含原始路径）',
      notFound?.labels.route === 'unmatched',
      String(notFound?.labels.route),
    );
    check(
      '扫描器路径没有进标签值',
      !res.body.includes('wp-login'),
    );

    /*
     * 自我指涉：/metrics 自身不计数。
     * 断言方式是「不存在 route="/metrics" 的样本」——比数总数健壮，
     * 因为总数会被任何一次既有请求影响。
     */
    check(
      '/metrics 自身不计入请求量',
      !samples.some((s) => s.labels.route === '/metrics'),
    );

    check('进程 uptime 存在且 > 0',
      (samples.find((s) => s.name === 'yankdrop_process_uptime_seconds')?.value ?? 0) > 0);
    check('构建信息存在',
      samples.some((s) => s.name === 'yankdrop_build_info' && s.value === 1));

    // 文本末尾必须有换行：缺了最后一条样本会被解析器丢掉
    check('文本以换行结尾', res.body.endsWith('\n'));
  } finally {
    await app.close();
  }

  /* ── 5. 令牌保护 ── */
  console.log('\n▸ 权限：配了 METRICS_TOKEN 就强制要求');
  {
    /*
     * 这一组必须让 env 模块**重新求值**，因为配置在模块加载时就读死了。
     * 唯一干净的办法是新开一个进程（ESM 没有 require.cache 可清）。
     *
     * 临时脚本必须落在仓库根目录：tsx 按脚本所在位置解析相对导入，
     * 放到系统临时目录里会 import 不到 apps/api/src/app.ts。
     */
    const before = process.env.METRICS_TOKEN;
    process.env.METRICS_TOKEN = 'test-token-1234';

    const { execFileSync } = await import('node:child_process');
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const { resolve } = await import('node:path');

    const tmpFile = resolve(`.tmp-metrics-token-${process.pid}.mts`);
    writeFileSync(
      tmpFile,
      `
import { buildApp } from './apps/api/src/app.ts';
const app = await buildApp();
const noAuth = await app.inject({ method: 'GET', url: '/metrics' });
const wrong = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer nope' } });
const ok = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer test-token-1234' } });
console.log('RESULT ' + JSON.stringify({
  noAuth: noAuth.statusCode,
  wrong: wrong.statusCode,
  ok: ok.statusCode,
  authHeader: noAuth.headers['www-authenticate'] ?? null,
}));
await app.close();
`,
      'utf8',
    );

    let result: { noAuth: number; wrong: number; ok: number; authHeader: string | null } | null = null;
    try {
      const out = execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', tmpFile], {
        encoding: 'utf8',
        env: { ...process.env, METRICS_ENABLED: 'true', NODE_ENV: 'test' },
        timeout: 120_000,
      });
      const line = out.trim().split('\n').filter((l) => l.startsWith('RESULT ')).pop();
      result = line ? JSON.parse(line.slice('RESULT '.length)) : null;
    } catch (err) {
      console.log(`    （子进程失败：${err instanceof Error ? err.message.slice(0, 300) : String(err)}）`);
    } finally {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* 临时文件已不存在即可 */
      }
    }

    check('无令牌 → 401', result?.noAuth === 401, String(result?.noAuth));
    check('错令牌 → 401', result?.wrong === 401, String(result?.wrong));
    check('对令牌 → 200', result?.ok === 200, String(result?.ok));
    check('401 带 www-authenticate 提示（排障靠它）', String(result?.authHeader ?? '').includes('Bearer'));

    if (before === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = before;
  }

  /* ── 6. 「没配令牌」时只放行内网 ── */
  console.log('\n▸ 权限：没配令牌时公网来源必须被拒');
  {
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const { resolve } = await import('node:path');

    const tmpFile = resolve(`.tmp-metrics-public-${process.pid}.mts`);
    writeFileSync(
      tmpFile,
      `
import { buildApp } from './apps/api/src/app.ts';
const app = await buildApp();
// inject 的 remoteAddress 模拟真实连接来源；不传就是 127.0.0.1
const internal = await app.inject({ method: 'GET', url: '/metrics' });
const publicSrc = await app.inject({
  method: 'GET', url: '/metrics', remoteAddress: '203.0.113.9',
});
console.log('RESULT ' + JSON.stringify({ internal: internal.statusCode, publicSrc: publicSrc.statusCode }));
await app.close();
`,
      'utf8',
    );

    let result: { internal: number; publicSrc: number } | null = null;
    try {
      const env = { ...process.env, METRICS_ENABLED: 'true', NODE_ENV: 'test' };
      delete env.METRICS_TOKEN;
      const out = execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', tmpFile], {
        encoding: 'utf8',
        env,
        timeout: 120_000,
      });
      const line = out.trim().split('\n').filter((l) => l.startsWith('RESULT ')).pop();
      result = line ? JSON.parse(line.slice('RESULT '.length)) : null;
    } catch (err) {
      console.log(`    （子进程失败：${err instanceof Error ? err.message.slice(0, 300) : String(err)}）`);
    } finally {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* ignore */
      }
    }

    check('环回来源放行（本地 docker / 同机抓取开箱可用）', result?.internal === 200, String(result?.internal));
    check('公网来源被拒（403）', result?.publicSrc === 403, String(result?.publicSrc));
  }

  console.log(`\n${fail === 0 ? '\x1b[32m全部通过' : '\x1b[31m有失败'}\x1b[0m：${pass} 通过 / ${fail} 失败\n`);
  if (fail > 0) process.exit(1);
}

await main();
