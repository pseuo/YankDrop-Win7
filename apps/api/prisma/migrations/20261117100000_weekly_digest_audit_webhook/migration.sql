-- 用量周报 + 审计日志外送（webhook）共用一次迁移。
-- 两件事都挂在「已经有数据、已经在跑」的库上，因此**全部是加列/建表**，
-- 不改写任何既有行的语义。

-- ─────────────────────────────────────────────────────────────
-- 1) 用量周报订阅
-- ─────────────────────────────────────────────────────────────
--
-- 默认 true 而不是 false：
-- 周报是「用得越多越有用」的东西，默认关闭等于没人会主动打开它，
-- 而这个功能的全部价值就是被看到。退订只需一次点击（设置页一个开关），
-- 因此默认开不构成骚扰 —— 与营销邮件的默认值判断正好相反。
ALTER TABLE "users"
  ADD COLUMN "weekly_digest_enabled" BOOLEAN NOT NULL DEFAULT true;

-- null = 从未发过。
--
-- 判重口径是「本周是否已经发过」，而不是「距上次多久」：
-- 用时间间隔判断会在服务停机一天后补发时错位（隔了 8 天就再发一封，
-- 于是同一自然周收到两封，而报表内容几乎一样）。
ALTER TABLE "users"
  ADD COLUMN "weekly_digest_sent_at" TIMESTAMP(3);

-- 调度器每轮捞「订阅中 且 本周还没发过」的账号。
-- 部分索引只覆盖订阅者：绝大多数库会长期只有一小部分人不退订，
-- 但把条件写进索引可以让「关掉周报的人」完全不参与这条扫描。
CREATE INDEX "users_weekly_digest_pending_idx"
  ON "users"("weekly_digest_sent_at")
  WHERE "weekly_digest_enabled" = true;

-- ─────────────────────────────────────────────────────────────
-- 2) 审计日志外送（webhook）
-- ─────────────────────────────────────────────────────────────
--
-- 为什么配置要落库而不是走环境变量：企业客户会同时接多个下游
-- （SIEM / 内部告警 / 合规归档），各自订阅的事件集不同、独立启停、独立排障。
-- 环境变量表达不了「多条 + 各自状态」。
CREATE TABLE "audit_webhooks" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    -- 逗号分隔的事件类型。
    -- 用 TEXT 而不是 Postgres enum：新增事件类型不必再来一次迁移，
    -- 而「库里出现未知值」在这里是可容忍的（只跳过它，不必炸整条配置）。
    "events" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    -- 签名密钥**明文**。
    --
    -- 与 personal_access_tokens 只存哈希不同，这里必须可逆：
    -- PAT 是「调用方出示、服务端比哈希」，而 webhook 的 HMAC 签名是
    -- 服务端自己算出来的，没有明文算不出来。风险由三条约束控制：
    -- ① 只能后台管理员创建；② 读接口永不返回它；③ 删除重建即轮换。
    "secret" TEXT NOT NULL,
    -- 明文片段（whsec_a1b2…），仅界面辨认
    "secret_hint" TEXT NOT NULL,
    "last_delivery_at" TIMESTAMP(3),
    "last_delivery_ok" BOOLEAN,
    "last_delivery_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "audit_webhooks_pkey" PRIMARY KEY ("id")
);

-- 投递器每轮都要问「有哪些启用的订阅」，量极小但频次高
CREATE INDEX "audit_webhooks_enabled_idx" ON "audit_webhooks"("enabled");

-- outbox 表：让「事件已发生」与「下游已收到」解耦。
--
-- 为什么一定要有它，而不是在业务请求里直接 POST：
-- 下游 SIEM 超时 10 秒是常态（它在跑批量导入），而这条路径上站着的是
-- 用户点击「发送」的那个请求。把 webhook 放进请求里等于让第三方的
-- 性能问题变成我们的发送失败。
CREATE TABLE "audit_deliveries" (
    "id" TEXT NOT NULL,
    "webhook_id" TEXT NOT NULL,
    -- 幂等键：同一事件重投时不变，接收方据此去重。
    -- 网络重试必然带来重复投递，不给幂等键等于把去重推给每一个接收方。
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    -- 事件载荷快照（已脱敏）。
    --
    -- 存快照而不是重试时现查：重试可能发生在几小时后，那时光转记录
    -- 可能已被清理（6 小时生命周期），现查会得到「事件内容变了」。
    -- 载荷一旦发出就必须不可变。
    "payload" JSONB NOT NULL,
    -- 'pending' | 'delivered' | 'failed' | 'dead'
    -- failed = 这次失败但还会重试；dead = 重试用尽，进死信等人工处理
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    -- 下次尝试时刻。未到点的 pending 不会被调度器捞走
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "response_status" INTEGER,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_attempt_at" TIMESTAMP(3),

    CONSTRAINT "audit_deliveries_pkey" PRIMARY KEY ("id")
);

-- 调度器唯一的查询形状：status='pending' AND next_attempt_at <= now()
CREATE INDEX "audit_deliveries_status_next_attempt_at_idx"
  ON "audit_deliveries"("status", "next_attempt_at");

-- 后台「这条 webhook 的投递历史」按时间倒序翻页
CREATE INDEX "audit_deliveries_webhook_id_created_at_idx"
  ON "audit_deliveries"("webhook_id", "created_at" DESC);

-- 同一事件可能投给多个 webhook，按 eventId 关联查「这个事件投给了谁」
CREATE INDEX "audit_deliveries_event_id_idx" ON "audit_deliveries"("event_id");

ALTER TABLE "audit_deliveries"
  ADD CONSTRAINT "audit_deliveries_webhook_id_fkey"
  FOREIGN KEY ("webhook_id") REFERENCES "audit_webhooks"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- 回滚：两处互相独立。
--   1) DROP TABLE audit_deliveries; DROP TABLE audit_webhooks;
--   2) DROP INDEX users_weekly_digest_pending_idx;
--      ALTER TABLE users DROP COLUMN weekly_digest_sent_at, DROP COLUMN weekly_digest_enabled;
-- 既有数据一个字节都没有被改写（新增列都有默认值或允许 NULL）。
