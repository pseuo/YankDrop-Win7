-- 组织空间（NEW-6）+ 本地持久化审计事件（NEW-3）+ 传输幂等键 / 来源 IP（NEW-2 / NEW-5）。
-- 三件事都发生在「已有数据、已在跑」的库上，全部是加列 / 建表 / 加索引，
-- 不改写任何既有行的语义；新增列全部可空或带默认值。

-- ─────────────────────────────────────────────────────────────
-- 1) 组织空间
-- ─────────────────────────────────────────────────────────────
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    -- 组织在途中转上限（字节）；NULL = 不设组织级上限
    "max_relay_bytes" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,
    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- slug 唯一：它是将来在链接 / 界面里指名空间的短标识
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

CREATE TABLE "organization_members" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    -- 'owner' | 'member'。库存 string：角色集合将来可能扩，不必先迁枚举
    "role" TEXT NOT NULL DEFAULT 'member',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "organization_members_pkey" PRIMARY KEY ("id")
);

-- 一个人在同一组织里只有一条成员关系
CREATE UNIQUE INDEX "organization_members_org_id_user_id_key"
  ON "organization_members"("org_id", "user_id");
-- 「我在哪些空间」按 user 反查
CREATE INDEX "organization_members_user_id_idx" ON "organization_members"("user_id");

-- 组织删除时成员关系随之消失；传输记录保留（SetNull：空间没了，传输还是个人的）
ALTER TABLE "organization_members"
  ADD CONSTRAINT "organization_members_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "organization_members"
  ADD CONSTRAINT "organization_members_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────
-- 2) 本地持久化审计事件
-- ─────────────────────────────────────────────────────────────
CREATE TABLE "audit_events" (
    -- id 与投递用 eventId 一致，两边可对账；重复 append 靠主键冲突被静默跳过
    "id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    -- 已脱敏的载荷快照（与投递用 payload 完全一致，不可变）
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- 审计页按「类型 + 时间」翻页是这个表唯一的查询形状
CREATE INDEX "audit_events_event_type_created_at_idx" ON "audit_events"("event_type", "created_at");
-- 保留期清理按 createdAt 扫
CREATE INDEX "audit_events_created_at_idx" ON "audit_events"("created_at");

-- ─────────────────────────────────────────────────────────────
-- 3) 传输表：来源 IP / 组织归属 / 幂等键
-- ─────────────────────────────────────────────────────────────

-- 发送方来源地址（服务端观察值）。按 IP 的中转日额度与滥用归因用
ALTER TABLE "transfers" ADD COLUMN "sender_ip" TEXT;
-- 组织空间归属；NULL = 个人传输。组织被删时传输保留（置空）
ALTER TABLE "transfers" ADD COLUMN "org_id" TEXT;
-- 创建幂等键（Idempotency-Key）。唯一约束保证并发重试只产生一条记录
ALTER TABLE "transfers" ADD COLUMN "idempotency_key" TEXT;

-- 幂等键唯一：重试路径按它找回已创建的记录
CREATE UNIQUE INDEX "transfers_idempotency_key_key" ON "transfers"("idempotency_key");
-- 组织空间的列表与组织级配额聚合
CREATE INDEX "transfers_org_id_created_at_idx" ON "transfers"("org_id", "created_at");
-- 按 IP 的日额度聚合（按天扫今天的记录）
CREATE INDEX "transfers_sender_ip_created_at_idx" ON "transfers"("sender_ip", "created_at");

-- 组织删除时传输保留，org_id 置空（传输本身是个人数据，不随空间消失）
ALTER TABLE "transfers"
  ADD CONSTRAINT "transfers_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
