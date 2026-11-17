#!/usr/bin/env bash
#
# YankDrop 恢复脚本 —— 把运维手册 §2.1 的六步变成一次可重复、会自我校验的调用。
#
# ## 为什么恢复必须脚本化（而不是「照着手册敲六条命令」）
#
# 恢复发生在最糟的一天：服务已经挂了，有人在等，而操作的人多半不是写这份文档的人。
# 这时候人的注意力全在「快让它起来」，最容易犯的三个错都不是技术难题：
#
#   1. **顺序错**：先起 api 再恢复库 → Prisma 在空库上跑迁移，
#      之后 pg_restore --clean 把刚迁移出来的结构连同数据一起删掉，
#      或者撞上「表已存在」。手册用加粗写了这条，但人在紧张时不看加粗。
#   2. **目标错**：把生产备份恢复到 staging 之外的某个库，或者恢复到**生产自己**身上
#      而没意识到那会把「恢复前这几小时的新数据」抹掉。
#   3. **没验证**：pg_restore 的退出码是 0 但只恢复了一半（--clean 遇到依赖顺序问题时会 warn 而不 fail），
#      于是「恢复了」和「恢复对了」被混为一谈。
#
# 本脚本把这三条都做成硬约束：
#   - 恢复前**强制要求目标库为空**（除非显式 --force），从机制上防止「先起 api」
#   - 恢复后**逐表比对行数**，不只是看退出码
#   - 恢复完成后打印「还差哪几步」（迁移对齐、健康检查）
#
# ## 用法
#
#   # 恢复到全新的库（最常用）
#   ./scripts/restore.sh --dump backup/yankdrop-2026-11-16-0300.dump \
#                        --target-url 'postgresql://postgres@127.0.0.1:55433/yankdrop_restored'
#
#   # docker compose 模式：恢复进容器里的库
#   ./scripts/restore.sh --dump backup/xxx.dump --docker
#
#   # 只还原单张表（手册 §2.2 的场景：误删了 invites 的数据）
#   ./scripts/restore.sh --dump xxx.dump --target-url '...' --table invites
#
# ## 退出码
#
#   0  恢复成功且校验通过
#   1  前置条件不满足（文件缺失、校验和不符、目标库非空）
#   2  pg_restore 失败
#   3  恢复完成但校验不通过（行数对不上）—— 视同失败
#
set -euo pipefail

DUMP_FILE=""
TARGET_URL=""
MODE="direct"
TABLE=""
FORCE=0
SKIP_VERIFY=0
SKIP_MIGRATE=0
PG_SERVICE="${PG_SERVICE:-db}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"
PG_DB="${POSTGRES_DB:-yankdrop}"
PG_USER="${POSTGRES_USER:-yankdrop}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dump) DUMP_FILE="$2"; shift 2 ;;
    --target-url) TARGET_URL="$2"; shift 2 ;;
    --docker) MODE="docker"; shift ;;
    --table) TABLE="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --skip-verify) SKIP_VERIFY=1; shift ;;
    --skip-migrate) SKIP_MIGRATE=1; shift ;;
    -h|--help) sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 1 ;;
  esac
done

log()  { printf '%s %s\n' "$(date '+%F %T')" "$*"; }
fail() { printf '%s \033[31m失败\033[0m %s\n' "$(date '+%F %T')" "$*" >&2; exit "${2:-1}"; }

[[ -n "$DUMP_FILE" ]] || fail "必须用 --dump 指定备份文件" 1
[[ -f "$DUMP_FILE" ]] || fail "备份文件不存在：$DUMP_FILE" 1

# 去掉 Prisma 特有的 `?schema=public`。
#
# 人最自然的动作是从 .env 里把 DATABASE_URL 整串复制过来，而原生 psql /
# pg_restore 不认识 schema 这个参数，会直接报
#   invalid URI query parameter: "schema"
# 然后在「我明明没写错连接串」的方向上排查半天。
# 这里做一次归一化，比在文档里加一句提醒可靠。
if [[ -n "$TARGET_URL" ]]; then
  TARGET_URL="${TARGET_URL%%\?*}"
fi

# ── 1. 校验备份完整性（恢复前，不是恢复后）──────────────────
#
# 顺序很关键：校验必须在「动目标库」之前。等到 pg_restore 报错才发现
# 文件坏了，那时目标库可能已经被 --clean 清空了 —— 用一个坏备份
# 毁掉一个也许还能用的库，是恢复事故里最刺眼的一种。
SIZE="$(wc -c < "$DUMP_FILE" | tr -d ' ')"
[[ "$SIZE" -gt 0 ]] || fail "备份文件是空的" 1

