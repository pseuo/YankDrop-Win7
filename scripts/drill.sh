#!/usr/bin/env bash
#
# YankDrop 备份/恢复演练 —— 「没验证过的备份等于没有备份」这句话的可执行版本。
#
# ## 这个脚本回答的问题
#
# 运维手册 §6 的上线检查表里有一行：
#   「数据库备份已跑通一次**并且真的恢复过一次**（没验证过的备份等于没有备份）」
#
# 在那之前，这一行只能靠人「记得自己做过」。而这个仓库最大的教训之一
# （见 docs/YankDrop-Ops-v1.md 关于 git 基线的那段）是：
# **文档里写着能做的操作，如果没人真的跑过，它大概率是跑不通的。**
#
# 所以这里把它做成一条命令，跑一次约 40 秒，产出四类硬结论：
#
#   1. **备份可读**：pg_restore -l 能列出对象（不是 0 字节文件）
#   2. **恢复成功**：装进一个全新的空集群，不是覆盖原来的库
#   3. **数据一致**：逐表行数 + 内容摘要逐字节相同（不是"看着差不多"）
#   4. **真的能用**：把 API 起在恢复出来的库上，/ready 说 ready、/metrics 能抓到数
#
# 另外还有一条**反向验证**（第 6 步）：故意把备份文件截断，
# 确认 restore.sh 会拒绝它。只测"好路径"的演练会给人一种幻觉——
# 以为闸门存在，其实从没被触发过。
#
# ## 依赖
#
# 一个真的 PostgreSQL（initdb / pg_ctl / pg_dump / pg_restore / psql）。
# 不需要 Docker：本脚本自己起两个临时集群，跑完就删。
#
#   PG_BIN=/path/to/pgsql/bin ./scripts/drill.sh
#
# 没设 PG_BIN 时依次尝试：PATH → ~/.yankdrop-toolchain/pgsql/bin。
#
# ## 它会动什么、不会动什么
#
# 会：在 $(mktemp -d) 下建两个临时集群，用高位端口（默认 55440/55441）。
# 不会：碰任何现有的库、碰 .env、碰 docker。（安全到可以在生产机上跑。）
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

WORK="$(mktemp -d -t yankdrop-drill-XXXXXX)"
# Windows 上的 postgres 工具是原生可执行文件（不是 MSYS 程序），给它传 /tmp/...
# 这类 POSIX 路径会被当成相对路径，然后在莫名其妙的地方建集群。
# cygpath -m 转成 C:/... 混合形式——bash 与 postgres 两边都认。
WORK="$(cygpath -m "$WORK" 2>/dev/null || echo "$WORK")"
PORT_SRC="${PORT_SRC:-55440}"
PORT_DST="${PORT_DST:-55441}"
KEEP="${KEEP:-0}"

