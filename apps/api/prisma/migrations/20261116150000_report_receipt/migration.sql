-- 举报处置回执（A3）：记录「这封信发过没有」。
--
-- 为什么单独一列，而不是复用 resolved_at：
-- 后台处置是**可改判**的（open → reviewing → resolved，也可能 resolved → rejected）。
-- resolved_at 每次都会跟着变，用它判断「回执发过没有」会在第二次改判时重复发信，
-- 而重复发信对举报人来说就是「你们到底处理了没有」——比不发更糟。
--
-- 默认 NULL = 从没发过。存量举报一律 NULL：
-- 它们在被处置时本来就没有回执，回填一个时间等于凭空承诺「已经通知过你」。
ALTER TABLE "transfer_reports" ADD COLUMN "receipt_notified_at" TIMESTAMP(3);

-- 巡检/后台查「已处置但还没发回执」的记录要用到；天然稀疏，用部分索引
CREATE INDEX "transfer_reports_receipt_pending_idx" ON "transfer_reports"("receipt_notified_at")
  WHERE "receipt_notified_at" IS NULL;

-- 回滚：DROP COLUMN 即可，不动任何既有数据。
