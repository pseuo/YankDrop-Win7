# YankDrop 运维手册 v1（O5）

> 适用范围：`docker-compose.yml` 描述的这套单机部署（Postgres + Redis + MinIO + API + Web + Admin + Caddy）。
> 本文只写**能照着执行**的步骤，不写原理推导；原理在各源文件头部注释里。
>
> 一句话判断：这套系统的数据分三层，**三层的备份与恢复策略完全不同**，混在一起讲必然出错。

> **2026-11-17 更新**：备份/恢复已脚本化并通过真实演练（见 §7）。
> 指标端点 `/metrics` 已落地（见 §8）。两件事都改掉了「文档写着能做、实际没人跑过」的状态。

---

## 一分钟索引

| 我要做什么 | 用哪条命令 |
| --- | --- |
| 每天备份 | `./scripts/backup.sh` |
| 恢复（全新库） | `./scripts/restore.sh --dump xxx.dump --target-url '...'` |
| 恢复（compose 里） | `./scripts/restore.sh --dump xxx.dump --docker` |
| 只救一张表 | `./scripts/restore.sh --dump xxx.dump --docker --table invites` |
| **验证备份真能恢复** | `./scripts/drill.sh` ← 上线前必跑一次 |
| 看指标 | `curl -fsS http://127.0.0.1:8787/metrics` |
| 冒烟 | `curl -fsS .../ready` |

---

## 0. 先认清三层数据

| 层 | 载体 | 丢了会怎样 | 能否重建 |
| --- | --- | --- | --- |
| **账号与审计** | Postgres（`db-data` 卷） | 用户、传输记录、举报、邀请全没了，且**不可重建** | ❌ 必须备份 |
| **中转文件实体** | MinIO（`minio-data` 卷） | 6 小时内的在途文件丢失，用户需要重传 | ⚠️ 可重传，但用户会投诉 |
| **过期索引** | Redis（`redis-data` 卷） | 清理任务退化为全表扫，功能仍完整 | ✅ 自动重建 |
| **TLS 证书** | Caddy（`caddy-data` 卷） | 重新签发，可能撞 Let's Encrypt 频率限制 | ✅ 可重建（有代价） |

**结论**：必须备份的只有 **Postgres**。MinIO 与 Redis 丢了是「降级」，不是「事故」；但 Postgres 丢了就是「所有历史审计记录永久消失」——而审计恰恰是本产品的核心承诺之一。

---

## 1. 备份

> **本节已脚本化**：`./scripts/backup.sh`。下面的命令是脚本内部做的事，
> 留着是为了让你在读日志、排障时知道它在干什么；日常请直接跑脚本，
> 因为它多做了三步**必须做但手敲命令时常被省略**的校验（文件尺寸 / 目录可读性 / sha256）。

### 1.1 数据库（必须）

```bash
# 每天一次，存到别的地方（不要只留在同一台机器的另一个目录）
docker compose exec -T db pg_dump \
  -U "${POSTGRES_USER:-yankdrop}" \
  -d "${POSTGRES_DB:-yankdrop}" \
  --format=custom --no-owner --no-privileges \
  > backup/yankdrop-$(date +%F-%H%M).dump
```

**为什么用 `--format=custom` 而不是纯 SQL**：
- 纯 SQL 恢复时必须整份回放，中途出错无法跳过；custom 格式可以用 `pg_restore --table` 只恢复一张表。
- custom 自带压缩，磁盘占用通常只有 SQL 文本的 1/5。

**保留策略建议**：最近 7 天每日一份 + 最近 4 周每周一份。这套系统的记录量很小（每条传输只有几百字节元数据），一年也不到 1 GB。

### 1.1.1 用脚本做（推荐）

```bash
# docker compose 模式（生产默认）
./scripts/backup.sh

# 直连模式（本机 / 演练 / 非 compose 部署）
./scripts/backup.sh --direct --url 'postgresql://user:pass@host:5432/yankdrop'

# 换目录与保留策略
BACKUP_DIR=/srv/backups KEEP_DAILY=14 ./scripts/backup.sh
```

它对 §1.1 那条命令补了三件事，缺任何一件都可能留下一份「看起来有、实际不能恢复」的文件：

| 补的动作 | 不做会怎样 |
| --- | --- |
| 文件尺寸下限检查 | pg_dump 中途死掉时重定向照样创建 0 字节文件，cron 不报错，目录里有「今天的备份」 |
| `pg_restore -l` 列目录 | 这是唯一能低成本证明「文件结构完整」的检查。跳过它，等于赌 pg_dump 没中途出事 |
| `.sha256` + `.manifest` 伴随文件 | 恢复时无法判断拿到的是不是被截断/被替换/别的环境的文件 |

