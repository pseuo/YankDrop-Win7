# YankDrop 运维手册 v1（O5）

> 适用范围：`docker-compose.yml` 描述的这套单机部署（Postgres + Redis + MinIO + API + Web + Admin + Caddy）。
> 本文只写**能照着执行**的步骤，不写原理推导；原理在各源文件头部注释里。
>
> 一句话判断：这套系统的数据分三层，**三层的备份与恢复策略完全不同**，混在一起讲必然出错。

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

### 1.4 定时

```cron
# /etc/cron.d/yankdrop-backup
0 3 * * *  cd /srv/yankdrop && docker compose exec -T db pg_dump -U yankdrop -d yankdrop --format=custom --no-owner > backup/yankdrop-$(date +\%F).dump
15 3 * * * cd /srv/yankdrop && find backup -name '*.dump' -mtime +7 -delete
```

> Cron 里 `%` 必须写成 `\%`，否则被 cron 当成换行。这一条踩过一次就会记一辈子。

---

## 2. 恢复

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

### 2.2 恢复单张表（custom 格式的价值所在）

```bash
# 例：误删了 invites 表的数据，但不想回滚整个库
docker compose exec -T db pg_restore -U yankdrop -d yankdrop \
  --data-only --table=invites --disable-triggers < backup/yankdrop-2026-11-16.dump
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

## 4. 配置变更清单（这三个错了最难查）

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
```

### 常见故障速查

| 症状 | 先看哪 | 常见原因 |
| --- | --- | --- |
| `/ready` 返回 503 | body 里的 `checks` | `repository.ok=false` → 数据库挂了；`storage.ok=false` → MinIO 凭证或桶不存在 |
| 上传到 90% 失败 | `docker compose logs api \| grep tooLarge` | 撞到 `RELAY_MAX_*` 配额；这类拒绝是**建房时**就该出现的，出现得晚说明是并发占满 |
| 直传一直连不上 | 浏览器控制台 | 没配 HTTPS（WebRTC 需要安全上下文）；或对称 NAT 打洞失败（会自动降级，看日志 `degraded to relay`） |
| 邮件发不出去 | `grep 'mail send failed'` | 日志里的 `stage` 直接指出是 `connect` / `starttls` / `AUTH` / `DATA` 哪一步 |
| 后台进不去且不是密码错 | `curl .../api/admin/ping` | `enabled:false` 就是环境变量没配对（`ADMIN_EMAIL` / `ADMIN_PASSWORD` 必须同时有，后者 ≥12 位） |

---

## 6. 上线前检查表

- [ ] `TRUST_PROXY=true` 且确实有反向代理在前面
- [ ] `CORS_ORIGINS` 与 `PUBLIC_ORIGIN` 一致，不是 `*`
- [ ] `JWT_ACCESS_SECRET` 是 32 位以上随机串（不是示例值）
- [ ] `ADMIN_PASSWORD` ≥ 12 位且不是示例值
- [ ] `POSTGRES_PASSWORD` / `S3_SECRET_KEY` 不是示例值
- [ ] 数据库备份已跑通一次**并且真的恢复过一次**（没验证过的备份等于没有备份）
- [ ] `.env` 与备份目录权限 `600` / `700`
- [ ] 邮件通道按需配置；未配置时确认前端入口已隐藏（`/api/auth/capabilities`）
- [ ] 若公网开放注册：`SITE_MODE=public`、按需打开 `INVITE_REQUIRED`、确认举报流程有人值守
- [ ] 成本告警阈值已设置并有收件人
- [ ] 内容合规：确认可执行/脚本类文件被拦截（试传一个 `.exe` 应被拒）