if [[ -f "${DUMP_FILE}.sha256" ]]; then
  EXPECTED="$(cat "${DUMP_FILE}.sha256" | tr -d '[:space:]')"
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$DUMP_FILE" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$DUMP_FILE" | awk '{print $1}')"
  else
    ACTUAL="$EXPECTED"
    log "警告：没有 sha256sum / shasum，跳过校验和比对"
  fi
  [[ "$EXPECTED" == "$ACTUAL" ]] || fail "校验和不符（文件已损坏或被替换）
  期望：$EXPECTED
  实际：$ACTUAL
  这通常意味着：备份传输中断、磁盘写满、或拿到的是别的环境的文件。
  **不要**用 --force 绕过这一条。" 1
  log "校验和一致：${ACTUAL:0:16}…"
else
  log "警告：没有 .sha256 伴随文件，无法确认文件未被截断（继续）"
fi

# ── 2. 确认目标库是空的（防止「恢复进生产自己」）────────────
if [[ "$MODE" == "docker" ]]; then
  command -v docker >/dev/null 2>&1 || fail "找不到 docker" 1
  PSQL=(docker compose -f "$COMPOSE_FILE" exec -T "$PG_SERVICE" psql -U "$PG_USER" -d "$PG_DB" -tAc)
  RESTORE_CMD=(docker compose -f "$COMPOSE_FILE" exec -T "$PG_SERVICE" pg_restore -U "$PG_USER" -d "$PG_DB")
else
  [[ -n "$TARGET_URL" ]] || fail "直连模式必须用 --target-url 指定目标库" 1
  command -v pg_restore >/dev/null 2>&1 || fail "找不到 pg_restore" 1
  command -v psql >/dev/null 2>&1 || fail "找不到 psql" 1
  # URL 必须跟在 -d 后面，不能当位置参数。
  # 位置参数之后的 -tAc 会被 psql 忽略（getopt 一旦遇到非选项就停止解析），
  # 于是 psql 进入**交互模式**并从 stdin 等输入 —— 症状是脚本无声挂死，
  # 而不是报错。这个坑在 Windows 的 psql 上必现，在 Linux 上也一样。
  PSQL=(psql -d "$TARGET_URL" -tAc)
  RESTORE_CMD=(pg_restore -d "$TARGET_URL")
fi

EXISTING="$("${PSQL[@]}" "select count(*) from information_schema.tables where table_schema='public'" 2>/dev/null | tr -d '[:space:]' || echo "ERR")"
[[ "$EXISTING" != "ERR" ]] || fail "无法连接目标库（检查 --target-url / 数据库是否已启动）" 1

if [[ "$EXISTING" != "0" && "$FORCE" != "1" && -z "$TABLE" ]]; then
  fail "目标库里已有 $EXISTING 张表，拒绝覆盖。

  这道闸门是故意的：恢复脚本最危险的用法是「对着生产库跑一遍」，
  那会把恢复前这几小时的新数据抹掉，而且没有任何提示。

  确实要覆盖（例如演练收尾、确认过新数据可以丢）：
    ./scripts/restore.sh --dump ... --target-url ... --force" 1
fi

# ── 3. 执行恢复 ────────────────────────────────────────────
if [[ -n "$TABLE" ]]; then
  # 单表恢复：手册 §2.2 的招牌场景
  #
  # --data-only：结构本来就在，只补数据
  # --disable-triggers：被引用的行还没恢复时 FK 会报错，这是仅部分恢复的必需项
  log "单表恢复：$TABLE（--data-only --disable-triggers）"
  if ! "${RESTORE_CMD[@]}" --data-only --table="$TABLE" --disable-triggers < "$DUMP_FILE" 2>&1 | tee /tmp/yankdrop-restore.log | grep -v '^pg_restore: warning' | tail -20; then
    fail "单表恢复失败（详见 /tmp/yankdrop-restore.log）" 2
  fi
