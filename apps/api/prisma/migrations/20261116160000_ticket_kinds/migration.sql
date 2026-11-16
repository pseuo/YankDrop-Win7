-- 票据三分类（举报 / 反馈 / 申诉）
--
-- 三处取舍，都是「为什么不拆表」的直接推论：
--
-- 1. **kind 默认 'report'，NOT NULL。**
--    迁移前所有记录都是举报，回填成唯一正确的值；
--    默认值取 'report' 而不是让存量行留 NULL，是因为后台筛选
--    （kind = 'feedback'）用 NULL 永远匹配不到，那些行会从三个分组里同时消失。
--
-- 2. **appeal_of_id 不加外键。**
--    申诉是对「那次处置」的复议，它必须能活过原举报所在传输的彻底删除。
--    加外键级联会把申诉一起删掉 —— 恰好删掉了用户唯一的救济记录；
--    加外键限制（RESTRICT）又会让传输删除失败。两条路都错，所以只存 id。
--
-- 3. **索引按 (kind, status, created_at)。**
--    后台最常用的查询是「待处理的举报」或「待处理的申诉」，
--    旧的 (status, created_at) 在 kind 过滤后仍要扫掉另外两类。
--    旧索引保留：不带 kind 的「全部待处理」查询还在用它。
--
-- 回滚：两列都可 DROP COLUMN，不动任何既有数据
--       （kind 的回填值随列一起消失，不污染其他列）。

ALTER TABLE "transfer_reports" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'report';
ALTER TABLE "transfer_reports" ADD COLUMN "appeal_of_id" TEXT;

-- 存量行显式回填一次：DEFAULT 只对「之后插入的行」生效，
-- 已在表里的行虽然会拿到默认值，但这里写明意图，
-- 避免以后有人改 DEFAULT 时误以为历史数据也跟着变了。
UPDATE "transfer_reports" SET "kind" = 'report' WHERE "kind" IS NULL OR "kind" = '';

CREATE INDEX "transfer_reports_kind_status_created_at_idx"
  ON "transfer_reports"("kind", "status", "created_at");
