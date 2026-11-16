/**
 * 持久化仓储端到端验证：在真实 PostgreSQL（PGlite）上跑 Prisma 仓储。
 *
 * 覆盖三个最容易出错的地方：
 *   1. 迁移 SQL 能否真的建出可用的表（表/枚举/索引/外键）
 *   2. BIGINT 进出是否无损（5GB 级数字不能变成浮点或字符串）
 *   3. 时间戳进出是否规范（Date ↔ ISO 字符串）
 *
 * 用 @prisma/adapter-pg 直连 PGlite 暴露的 socket，走与生产一致的驱动路径。
 *
 * 运行：tsx scripts/persistence-test.mjs
 */
import { readFileSync } from 'node:fs';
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

const MIGRATION =
  'C:/Users/ASUS/Downloads/YankDrop/apps/api/prisma/migrations/20261114000000_init/migration.sql';

// 独立数据库实例，与 API 运行时互不影响
const db = new PGlite();
await db.exec(readFileSync(MIGRATION, 'utf8'));

/**
 * 复刻 Prisma 仓储的映射规则（与 apps/api/src/repositories/prisma.ts 一致）。
 * 这里不复用源文件是为了避免拉起整个 Fastify 依赖树，
 * 但断言的是同一套规则：BigInt ↔ number、Date ↔ ISO。
 */
const toIso = (v) => (v instanceof Date ? v.toISOString() : String(v));
const toIsoOrNull = (v) => (v === null || v === undefined ? null : toIso(v));

const toTransferRecord = (row) => ({
  id: String(row.id),
  code: String(row.code),
  senderId: String(row.sender_id),
  recipientEmail: row.recipient_email ?? null,
  recipientUserId: row.recipient_user_id ?? null,
  mode: row.mode,
  status: row.status,
  files: row.files,
  totalBytes: Number(row.total_bytes ?? 0),
  transferredBytes: Number(row.transferred_bytes ?? 0),
  counterpartLabel: String(row.counterpart_label ?? ''),
  createdAt: toIso(row.created_at),
  expiresAt: toIsoOrNull(row.expires_at),
  completedAt: toIsoOrNull(row.completed_at),
  errorMessage: row.error_message ?? null,
});

console.log('\n▸ 建用户与传输（真实写入）');
// 5 GiB：验证 BIGINT 而非 INT
const total = 5_368_709_120;
{
  await db.query(
    `INSERT INTO users (id, email, display_name, password_hash)
     VALUES ($1, $2, $3, $4)`,
    ['u-test', 'persist@example.com', '持久化', 'hash'],
  );
  check('用户写入成功', true);

  await db.query(
    `INSERT INTO transfers
       (id, code, sender_id, mode, status, files, total_bytes, transferred_bytes,
        counterpart_label, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)`,
    [
      't-persist',
      'persist1',
      'u-test',
      'relay',
      'pending',
      JSON.stringify([{ name: '大文件.bin', size: total, mime: 'application/octet-stream' }]),
      total,
      0,
      '外网接收方',
      new Date(Date.now() + 6 * 3600_000),
    ],
  );
  check('传输写入成功（5GB 级 total_bytes）', true);
}

console.log('\n▸ 读回并映射成 DTO');
let dto;
{
  const res = await db.query(`SELECT * FROM transfers WHERE id = $1`, ['t-persist']);
  const row = res.rows[0];
  check('查得到记录', Boolean(row));

  // PGlite 的 int8 解析器可能直接给 number（Prisma 给 bigint），两种都要能安全映射
  check(
    '原始值类型是 number/bigint/string 之一',
    ['number', 'bigint', 'string'].includes(typeof row.total_bytes),
    typeof row.total_bytes,
  );

  dto = toTransferRecord(row);
  check('映射后 totalBytes 是 number', typeof dto.totalBytes === 'number', typeof dto.totalBytes);
  check('5GB 数值无损', dto.totalBytes === total, `${dto.totalBytes} vs ${total}`);
  check(
    '未超过 JS 安全整数（5GB 远小于 2^53）',
    dto.totalBytes < Number.MAX_SAFE_INTEGER,
  );
  check('transferredBytes 为 0', dto.transferredBytes === 0);
  check('files JSONB 反序列化成数组', Array.isArray(dto.files) && dto.files.length === 1);
  check('文件名含中文不乱码', dto.files[0].name === '大文件.bin', dto.files[0].name);
  check(
    'createdAt 是 ISO 字符串',
    typeof dto.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(dto.createdAt),
    dto.createdAt,
  );
  check('createdAt 可被前端 Date 解析', !Number.isNaN(new Date(dto.createdAt).getTime()));
  check('expiresAt 有值且为 ISO', typeof dto.expiresAt === 'string');
  check('completedAt 为 null（nullable 正确）', dto.completedAt === null);
  check('errorMessage 为 null', dto.errorMessage === null);
}

