-- 中转存储的后台配置（单行表）+ 传输的存储快照列
--
-- 为什么后台要能改存储：换对象存储是「运维决策」但不是「重启级决策」——
-- 想把中转从本地盘迁到 OSS/COS/七牛/S3 时，应该由后台点一下就生效，
-- 而不是改 compose 文件、重启服务、断掉所有在途传输。
-- 分层与 site_settings 一致：环境变量是初始值，本表无记录时完全跟随部署配置。
--
-- storage_ref 是**无密钥快照**：建单时盖戳，记录这条传输的分片落在哪个存储。
-- 之后切换存储时，在途与已完成传输仍按快照路由回原存储下载/清理——
-- 否则切换那一刻，所有还没过期链接会突然 404。
-- 快照永不携带密钥：密钥按快照去当前已知配置（本表 / 环境变量）里匹配。
--
-- 全部字段带默认值，回滚时直接 DROP TABLE / DROP COLUMN 即可，不影响既有数据。

CREATE TABLE "storage_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "driver" TEXT NOT NULL DEFAULT 'local',
    "provider" TEXT,
    "endpoint" TEXT,
    "bucket" TEXT,
    "region" TEXT,
    "access_key" TEXT,
    "secret_key" TEXT,
    "force_path_style" BOOLEAN,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT,

    CONSTRAINT "storage_settings_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "storage_settings"
  ADD CONSTRAINT "storage_settings_singleton_check" CHECK ("id" = 'singleton');

-- 早期记录没有快照列：NULL = 按「当前生效存储」路由（与引入该列之前行为一致）
ALTER TABLE "transfers" ADD COLUMN "storage_ref" JSONB;
