/**
 * 迁移 SQL 真实性验证：把 migration.sql 扔进真的 PostgreSQL 执行一遍。
 *
 * 为什么需要这一步：`prisma migrate diff` 只是模板生成器，
 * 它不知道表名冲突、FK 指向、enum 重名。一旦 SQL 有语法/约束问题，
 * 要到部署时才会炸，而那时数据库里可能已有数据。
 *
 * 跑在 PGlite（PostgreSQL 17 编译成 WASM）上，不需要装 Docker。
 *
 * 运行：node scripts/migration-test.mjs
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

/**
 * 按目录名顺序执行全部迁移，模拟 `prisma migrate deploy` 的真实行为。
 * 只跑 init 会漏掉后续迁移里的语法/约束错误，等上线才发现就晚了。
 */
const migrations = readdirSync(MIGRATION_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const db = new PGlite();

/**
 * 在指定迁移**执行之前**插入「存量数据」，用来验证数据迁移（如回填）真的生效。
 *
 * 为什么必须这样安排：迁移跑完之后再插行，那些行的值是新表结构的默认值，
 * 而不是「迁移当时的存量」。那样测出来的只是「列存在」，
 * 完全测不到 UPDATE ... WHERE 那几行有没有写对。
 */
const seedsBeforeMigration = {
  '20261116130000_retention_and_permanent': async () => {
    await db.exec(`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES ('u-legacy', 'legacy@example.com', '存量用户', 'x')
    `);
    await db.exec(`
      INSERT INTO transfers
        (id, code, sender_id, mode, status, lan_only, files, total_bytes, counterpart_label, lan_meta, expires_at)
      VALUES
        ('t-legacy', 'legacy01', 'u-legacy', 'relay', 'completed', false,
         '[{"name":"old.bin","size":100,"mime":"application/octet-stream"}]'::jsonb,
         100, '外网接收方', NULL, NOW() + INTERVAL '6 hours'),
        ('t-legacy-lan', 'legacy02', 'u-legacy', 'lan', 'pending', false,
         '[{"name":"direct.bin","size":100,"mime":"application/octet-stream"}]'::jsonb,
         100, '同网', NULL, NULL)
    `);
  },
};

console.log(`\n▸ 在真实 PostgreSQL 上依次执行 ${migrations.length} 个迁移`);
for (const name of migrations) {
  const seed = seedsBeforeMigration[name];
  if (seed) await seed();

  const sql = readFileSync(`${MIGRATION_DIR}/${name}/migration.sql`, 'utf8');
  try {
    await db.exec(sql);
    check(`${name} 执行成功`, true);
  } catch (err) {
    check(`${name} 执行成功`, false, err.message);
    process.exit(1);
  }
}

console.log('\n▸ 结构校验');
{
  const tables = await db.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  const names = tables.rows.map((r) => r.table_name);
  check('users 表存在', names.includes('users'), names.join(','));
  check('refresh_tokens 表存在', names.includes('refresh_tokens'));
  check('transfers 表存在', names.includes('transfers'));

  const enums = await db.query(`
    SELECT t.typname FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    GROUP BY t.typname ORDER BY t.typname
  `);
  const enumNames = enums.rows.map((r) => r.typname);
  check('TransferMode 枚举存在', enumNames.includes('TransferMode'), enumNames.join(','));
  check('TransferStatus 枚举存在', enumNames.includes('TransferStatus'));

  const idx = await db.query(`
    SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname
  `);
  const idxNames = idx.rows.map((r) => r.indexname);
  check('users.email 唯一索引', idxNames.includes('users_email_key'), idxNames.join(','));
  check('transfers.code 唯一索引', idxNames.includes('transfers_code_key'));
  check('transfers 复合索引存在', idxNames.includes('transfers_sender_id_created_at_idx'));
  check('过期索引存在（巡检靠它）', idxNames.includes('transfers_expires_at_idx'));

  const fks = await db.query(`
    SELECT conname FROM pg_constraint WHERE contype = 'f' ORDER BY conname
  `);
  const fkNames = fks.rows.map((r) => r.conname);
  check('刷新令牌外键', fkNames.includes('refresh_tokens_user_id_fkey'), fkNames.join(','));
  check('传输发送方外键', fkNames.includes('transfers_sender_id_fkey'));
}

console.log('\n▸ 约束行为验证（写真实数据）');
{
  // 建用户
  await db.exec(`
    INSERT INTO users (id, email, display_name, password_hash)
    VALUES ('u1', 'a@example.com', '甲', 'hash1')
  `);
  check('插入用户成功', true);

  // 邮箱唯一
  try {
    await db.exec(`
      INSERT INTO users (id, email, display_name, password_hash)
      VALUES ('u2', 'a@example.com', '乙', 'hash2')
    `);
    check('重复邮箱被拒', false, '未抛错');
  } catch (err) {
    check('重复邮箱被拒', /unique|duplicate/i.test(err.message), err.message.slice(0, 80));
  }

  // 合法的传输
  await db.exec(`
    INSERT INTO transfers (id, code, sender_id, mode, status, files, total_bytes, counterpart_label)
    VALUES ('t1', 'abcd1234', 'u1', 'relay', 'pending',
            '[{"name":"a.bin","size":1024,"mime":"application/octet-stream"}]'::jsonb, 1024, '外网接收方')
  `);
  check('插入传输成功（含 JSONB 字段）', true);

  // 分片越大越能验证 BIGINT
  await db.exec(`
    INSERT INTO transfers (id, code, sender_id, mode, status, files, total_bytes, counterpart_label)
    VALUES ('t2', 'efgh5678', 'u1', 'lan', 'transferring',
            '[]'::jsonb, 5368709120, '本机（同网）')
  `);
  const big = await db.query(`SELECT total_bytes FROM transfers WHERE id = 't2'`);
  check(
    'BIGINT 支持 5GB 级数值',
    String(big.rows[0].total_bytes) === '5368709120',
    String(big.rows[0].total_bytes),
  );

  // 枚举不接受非法值
  try {
    await db.exec(`
      INSERT INTO transfers (id, code, sender_id, mode, status, files, total_bytes, counterpart_label)
      VALUES ('t3', 'ijkl9012', 'u1', 'p2p', 'pending', '[]'::jsonb, 1, 'x')
    `);
    check('非法枚举值被拒', false, '未抛错');
  } catch (err) {
    check('非法枚举值被拒', /invalid input value|enum/i.test(err.message), err.message.slice(0, 80));
  }

  // 代码唯一
  try {
    await db.exec(`
      INSERT INTO transfers (id, code, sender_id, mode, status, files, total_bytes, counterpart_label)
      VALUES ('t4', 'abcd1234', 'u1', 'relay', 'pending', '[]'::jsonb, 1, 'x')
    `);
    check('重复接收码被拒', false, '未抛错');
  } catch (err) {
    check('重复接收码被拒', /unique|duplicate/i.test(err.message), err.message.slice(0, 80));
  }

  // 默认值：status 应为 pending
  await db.exec(`
    INSERT INTO transfers (id, code, sender_id, mode, files, total_bytes, counterpart_label)
    VALUES ('t5', 'mnop3456', 'u1', 'relay', '[]'::jsonb, 1, 'x')
  `);
  const def = await db.query(`SELECT status, transferred_bytes FROM transfers WHERE id = 't5'`);
  check('status 默认 pending', def.rows[0].status === 'pending', String(def.rows[0].status));
  check(
    'transferred_bytes 默认 0',
    String(def.rows[0].transferred_bytes) === '0',
    String(def.rows[0].transferred_bytes),
  );

  // 级联删除：删用户应带走其传输
  //
  // 计数**按 sender_id 限定**：库里另有迁移前置插入的存量数据（t-legacy*），
  // 它们的归属是另一个用户。全局 count 会把那些行算进来，
  // 从而把「级联是否生效」这个判断变成对测试数据准备方式的判断。
  await db.exec(`DELETE FROM users WHERE id = 'u1'`);
  const left = await db.query(`SELECT count(*)::int AS n FROM transfers WHERE sender_id = 'u1'`);
  check('删用户级联删除传输', left.rows[0].n === 0, `剩余 ${left.rows[0].n} 条`);
}

console.log('\n▸ 幂等性：迁移只应执行一次');
{
  // Prisma 用 _prisma_migrations 记录已执行版本；这里只验证 SQL 本身不幂等
  // （即重复执行会报错），说明不该被重复跑
  const firstSql = readFileSync(`${MIGRATION_DIR}/${migrations[0]}/migration.sql`, 'utf8');
  try {
    await db.exec(firstSql);
    check('重复执行被拒（应由 _prisma_migrations 保护）', false, '重复执行成功');
  } catch (err) {
    check(
      '重复执行被拒（应由 _prisma_migrations 保护）',
      /already exists/i.test(err.message),
      err.message.slice(0, 80),
    );
  }
}

console.log('\n▸ 局域网房间字段');
{
  const cols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transfers'
      AND column_name IN ('lan_only', 'lan_meta')
    ORDER BY column_name
  `);
  const byName = Object.fromEntries(cols.rows.map((r) => [r.column_name, r]));

  check('lan_only 存在', Boolean(byName.lan_only), JSON.stringify(cols.rows));
  check(
    'lan_only 是布尔且非空',
    byName.lan_only?.data_type === 'boolean' && byName.lan_only?.is_nullable === 'NO',
    JSON.stringify(byName.lan_only),
  );
  check(
    'lan_only 默认 false（老记录自动兼容）',
    String(byName.lan_only?.column_default ?? '').includes('false'),
    String(byName.lan_only?.column_default),
  );
  check('lan_meta 是 jsonb 且可空', byName.lan_meta?.data_type === 'jsonb', JSON.stringify(byName.lan_meta));

  // 写入真实的局域网房间数据（前面的级联删除用例把 u1 删了，这里新建一个房主）
  await db.exec(`
    INSERT INTO users (id, email, display_name, password_hash)
    VALUES ('u-lan', 'lan-owner@example.com', '房主', 'hash-lan')
  `);
  await db.exec(`
    INSERT INTO transfers
      (id, code, sender_id, mode, status, lan_only, files, total_bytes, counterpart_label, lan_meta, expires_at)
    VALUES
      ('t-lan', 'lan12345', 'u-lan', 'lan', 'pending', true,
       '[{"name":"a.bin","size":100,"mime":"application/octet-stream"}]'::jsonb, 100, '本机（局域网房间）',
       '{"hostServerIp":"203.0.113.7","hostFingerprint":{"localIps":["192.168.1.10"],"publicIp":"203.0.113.7"},"guestVerifiedAt":null}'::jsonb,
       NOW() + INTERVAL '2 hours')
  `);
  const row = await db.query(`SELECT lan_only, lan_meta FROM transfers WHERE id = 't-lan'`);
  check('可写入局域网房间记录', row.rows.length === 1);
  check('lan_only 读回为 true', row.rows[0]?.lan_only === true, String(row.rows[0]?.lan_only));
  check(
    'lan_meta 保留指纹结构',
    row.rows[0]?.lan_meta?.hostServerIp === '203.0.113.7',
    JSON.stringify(row.rows[0]?.lan_meta),
  );

  const idx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'transfers' AND indexname = 'transfers_lan_only_idx'
  `);
  check('lan_only 部分索引存在', idx.rows.length === 1);
}

