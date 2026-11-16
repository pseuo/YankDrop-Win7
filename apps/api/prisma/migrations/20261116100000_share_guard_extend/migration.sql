-- U6 链接第二道保护 + U3 续期留痕
--
-- 两条设计取舍：
--
-- 1. **提取码存哈希，不存明文**。
--    提取码只有 4–12 位，明文落库等于「看得到这张表就看得到所有受保护链接的钥匙」。
--    它与接收码的保护模型不同：接收码靠不可猜测（32^8），提取码的意义恰恰是
--    「链接被人看到了也打不开」，所以它必须是可验证但不回显的凭证。
--
-- 2. **max_downloads 可空，且只在创建时写入**。
--    null = 不限（内部同事互传的默认）。不允许事后补锁：
--    链接已经发出去了，突然变成需要验证 / 限次，对方只会以为文件坏了。
--
-- 3. **extended_count 是配额审计字段**。
--    续期 = 延长服务器的占用时长。不记录次数的话，「谁在靠续期把中转当网盘」
--    这件事在后台就完全看不见。
--
-- 全部字段可空或带默认值，回滚直接 DROP COLUMN 即可，不动存量数据。

ALTER TABLE "transfers" ADD COLUMN "pin_hash" TEXT;
ALTER TABLE "transfers" ADD COLUMN "max_downloads" INTEGER;
ALTER TABLE "transfers" ADD COLUMN "notified_at" TIMESTAMP(3);
ALTER TABLE "transfers" ADD COLUMN "extended_count" INTEGER NOT NULL DEFAULT 0;

-- 到期提醒巡检要捞出「快到期但还没提醒过」的记录。
-- 部分索引：绝大部分行的 notified_at 最终都会非空，全表索引在这里浪费空间。
CREATE INDEX "transfers_notified_at_idx" ON "transfers"("notified_at")
  WHERE "notified_at" IS NULL;
