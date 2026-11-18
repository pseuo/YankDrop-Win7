-- 桌面客户端公告（后台 → 客户端）
--
-- 独立建表而不是给 banners 加 slot：
-- 客户端公告有级别、展示形态、版本区间，这些列对站点公告永远没有值。
-- 混表会让索引与后台表单都退化成「一半字段在另一半场景里没有意义」。
--
-- 正文以纯文本落库（写入前剥离 HTML）：客户端是 WebView2，页面能用
-- window.go.* 调发文件 / 读剪贴板 / 截图，正文是唯一由后台远程写入
-- 页面内容的地方，不能成为注入面。写入即定稿，读路径不再净化。

CREATE TABLE "client_notices" (
    "id" TEXT NOT NULL,
    -- 'info' | 'warning' | 'critical'
    "level" TEXT NOT NULL DEFAULT 'info',
    -- 'bar' | 'modal'
    "display" TEXT NOT NULL DEFAULT 'bar',
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "action_label" TEXT,
    "action_url" TEXT,
    -- 版本区间（含端点），NULL = 不限
    "min_version" TEXT,
    "max_version" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "client_notices_pkey" PRIMARY KEY ("id")
);

-- 公开接口只有一种查询形态：启用 + 时间窗 + 排序
CREATE INDEX "client_notices_enabled_starts_at_idx"
  ON "client_notices" ("enabled", "starts_at");
