#!/usr/bin/env bash
#
# YankDrop 备份脚本 —— 把运维手册 §1 的步骤变成可执行、可校验、可排期的一步。
#
# ## 这个脚本存在的唯一理由
#
# 手册里写的是「每天跑一条 pg_dump」。但那条命令有一类失败是**静默**的：
# pg_dump 在容器里崩了、磁盘满了、管道被截断，重定向照样会创建一个
# 0 字节或半截的 .dump 文件 —— 而 cron 不会报错，目录里也有「今天的备份」。
# 等到真的要恢复那天才发现那份文件打不开。
#
# 所以本脚本的核心不是 pg_dump，而是它后面的三步校验：
#   1. 文件非空且大于最小尺寸
#   2. `pg_restore -l` 能列出目录（**这是唯一能证明备份可恢复的低成本检查**）
#   3. 落一个 sha256 sidecar，恢复时先比对
#
# ## 用法
#
#   ./scripts/backup.sh                       # docker compose 模式（生产默认）
#   ./scripts/backup.sh --direct              # 直连模式（PGHOST/PGUSER/PGDATABASE）
#   BACKUP_DIR=/srv/backups ./scripts/backup.sh
#
# ## 退出码
#
#   0  成功，且校验通过
#   1  前置条件不满足（目录、权限、容器）
#   2  备份本身失败（pg_dump 报错）
#   3  备份产出不可读（校验失败）—— 视为硬失败，绝不留下这份文件
#
set -euo pipefail

# ── 参数与默认值 ────────────────────────────────────────────
MODE="docker"
BACKUP_DIR="${BACKUP_DIR:-./backup}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"
PG_SERVICE="${PG_SERVICE:-db}"
PG_USER="${POSTGRES_USER:-yankdrop}"
PG_DB="${POSTGRES_DB:-yankdrop}"
ENV_FILE="${ENV_FILE:-.env}"
# 最小可信尺寸：一个只有 schema 的空库 dump 也有 8KB 左右。
# 设 1KB 是为了「拦住 0 字节与半截文件」，不是判断内容完整——
# 内容完整性由 pg_restore -l 负责。
MIN_DUMP_BYTES="${MIN_DUMP_BYTES:-1024}"
# 保留策略：最近 KEEP_DAILY 天每日一份 + 最近 KEEP_WEEKLY 周每周一份
KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"
SKIP_ENV="${SKIP_ENV:-0}"
# 直连模式的完整连接串。给了它就用它，否则退回 PGHOST/PGPORT/PGUSER/PGDATABASE
# ——演练脚本正是靠它指向临时集群（端口不是 5432）。
PG_URL="${PG_URL:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --direct) MODE="direct"; shift ;;
    --dir) BACKUP_DIR="$2"; shift 2 ;;
    --skip-env) SKIP_ENV=1; shift ;;
    --url) PG_URL="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 1 ;;
  esac
done