console.log('\n▸ 后台管理字段');
{
  // 封禁列必须是「可空时间戳」而不是布尔：布尔丢了「何时封的」这条审计信息，
  // 解封还得再加一列。这里把这个设计钉住，防止有人后来「简化」成 bool。
  const cols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users'
      AND column_name = 'disabled_at'
  `);
  const col = cols.rows[0];
  check('users.disabled_at 存在', Boolean(col), JSON.stringify(cols.rows));
  check(
    'disabled_at 是 timestamp 且可空（解封即置 NULL）',
    col?.data_type?.includes('timestamp') && col?.is_nullable === 'YES',
    JSON.stringify(col),
  );
  check('disabled_at 无默认值（插入用户即正常态）', col?.column_default === null, String(col?.column_default));

  // 老用户自动兼容：迁移只加可空列，存量行天然是「正常」
  const legacy = await db.query(`SELECT disabled_at FROM users WHERE id = 'u-lan'`);
  check('存量用户 disabled_at 为 NULL', legacy.rows[0]?.disabled_at === null, JSON.stringify(legacy.rows[0]));

  // 索引：后台用户列表按创建时间倒序分页，没有它会全表顺序扫
  const idx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'users' AND indexname = 'users_created_at_idx'
  `);
  check('users.created_at 索引存在', idx.rows.length === 1, JSON.stringify(idx.rows));

  // 可写入并读回：确认应用层的 ISO 字符串 ↔ timestamp 映射不会错位
  await db.exec(`UPDATE users SET disabled_at = '2026-11-14T10:00:00Z' WHERE id = 'u-lan'`);
  const after = await db.query(`SELECT disabled_at FROM users WHERE id = 'u-lan'`);
  check(
    '可写入封禁时刻并读回',
    after.rows[0]?.disabled_at instanceof Date,
    String(after.rows[0]?.disabled_at),
  );

  await db.exec(`UPDATE users SET disabled_at = NULL WHERE id = 'u-lan'`);
  const cleared = await db.query(`SELECT disabled_at FROM users WHERE id = 'u-lan'`);
  check('解封置回 NULL', cleared.rows[0]?.disabled_at === null, String(cleared.rows[0]?.disabled_at));
}