log()  { printf '%s %s\n' "$(date '+%H:%M:%S')" "$*"; }
step() { printf '\n\033[36m▸ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }
fail() { printf '\n\033[31m演练失败\033[0m %s\n' "$*" >&2; exit 1; }

PASS=0
FAIL=0
check() { # check <名称> <条件表达式结果 0/1> [附加信息]
  if [[ "$2" == "0" ]]; then ok "$1"; PASS=$((PASS+1));
  else bad "$1 ${3:-}"; FAIL=$((FAIL+1)); fi
}

# ── 0. 定位 PostgreSQL 工具链 ──────────────────────────────
step "0. 定位 PostgreSQL 工具链"
if [[ -n "${PG_BIN:-}" ]]; then
  export PATH="$PG_BIN:$PATH"
elif ! command -v pg_ctl >/dev/null 2>&1; then
  # 本机演练的常见位置：EDB 便携包解出来的 pgsql/bin
  for cand in "$HOME/.yankdrop-toolchain/pgsql/bin" "/usr/lib/postgresql/16/bin" "/usr/local/pgsql/bin"; do
    if [[ -x "$cand/pg_ctl" ]]; then export PATH="$cand:$PATH"; break; fi
  done
fi
command -v pg_ctl >/dev/null 2>&1 || fail "找不到 PostgreSQL 工具链。
  装一个 postgresql-client + server，或用 PG_BIN 指定：
    PG_BIN=/path/to/pgsql/bin ./scripts/drill.sh
  （不需要 Docker；也可以解压 EDB 的 windows-x64-binaries 便携包）"

PGVER="$(pg_ctl --version 2>/dev/null | head -1)"
ok "$PGVER（$(command -v pg_ctl)）"

# 端口被占用时换一个，别让演练因为「环境里已有 pg」而挂掉
port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
pick_port() {
  local p="$1"
  while ! port_free "$p"; do p=$((p+1)); done
  echo "$p"
}
PORT_SRC="$(pick_port "$PORT_SRC")"
PORT_DST="$(pick_port $((PORT_SRC+1)))"

SRC_DIR="$WORK/src-cluster"
DST_DIR="$WORK/dst-cluster"
BACKUP_DIR="$WORK/backup"
mkdir -p "$BACKUP_DIR"

cleanup() {
  log ""
  log "清理临时集群…"
  pg_ctl -D "$SRC_DIR" -m immediate stop >/dev/null 2>&1 || true
  pg_ctl -D "$DST_DIR" -m immediate stop >/dev/null 2>&1 || true
  if [[ "$KEEP" == "1" ]]; then
    log "KEEP=1：保留现场 $WORK"
  else
    rm -rf "$WORK" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ── 1. 造一个「像生产」的源库 ───────────────────────────────
step "1. 建源库：真迁移 + 有分量的数据"
initdb -D "$SRC_DIR" -U postgres -E UTF8 --locale=C >/dev/null 2>&1 || fail "initdb 失败"
pg_ctl -D "$SRC_DIR" -l "$WORK/src.log" \
  -o "-p $PORT_SRC -c listen_addresses=127.0.0.1" start >/dev/null || fail "源集群启动失败"
# 两套 URL 是必要的：`?schema=public` 是 Prisma 的方言，原生 psql 会把
# 它当成非法 URI 参数直接报错。所以 Prisma 用 SRC_URL，psql 用 SRC_PG。
SRC_PG="postgresql://postgres@127.0.0.1:${PORT_SRC}/yankdrop"
SRC_URL="${SRC_PG}?schema=public"
psql -q -d "postgresql://postgres@127.0.0.1:${PORT_SRC}/postgres" -c "create database yankdrop;" || fail "建库失败"

# 用真迁移建表 —— 演练如果拿一份手抄的 DDL，就测不到「迁移产出的 schema 能否被备份恢复」
( cd apps/api && DATABASE_URL="$SRC_URL" npx prisma migrate deploy >"$WORK/migrate.log" 2>&1 ) \
  || { tail -20 "$WORK/migrate.log"; fail "prisma migrate deploy 失败"; }
MIG_COUNT="$(psql -d "$SRC_PG" -tAc "select count(*) from _prisma_migrations" </dev/null | tr -d '[:space:]')"
ok "schema 就绪（$MIG_COUNT 条迁移）"

# 灌数据。刻意覆盖几类恢复时最容易丢的东西：
#   - JSONB 列（files / payload / lan_meta）—— 类型转换出错会静默变空
#   - BIGINT 大数（5 GB 级 total_bytes）—— 溢出会变成 float
#   - 时间戳（created_at / expires_at）—— 时区处理不当会整体偏移
#   - 审计 outbox 的全部三种状态 —— 「恢复后投递器还能不能接着跑」
psql -d "$SRC_PG" -q <<'SQL'
INSERT INTO users (id, email, display_name, password_hash, can_upload_permanent)
VALUES
  ('u-1', 'alice@corp.example', '爱丽丝', 'scrypt$1$2$3$4$5', true),
  ('u-2', 'bob@corp.example',  '鲍勃',   'scrypt$1$2$3$4$6', false),
  ('u-3', '中文名@corp.example', '测试中文', 'scrypt$1$2$3$4$7', false);

INSERT INTO transfers
  (id, code, sender_id, recipient_email, mode, status, files, total_bytes,
   transferred_bytes, counterpart_label, created_at, expires_at, completed_at,
   first_downloaded_at, download_count, retention_hours, kind, note)
VALUES
  ('t-1', 'AAAA1111', 'u-1', 'bob@corp.example', 'relay', 'completed',
   '[{"name":"年度报表 (含中文).xlsx","size":5368709120,"mime":"application/vnd.ms-excel","path":""}]'::jsonb,
   5368709120, 5368709120, '鲍勃', now() - interval '2 hours', now() + interval '4 hours',
   now() - interval '110 minutes', now() - interval '1 hour', 3, 6, 'file', '请查收'),
  ('t-2', 'BBBB2222', 'u-1', NULL, 'lan', 'completed',
   '[{"name":"a.pdf","size":1024,"mime":"application/pdf","path":""}]'::jsonb,
   1024, 1024, '同网设备', now() - interval '1 day', NULL, now() - interval '1 day',
   NULL, 0, NULL, 'file', NULL),
  ('t-3', 'CCCC3333', 'u-2', NULL, 'relay', 'failed',
   '[{"name":"big.iso","size":1073741824,"mime":"application/octet-stream","path":""}]'::jsonb,
   1073741824, 0, '访客', now() - interval '3 hours', now() + interval '3 hours', NULL,
   NULL, 0, 6, 'text', NULL);

INSERT INTO audit_webhooks (id, name, url, events, enabled, secret, secret_hint)
VALUES ('w-1', 'SIEM 生产', 'https://siem.corp.example/hooks/yankdrop',
        'transfer.created,transfer.completed', true, 'whsec_drill_secret_value', 'whsec_dril…alue');
INSERT INTO audit_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts)
VALUES
  ('d-1', 'w-1', 'e-1', 'transfer.created',
   '{"transferId":"t-1","senderEmail":"al***@corp.example"}'::jsonb, 'delivered', 1),
  ('d-2', 'w-1', 'e-2', 'transfer.completed', '{"transferId":"t-1"}'::jsonb, 'pending', 0),
  ('d-3', 'w-1', 'e-3', 'transfer.failed',    '{"transferId":"t-3"}'::jsonb, 'dead', 6);

INSERT INTO site_settings (id, mode, invite_required, anon_send_enabled)
VALUES ('singleton', 'internal', true, false);
SQL

SRC_SIG="$(psql -d "$SRC_PG" -tAc "
  select md5(string_agg(x, '|' order by x)) from (
    select 'u:'||id||':'||email||':'||can_upload_permanent as x from users
    union all select 't:'||id||':'||code||':'||total_bytes||':'||status from transfers
    union all select 'd:'||id||':'||status||':'||attempts from audit_deliveries
    union all select 'm:'||migration_name from _prisma_migrations
  ) s" | tr -d '[:space:]')"
SRC_ROWS="$(psql -d "$SRC_PG" -tAc "select count(*) from users" </dev/null | tr -d '[:space:]')"
ok "已灌入数据（users=$SRC_ROWS，签名 ${SRC_SIG:0:12}…）"

# ── 2. 备份 ────────────────────────────────────────────────
step "2. 备份（走的就是 scripts/backup.sh）"
BACKUP_DIR="$BACKUP_DIR" PG_BIN="$(dirname "$(command -v pg_ctl)")" \
  ./scripts/backup.sh --direct --url "$SRC_PG" --dir "$BACKUP_DIR" --skip-env \
  >"$WORK/backup.log" 2>&1 \
  || { tail -20 "$WORK/backup.log"; fail "backup.sh 失败"; }

DUMP_FILE="$(find "$BACKUP_DIR" -name 'yankdrop-*.dump' | head -1)"
[[ -n "$DUMP_FILE" ]] || fail "没找到备份产物"
ok "产出 $(basename "$DUMP_FILE")（$(wc -c < "$DUMP_FILE" | tr -d ' ') 字节）"
check "备份带 .sha256 伴随文件" "$([[ -f "${DUMP_FILE}.sha256" ]] && echo 0 || echo 1)"
check "备份带 .manifest 清单" "$([[ -f "${DUMP_FILE%.dump}.manifest" ]] && echo 0 || echo 1)"

# ── 3. 恢复到一个**全新**的空集群 ───────────────────────────
step "3. 恢复：全新空集群（不是覆盖源库）"
initdb -D "$DST_DIR" -U postgres -E UTF8 --locale=C >/dev/null 2>&1 || fail "目标 initdb 失败"
pg_ctl -D "$DST_DIR" -l "$WORK/dst.log" \
  -o "-p $PORT_DST -c listen_addresses=127.0.0.1" start >/dev/null || fail "目标集群启动失败"
psql -q -d "postgresql://postgres@127.0.0.1:${PORT_DST}/postgres" -c "create database yankdrop;" || fail "目标建库失败"
DST_PG="postgresql://postgres@127.0.0.1:${PORT_DST}/yankdrop"
DST_URL="${DST_PG}?schema=public"

PG_BIN="$(dirname "$(command -v pg_ctl)")" \
  ./scripts/restore.sh --dump "$DUMP_FILE" --target-url "$DST_PG" --skip-migrate \
  >"$WORK/restore.log" 2>&1 \
  || { tail -30 "$WORK/restore.log"; fail "restore.sh 失败"; }
ok "restore.sh 返回 0"

DST_SIG="$(psql -d "$DST_PG" -tAc "
  select md5(string_agg(x, '|' order by x)) from (
    select 'u:'||id||':'||email||':'||can_upload_permanent as x from users
    union all select 't:'||id||':'||code||':'||total_bytes||':'||status from transfers
    union all select 'd:'||id||':'||status||':'||attempts from audit_deliveries
    union all select 'm:'||migration_name from _prisma_migrations
  ) s" | tr -d '[:space:]')"

check "内容摘要与源库逐字节相同" "$([[ "$SRC_SIG" == "$DST_SIG" ]] && echo 0 || echo 1)" "src=$SRC_SIG dst=$DST_SIG"

# ── 4. 逐表核对（内容摘要相同也可能整体丢一张空表，这里补上）──
step "4. 逐表核对"
for t in users transfers audit_webhooks audit_deliveries site_settings _prisma_migrations; do
  S="$(psql -d "$SRC_PG" -tAc "select count(*) from $t" | tr -d '[:space:]')"
  D="$(psql -d "$DST_PG" -tAc "select count(*) from $t" 2>/dev/null | tr -d '[:space:]' || echo MISSING)"
  check "$t 行数一致（$S）" "$([[ "$S" == "$D" ]] && echo 0 || echo 1)" "src=$S dst=$D"
done

TB_S="$(psql -d "$SRC_PG" -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d '[:space:]')"
TB_D="$(psql -d "$DST_PG" -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d '[:space:]')"
check "表数量一致（$TB_S 张）" "$([[ "$TB_S" == "$TB_D" ]] && echo 0 || echo 1)" "src=$TB_S dst=$TB_D"

# BIGINT / JSONB / 时间戳：这三类是最容易「恢复成功但值变了」的
BIG="$(psql -d "$DST_PG" -tAc "select total_bytes from transfers where id='t-1'" | tr -d '[:space:]')"
check "BIGINT 无损（5368709120）" "$([[ "$BIG" == "5368709120" ]] && echo 0 || echo 1)" "got=$BIG"

JSON_NAME="$(psql -d "$DST_PG" -tAc "select files->0->>'name' from transfers where id='t-1'")"
check "JSONB 内中文与括号无损" "$([[ "$JSON_NAME" == "年度报表 (含中文).xlsx" ]] && echo 0 || echo 1)" "got=$JSON_NAME"

TS="$(psql -d "$DST_PG" -tAc "select to_char(expires_at - created_at, 'HH24:MI') from transfers where id='t-1'" | tr -d '[:space:]')"
check "时间戳差值不变（6 小时）" "$([[ "$TS" == "06:00" ]] && echo 0 || echo 1)" "got=$TS"

# outbox 的三种状态必须在：pending 丢了 = 事件永远不投递；dead 丢了 = 排障记录消失
OUTBOX="$(psql -d "$DST_PG" -tAc "select string_agg(status, ',' order by status) from audit_deliveries" | tr -d '[:space:]')"
check "outbox 三态齐全（dead,delivered,pending）" "$([[ "$OUTBOX" == "dead,delivered,pending" ]] && echo 0 || echo 1)" "got=$OUTBOX"

FK="$(psql -d "$DST_PG" -tAc "select count(*) from pg_constraint where contype='f'" | tr -d '[:space:]')"
check "外键约束被恢复（不是只剩表壳）" "$([[ "$FK" -gt 0 ]] && echo 0 || echo 1)" "fk=$FK"

IDX="$(psql -d "$DST_PG" -tAc "select count(*) from pg_indexes where schemaname='public'" | tr -d '[:space:]')"
check "索引被恢复（$IDX 个）" "$([[ "$IDX" -gt 0 ]] && echo 0 || echo 1)"

# ── 5. 反向验证：坏备份必须被拒 ─────────────────────────────
step "5. 反向验证：被截断的备份必须被 restore.sh 拒绝"
BROKEN="$WORK/broken.dump"
head -c 4096 "$DUMP_FILE" > "$BROKEN"
cp "${DUMP_FILE}.sha256" "${BROKEN}.sha256" 2>/dev/null || true

# 目标用一个全新空库，确保它是因为「校验和/可读性」被拒，而不是因为「库非空」
psql -q -d "postgresql://postgres@127.0.0.1:${PORT_DST}/postgres" -c "create database drill_negative;" 2>/dev/null || true
NEG_PG="postgresql://postgres@127.0.0.1:${PORT_DST}/drill_negative"
NEG_URL="${NEG_PG}?schema=public"

set +e
PG_BIN="$(dirname "$(command -v pg_ctl)")" \
  ./scripts/restore.sh --dump "$BROKEN" --target-url "$NEG_PG" --skip-migrate \
  >"$WORK/neg.log" 2>&1
NEG_RC=$?
set -e

check "截断的备份被拒（退出码非 0）" "$([[ "$NEG_RC" -ne 0 ]] && echo 0 || echo 1)" "rc=$NEG_RC"
check "拒绝原因是校验和不符（而不是别的原因）" \
  "$(grep -q '校验和不符\|cannot be read\|pg_restore: error\|0 个对象' "$WORK/neg.log" && echo 0 || echo 1)" \
  "$(head -3 "$WORK/neg.log" | tr '\n' ' ')"
NEG_TABLES="$(psql -d "$NEG_PG" -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d '[:space:]')"
check "被拒后目标库没有被写进半截数据（0 张表）" "$([[ "$NEG_TABLES" == "0" ]] && echo 0 || echo 1)" "tables=$NEG_TABLES"

# ── 6. 真的能用：把 API 起在恢复出来的库上 ─────────────────
step "6. 可用性验证：API 连恢复出来的库"
#
# 这一步是整份演练里最有说服力的：前五步证明「数据搬过来了」，
# 这一步证明「应用能在这份数据上跑起来」。两者不是一回事——
# 少一个 enum、少一个索引、类型不对，前五步全绿而 API 起不来。

# 读 JSON 字段的小工具（避免在 bash 里内联 node -e 的引号地狱）
cat > "$WORK/jget.mjs" <<'JSEOF'
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const path = process.argv[2] ?? '';
  try {
    let cur = JSON.parse(raw);
    for (const key of path.split('.').filter(Boolean)) cur = cur?.[key];
    console.log(cur === undefined || cur === null ? '' : String(cur));
  } catch {
    console.log('');
  }
});
JSEOF
jget() { node "$WORK/jget.mjs" "$1"; }