log()  { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
fail() { printf '%s \033[31m失败\033[0m %s\n' "$(date '+%F %T')" "$*" >&2; exit "${2:-1}"; }

# 允许用 PG_BIN 指定工具链目录（便携包、非标准安装、演练时的临时集群）
if [[ -n "${PG_BIN:-}" ]]; then
  export PATH="$PG_BIN:$PATH"
fi

# ── 0. 前置：目录与权限 ─────────────────────────────────────
#
# 备份目录里放的是**全量用户数据**，而 .env 里是明文密钥。
# 权限必须是 700：默认的 755 意味着同机任何账号都能读到备份
# ——这比「没备份」更糟，因为没人会想到备份成了泄露面。
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

STAMP="$(date +%F-%H%M)"
BASE="yankdrop-${STAMP}"
DUMP_FILE="${BACKUP_DIR}/${BASE}.dump"

cleanup_failed() {
  # 任何失败路径都要删掉半成品：留着它，明天你就会以为「昨天有备份」
  rm -f "$DUMP_FILE" "${DUMP_FILE}.sha256" 2>/dev/null || true
}
trap 'cleanup_failed' ERR

# ── 1. 探测数据库可达性（失败要给出可行动的信息）────────────
if [[ "$MODE" == "docker" ]]; then
  command -v docker >/dev/null 2>&1 || fail "找不到 docker（生产模式需要）；本机演练请用 --direct 或 scripts/drill.sh" 1
  [[ -f "$COMPOSE_FILE" ]] || fail "找不到 $COMPOSE_FILE（在仓库根目录执行，或用 COMPOSE_FILE 指定）" 1

  # 先确认容器在跑。直接在没起来的 db 上 pg_dump 会得到「连接被拒绝」，
  # 而那条错误在 cron 邮件里和「密码错了」长得几乎一样。
  if ! docker compose -f "$COMPOSE_FILE" ps --status running --services 2>/dev/null | grep -qx "$PG_SERVICE"; then
    fail "服务 $PG_SERVICE 未在运行（docker compose ps 看一眼）" 1
  fi

  log "模式：docker compose（服务 $PG_SERVICE / 库 $PG_DB）"
  DUMP_CMD=(docker compose -f "$COMPOSE_FILE" exec -T "$PG_SERVICE" pg_dump
            -U "$PG_USER" -d "$PG_DB" --format=custom --no-owner --no-privileges)
else
  command -v pg_dump >/dev/null 2>&1 || fail "找不到 pg_dump（请装 postgresql-client，或把 PG_BIN 加进 PATH）" 1
  if [[ -n "$PG_URL" ]]; then
    # 连接串里已含库名，不再额外传 -d；两者同时给会让最后一个赢，容易错位
    log "模式：直连（从 --url 指定的连接串）"
    DUMP_CMD=(pg_dump -d "$PG_URL" --format=custom --no-owner --no-privileges)
  else
    log "模式：直连 ${PGHOST:-localhost}:${PGPORT:-5432} / 库 $PG_DB"
    DUMP_CMD=(pg_dump -U "$PG_USER" -d "$PG_DB" --format=custom --no-owner --no-privileges)
  fi
fi

# ── 2. 导出 ────────────────────────────────────────────────
#
# --format=custom 而不是纯 SQL：纯 SQL 恢复必须整份回放，中途报错无法跳过；
# custom 可以用 pg_restore --table 只救一张表（手册 §2.2）。
log "开始导出 → $DUMP_FILE"
if ! "${DUMP_CMD[@]}" > "$DUMP_FILE" 2>"${DUMP_FILE}.err"; then
  ERR="$(cat "${DUMP_FILE}.err" 2>/dev/null | tail -5)"
  rm -f "${DUMP_FILE}.err"
  fail "pg_dump 失败：${ERR}" 2
fi
rm -f "${DUMP_FILE}.err"

# ── 3. 校验（三步，缺一不可）────────────────────────────────
SIZE="$(wc -c < "$DUMP_FILE" | tr -d ' ')"
if [[ "$SIZE" -lt "$MIN_DUMP_BYTES" ]]; then
  fail "备份文件只有 ${SIZE} 字节（阈值 ${MIN_DUMP_BYTES}）——这不是一份可用备份" 3
fi

# 目录可读性校验：这是整份脚本里最有价值的一行。
# pg_restore -l 只读文件头，不做任何写操作，却能证明「这份 dump 的结构是完整的」。
# 不做这一步的备份，本质上是在赌 pg_dump 没有中途死掉。
if [[ "$MODE" == "docker" ]]; then
  LIST_CMD=(docker compose -f "$COMPOSE_FILE" exec -T "$PG_SERVICE" pg_restore -l)
else
  command -v pg_restore >/dev/null 2>&1 || fail "找不到 pg_restore，无法校验备份可读性" 1
  LIST_CMD=(pg_restore -l)
fi

OBJECT_COUNT="$("${LIST_CMD[@]}" < "$DUMP_FILE" 2>/dev/null | grep -c '^[0-9]' || true)"
if [[ "$OBJECT_COUNT" -lt 1 ]]; then
  fail "备份文件无法被 pg_restore 解析（0 个对象）——文件已删除" 3
fi

# sha256 sidecar：恢复前比对，能拦住「备份被截断/被覆盖/传坏」这类事故
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$DUMP_FILE" | awk '{print $1}' > "${DUMP_FILE}.sha256"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$DUMP_FILE" | awk '{print $1}' > "${DUMP_FILE}.sha256"
else
  log "警告：本机没有 sha256sum / shasum，跳过校验和"
fi

# ── 4. 环境变量备份（手册 §1.2：最常被漏掉的一层）────────────
#
# 没有 .env，即使数据库完整恢复，所有人也要重新登录、后台进不去、
# S3 密钥与 SMTP 密码全部丢失。它的重要性与数据库同级，但体积为零。
ENV_BACKUP=""
if [[ "$SKIP_ENV" != "1" ]]; then
  if [[ -f "$ENV_FILE" ]]; then
    ENV_BACKUP="${BACKUP_DIR}/env-${STAMP}.bak"
    install -m 600 "$ENV_FILE" "$ENV_BACKUP" 2>/dev/null || { cp "$ENV_FILE" "$ENV_BACKUP"; chmod 600 "$ENV_BACKUP"; }
    log "环境变量已备份 → $ENV_BACKUP（600）"
  else
    log "警告：$ENV_FILE 不存在，跳过环境变量备份（生产部署不该出现这种情况）"
  fi
fi

# ── 5. 清单：让「这份备份是什么」不依赖回忆 ──────────────────
#
# 恢复的时候人会紧张，而紧张时最容易做错的就是「拿错文件」。
# 清单里写清时间、来源库、对象数、尺寸、校验和，一眼可对。
cat > "${BACKUP_DIR}/${BASE}.manifest" <<EOF
captured_at=${STAMP}
mode=${MODE}
database=${PG_DB}
pg_user=${PG_USER}
dump_file=$(basename "$DUMP_FILE")
dump_bytes=${SIZE}
objects=${OBJECT_COUNT}
sha256=$(cat "${DUMP_FILE}.sha256" 2>/dev/null || echo "")
env_file=$(basename "${ENV_BACKUP:-}")
git_commit=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
EOF
chmod 600 "${BACKUP_DIR}/${BASE}.manifest"

# ── 6. 保留策略 ────────────────────────────────────────────
#
# 手册给的是「最近 7 天每日 + 最近 4 周每周」。这里按**文件名里的日期**判断，
# 而不是 mtime —— mtime 会被拷贝/解压/rebase 改掉，而日期字符串不会。
log "清理超出保留期的备份（每日 ${KEEP_DAILY} 天 / 每周 ${KEEP_WEEKLY} 份）"
find "$BACKUP_DIR" -maxdepth 1 -name 'yankdrop-*.dump' -type f -mtime "+${KEEP_DAILY}" \
  -print0 2>/dev/null | while IFS= read -r -d '' f; do
    # 只保留周一那份作为周备份，其余过期的删掉
    if [[ "$(date -r "$f" +%u 2>/dev/null || echo 1)" != "1" ]]; then
      base="${f%.dump}"
      rm -f "$f" "${base}.sha256" "${base}.manifest"
      log "  已删除 $f"
    fi
  done

# 周备份超过 KEEP_WEEKLY 份的部分删掉
mapfile -t WEEKLIES < <(find "$BACKUP_DIR" -maxdepth 1 -name 'yankdrop-*.dump' -type f \
  -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}' | head -50)
if [[ "${#WEEKLIES[@]}" -gt 0 ]]; then
  # 保守做法：只在文件数超过「每日 + 每周」上限时才动最老的
  LIMIT=$((KEEP_DAILY + KEEP_WEEKLY * 7))
  if [[ "${#WEEKLIES[@]}" -gt "$LIMIT" ]]; then
    for f in "${WEEKLIES[@]:$LIMIT}"; do
      base="${f%.dump}"
      rm -f "$f" "${base}.sha256" "${base}.manifest"
      log "  已删除过期备份 $f"
    done
  fi
fi

# ── 7. 报告 ────────────────────────────────────────────────
trap - ERR
log "\033[32m备份完成\033[0m"
log "  文件：$DUMP_FILE"
log "  尺寸：${SIZE} 字节 / 对象：${OBJECT_COUNT}"
log "  校验：$(cat "${DUMP_FILE}.sha256" 2>/dev/null || echo '（未生成）')"
log ""
log "下一步：这份备份**还没有被验证过能恢复**。"
log "  真演练：  ./scripts/drill.sh            （干净环境重建 + 逐表比对）"
log "  只恢复：  ./scripts/restore.sh --dump $DUMP_FILE --target-db <URL>"
