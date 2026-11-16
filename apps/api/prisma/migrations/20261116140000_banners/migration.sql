-- 首页公告 / 广告位 + 站内小图片
--
-- 为什么单独建表而不是给 site_settings 加字段：
-- site_settings 是「同一时刻只有一套策略」的单行表，而公告天然是多条并存 +
-- 各自排期（这条维护通知还没下，下一条活动预告已经在排队）。
-- 塞进单行表只有两种结局：要么退化成一个 JSON 数组字段（等于放弃排序与
-- 并发写入），要么每条公告都覆盖上一条。
--
-- 为什么 announced 的正文要存「已净化」的结果：
-- 净化发生在写入前（见 services/banner.service.ts）。存原始输入再在读取时净化，
-- 会让「净化规则」变成一个可以随版本变化的东西——同一条公告在升级前后
-- 输出不同的 HTML，而运营以为自己什么都没改。写入即定稿，读路径只管渲染。
--
-- 全部字段带默认值，回滚时直接 DROP TABLE 即可（图片表同理），
-- 不影响任何既有数据。两张表都没有外键，删它们不会牵连其余表。

CREATE TABLE "banners" (
    "id" TEXT NOT NULL,
    -- 'notice' = 顶部公告条，'promo' = 广告卡片
    "slot" TEXT NOT NULL,
    -- 'text' | 'html' | 'image'
    "format" TEXT NOT NULL DEFAULT 'text',
    -- 'info' | 'success' | 'warning' | 'danger' | 'neutral'
    "tone" TEXT NOT NULL DEFAULT 'info',
    -- format=html 时这里已是净化后的结果
    "body" TEXT NOT NULL DEFAULT '',
    "image_url" TEXT,
    "image_alt" TEXT,
    "link_url" TEXT,
    "link_external" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    -- 停用（人的决定）与「排期未到」（时间未到）是两件事，分开表达
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "banners_pkey" PRIMARY KEY ("id")
);

-- 前台每次首页加载都按「位置 + 启用 + 排序」取数，这条索引直接对上那个查询
CREATE INDEX "banners_slot_enabled_sort_order_idx"
  ON "banners" ("slot", "enabled", "sort_order");

CREATE TABLE "site_assets" (
    "id" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    -- 原始文件名只用于后台辨认，绝不参与路径拼装
    "filename" TEXT,
    "data" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "site_assets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "site_assets_created_at_idx" ON "site_assets" ("created_at");