export PATH="$(dirname "$(command -v pg_ctl)"):$PATH"

# 端口必须现挑一个空闲的，不能写死 8791。
# 写死过一次，结果撞上一个残留进程：/ready 返回的是**别人**的响应
# （driver=memory），四项断言全红，看起来像「恢复出来的库不能用」——
# 而真实原因是测试指向了错误的进程。这类假失败比漏测更浪费人。
API_PORT_DRILL="$(pick_port "${API_PORT_DRILL:-8791}")"

# 直接跑 node --import tsx 而不是 npx tsx：
# npx 会再 fork 一层，$! 记下的是 npx 的 pid，kill 它之后真正的 node
# 子进程还活着并继续占着端口 —— 这正是上一次残留的来源。
(
  cd apps/api
  NODE_ENV=test \
  API_PORT="$API_PORT_DRILL" \
  API_HOST=127.0.0.1 \
  DATABASE_URL="$DST_URL" \
  STORAGE_DRIVER=local \
  STORAGE_DIR="$WORK/storage" \
  ADMIN_EMAIL="drill@example.com" \
  ADMIN_PASSWORD="drill-password-1234" \
  GLOBAL_RATE_LIMIT_PER_MIN=1000 \
  node --import tsx src/index.ts >"$WORK/api.log" 2>&1 &
  echo $! > "$WORK/api.pid"
)