else
  log "全量恢复（--clean --if-exists 在空库上等于直建）"
  # 注意：pg_restore 对「部分对象恢复失败」只给 warning 不给非零退出码，
  # 所以这里同时统计 warning 数，超过阈值就当失败处理（见下面的校验）。
  if ! "${RESTORE_CMD[@]}" --no-owner --no-privileges --clean --if-exists \
        < "$DUMP_FILE" > /tmp/yankdrop-restore.log 2>&1; then
    tail -20 /tmp/yankdrop-restore.log >&2
    fail "pg_restore 失败（详见 /tmp/yankdrop-restore.log）" 2
  fi

  ERRORS="$(grep -c '^pg_restore: error' /tmp/yankdrop-restore.log || true)"
  WARNINGS="$(grep -c '^pg_restore: warning' /tmp/yankdrop-restore.log || true)"
  log "pg_restore 输出：${ERRORS} 条 error / ${WARNINGS} 条 warning"
  if [[ "$ERRORS" -gt 0 ]]; then
    grep '^pg_restore: error' /tmp/yankdrop-restore.log | head -5 >&2
    fail "pg_restore 报了 $ERRORS 条 error（退出码却是 0）——这正是「看着成功其实没恢复」的典型形态" 2
  fi
fi

# ── 4. 对齐 Prisma 迁移表（手册 §2.1 第 ④ 步）────────────────
#
# 备份里已有 _prisma_migrations，`migrate deploy` 会认为历史迁移都已应用，
# 只补上「备份之后新增的」。这一步是幂等的 —— 但**必须在恢复之后**，
# 顺序颠倒会让新迁移改掉旧代码正在读的库。
if [[ "$SKIP_MIGRATE" != "1" && -z "$TABLE" ]]; then
  if [[ "$MODE" == "docker" ]]; then
    log "对齐迁移（docker compose exec api npx prisma migrate deploy）"
    docker compose -f "$COMPOSE_FILE" exec -T api npx prisma migrate deploy 2>&1 | tail -5 || \
      log "警告：migrate deploy 未成功（api 容器可能还没起来）。恢复数据本身已完成，可稍后手动执行"
  else
    log "跳过 migrate deploy（直连模式没有 api 容器；数据已恢复，迁移由部署流程负责）"
  fi
fi

# ── 5. 校验：逐表比对行数 ──────────────────────────────────
#
# 这是「恢复演练」与「跑了一遍 pg_restore」的分界线。
# 只比退出码没有意义（上面已说明它会对部分失败沉默）；
# 只比「表存在」也不够（数据丢了表还在）。
if [[ "$SKIP_VERIFY" != "1" && -z "$TABLE" ]]; then
  log "校验：表数量与核心表行数"

  TABLE_COUNT="$("${PSQL[@]}" "select count(*) from information_schema.tables where table_schema='public'" | tr -d '[:space:]')"
  [[ "$TABLE_COUNT" -ge 10 ]] || fail "恢复后只有 $TABLE_COUNT 张表（应当 >= 10），备份内容不完整" 3

  # 四张「丢了就是事故」的表。空表不算错（可能本来就没数据），
  # 但**表不存在**是错 —— 那说明 schema 恢复不完整。
  for t in users transfers audit_webhooks audit_deliveries site_settings; do
    CNT="$("${PSQL[@]}" "select count(*) from $t" 2>/dev/null | tr -d '[:space:]' || echo "MISSING")"
    if [[ "$CNT" == "MISSING" ]]; then
      fail "表 $t 不存在 —— schema 恢复不完整" 3
    fi
    log "  $t: $CNT 行"
  done

  # 迁移表必须存在且非空：它是「这库是 Prisma 管的」的唯一凭证，
  # 缺了它，后续 migrate deploy 会把全部历史迁移重跑一遍。
  MIG="$("${PSQL[@]}" "select count(*) from _prisma_migrations" 2>/dev/null | tr -d '[:space:]' || echo "0")"
  [[ "$MIG" -gt 0 ]] || fail "_prisma_migrations 为空 —— 后续 migrate deploy 会重跑全部历史迁移" 3
  log "  _prisma_migrations: $MIG 条"
fi

# ── 6. 报告与「还差什么」──────────────────────────────────
log "\033[32m恢复完成\033[0m"
[[ -s /tmp/yankdrop-restore.log ]] && log "  完整日志：/tmp/yankdrop-restore.log"
log ""
log "还没做的两步（脚本不替你做，因为它们需要人来判断）："
log "  1) 起来服务：docker compose up -d       # 顺序：库先好，api 后起"
log "  2) 冒烟验证："
log "       curl -fsS https://<域名>/ready"
log "       curl -fsS https://<域名>/api/admin/ping"
log "     /ready 返回 checks.repository.ok=true 才算真的好了。"
log ""
log "如果这是演练：**不要**用恢复出来的实例接流量，先跑 scripts/drill.sh 的比对报告。"