产物形态：

```
backup/yankdrop-2026-11-16-2259.dump            主文件（custom 格式）
backup/yankdrop-2026-11-16-2259.dump.sha256     校验和
backup/yankdrop-2026-11-16-2259.manifest        清单（时间/对象数/尺寸/git commit）
```

> 退出码：`0` 成功｜`1` 前置条件不满足｜`2` pg_dump 失败｜`3` 产出不可读（**会删掉这份文件**，不留半成品）。

### 1.2 环境变量（必须，且常常被漏掉）

```bash
# .env 里有 JWT_ACCESS_SECRET / ADMIN_PASSWORD / S3 密钥 / SMTP 密码
# 丢了这些，即使数据库恢复出来，所有人也要重新登录、后台进不去
cp .env backup/env-$(date +%F).bak
```

> **坑**：`.env` 里是明文密钥，备份目录的权限必须是 `700`，且不要和数据库备份放在同一个可公开访问的位置。

### 1.3 MinIO（可选）

```bash
# 只需要「当前在途」的文件，历史实体都会被 6 小时生命周期清掉
docker run --rm --network yankdrop_internal \
  -v "$PWD/backup:/backup" minio/mc \
  sh -c 'mc alias set m http://minio:9000 "$S3_ACCESS_KEY" "$S3_SECRET_KEY" && \
         mc mirror m/yankdrop-relay /backup/minio-$(date +%F)'
```

**不建议频繁做**：中转文件本来就是「传完即焚」的，备份它只是在延长数据留存时间——这反而与「6 小时销毁」的承诺相冲突，会让合规口径变复杂。只在**计划内迁移**时做一次。

#### 1.3.1 换用云上对象存储（阿里云 OSS / 腾讯云 COS / 七牛 / 亚马逊 S3）

中转存储支持任意 S3 兼容后端，各家差异由供应商预设处理（endpoint 推导、寻址方式、校验和头部），配置见 `.env.example` 的「中转存储」段。要点：

| 供应商 | `S3_PROVIDER` | `S3_REGION` 示例 | 说明 |
| --- | --- | --- | --- |
| MinIO / 自建 | `s3-compatible` | `us-east-1` | 必须显式给 `S3_ENDPOINT`，默认路径式寻址 |
| 亚马逊 S3 | `amazon` | `us-east-1` | `S3_ENDPOINT` 留空走 SDK 默认寻址 |
| 阿里云 OSS | `aliyun-oss` | `oss-cn-hangzhou` | endpoint 可省略（按 region 自动拼） |
| 腾讯云 COS | `tencent-cos` | `ap-guangzhou` | endpoint 可省略 |
| 七牛 Kodo | `qiniu` | `cn-east-1`（旧写法 `z0` 也认） | endpoint 可省略 |

- `S3_PROVIDER` 留空时按 `S3_ENDPOINT` 域名自动识别（`aliyuncs.com` / `myqcloud.com` / `qiniucs.com` / `amazonaws.com`）。
- 寻址方式不用管：云上默认虚拟主机式、自建默认路径式；特殊部署（桶名带点、自定义域名）才需要显式 `S3_FORCE_PATH_STYLE`。
- **过期清理不用配生命周期规则**：服务端按 `relay/<transferId>/` 前缀删除，到期即清，云控制台里不需要（也不要配）并行的生命周期规则，否则「到期提醒/续约」的口径会被提前删除打破。
- 配置缺一半（云供应商缺 region、自建缺 endpoint）启动后 `/ready` 会 503 并直接说明缺什么；`STORAGE_DRIVER` 留空且桶没配时静默回退本地磁盘，启动日志有告警。
- **后台「对象存储」页可运行时切换**（无需改 env / 重启）：后台保存的配置存库、立即对新传输生效；本表无记录时跟随 env。页面自带「测试连接」（真实建桶 + 写探针）。密钥保存后不回显。
- 换存储只对新传输生效：每条传输建单时已记录分片所在存储（无密钥快照），在途与未过期传输仍按原存储上传/下载/清理，**不会断链**；密钥按快照去当前已知配置（后台记录 / env）里匹配，匹配不到时下载会给出明确报错——此时恢复对应存储配置即可。

### 1.4 定时

