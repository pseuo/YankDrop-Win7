-- 局域网房间：新增 lan_only 与 lan_meta
--
-- 为什么不用新表：房间就是一条 Transfer 记录，复用接收码、状态机与过期清理，
-- 只是多了一个「禁止中转」的硬约束（lan_only = true 时服务端拒绝降级）。

ALTER TABLE "transfers" ADD COLUMN "lan_only" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "transfers" ADD COLUMN "lan_meta" JSONB;

-- 房间按 code 查、按 expires_at 扫，都是已有索引覆盖的访问模式；
-- 这里只补一个「只查局域网房间」的部分索引，避免与中转记录混扫。
CREATE INDEX "transfers_lan_only_idx" ON "transfers"("lan_only") WHERE "lan_only" = true;
