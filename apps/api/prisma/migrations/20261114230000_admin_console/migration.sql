-- 后台管理：用户封禁字段
--
-- 为什么是「封禁时刻」而不是布尔：
-- 1. 布尔缺一条信息——什么时候封的、封了多久，审计里常被追问；
-- 2. 解封就是把这一列置回 NULL，语义天然可逆，不需要第二列；
-- 3. 与 created_at 同一套时间语义，报表里直接算「封禁时长」。
--
-- 索引：后台用户列表按创建时间倒序分页，顺序扫描不能落在全表上。

ALTER TABLE "users" ADD COLUMN "disabled_at" TIMESTAMP(3);
CREATE INDEX "users_created_at_idx" ON "users"("created_at");