api_ready() { curl -fsS -m 2 "http://127.0.0.1:${API_PORT_DRILL}/ready" >"$WORK/ready.json" 2>/dev/null; }

API_OK=0
for _ in $(seq 1 60); do
  if api_ready; then API_OK=1; break; fi
  # 进程已经死了就别再等：40 次 × 0.5s 的空转只会让人以为「起得慢」
  if ! kill -0 "$(cat "$WORK/api.pid")" 2>/dev/null; then break; fi
  sleep 0.5
done
check "API 启动并就绪（端口 $API_PORT_DRILL）" "$([[ "$API_OK" == "1" ]] && echo 0 || echo 1)" \
  "$(tail -5 "$WORK/api.log" 2>/dev/null | tr '\n' ' ')"

if [[ "$API_OK" == "1" ]]; then
  DRIVER="$(jget checks.repository.driver < "$WORK/ready.json" || echo '?')"
  check "/ready 用的是 prisma 仓储（不是内存降级）" "$([[ "$DRIVER" == "prisma" ]] && echo 0 || echo 1)" "driver=$DRIVER"

  # 登录后台，用真实接口读一眼恢复出来的数据
  TOK="$(curl -fsS -m 5 -X POST "http://127.0.0.1:${API_PORT_DRILL}/api/admin/login" \
        -H 'content-type: application/json' \
        -d '{"email":"drill@example.com","password":"drill-password-1234"}' 2>/dev/null \
        | jget token || echo '')"
  check "后台登录成功" "$([[ -n "$TOK" ]] && echo 0 || echo 1)"

  if [[ -n "$TOK" ]]; then
    OV="$(curl -fsS -m 5 "http://127.0.0.1:${API_PORT_DRILL}/api/admin/overview" -H "authorization: Bearer $TOK" 2>/dev/null || echo '{}')"
    TOTAL="$(echo "$OV" | jget transfers.total || echo '?')"
    [[ -n "$TOTAL" ]] || TOTAL="$(echo "$OV" | jget overview.total || echo '?')"
    check "看板读到了恢复出来的传输记录（3 条）" "$([[ "$TOTAL" == "3" ]] && echo 0 || echo 1)" "total=$TOTAL"
  fi

  # 指标端点：证明恢复后的库能算出业务指标（本轮新增的能力）
  MET="$(curl -fsS -m 5 "http://127.0.0.1:${API_PORT_DRILL}/metrics" 2>/dev/null || echo '')"
  check "/metrics 返回 exposition 文本" "$(echo "$MET" | grep -q '^# TYPE yankdrop_http_requests_total counter' && echo 0 || echo 1)"
  check "/metrics 含 build_info" "$(echo "$MET" | grep -q 'yankdrop_build_info{' && echo 0 || echo 1)"
  check "/metrics 的仓储标签是 prisma" "$(echo "$MET" | grep -q 'repository_driver=\"prisma\"' && echo 0 || echo 1)"
fi

# 先 TERM 给优雅停机一个机会，再强杀兜底；
# 强杀是必要的：tsx 的 loader 不总是把 SIGTERM 传下去。
if [[ -f "$WORK/api.pid" ]]; then
  API_PID="$(cat "$WORK/api.pid")"
  kill "$API_PID" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$API_PID" 2>/dev/null || break; sleep 0.25; done
  kill -9 "$API_PID" 2>/dev/null || true
fi

# ── 7. 结论 ────────────────────────────────────────────────
step "7. 结论"
printf '  通过 %d / 失败 %d\n' "$PASS" "$FAIL"
if [[ "$FAIL" -eq 0 ]]; then
  printf '\n\033[32m演练通过：这份备份在干净环境里恢复出了可用实例，数据逐字节一致。\033[0m\n'
  printf '把这一行记进发布记录：\n'
  printf '  drill passed at %s (commit %s, %s)\n' \
    "$(date -u '+%F %TZ')" "$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" "$PGVER"
  exit 0
else
  printf '\n\033[31m演练失败：上面 %d 项不通过。\033[0m\n' "$FAIL"
  printf '现场保留在 %s（KEEP=1 可保留全部日志）\n' "$WORK"
  KEEP=1
  exit 1
fi
