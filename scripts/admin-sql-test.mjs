/**
 * 后台原始 SQL 的真实性验证。
 *
 * 为什么单独测这一段：`repositories/prisma.ts` 里有两段手写 SQL——
 * 1. 按文件名搜 JSONB 数组（Prisma 的 where 表达不了「任一元素含子串」）
 * 2. 看板的按天切桶（`date_trunc` + `count(*) FILTER`）
 *
 * 手写 SQL 是后台里唯一「编译器管不到」的部分：TypeScript 认为它没问题，
 * Prisma 也不校验，只有真跑一次才知道语法对不对。跑在 PGlite（PostgreSQL WASM）上，
 * 不需要 Docker，与 migration-test 同一套环境。
 *
 * 运行：npm run test:admin-sql
 */
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

const MIGRATION_DIR = 'C:/Users/ASUS/Downloads/YankDrop/apps/api/prisma/migrations';
const db = new PGlite();

// 先把全部迁移跑起来，拿到与生产同构的表结构
const migrations = readdirSync(MIGRATION_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
for (const name of migrations) {
  await db.exec(readFileSync(`${MIGRATION_DIR}/${name}/migration.sql`, 'utf8'));
}
console.log(`\n▸ 表结构就绪（${migrations.length} 个迁移）`);

/* ── 种子数据 ── */
await db.exec(`
  INSERT INTO users (id, email, display_name, password_hash) VALUES
    ('u1', 'alice@example.com', '爱丽丝', 'h1'),
    ('u2', 'bob@example.com',   '鲍勃',   'h2')
`);

/**
 * 造 7 天的传输记录，其中：
 * - 有些文件名含「报告」（用于验证 JSONB 搜索）
 * - 中转 / 直传各有
 * - 分布在不同的日期（用于验证按天切桶）
 */
const NOW = new Date('2026-11-14T12:00:00Z');
for (let day = 0; day < 7; day += 1) {
  const createdAt = new Date(NOW.getTime() - day * 24 * 3600_000).toISOString();
  const mode = day % 2 === 0 ? 'relay' : 'lan';
  await db.query(
    `INSERT INTO transfers
       (id, code, sender_id, mode, status, lan_only, files, total_bytes, transferred_bytes, counterpart_label, created_at, expires_at)
     VALUES ($1, $2, $3, $4::"TransferMode", 'completed', false, $5::jsonb, $6, $6, '测试', $7, $8)`,
    [
      `t${day}`,
      `code${day}aa`,
      day % 3 === 0 ? 'u2' : 'u1',
      mode,
      JSON.stringify([
        { name: `季度报告-${day}.pdf`, size: 1024, mime: 'application/pdf' },
        { name: `photo-${day}.jpg`, size: 2048, mime: 'image/jpeg' },
      ]),
      3072,
      createdAt,
      mode === 'relay' ? new Date(NOW.getTime() + 6 * 3600_000).toISOString() : null,
    ],
  );
}

console.log('\n▸ JSONB 文件名搜索（prisma.ts: search 里的 $queryRaw）');
{
  // 与仓储层完全一致的 SQL
  const hits = await db.query(
    `SELECT id FROM transfers
     WHERE EXISTS (
       SELECT 1 FROM jsonb_array_elements(files) AS f
       WHERE f->>'name' ILIKE $1
     )
     LIMIT 500`,
    ['%季度报告%'],
  );
  check('能跑通（语法有效）', Array.isArray(hits.rows));
  check('命中全部 7 条带「季度报告」的记录', hits.rows.length === 7, `实际 ${hits.rows.length}`);

  const miss = await db.query(
    `SELECT id FROM transfers
     WHERE EXISTS (
       SELECT 1 FROM jsonb_array_elements(files) AS f
       WHERE f->>'name' ILIKE $1
     )
     LIMIT 500`,
    ['%不存在的文件名%'],
  );
  check('搜不到时返回空数组', miss.rows.length === 0, `实际 ${miss.rows.length}`);

  const caseInsensitive = await db.query(
    `SELECT id FROM transfers
     WHERE EXISTS (
       SELECT 1 FROM jsonb_array_elements(files) AS f
       WHERE f->>'name' ILIKE $1
     )
     LIMIT 500`,
    ['%PHOTO-1.JPG%'],
  );
  check('大小写不敏感（ILIKE）', caseInsensitive.rows.length === 1, `实际 ${caseInsensitive.rows.length}`);
}

console.log('\n▸ 按天切桶（prisma.ts: overview 里的 $queryRaw）');
{
  const weekAgo = new Date(NOW.getTime() - 7 * 24 * 3600_000).toISOString();
  const daily = await db.query(
    `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS date,
            count(*)::int AS transfers,
            count(*) FILTER (WHERE mode = 'relay')::int AS relay,
            count(*) FILTER (WHERE mode = 'lan')::int AS lan
     FROM transfers
     WHERE created_at >= $1
     GROUP BY 1
     ORDER BY 1`,
    [weekAgo],
  );

  check('能跑通（date_trunc + FILTER 语法有效）', Array.isArray(daily.rows));
  check('返回 7 个日期桶', daily.rows.length === 7, `实际 ${daily.rows.length}`);
  check(
    'date 是 YYYY-MM-DD 字符串',
    /^\d{4}-\d{2}-\d{2}$/.test(String(daily.rows[0]?.date)),
    String(daily.rows[0]?.date),
  );
  check(
    '日期升序',
    daily.rows.every((r, i) => i === 0 || String(daily.rows[i - 1].date) < String(r.date)),
  );

  const sum = daily.rows.reduce((acc, r) => acc + Number(r.transfers), 0);
  check('各天之和 = 总记录数', sum === 7, `实际 ${sum}`);
  check(
    'relay + lan 之和 = transfers（FILTER 未漏算）',
    daily.rows.every((r) => Number(r.relay) + Number(r.lan) === Number(r.transfers)),
    JSON.stringify(daily.rows[0]),
  );
  check(
    'count(*)::int 是 number 而非 BigInt 字符串',
    typeof daily.rows[0]?.transfers === 'number',
    typeof daily.rows[0]?.transfers,
  );
}

console.log('\n▸ 中转占用聚合（groupBy + _sum 的等价 SQL）');
{
  const holding = await db.query(
    `SELECT sender_id, SUM(total_bytes)::text AS relay_bytes
     FROM transfers
     WHERE mode = 'relay'
       AND status NOT IN ('expired', 'canceled', 'failed')
       AND expires_at > $1
     GROUP BY sender_id
     ORDER BY SUM(total_bytes) DESC`,
    [NOW.toISOString()],
  );
  check('聚合可执行', Array.isArray(holding.rows));
  check('含发送方分组', holding.rows.length >= 1, JSON.stringify(holding.rows));
  check(
    '按占用降序',
    holding.rows.every((r, i) =>
      i === 0 ? true : Number(holding.rows[i - 1].relay_bytes) >= Number(r.relay_bytes),
    ),
  );
  // BigInt 在 PG 里是 numeric/text，转 number 前必须显式处理，这里确认不会变成 NaN
  const total = holding.rows.reduce((acc, r) => acc + Number(r.relay_bytes), 0);
  check('字节数可转 number（不会 NaN）', Number.isFinite(total) && total > 0, String(total));
}

console.log('\n▸ 已过期记录不进占用');
{
  // 造一条已过期的中转：它不该出现在上面的聚合里
  await db.query(
    `INSERT INTO transfers
       (id, code, sender_id, mode, status, lan_only, files, total_bytes, transferred_bytes, counterpart_label, created_at, expires_at)
     VALUES ('t-exp', 'expired1', 'u1', 'relay', 'expired', false,
       '[{"name":"old.bin","size":10,"mime":"x"}]'::jsonb, 999999, 0, '测试',
       $1, $2)`,
    [new Date(NOW.getTime() - 10 * 3600_000).toISOString(), new Date(NOW.getTime() - 3600_000).toISOString()],
  );

  const after = await db.query(
    `SELECT SUM(total_bytes)::text AS relay_bytes
     FROM transfers
     WHERE mode = 'relay'
       AND status NOT IN ('expired', 'canceled', 'failed')
       AND expires_at > $1`,
    [NOW.toISOString()],
  );
  check('过期记录不计入占用', Number(after.rows[0]?.relay_bytes) < 999999, String(after.rows[0]?.relay_bytes));
}

await db.close();

console.log('\n' + '─'.repeat(46));
console.log(`后台 SQL：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