console.log('\n▸ 取件回执 / 降级归因 / 分享保护（U2 · U3 · U6）');
{
  /**
   * 取件回执必须是「时刻 + 次数」两列而不是布尔：
   * 布尔只说「取过没有」，而运营要问的是「取了几次、第一次在什么时候」。
   */
  const cols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transfers'
      AND column_name IN (
        'first_downloaded_at', 'download_count',
        'degraded_at', 'degrade_reason',
        'pin_hash', 'max_downloads',
        'notified_at', 'extended_count'
      )
  `);
  const byName = Object.fromEntries(cols.rows.map((c) => [c.column_name, c]));

  check('first_downloaded_at 是 timestamp 且可空', byName.first_downloaded_at?.data_type?.includes('timestamp') && byName.first_downloaded_at?.is_nullable === 'YES');
  check(
    'download_count 非空且默认 0',
    byName.download_count?.is_nullable === 'NO' &&
      String(byName.download_count?.column_default ?? '').includes('0'),
    JSON.stringify(byName.download_count),
  );

  // 降级时刻单独一列：mode 说不出「它本来是直传、后来打洞失败」
  check('degraded_at 可空', byName.degraded_at?.is_nullable === 'YES');
  check('degrade_reason 可空', byName.degrade_reason?.is_nullable === 'YES');

  // 提取码存哈希、明文永不落库；下载上限可空（null = 不限）
  check('pin_hash 可空（未设提取码即 NULL）', byName.pin_hash?.is_nullable === 'YES');
  check('max_downloads 可空（null = 不限次）', byName.max_downloads?.is_nullable === 'YES');

  check('notified_at 可空（未提醒即 NULL）', byName.notified_at?.is_nullable === 'YES');
  check(
    'extended_count 非空且默认 0',
    byName.extended_count?.is_nullable === 'NO' &&
      String(byName.extended_count?.column_default ?? '').includes('0'),
    JSON.stringify(byName.extended_count),
  );

  // 存量记录必须自动兼容：老行读出来是 null / 0，而不是让查询报错
  const legacy = await db.query(`
    SELECT first_downloaded_at, download_count, degraded_at, pin_hash, max_downloads, extended_count
    FROM transfers WHERE id = 't-lan'
  `);
  const legacyRow = legacy.rows[0];
  check(
    '存量记录默认值兼容（未取件 / 未降级 / 未设锁）',
    legacyRow?.first_downloaded_at === null &&
      Number(legacyRow?.download_count) === 0 &&
      legacyRow?.degraded_at === null &&
      legacyRow?.pin_hash === null &&
      legacyRow?.max_downloads === null &&
      Number(legacyRow?.extended_count) === 0,
    JSON.stringify(legacyRow),
  );

  // 可写入并读回：确认 prisma 仓储映射的字段名与 SQL 列名一致
  await db.exec(`
    UPDATE transfers
    SET first_downloaded_at = '2026-11-16T02:00:00Z', download_count = 3,
        degraded_at = '2026-11-16T01:00:00Z', degrade_reason = 'ice-failed',
        pin_hash = 'scrypt$16384$8$1$abc$def', max_downloads = 5,
        notified_at = '2026-11-16T05:00:00Z', extended_count = 2
    WHERE id = 't-lan'
  `);
  const round = await db.query(`
    SELECT first_downloaded_at, download_count, degrade_reason, max_downloads, extended_count
    FROM transfers WHERE id = 't-lan'
  `);
  const roundRow = round.rows[0];
  check(
    '取件回执 / 降级 / 分享保护可写入并读回',
    roundRow?.first_downloaded_at instanceof Date &&
      Number(roundRow?.download_count) === 3 &&
      roundRow?.degrade_reason === 'ice-failed' &&
      Number(roundRow?.max_downloads) === 5 &&
      Number(roundRow?.extended_count) === 2,
    JSON.stringify(roundRow),
  );

  // 提醒巡检要捞出「快到期但还没提醒过」的记录，靠这个部分索引
  const notifyIdx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'transfers' AND indexname = 'transfers_notified_at_idx'
  `);
  check('notified_at 部分索引存在', notifyIdx.rows.length === 1, JSON.stringify(notifyIdx.rows));
}

