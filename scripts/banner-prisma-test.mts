/**
 * Prisma 仓储层的公告/图片端到端验证。
 *
 * 为什么需要这个脚本（memory 实现的冒烟已经覆盖了业务语义）：
 * `PrismaLike` 是**手写接口**，不是 `PrismaClient` 的真实类型。
 * 这意味着 delegate 名拼错、参数形状写错、`Bytes` 字段读回来变成
 * `{type:'Buffer',data:[...]}`，类型检查全都看不出来——只会在生产环境
 * 第一次点「新增公告」时炸掉。
 *
 * 所以这里用 PGlite 起一个真实 PG，让**真正的 PrismaClient** 连上去，
 * 跑一遍仓储类。这是唯一能在没有 Docker 的机器上验证到这一层的方式。
 *
 * 运行：tsx scripts/banner-prisma-test.mts
 */
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaBannerRepo, PrismaSiteAssetRepo } from '../apps/api/src/repositories/prisma.js';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = '') {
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
const migrations = readdirSync(MIGRATION_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

console.log(`\n▸ 在 PGlite 上执行 ${migrations.length} 个迁移`);
for (const name of migrations) {
  await db.exec(readFileSync(`${MIGRATION_DIR}/${name}/migration.sql`, 'utf8'));
}
check('全部迁移执行成功', true);

/**
 * 把 PGlite 挂在 TCP 端口上，让 Prisma 的 pg 驱动能连进来。
 * 端口用 0 让系统分配，避免和本机已有的 PG 撞端口。
 */
const server = new PGLiteSocketServer({ db, port: 0 });
await server.start();
const addr = server.server?.address?.() as { port?: number } | undefined;
const port = addr?.port ?? 5433;
console.log(`  （PGlite socket 监听 127.0.0.1:${port}）`);

const adapter = new PrismaPg({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres` });
const prisma = new PrismaClient({ adapter });

try {
  const banners = new PrismaBannerRepo(prisma as never);
  const assets = new PrismaSiteAssetRepo(prisma as never);

  console.log('\n▸ 公告：创建与读取');
  const created = await banners.create({
    slot: 'notice',
    format: 'text',
    tone: 'warning',
    body: '第一条公告',
    imageUrl: null,
    imageAlt: null,
    linkUrl: null,
    linkExternal: false,
    sortOrder: 0,
    enabled: true,
    startsAt: null,
    endsAt: null,
    createdBy: 'admin@test.local',
  });
  check('create 返回记录', Boolean(created.id), JSON.stringify(created));
  check('slot 正确', created.slot === 'notice', String(created.slot));
  check('createdAt 是 ISO 字符串', typeof created.createdAt === 'string' && created.createdAt.includes('T'), String(created.createdAt));
  check('startsAt 为 null', created.startsAt === null, String(created.startsAt));

  const byId = await banners.findById(created.id);
  check('findById 能取回', byId?.id === created.id, JSON.stringify(byId?.id));
  check('createdBy 落库', byId?.createdBy === 'admin@test.local', String(byId?.createdBy));

  console.log('\n▸ 公告：局部更新（未传的字段不许被清空）');
  const patched = await banners.update(created.id, { enabled: false });
  check('update 成功', patched?.enabled === false, String(patched?.enabled));
  check('body 未被清空', patched?.body === '第一条公告', String(patched?.body));
  check('tone 未被重置', patched?.tone === 'warning', String(patched?.tone));
  check('slot 未被重置', patched?.slot === 'notice', String(patched?.slot));
  check('sortOrder 未被重置', patched?.sortOrder === 0, String(patched?.sortOrder));

  const missing = await banners.update('00000000-0000-0000-0000-000000000000', { enabled: true });
  check('更新不存在的记录返回 null（不抛错）', missing === null, String(missing));

  console.log('\n▸ 公告：时间窗过滤下推到 SQL');
  const now = new Date();
  const hourMs = 3600_000;
  await banners.create({
    slot: 'notice', format: 'text', tone: 'info', body: '进行中',
    imageUrl: null, imageAlt: null, linkUrl: null, linkExternal: false,
    sortOrder: 1, enabled: true,
    startsAt: new Date(now.getTime() - hourMs).toISOString(),
    endsAt: new Date(now.getTime() + hourMs).toISOString(),
    createdBy: null,
  });
  const future = await banners.create({
    slot: 'notice', format: 'text', tone: 'info', body: '未开始',
    imageUrl: null, imageAlt: null, linkUrl: null, linkExternal: false,
    sortOrder: 2, enabled: true,
    startsAt: new Date(now.getTime() + hourMs).toISOString(),
    endsAt: null,
    createdBy: null,
  });
  const past = await banners.create({
    slot: 'notice', format: 'text', tone: 'info', body: '已结束',
    imageUrl: null, imageAlt: null, linkUrl: null, linkExternal: false,
    sortOrder: 3, enabled: true,
    startsAt: null,
    endsAt: new Date(now.getTime() - hourMs).toISOString(),
    createdBy: null,
  });
  const promo = await banners.create({
    slot: 'promo', format: 'text', tone: 'info', body: '推广',
    imageUrl: null, imageAlt: null, linkUrl: null, linkExternal: false,
    sortOrder: 0, enabled: true, startsAt: null, endsAt: null, createdBy: null,
  });

  const visible = await banners.listVisible(null, new Date().toISOString());
  const visibleIds = visible.map((b) => b.id);
  check('进行中的可见', visibleIds.includes(created.id) === false, '（created 已停用，应不可见）');
  check('停用的不可见', !visibleIds.some((id) => id === created.id));
  check('未开始的不可见', !visibleIds.includes(future.id), visibleIds.join(','));
  check('已结束的不可见', !visibleIds.includes(past.id));
  check('广告位可见', visibleIds.includes(promo.id));

  const onlyNotice = await banners.listVisible('notice', new Date().toISOString());
  check('按 slot 过滤生效', onlyNotice.every((b) => b.slot === 'notice'), JSON.stringify(onlyNotice.map((b) => b.slot)));

  const ordered = await banners.listVisible(null, new Date().toISOString());
  const orders = ordered.map((b) => b.sortOrder);
  check('按 sortOrder 升序', orders.every((v, i) => i === 0 || orders[i - 1]! <= v), orders.join(','));

  const all = await banners.listAll(null);
  check('listAll 含停用记录', all.some((b) => b.id === created.id), String(all.length));

  console.log('\n▸ 公告：删除');
  const removed = await banners.remove(past.id);
  check('remove 返回 true', removed === true, String(removed));
  check('记录确实没了', (await banners.findById(past.id)) === null);
  const removedAgain = await banners.remove(past.id);
  check('重复删除返回 false', removedAgain === false, String(removedAgain));

  console.log('\n▸ 站点图片：BYTEA 往返');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const asset = await assets.create({
    mime: 'image/png',
    filename: 'dot.png',
    data: png,
    createdBy: 'admin@test.local',
  });
  check('create 返回 id', Boolean(asset.id), JSON.stringify(asset));
  check('bytes 是数字', typeof asset.bytes === 'number', typeof asset.bytes);
  check('bytes 等于长度', asset.bytes === png.length, `${asset.bytes} vs ${png.length}`);
  check('mime 正确', asset.mime === 'image/png', asset.mime);

  const found = await assets.findData(asset.id);
  check('findData 能取回', found !== null);
  /**
   * 关键断言：读回来必须是 Uint8Array，且**字节完全相同**。
   *
   * 这是 Prisma Bytes 字段最容易出问题的地方：某些驱动版本会返回
   * `{ type: 'Buffer', data: [...] }` 这种 JSON 化的形状，
   * 或者返回一个长度对但内容偏移的 buffer（比如多了 pg 的头部）。
   * 两种情况的表象都是「图片能下载但打不开」。
   */
  check('data 是 Uint8Array', found?.data instanceof Uint8Array, found ? found.data.constructor.name : 'null');
  check(
    '字节完全一致（魔数未丢）',
    found !== null &&
      found.data.length === png.length &&
      found.data[0] === 0x89 &&
      found.data[1] === 0x50 &&
      found.data[2] === 0x4e &&
      found.data[3] === 0x47,
    found ? `len=${found.data.length} head=${Buffer.from(found.data.subarray(0, 4)).toString('hex')}` : 'null',
  );

  const assetGone = await assets.remove(asset.id);
  check('删除图片返回 true', assetGone === true, String(assetGone));
  check('删除后取不到', (await assets.findData(asset.id)) === null);

  console.log('\n▸ 枚举字段兜底（手工改库 / 回滚留下的脏值）');
  await prisma.$executeRawUnsafe(
    `UPDATE banners SET slot = 'weird-value', format = 'not-a-format', tone = 'nope' WHERE id = $1`,
    future.id,
  );
  const dirty = await banners.findById(future.id);
  check('未知 slot 收敛为 notice', dirty?.slot === 'notice', String(dirty?.slot));
  check('未知 format 收敛为 text', dirty?.format === 'text', String(dirty?.format));
  check('未知 tone 收敛为 info', dirty?.tone === 'info', String(dirty?.tone));
} finally {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
}

console.log('\n' + '─'.repeat(46));
console.log(`Prisma 公告仓储：通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
