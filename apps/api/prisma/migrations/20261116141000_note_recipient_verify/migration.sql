-- 发件备注（A2）+ 定向链接（A1）+ 端到端校验汇总（A4）
--
-- 三个功能共用一次迁移，因为它们都只是「给 transfers 补一列」，互不干扰。
--
-- 取舍写在这里，因为下次改这几列时不用重新推一遍：

-- 1) note：发件备注，可空。
--    与 counterpart_label 的区别是「谁写的」：
--    counterpart_label 是机器生成的对端标签（「ASUS-ROG（同网）」），是审计字段；
--    note 是用户写的一句话（「这是第三版，覆盖上一版」）。
--    不合并的理由：一旦让用户往审计字段里写自由文本，后台按对端检索立刻失效。
--    NOT NULL 会给存量行填一个空串，那和「没留言」在语义上没区别，
--    但会让「有没有留言」这个判断从 `IS NOT NULL` 退化成 `<> ''` —— 多一处能写错的地方。
ALTER TABLE "transfers" ADD COLUMN "note" VARCHAR(200);

-- 2) recipient_only：定向链接开关，默认 false。
--    默认必须落在安全的一侧（这里是「不改变既有行为」的一侧）：
--    规格的硬承诺是「零安装接收：接收方打开链接就能收」，
--    升级后若有任何一条老链接突然要求登录，那个承诺就当场破了。
ALTER TABLE "transfers" ADD COLUMN "recipient_only" BOOLEAN NOT NULL DEFAULT false;

-- 3) verify：两侧的逐文件 sha256 与结论，JSONB 可空。
--    null = 本次没有校验记录（直传未做校验 / 中转根本不走这套）。
--    界面必须能区分「null」「skipped」「verified」，因此不做任何默认值填充：
--    给个 `{}` 或 false 会把「没做」伪装成「做了但失败」。
ALTER TABLE "transfers" ADD COLUMN "verify" JSONB;

-- 后台按「哪些是定向链接」筛选要用到；定向是少数，用部分索引即可
CREATE INDEX "transfers_recipient_only_idx" ON "transfers"("recipient_only")
  WHERE "recipient_only" = true;

-- 定向链接的准入判定要按收件邮箱查（谁能取这条），且它天然稀疏
CREATE INDEX "transfers_recipient_email_idx" ON "transfers"("recipient_email")
  WHERE "recipient_email" IS NOT NULL;

-- 常用收件人（A5）：按「发送方 + 收件邮箱」聚合历史。
-- 这条查询每次打开发送页都会跑，必须下推到 SQL；没有索引就是一次全表扫。
-- 用 (sender_id, recipient_email, created_at) 的复合索引，让「本人最近发给谁」
-- 变成一次索引范围扫描而不是排序全表。
CREATE INDEX "transfers_sender_recipient_created_idx"
  ON "transfers"("sender_id", "recipient_email", "created_at" DESC);

-- 回滚：DROP COLUMN 三列与三个索引即可，不动任何既有数据。