```cron
# /etc/cron.d/yankdrop-backup
# 跑脚本而不是裸 pg_dump：脚本自己会做尺寸/可读性/sha256 三重校验，
# 失败时非零退出 → cron 会发邮件 → 你才知道今天的备份不能信。
0 3 * * *   cd /srv/yankdrop && ./scripts/backup.sh >> /var/log/yankdrop-backup.log 2>&1
# 脚本内部已按 KEEP_DAILY/KEEP_WEEKLY 清理，不需要再来一条 find -delete
```

> Cron 里 `%` 必须写成 `\%`，否则被 cron 当成换行。这一条踩过一次就会记一辈子。
>
> **为什么不再推荐 `> backup/yankdrop-$(date +\%F).dump` 那种写法**：
> 它把一个会失败的进程的输出直接重定向成「备份文件」。命令失败时 shell 仍然
> 会创建那个文件（可能 0 字节、可能半截），而 cron 只看退出码——`>` 成功了，
> 所以退出码是 0。这是「备份看起来做了，实际没做」的标准形态。

---

## 2. 恢复

> **本节已脚本化**：`./scripts/restore.sh`。它把下面六步里最容易错的三处做成硬约束：
> ① 恢复前必须校验文件完整；② 目标库非空时**拒绝**执行（除非 `--force`）；
> ③ 恢复后逐表比对行数，而不是只看 pg_restore 的退出码。
>
> 完整演练（含反向验证与可用性验证）见 **§7**。

### 2.1 在干净机器上恢复出可用实例

```bash
# ① 拿到代码与配置
git clone <repo> yankdrop && cd yankdrop
cp /path/to/backup/env-2026-11-16.bak .env
chmod 600 .env

# ② 只起数据库（此时不要起 api，否则它会连上一个空库并跑迁移）
docker compose up -d db
docker compose exec -T db pg_isready -U yankdrop   # 等到 accepting connections

# ③ 建库并恢复
docker compose exec -T db createdb -U yankdrop yankdrop
docker compose exec -T db pg_restore -U yankdrop -d yankdrop --no-owner --clean --if-exists \
  < backup/yankdrop-2026-11-16.dump
```

> `pg_restore` 从 stdin 读自定义格式时，`-d` 必须显式给；`--clean --if-exists` 让它在已有库上也能重放（先删再建）。
>
> **⚠️ 退出码 0 不代表恢复成功**：`pg_restore` 对「部分对象恢复失败」只打 `warning`，
> 退出码仍是 0。手册早期版本没说这一点，而它正是「看着恢复了、其实缺一半」的成因。
> 脚本会统计日志里的 `pg_restore: error` 数量并据此判定失败。

```bash
# ④ 起其余服务，并让 Prisma 把迁移表对齐
docker compose up -d
docker compose exec api npx prisma migrate deploy
```

> **为什么恢复完还要 `migrate deploy`**：备份里已有 `_prisma_migrations` 表，`deploy` 会认为历史迁移都已应用、只补上备份之后新增的。这一步是幂等的，跑两次没有副作用。

```bash
# ⑤ 验证（下面三条都必须通过）
curl -fsS https://yank.example.com/ready            # {"status":"ready",...}
curl -fsS https://yank.example.com/api/admin/ping   # {"enabled":true,...}
docker compose logs --tail=50 api | grep -i 'error' # 应为空
```

**用脚本做同一件事（推荐）**：

```bash
# docker compose 模式
./scripts/restore.sh --dump backup/yankdrop-2026-11-16-0300.dump --docker

# 直连任意目标库（演练、迁移到新机器、恢复到另一个库做对比）
./scripts/restore.sh --dump backup/xxx.dump --target-url 'postgresql://postgres@newhost:5432/yankdrop'
```

它比手敲多做的四件事：

1. **先校验再动库**。顺序很关键——文件坏了才发现，那时目标库可能已被 `--clean` 清空。
2. **目标库非空就拒绝**。这条闸门专门防「对着生产库跑恢复」（会静默抹掉恢复前这几小时的新数据）。
3. **统计 `pg_restore: error` 条数**。见 §2.1 的警告。
4. **逐表比行数**。`users` / `transfers` / `audit_webhooks` / `audit_deliveries` / `site_settings` 缺一张就是 schema 恢复不完整。

> 目标 URL 里带 `?schema=public`（从 `.env` 直接复制过来时的常见形态）会被自动剥掉——
> 原生 `psql` / `pg_restore` 不认识这个参数，会直接报 `invalid URI query parameter: "schema"`。

### 2.2 恢复单张表（custom 格式的价值所在）