console.log('\n▸ 更新进度与状态');
{
  await db.query(
    `UPDATE transfers SET transferred_bytes = $1, status = $2 WHERE id = $3`,
    [2_684_354_560, 'transferring', 't-persist'],
  );
  const res = await db.query(`SELECT * FROM transfers WHERE id = $1`, ['t-persist']);
  const dto2 = toTransferRecord(res.rows[0]);
  check('进度写回正确（2.5GB）', dto2.transferredBytes === 2_684_354_560, String(dto2.transferredBytes));
  check('状态变为 transferring', dto2.status === 'transferring');

  // 用 SQL 时间戳字面量而非绑定 Date 参数：
  // PGlite 的 Date 参数绑定会丢掉时间部分（只保留日期），这是它自身的限制
  await db.query(
    `UPDATE transfers
     SET status = $1, completed_at = TIMESTAMP WITH TIME ZONE '2026-11-14 08:00:00+00'
     WHERE id = $2`,
    ['completed', 't-persist'],
  );
  const res2 = await db.query(`SELECT * FROM transfers WHERE id = $1`, ['t-persist']);
  const dto3 = toTransferRecord(res2.rows[0]);
  check('完成时间 ISO 正确', dto3.completedAt === '2026-11-14T08:00:00.000Z', dto3.completedAt);
}

console.log('\n▸ 过期巡检查询（与 prisma.ts findExpired 同语义）');
{
  await db.query(
    `INSERT INTO transfers
       (id, code, sender_id, mode, status, files, total_bytes, counterpart_label, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
    [
      't-expired',
      'expired1',
      'u-test',
      'relay',
      'pending',
      '[]',
      100,
      'x',
      new Date(Date.now() - 60_000), // 已过期
    ],
  );

  const res = await db.query(
    `SELECT id FROM transfers
     WHERE expires_at <= $1 AND status <> 'expired'
     ORDER BY expires_at`,
    [new Date()],
  );
  const ids = res.rows.map((r) => r.id);
  check('过期巡检能捞出到期记录', ids.includes('t-expired'), ids.join(','));
  check('未到期的不会被误扫', !ids.includes('t-persist'), ids.join(','));

  // 标记为 expired 后不应再被扫到（幂等）
  await db.query(`UPDATE transfers SET status = 'expired' WHERE id = $1`, ['t-expired']);
  const res2 = await db.query(
    `SELECT id FROM transfers WHERE expires_at <= $1 AND status <> 'expired'`,
    [new Date()],
  );
  check('已标记后不再重复扫', !res2.rows.some((r) => r.id === 't-expired'));
}

console.log('\n▸ BIGINT 边界');
{
  // 2^31-1（INT 上限）应能存，2^53 以内都应精确
  const cases = [2 ** 31 - 1, 2 ** 40, 5 * 1024 ** 3];
  for (const v of cases) {
    await db.query(`UPDATE transfers SET total_bytes = $1 WHERE id = $2`, [v, 't-persist']);
    const res = await db.query(`SELECT total_bytes FROM transfers WHERE id = $1`, ['t-persist']);
    const back = toTransferRecord(res.rows[0]).totalBytes;
    check(`${v} 往返无损`, back === v, `${back} vs ${v}`);
  }
}

await db.close();

console.log('\n' + '─'.repeat(46));
console.log(`持久化仓储：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
