-- 运行时站点设置（单行表）
--
-- 为什么单独建表而不是塞进环境变量：
-- 「内部工具 / 公网服务」是**运营决策**，不是部署参数。改环境变量要动 compose
-- 文件并重启，而「今天临时收紧注册」应该由运营在后台点一下就生效。
-- 环境变量（SITE_MODE / INVITE_REQUIRED）保留为**初始值**：
-- 本表无记录时按环境变量推导，一旦有记录就以记录为准。
--
-- 为什么是单行表（id 固定 'singleton'）而不是 key-value：
-- 可改项是固定集合，单行让「当前完整策略」一次读取就看全；
-- key-value 会退化成「每加一项就要处理读不到默认值」。
--
-- 全部字段带默认值，回滚时直接 DROP TABLE 即可，不影响任何既有数据。

CREATE TABLE "site_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "mode" TEXT NOT NULL DEFAULT 'internal',
    "invite_required" BOOLEAN NOT NULL DEFAULT false,
    "anon_send_enabled" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT,

    CONSTRAINT "site_settings_pkey" PRIMARY KEY ("id")
);

-- 单行约束：应用层只用 'singleton'，这里再加一道数据库层保护，
-- 防止将来某个脚本误插入第二行导致「读到哪一行取决于顺序」。
ALTER TABLE "site_settings"
  ADD CONSTRAINT "site_settings_singleton_check" CHECK ("id" = 'singleton');
