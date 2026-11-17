-- Web Push 浏览器订阅。
--
-- 纯建表，不改写任何既有数据。
-- 订阅归属登录发送方——匿名收件人没有账号，无法订阅，这是产品上的固有限制：
-- 取件回执（对方已下载）与到期提醒（快销毁了）都发给能收到通知的那一端。
CREATE TABLE "push_subscriptions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    -- endpoint 是推送服务给的唯一 URL，本身即幂等键，故设唯一约束。
    "endpoint" TEXT NOT NULL,
    -- p256dh / auth 是加密推送载荷用的客户端密钥，服务端只存不解读。
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "device_label" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions"("user_id");

ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
