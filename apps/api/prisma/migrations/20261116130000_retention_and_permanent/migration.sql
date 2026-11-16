-- 上传保留期（时长档位）+ 后台授予的「永久保存」特权 + 单次续约
--
-- 三条设计取舍，都写在这里，因为它们是同一件事的三个面：
--
-- 1. **retention_hours 可空，null 表示「没有保留档」。**
--    不用 0 代替 null：0 在几乎所有比较里都是「最小/无」，
--    一旦有人写 `if (retentionHours > 0)` 就会把这类记录当成非法数据。
--    注意「是不是永久」**不能**由它推断 —— 见下面 permanent 一列的说明。
--
-- 2. **存量行回填 6。**
--    迁移之前所有中转记录都是 6 小时档（当时只有这一档），
--    回填 6 让界面上的「当初选了哪一档」与事实一致。
--    只回填 expires_at 非空的行：没有到期时刻的（直传 / 局域网房间）保持 NULL，
--    因为它们本来就「没有保留期这个维度」，凭空写 6 会在界面上显示一个不存在的档位。
--
-- 3. **can_upload_permanent 默认 false（NOT NULL）。**
--    永久保存等于无限期占用服务器，必须是后台显式授予的特权。
--    默认值取安全的一侧：升级后不会有人突然获得永久上传能力。
--
-- 回滚：三列都可直接 DROP COLUMN，不动任何既有数据
--        （回填进 retention_hours 的 6 会随列一起消失，不污染其他列）。

ALTER TABLE "transfers" ADD COLUMN "retention_hours" INTEGER;

UPDATE "transfers"
SET "retention_hours" = 6
WHERE "expires_at" IS NOT NULL AND "retention_hours" IS NULL;

-- permanent：建单时用户是否明确选择了「永久保存」
--
-- 为什么不复用 retention_hours IS NULL 表达同一个意思：
-- 直传（以及历史上所有直传记录）本来就没有到期时刻，retention_hours 也是 NULL。
-- 两种 NULL 必须区分开，因为直传打洞失败要降级为中转，那时得知道
-- 「该补 6 小时，还是本来就该永不过期」：
-- 认错一次，要么让文件永远占着磁盘，要么让用户以为一直在的文件突然消失。
-- 存量行全部回填 false——迁移之前根本没有永久这个选项。
ALTER TABLE "transfers" ADD COLUMN "permanent" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "users" ADD COLUMN "can_upload_permanent" BOOLEAN NOT NULL DEFAULT false;

-- 后台按「谁被授予了永久权限」筛选要用到；数据量小但会随注册增长
CREATE INDEX "users_can_upload_permanent_idx" ON "users"("can_upload_permanent")
  WHERE "can_upload_permanent" = true;

-- 永久记录不进过期索引，也不按时间清理；但后台要能一次列出「谁在长期占用」
CREATE INDEX "transfers_permanent_idx" ON "transfers"("permanent")
  WHERE "permanent" = true;