```bash
# 例：误删了 invites 表的数据，但不想回滚整个库
docker compose exec -T db pg_restore -U yankdrop -d yankdrop \
  --data-only --table=invites --disable-triggers < backup/yankdrop-2026-11-16.dump

# 或走脚本（会自动跳过「目标库必须为空」这道闸门，因为单表恢复本来就用在非空库上）
./scripts/restore.sh --dump backup/yankdrop-2026-11-16.dump --docker --table invites
```

> `--disable-triggers` 在仅恢复部分表时经常是必需的：外键约束会因为「被引用的行还没恢复」而报错。

---

## 3. 升级

### 3.1 标准流程（可以回滚）

```bash
# ① 先备份（升级失败时这是唯一的退路）
docker compose exec -T db pg_dump -U yankdrop -d yankdrop --format=custom --no-owner \
  > backup/pre-upgrade-$(date +%F-%H%M).dump
cp .env backup/env-pre-upgrade.bak

# ①' 或者一步到位（同时带上尺寸/可读性/sha256 校验与清单）
./scripts/backup.sh
```
# ② 记下当前版本，回滚时要用
docker compose images --format json | tee backup/version-before.json

# ③ 拉代码、看迁移差异
git fetch && git log --oneline HEAD..origin/main
git diff HEAD origin/main -- apps/api/prisma/migrations/

# ④ 构建并滚动重启（db/redis/minio 不动，只有 api/web/admin 会重建）
git pull
docker compose build
docker compose up -d --no-deps api web admin
docker compose exec api npx prisma migrate deploy

