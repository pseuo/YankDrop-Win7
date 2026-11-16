-- O1 漏斗 / O2 触达 / O4 合规：一次迁移带起全部新结构
--
-- 三条设计取舍，写在这里而不是留给下一个人猜：
--
-- 1. **取件回执用「时刻 + 次数」两列，不用布尔**。
--    布尔只说「取过没有」，而运营真正要问的是「取了几次、第一次在什么时候」。
--    多标签页并发下载时，次数还能暴露出「同一条链接被多人拉」的异常。
--
-- 2. **降级时刻单独一列，不用 mode 反推**。
--    mode 只能告诉你「现在是中转」，说不出「它本来是直传、后来打洞失败」。
--    而「打洞失败降级率」这个指标恰恰只能由后者算出来——这是「省服务器钱」的health。
--
-- 3. **举报表冗余存 transfer_code**。
--    文件 6 小时销毁、传输记录也可能被清理，但举报是合规证据，必须能独立追溯。
--
-- 全部字段可空或带默认值，回滚时直接 DROP 即可，不动存量数据。

-- ── transfers：取件回执 ──────────────────────────────
ALTER TABLE "transfers" ADD COLUMN "first_downloaded_at" TIMESTAMP(3);
ALTER TABLE "transfers" ADD COLUMN "download_count" INTEGER NOT NULL DEFAULT 0;

-- ── transfers：打洞失败降级 ──────────────────────────
ALTER TABLE "transfers" ADD COLUMN "degraded_at" TIMESTAMP(3);
ALTER TABLE "transfers" ADD COLUMN "degrade_reason" TEXT;

-- 漏斗按 (mode, created_at) 切桶；已有索引是 (sender_id, created_at)，前缀不同，不能复用
CREATE INDEX "transfers_mode_created_at_idx" ON "transfers"("mode", "created_at");
-- 降级率统计要能快速捞出「曾降级」的子集
CREATE INDEX "transfers_degraded_at_idx" ON "transfers"("degraded_at") WHERE "degraded_at" IS NOT NULL;
-- 取件率统计要能快速捞出「已取件」的子集
CREATE INDEX "transfers_first_downloaded_at_idx" ON "transfers"("first_downloaded_at")
  WHERE "first_downloaded_at" IS NOT NULL;

-- ── 内容举报 ────────────────────────────────────────
CREATE TABLE "transfer_reports" (
    "id" TEXT NOT NULL,
    "transfer_id" TEXT NOT NULL,
    "transfer_code" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "detail" TEXT,
    "contact_email" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "transfer_reports_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "transfer_reports_status_created_at_idx" ON "transfer_reports"("status", "created_at");
CREATE INDEX "transfer_reports_transfer_id_idx" ON "transfer_reports"("transfer_id");

ALTER TABLE "transfer_reports"
  ADD CONSTRAINT "transfer_reports_transfer_id_fkey"
  FOREIGN KEY ("transfer_id") REFERENCES "transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── 密码重置令牌 ────────────────────────────────────
-- 只存哈希：数据库被读走也换不出可用的重置链接。
CREATE TABLE "password_reset_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");
CREATE INDEX "password_reset_tokens_user_id_idx" ON "password_reset_tokens"("user_id");
CREATE INDEX "password_reset_tokens_expires_at_idx" ON "password_reset_tokens"("expires_at");

ALTER TABLE "password_reset_tokens"
  ADD CONSTRAINT "password_reset_tokens_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── 邀请码 ──────────────────────────────────────────
-- max_uses 可为 NULL（内部通用码），used_count 与它配合判断剩余次数。
CREATE TABLE "invites" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "email" TEXT,
    "max_uses" INTEGER,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invites_code_key" ON "invites"("code");
CREATE INDEX "invites_email_idx" ON "invites"("email");
CREATE INDEX "invites_created_at_idx" ON "invites"("created_at");
