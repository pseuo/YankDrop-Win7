-- 新入口 / 新形态三件事共用一次迁移：
--   1) 文本快传（transfers.kind + transfers.text）
--   2) 个人访问令牌（personal_access_tokens）
--   3) 设备在场（device_presence）
--
-- 三处取舍都写在下面，因为它们是「为什么不能更简单」的直接答案：

-- ─────────────────────────────────────────────────────────────
-- 1) 文本快传
-- ─────────────────────────────────────────────────────────────
--
-- kind 默认 'file' 且 NOT NULL：存量记录全部是文件，回填成唯一正确的值。
-- 让存量行留 NULL 的话，`kind = 'text'` 与 `kind = 'file'` 两种筛选
-- 都匹配不到它们，那些记录会从两个分组里同时消失。
ALTER TABLE "transfers" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'file';

-- text 可空：只有 kind='text' 才有值。
-- 不做 NOT NULL DEFAULT ''，因为「空串」会被误读成「传了一段空白」，
-- 而 NULL 明确表达「这个维度不适用」——两者在收件页上的文案完全不同。
ALTER TABLE "transfers" ADD COLUMN "text" TEXT;

-- 后台要能按「文本 / 文件」分开看（文本走的是另一条成本曲线：
-- 它不占磁盘带宽，但会把 body 塞进元数据接口）。文本是少数，用部分索引。
CREATE INDEX "transfers_kind_text_idx" ON "transfers"("kind")
  WHERE "kind" = 'text';

-- ─────────────────────────────────────────────────────────────
-- 2) 个人访问令牌
-- ─────────────────────────────────────────────────────────────
--
-- 只存哈希：与 refresh_tokens / password_reset_tokens 同一套思路。
-- 库泄露时攻击者得到的是一堆 sha256，而不是一堆可直接使用的钥匙。
--
-- scopes 存逗号分隔字符串而不是 text[]：只有三个固定取值，
-- 数组类型要额外处理一遍序列化，而它换来的查询能力一次都用不上。
CREATE TABLE "personal_access_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    -- 明文前缀片段（ydp_a1b2…9f3c），仅用于界面上辨认「这是哪一把」
    "hint" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    -- null = 不过期。给常驻 NAS / CI 用：强制 90 天轮换的
    -- 最终结果一定是「把长令牌贴进配置文件然后忘了它」。
    "expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    -- 最后使用时刻。一把三个月没动过的令牌就是该清理的那把，
    -- 没有这一列就永远只能靠猜。
    "last_used_at" TIMESTAMP(3),
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "personal_access_tokens_pkey" PRIMARY KEY ("id")
);

-- 令牌校验是**每个 /api/v1 请求都要走一次**的热路径，哈希必须唯一且带索引
CREATE UNIQUE INDEX "personal_access_tokens_token_hash_key"
  ON "personal_access_tokens"("token_hash");

-- 设置页「我的令牌」按账号 + 创建时间倒序
CREATE INDEX "personal_access_tokens_user_id_created_at_idx"
  ON "personal_access_tokens"("user_id", "created_at" DESC);

-- 账号注销时令牌必须一起消失：一把属于已删除账号的令牌若能继续用，
-- 那就是一个「删了账号但钥匙还在」的后门。
ALTER TABLE "personal_access_tokens"
  ADD CONSTRAINT "personal_access_tokens_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────
-- 3) 设备在场
-- ─────────────────────────────────────────────────────────────
--
-- 为什么不复用 refresh_tokens 当「在线设备」：那是会话，Cookie 有效期 30 天。
-- 用它当在线状态，会把「昨天就关掉浏览器的人」显示成在线。
-- 在场是**分钟级**概念，必须有独立的 TTL 与独立的心跳写入。
CREATE TABLE "device_presence" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    -- deviceKey = 账号 + 服务端观察到的来源地址 + UA 指纹，由服务端算出来。
    -- 客户端自报的任何标识都不参与（自报字段等于让访客自己给自己发签证）。
    "device_key" TEXT NOT NULL,
    -- 用户登记的设备名。空串 = 没登记，界面显示「未命名设备」。
    -- 用空串而不是 NULL：它没有「不适用」这层含义，只是「还没起名」。
    "device_name" TEXT NOT NULL DEFAULT '',
    -- 服务端观察到的来源地址，**权威证据**
    "ip" TEXT NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'unknown',
    "last_seen_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_presence_pkey" PRIMARY KEY ("id")
);

-- 一次心跳应当覆盖而不是插一条新记录：这个唯一约束是「不增长」的唯一保证。
-- 少了它，一台开着页面的机器每 30 秒会在表里留一条，一天就是 2880 行。
CREATE UNIQUE INDEX "device_presence_user_id_device_key_key"
  ON "device_presence"("user_id", "device_key");

-- 列表查询是「最近 90 秒内有心跳的全部设备」，按 lastSeenAt 过滤
CREATE INDEX "device_presence_last_seen_at_idx"
  ON "device_presence"("last_seen_at" DESC);

ALTER TABLE "device_presence"
  ADD CONSTRAINT "device_presence_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 回滚：三处互相独立，DROP TABLE 两张新表 + DROP COLUMN 两列即可。
-- 没有任何既有数据被改写（kind 的回填值随列一起消失）。