# ⑤ 验收
curl -fsS https://yank.example.com/ready
```

**顺序不能颠倒**：`migrate deploy` 必须在新的 api 容器起来**之后**跑。反过来会用新代码的迁移去改旧代码正在读的库，中间那几十秒里旧进程会因为「列不存在」而报 500。

### 3.2 回滚

Prisma 迁移是**前向声明式**的，没有自动 down 脚本。回滚有三档，按代价从低到高：

| 场景 | 做法 | 代价 |
| --- | --- | --- |
| 新版本只是代码有问题，迁移没改结构 | `git checkout <旧 commit> && docker compose build && docker compose up -d --no-deps api web admin` | 零数据风险 |
| 迁移只**新增**了列/表 | 代码回退即可；新增的列留着（旧代码会忽略它） | 零数据风险 |
| 迁移**改了或删了**既有结构 | 必须恢复 `pre-upgrade-*.dump` | 会丢掉升级后到回滚前的所有新数据 |

> **这就是为什么本仓库的迁移一律采用「只加不删」**（见 `prisma/migrations/*/migration.sql` 的注释）。只要守住这条，回滚永远落在前两档——也就是永远不用恢复数据库。

> **前提：仓库必须有版本控制。** 本节的三档策略全部建立在「能 `git checkout` 到某个旧 commit」之上。
> 2026-11-16 15:04 之前这个仓库**根本不是 git 仓库**（`git rev-parse` 直接 fatal），
> 也就是说本文档写的回滚流程当时一条都执行不了——没有版本控制就没有「回滚到哪个版本」。
> 现已建立基线：首次提交 `62f5080`（v0.2.0，259 个文件）。
> **上线前请把 `62f5080` 这个基线 commit 记进发布记录**，它是第一个可回滚的锚点。
>
> 同时修掉了 `.gitignore` 里一个会污染基线的笔误：旧规则写 `apps/api/storage/`，
> 而实际落盘目录是 `apps/api/.yankdrop-storage`（**点开头**），匹配不上。
> 不修的话 556 MB 测试残留会一次性进基线，之后每次 clone 都要背着。

回滚命令：

```bash
git checkout <previous-commit>
docker compose build
docker compose up -d --no-deps api web admin
```

如果确实需要恢复数据库：

```bash
docker compose stop api web admin     # 先停掉所有写入口
docker compose exec -T db pg_restore -U yankdrop -d yankdrop \
  --clean --if-exists --no-owner < backup/pre-upgrade-YYYY-MM-DD-HHMM.dump
docker compose up -d
```

---

## 4. 配置变更清单（这几个错了最难查）

### 4.1 `TRUST_PROXY`

**这个开关决定局域网判定能不能被伪造。**

| 部署形态 | 正确值 | 配错的后果 |
| --- | --- | --- |
| Caddy / nginx 在前面（本仓库默认） | `true` | 所有访客的来源地址都变成代理容器 IP，局域网判定**全部通过**——等于同网校验失效 |
| 直接跑 `node dist/index.js` 暴露端口 | `false` | 客户端可以自己塞 `X-Forwarded-For` 伪造同网身份 |

改完必须重启 API（不是热重载）。

### 4.2 `CORS_ORIGINS`

必须与 `PUBLIC_ORIGIN` 完全一致（含协议）。生产环境写 `*` 会在启动时直接 `process.exit(1)`，这是故意的。

**典型症状**：前台能登录但刷新就掉线 —— 那是因为刷新接口的 Set-Cookie 被 CORS 拒了。看浏览器 Network 面板里 `/api/auth/refresh` 的响应头有没有 `Access-Control-Allow-Credentials: true`。

### 4.3 `ADMIN_BASE` / Caddy 的 `/admin` 路径

三处必须一致，改一处就要改三处：
1. `docker-compose.yml` 里 `admin` 服务的 `ADMIN_BASE` 构建参数
2. `Caddyfile` 里的 `handle /admin/*`
3. `apps/admin/vite.config.ts` 的 `base`

**典型症状**：`/admin` 打开是白屏，控制台报 `assets/index-xxx.js` 404 —— 因为 HTML 里引的是 `/assets/...` 而文件在 `/admin/assets/...`。

### 4.4 邮件通道（本轮新增）

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false          # 587 用 STARTTLS；465 才设 true
SMTP_USER=noreply@example.com
SMTP_PASS=...
SMTP_FROM=noreply@example.com   # 多数服务器要求与认证账号同域
```

**只配一半会怎样**：`SMTP_HOST` 与 `SMTP_FROM` 必须同时存在才算开启。缺一个时启动日志会有 warn，且忘记密码 / 邀请 / 通知的所有入口在前端**自动隐藏**（不是点了报错）。

**自检**：

```bash
# 通道是否开启（公开接口，无需令牌）
curl -fsS https://yank.example.com/api/auth/capabilities
# → {"email":true,"inviteRequired":false,...}
```

如果 `email:false` 但你确实配了，检查：① `.env` 是否在 `docker compose up` 之前生效（改 `.env` 后要 `docker compose up -d api` 重建容器，`restart` 不够）② 是否只配了一个。

### 4.5 成本告警阈值（本轮新增）

```bash
RELAY_WARN_TOTAL_BYTES=53687091200   # 全局 50 GB 时告警；0 = 关闭
RELAY_WARN_USER_BYTES=10737418240    # 单账号 10 GB 时告警；0 = 关闭
ALERT_EMAIL_TO=ops@example.com       # 留空则只记日志不发信
```

判定分三档：≥100% 为 critical、≥80% 为 warn、阈值 0 为 disabled。告警**只提醒，不自动处置**——自动封账号在成本场景下极容易误伤。

### 4.6 指标端点（本轮新增）

```bash
METRICS_ENABLED=true          # 默认 true；false 时 /metrics 返回 404
METRICS_TOKEN=                # 配了就强制 Bearer；不配则只允许私网/环回来源
INSTANCE_ID=                  # 多副本时区分实例，缺省取 hostname
```

判断规则（写在 `routes/metrics.routes.ts` 里，不是配置）：

| 场景 | 行为 |
| --- | --- |
| 配了 `METRICS_TOKEN` | 必须带 `Authorization: Bearer <token>`，否则 401 |
| 没配，来源是私网/环回 | 放行（本地 docker compose 抓 `api:8787/metrics` 开箱可用） |
| 没配，来源是公网 | **403**（内网水位图不该挂在公网域名下） |

**典型症状**：经 Caddy 暴露 `/metrics` 后 Prometheus 报 403 —— 那就是「公网来源 + 没配令牌」。配上 `METRICS_TOKEN` 并在 scrape config 里加 `authorization` 即可。

---

## 5. 日常巡检（每天看一眼就够）

```bash
# ① 健康
curl -fsS https://yank.example.com/ready

# ② 磁盘（MinIO 的中转占用是唯一会持续增长的东西，但被 6 小时 TTL 兜住）
docker system df

# ③ 清理任务是否在跑（每分钟一次，日志里应该持续出现 http 行）
docker compose logs --since 5m api | grep -c 'expiry sweep'

# ④ 后台看板三个数
#    - 漏斗里的「打洞失败降级率」突然升高 → 网络环境变了，或者有人在用对称 NAT
#    - 失败原因分布里出现新条目 → 是新版本的 bug，还是某类客户端的问题
#    - 待处理举报 > 0 → 当天必须清掉

# ⑤ 指标（有 Prometheus 时看板子，没有就手抓一眼）
curl -fsS http://127.0.0.1:8787/metrics | grep -E \
  'yankdrop_(audit_outbox_dead|audit_outbox_oldest_age_seconds|expiry_sweep_last_success)'
```

### 常见故障速查

| 症状 | 先看哪 | 常见原因 |
| --- | --- | --- |
| `/ready` 返回 503 | body 里的 `checks` | `repository.ok=false` → 数据库挂了；`storage.ok=false` → MinIO 凭证或桶不存在 |
| 上传到 90% 失败 | `docker compose logs api \| grep tooLarge` | 撞到 `RELAY_MAX_*` 配额；这类拒绝是**建房时**就该出现的，出现得晚说明是并发占满 |
| 直传一直连不上 | 浏览器控制台 | 没配 HTTPS（WebRTC 需要安全上下文）；或对称 NAT 打洞失败（会自动降级，看日志 `degraded to relay`） |
| 邮件发不出去 | `grep 'mail send failed'` | 日志里的 `stage` 直接指出是 `connect` / `starttls` / `AUTH` / `DATA` 哪一步 |
| 后台进不去且不是密码错 | `curl .../api/admin/ping` | `enabled:false` 就是环境变量没配对（`ADMIN_EMAIL` / `ADMIN_PASSWORD` 必须同时有，后者 ≥12 位） |
| Prometheus 报 target down | `curl -v .../metrics` | 403 → 公网来源且没配 `METRICS_TOKEN`；401 → 令牌不对；404 → `METRICS_ENABLED=false` |
| 指标曲线全部停住不动 | `grep 'ops metrics refresh failed'` | 巡检任务死了或数据库不可用。注意：**指标停在旧值**是故意的设计，不前进本身就是信号 |
| 审计死信在涨 | `/metrics` 的 `audit_outbox_dead` | 下游 SIEM 一直拒收（4xx 直接进死信）。后台「审计外送」页可看原文并手动重投 |

---

## 6. 上线前检查表

- [ ] `TRUST_PROXY=true` 且确实有反向代理在前面
- [ ] `CORS_ORIGINS` 与 `PUBLIC_ORIGIN` 一致，不是 `*`
- [ ] `JWT_ACCESS_SECRET` 是 32 位以上随机串（不是示例值）
- [ ] `ADMIN_PASSWORD` ≥ 12 位且不是示例值
- [ ] `POSTGRES_PASSWORD` / `S3_SECRET_KEY` 不是示例值
- [ ] 数据库备份已跑通一次**并且真的恢复过一次** → 跑 `./scripts/drill.sh`，把输出记进发布记录（见 §7）
- [ ] `.env` 与备份目录权限 `600` / `700`
- [ ] 邮件通道按需配置；未配置时确认前端入口已隐藏（`/api/auth/capabilities`）
- [ ] 若公网开放注册：`SITE_MODE=public`、按需打开 `INVITE_REQUIRED`、确认举报流程有人值守
- [ ] 成本告警阈值已设置并有收件人
- [ ] 内容合规：确认可执行/脚本类文件被拦截（试传一个 `.exe` 应被拒）
- [ ] `/metrics` 已被 Prometheus 抓到（`up{job="yankdrop"}` 为 1），且经公网暴露时配了 `METRICS_TOKEN`

---

## 7. 恢复演练（「没验证过的备份等于没有备份」的可执行版本）

§6 那条检查项以前只能靠人「记得自己做过」。现在它是一条命令，跑一次约 40 秒：

```bash
# 需要一套 PostgreSQL 工具链（不需要 Docker）
PG_BIN=/path/to/pgsql/bin ./scripts/drill.sh

# 没设 PG_BIN 时脚本自己找：PATH → ~/.yankdrop-toolchain/pgsql/bin → /usr/lib/postgresql/16/bin
./scripts/drill.sh
```

它做七件事，任何一步红了就是演练失败：

| 步骤 | 验证什么 | 为什么必须单独验 |
| --- | --- | --- |
| 1 建源库 | 用**真迁移**建 schema + 灌入有分量的数据 | 手抄 DDL 测不到「迁移产出的 schema 能否被备份恢复」 |
| 2 备份 | 走 `scripts/backup.sh` 本体 | 演练如果绕过真脚本，验的是另一份代码 |
| 3 恢复 | 装进**全新空集群** | 覆盖原库的「恢复」无法区分「恢复成功」与「本来就有」 |
| 4 逐表核对 | 行数 + 内容摘要逐字节一致 | 只比行数会漏「值变了」（BIGINT 溢出成 float、JSONB 中文乱码、时间戳偏移） |
| 5 反向验证 | **截断的备份必须被拒**，且目标库不被写脏 | 只测好路径的演练会给幻觉：以为闸门存在，其实从没被触发 |
| 6 可用性 | API 连恢复出来的库 → `/ready` + 后台登录 + 看板 + `/metrics` | 前五步证明「数据搬过来了」，这一步证明「应用能在这份数据上跑」 |
| 7 结论 | 打印可粘贴进发布记录的一行 | 演练结果必须留痕，否则下次还是「记得做过」 |

**实测记录（2026-11-16 22:59，本机 PostgreSQL 16.4）**：

```
▸ 0. 定位 PostgreSQL 工具链        ✓ pg_ctl (PostgreSQL) 16.4
▸ 1. 建源库                        ✓ schema 就绪（14 条迁移）  ✓ users=3
▸ 2. 备份                          ✓ 40912 字节  ✓ .sha256  ✓ .manifest
▸ 3. 恢复                          ✓ restore.sh 返回 0  ✓ 内容摘要逐字节相同
▸ 4. 逐表核对                      ✓ 6 张表行数一致  ✓ 表数 15  ✓ BIGINT 无损
                                   ✓ JSONB 中文无损  ✓ 时间戳差值不变
                                   ✓ outbox 三态齐全  ✓ 外键  ✓ 索引 58 个
▸ 5. 反向验证                      ✓ 截断的备份被拒（校验和不符）  ✓ 目标库 0 张表
▸ 6. 可用性                        ✓ API 就绪  ✓ driver=prisma  ✓ 后台登录
                                   ✓ 看板读到 3 条  ✓ /metrics 有数
▸ 7. 结论                          通过 26 / 失败 0
```

**这次演练抓到的三个真问题**（都是「文档写着能做、实际跑不通」）：

1. **`psql "$URL" -tAc "..."` 会静默挂死**。URL 当位置参数时，其后的 `-tAc` 被
   `getopt` 忽略（遇到非选项即停止解析），`psql` 于是进入**交互模式等 stdin**——
   症状是脚本无声卡住，而不是报错。正确写法是 `psql -d "$URL" -tAc`。
   *这个坑如果不在演练里跑，只会在真实恢复那天暴露，而那天最缺的就是时间。*
2. **`pg_restore` 退出码 0 不代表恢复成功**。它对部分对象失败只打 warning。
   脚本因此改为统计 `pg_restore: error` 条数。
3. **`DATABASE_URL` 里的 `?schema=public` 会让 `psql` 直接报错**
   （`invalid URI query parameter: "schema"`）。人最自然的动作就是从 `.env` 整个复制，
   所以 `restore.sh` 主动剥掉这个参数，而不是在文档里加一句「记得删」。

> 演练不会碰任何现有库、`.env` 或 Docker：它只在自己 `mktemp -d` 出来的目录里
> 起两个临时集群（高位端口），跑完删掉。**可以在生产机上跑**。

---

## 8. 指标与告警（Prometheus）

### 8.1 抓取配置

```yaml
# prometheus.yml
scrape_configs:
  - job_name: yankdrop
    metrics_path: /metrics
    scrape_interval: 30s
    # 内网直连（compose 同网络）时不需要令牌
    static_configs:
      - targets: ['api:8787']
    # 经公网域名抓时必须带令牌（对应 METRICS_TOKEN）
    # authorization:
    #   type: Bearer
    #   credentials: <METRICS_TOKEN>
```

经 Caddy 同域暴露时加一段（**必须同时配 `METRICS_TOKEN`**，否则公网来源一律 403）：

```caddyfile
handle /metrics {
    reverse_proxy api:8787
}
```

### 8.2 暴露了什么

| 指标 | 类型 | 标签 | 用途 |
| --- | --- | --- | --- |
| `yankdrop_http_requests_total` | counter | method / route / status | 错误率（按状态码切）、流量 |
| `yankdrop_http_request_duration_seconds` | histogram | method / route | P50 / P95 / P99 延迟分布 |
| `yankdrop_http_requests_in_flight` | gauge | — | 「卡住了」的直接证据 |
| `yankdrop_transfers` | gauge | status | 按状态的存量（pending 堆住 = 传输在挂着） |
| `yankdrop_relay_bytes_in_use` | gauge | — | 服务器上真实的钱，与成本告警同口径 |
| `yankdrop_expiry_swept_total` | counter | path（index/full-scan） | 清理工作量；长期为 0 = 没有东西过期或索引坏了 |
| `yankdrop_expiry_sweep_runs_total` | counter | result（ok/error） | 巡检轮次与失败 |
| `yankdrop_expiry_sweep_last_success_timestamp_seconds` | gauge | — | **巡检停摆最灵敏的信号**（不再前进） |
| `yankdrop_audit_outbox_pending` | gauge | — | 待投递积压 |
| `yankdrop_audit_outbox_dead` | gauge | — | 死信（要有人处理） |
| `yankdrop_audit_outbox_oldest_age_seconds` | gauge | — | 积压在「消化」还是在「堵住」 |
| `yankdrop_process_*` | gauge | — | uptime / RSS / 堆 |
| `yankdrop_build_info` | gauge | version / env / 仓储驱动 / 存储驱动 | 解释跨发版的曲线突变 |

**不暴露**：文件名、邮箱、接收码、原始 URL、来源 IP。
`route` 标签取的是 Fastify 的**路由模板**（`/api/transfers/:id`），未匹配路由折叠成 `unmatched`——
这是为了让标签基数由代码结构封顶，而不是由扫描器的想象力决定。

**`/metrics` 自身不计数**：抓取频率一变，请求量曲线就跟着变，而那条曲线是用来观察用户流量的。

### 8.3 建议的告警规则

```yaml
groups:
  - name: yankdrop
    rules:
      # 错误率：5xx 占比 > 2% 持续 5 分钟
      - alert: YankDropHighErrorRate
        expr: |
          sum(rate(yankdrop_http_requests_total{status=~"5.."}[5m]))
            / sum(rate(yankdrop_http_requests_total[5m])) > 0.02
        for: 5m
        annotations:
          summary: "API 5xx 占比超过 2%"

      # 延迟：P95 > 2s（分片上传会让这个数偏高，故阈值放宽）
      - alert: YankDropSlowRequests
        expr: |
          histogram_quantile(0.95,
            sum(rate(yankdrop_http_request_duration_seconds_bucket[5m])) by (le)) > 2
        for: 10m
        annotations:
          summary: "API P95 延迟超过 2 秒"

      # 巡检停摆：10 分钟没成功跑过一轮（正常 1 分钟一轮）
      - alert: YankDropSweeperStalled
        expr: time() - yankdrop_expiry_sweep_last_success_timestamp_seconds > 600
        for: 5m
        annotations:
          summary: "过期清理巡检已停摆 >15 分钟（审计投递也会一起停）"

      # 审计死信：有任何死信就值得看一眼
      - alert: YankDropAuditDeadLetters
        expr: yankdrop_audit_outbox_dead > 0
        for: 15m
        annotations:
          summary: "审计 webhook 有死信，下游可能一直拒收"

      # 审计积压消化不动：最老一条等了 1 小时以上
      - alert: YankDropAuditBacklogStuck
        expr: yankdrop_audit_outbox_oldest_age_seconds > 3600
        for: 10m
        annotations:
          summary: "审计 outbox 最老事件已等待 >1 小时"

      # 进程消失
      - alert: YankDropDown
        expr: up{job="yankdrop"} == 0
        for: 2m
```

### 8.4 「按天趋势」怎么来

不要在应用里做趋势聚合——Prometheus 存的就是时序，趋势是查询时算的：

```promql
# 每天新建传输量（按状态码切：201 = 建成功）
sum(increase(yankdrop_http_requests_total{route="/api/transfers", status="201"}[1d]))

# 每天 5xx 数量
sum(increase(yankdrop_http_requests_total{status=~"5.."}[1d]))
```

> `yankdrop_transfers` 是**存量** gauge，`increase()` 对它没有意义（gauge 只能 `delta()` / `changes()`）。
> 「按天新增」用上面的 counter，或直接用后台看板的 `daily` 数组——
> 那儿是数据库 `date_trunc` 切的桶，口径更权威。

### 8.5 为什么不引 prom-client / OpenTelemetry

与本仓库的 RESP2 客户端、ZIP64 写入器同一个理由：只需要 counter / gauge / histogram
加一段文本序列化。`apps/api/src/lib/metrics.ts` 约 400 行，零依赖，
且**保证序列化只读内存**（不查库、不发请求）。

真正的取舍在这里：`/metrics` 里现查数据库 → 库一慢抓取就超时 → Prometheus 记的是
**target down**，于是一个数据层问题伪装成「API 进程挂了」，告警指向完全错误的方向。
所以业务指标由巡检每分钟写快照（`services/ops-metrics.ts`），`/metrics` 只读内存。

代价是业务指标最多滞后一分钟——而业务指标的时间尺度本来就是小时级。
反过来，`http_requests_total` 这类请求级指标是**实时**的，因为它们在 onResponse 钩子里直接累加。