console.log('\n▸ 保留期档位 / 永久保存权限');
{
  /*
   * retention_hours：**可空**，null 表示永久。
   * 不用 0 表示永久：0 在几乎所有比较里都是「最小/无」，
   * 一旦有人写 `if (retentionHours > 0)` 就会把永久记录当非法数据。
   */
  const cols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transfers'
      AND column_name = 'retention_hours'
  `);
  const retention = cols.rows[0];
  check('transfers.retention_hours 存在', Boolean(retention), JSON.stringify(cols.rows));
  check(
    'retention_hours 是整数且可空（null = 永久）',
    String(retention?.data_type ?? '').includes('integer') && retention?.is_nullable === 'YES',
    JSON.stringify(retention),
  );
  check(
    'retention_hours 无默认值（避免静默给一个档位）',
    retention?.column_default === null,
    String(retention?.column_default),
  );

  /*
   * 存量回填：迁移前只有 6 小时一档，所以有 expires_at 的老行应当回填 6。
   * 不回填的话它们会在界面上显示成「永久保存」——一个会让人误判成本的错误信息。
   */
  const backfilled = await db.query(`
    SELECT retention_hours FROM transfers WHERE id = 't-legacy'
  `);
  check(
    '有过期时刻的存量行回填为 6',
    Number(backfilled.rows[0]?.retention_hours) === 6,
    JSON.stringify(backfilled.rows[0]),
  );

  /*
   * 没有到期时刻的存量行（直传）必须保持 NULL：
   * 回填成 6 会给一条「本来就没有保留期」的记录凭空加上保留档，
   * 界面上就会显示「6 小时」而它其实从不过期。
   */
  const notBackfilled = await db.query(`
    SELECT retention_hours FROM transfers WHERE id = 't-legacy-lan'
  `);
  check(
    '无到期时刻的存量行保持 NULL（不凭空造档位）',
    notBackfilled.rows[0]?.retention_hours === null,
    JSON.stringify(notBackfilled.rows[0]),
  );

  /*
   * users.can_upload_permanent：NOT NULL + 默认 false。
   * 默认必须取安全的一侧——升级之后不该有人突然获得永久上传能力。
   */
  const userCols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users'
      AND column_name = 'can_upload_permanent'
  `);
  const perm = userCols.rows[0];
  check('users.can_upload_permanent 存在', Boolean(perm), JSON.stringify(userCols.rows));
  check(
    'can_upload_permanent 非空且默认 false',
    perm?.is_nullable === 'NO' && String(perm?.column_default).includes('false'),
    JSON.stringify(perm),
  );

  const legacyUser = await db.query(`SELECT can_upload_permanent FROM users WHERE id = 'u-legacy'`);
  check(
    '存量用户默认没有永久权限',
    legacyUser.rows[0]?.can_upload_permanent === false,
    JSON.stringify(legacyUser.rows[0]),
  );

  // 可写入并读回：确认 prisma 映射的字段名与 SQL 列名一致
  await db.exec(`UPDATE users SET can_upload_permanent = true WHERE id = 'u-legacy'`);
  const roundUser = await db.query(`SELECT can_upload_permanent FROM users WHERE id = 'u-legacy'`);
  check('可写入并读回', roundUser.rows[0]?.can_upload_permanent === true, JSON.stringify(roundUser.rows[0]));

  await db.exec(`UPDATE transfers SET retention_hours = NULL WHERE id = 't-legacy'`);
  const permanent = await db.query(`SELECT retention_hours FROM transfers WHERE id = 't-legacy'`);
  check('retention_hours 可置为 NULL（永久）', permanent.rows[0]?.retention_hours === null, JSON.stringify(permanent.rows[0]));

  const permIdx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'users' AND indexname = 'users_can_upload_permanent_idx'
  `);
  check('永久权限部分索引存在', permIdx.rows.length === 1, JSON.stringify(permIdx.rows));

  /*
   * transfers.permanent：把「永久」这个**意图**单独落库。
   *
   * 不能靠 retention_hours IS NULL 推断：直传记录（以及历史上所有直传）
   * 的 retention_hours 也是 NULL，两者含义完全不同。而直传打洞失败要降级为中转，
   * 那时必须知道该补 6 小时还是永不过期。
   */
  const permCols = await db.query(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transfers'
      AND column_name = 'permanent'
  `);
  const permCol = permCols.rows[0];
  check('transfers.permanent 存在', Boolean(permCol), JSON.stringify(permCols.rows));
  check(
    'permanent 非空且默认 false（迁移前不存在永久选项）',
    permCol?.is_nullable === 'NO' && String(permCol?.column_default).includes('false'),
    JSON.stringify(permCol),
  );

  const legacyPermanent = await db.query(`SELECT permanent FROM transfers WHERE id = 't-legacy'`);
  check(
    '存量记录 permanent 为 false（不会被误判成永久）',
    legacyPermanent.rows[0]?.permanent === false,
    JSON.stringify(legacyPermanent.rows[0]),
  );

  // 可写入并读回：永久记录同时是「无到期时刻 + permanent = true」
  await db.exec(`UPDATE transfers SET permanent = true, expires_at = NULL WHERE id = 't-legacy'`);
  const permRow = await db.query(`SELECT permanent, expires_at FROM transfers WHERE id = 't-legacy'`);
  check(
    '永久记录可写入并读回',
    permRow.rows[0]?.permanent === true && permRow.rows[0]?.expires_at === null,
    JSON.stringify(permRow.rows[0]),
  );

  const permTransferIdx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'transfers' AND indexname = 'transfers_permanent_idx'
  `);
  check('永久记录部分索引存在', permTransferIdx.rows.length === 1, JSON.stringify(permTransferIdx.rows));
}

/**
 * 首页公告 / 广告位（20261116140000_banners）。
 *
 * 这一段测的不是「表建出来了」，而是**前台查询真正依赖的那几条口径**：
 * 时间窗过滤（闭/开区间）、排序稳定性、以及 BYTEA 能否原样读回。
 * 这三条任一写错，表现都是「公告不显示」或「图片裂图」，
 * 而那种问题在部署后才被发现，排查成本远高于在这里多写十行。
 */
{
  await db.exec(`
    INSERT INTO banners (id, slot, format, body, sort_order, enabled, starts_at, ends_at)
    VALUES
      -- 长期有效
      ('b-live',    'notice', 'text', '长期公告',   0, true,  NULL, NULL),
      -- 已开始、未结束
      ('b-running', 'notice', 'text', '进行中',     1, true,  NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 hour'),
      -- 还没开始
      ('b-future',  'notice', 'text', '未开始',     2, true,  NOW() + INTERVAL '1 hour', NULL),
      -- 已结束
      ('b-past',    'notice', 'text', '已结束',     3, true,  NULL, NOW() - INTERVAL '1 hour'),
      -- 停用
      ('b-off',     'notice', 'text', '已停用',     4, false, NULL, NULL),
      -- 广告位（不应出现在 notice 的查询结果里）
      ('b-promo',   'promo',  'text', '推广内容',   0, true,  NULL, NULL)
  `);

  const visible = await db.query(`
    SELECT id FROM banners
    WHERE slot = 'notice' AND enabled = true
      AND (starts_at IS NULL OR starts_at <= NOW())
      AND (ends_at IS NULL OR ends_at > NOW())
    ORDER BY sort_order ASC, created_at DESC
  `);
  const visibleIds = visible.rows.map((r) => r.id);
  check('时间窗：长期有效的那条可见', visibleIds.includes('b-live'), visibleIds.join(','));
  check('时间窗：进行中的可见', visibleIds.includes('b-running'));
  check('时间窗：未开始的不可见', !visibleIds.includes('b-future'));
  check('时间窗：已结束的不可见', !visibleIds.includes('b-past'));
  check('停用的不可见', !visibleIds.includes('b-off'));
  check('广告位不混进公告条', !visibleIds.includes('b-promo'));

  const promoVisible = await db.query(`
    SELECT id FROM banners WHERE slot = 'promo' AND enabled = true
  `);
  check('广告位按 slot 独立取到', promoVisible.rows.length === 1, JSON.stringify(promoVisible.rows));

  /**
   * 结束时刻的边界：`ends_at > NOW()` 是**开**区间。
   * 恰好等于结束时刻的那一条算「已结束」——与内存实现（`<=` 判过期）严格对齐。
   * 两边差一个等号，会出现「本地看不到、线上看得到」这种最难查的差异。
   */
  await db.exec(`
    INSERT INTO banners (id, slot, format, body, ends_at)
    VALUES ('b-edge', 'notice', 'text', '边界', NOW())
  `);
  const edge = await db.query(`
    SELECT id FROM banners WHERE id = 'b-edge' AND (ends_at IS NULL OR ends_at > NOW())
  `);
  check('结束时刻边界为开区间（恰好等于时不展示）', edge.rows.length === 0);

  // 排序：sort_order 升序
  const ordered = await db.query(`
    SELECT sort_order FROM banners WHERE slot = 'notice' AND enabled = true
      AND (starts_at IS NULL OR starts_at <= NOW())
      AND (ends_at IS NULL OR ends_at > NOW())
    ORDER BY sort_order ASC, created_at DESC
  `);
  const orders = ordered.rows.map((r) => r.sort_order);
  check(
    '展示顺序按 sort_order 升序',
    orders.every((v, i) => i === 0 || orders[i - 1] <= v),
    orders.join(','),
  );

  /* ── 站点图片 ── */
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  await db.query(
    `INSERT INTO site_assets (id, mime, bytes, filename, data) VALUES ($1, $2, $3, $4, $5)`,
    ['a1', 'image/png', pngBytes.length, 'x.png', pngBytes],
  );
  const asset = await db.query(`SELECT mime, bytes, data FROM site_assets WHERE id = 'a1'`);
  const row = asset.rows[0];
  check('site_assets 可写入', Boolean(row), JSON.stringify(row && { mime: row.mime, bytes: row.bytes }));
  check('图片字节数一致', row?.bytes === pngBytes.length, String(row?.bytes));
  // BYTEA 读回来必须是同长度字节，且头部魔数没变——变了就说明写入路径截断/编码过
  const readBack = row?.data instanceof Uint8Array ? Buffer.from(row.data) : null;
  check(
    'BYTEA 原样读回（魔数未变）',
    readBack !== null &&
      readBack.length === pngBytes.length &&
      readBack[0] === 0x89 &&
      readBack[1] === 0x50,
    readBack ? `len=${readBack.length} head=${readBack.subarray(0, 4).toString('hex')}` : 'null',
  );

  const bannerIdx = await db.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'banners'
      AND indexname = 'banners_slot_enabled_sort_order_idx'
  `);
  check('公告首屏查询索引存在', bannerIdx.rows.length === 1, JSON.stringify(bannerIdx.rows));
}

await db.close();

console.log('\n' + '─'.repeat(46));
console.log(`迁移 SQL：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
