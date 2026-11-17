# 人工验收清单（本轮自动化覆盖不到的部分）

有些验收必须由人来点、或必须在真实环境里跑。这一页是这些项的集中清单，
每项都写清「怎么验、通过标准是什么」。做完请在本文件勾选并注明验收人/日期。

## 1. 浏览器扩展权限「点允许后能通」

背景：扩展在 Chrome/Edge 里加载后，首次会弹出权限确认（「读取和更改您在
若干网站上的数据」）。这一步只有真实浏览器里的真人点击才能验收。

步骤：

1. 打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」
   → 选择 `apps/extension` 目录。
2. 弹出权限确认时点「允许」。
3. 验收点（全部通过才算过）：
   - [ ] 点击扩展图标能打开设置页，不再提示「需要重新授权」；
   - [ ] 在设置页填入服务器地址（PUBLIC_ORIGIN 的域名）与个人访问令牌
         （网页版 设置 → 访问令牌 → 新建，勾「创建与修改传输」）后，
         扩展的「发送」能成功创建传输，网页版「记录」页能看到这条新记录；
   - [ ] 把服务器地址换成一个未授权的域名，扩展报错而不是静默失败
         （确认权限真的被用在了对的地方）。
4. 若第 2 步扩展权限弹窗**没有**出现（说明 manifest 权限与 host_permissions
   已经被浏览器缓存），先移除扩展再重新加载。

通过标准：以上 3 个复选框全部打勾。

## 2. Go -race（并发检测）

背景：`-race` 需要 CGO + gcc。Windows 本机若无 gcc 会在编译阶段失败，
因此这一项交由 **CI 的 Linux runner** 执行（`.github/workflows/client-ci.yml`
的 `race` job，`CGO_ENABLED=1 go test -race -short ./internal/...`）。

步骤：

1. 推送包含 `apps/client/**` 改动的分支，打开 GitHub Actions 的
   「Client CI」工作流。
2. 确认 `test`、`race`、`cross-build` 三个 job 全部绿色。
   - `race` job 使用 `go-version-file: apps/client/go.mod`（1.26.0），
     如果它因 go 版本报错，检查 setup-go 的 `go-version-file` 路径是否正确。
3. 本机如有 gcc（Linux/macOS），可本地复跑：
   `cd apps/client && CGO_ENABLED=1 go test -race -short -count=1 ./internal/...`

通过标准：CI race job 绿色（重点看竞态告警是否指向 transfer / desktop 包）。

## 3. SSO 登录（需要一个真实 OIDC IdP）

代码路径无法在没有 IdP 的环境里自证，需要一次真实联调：

- [ ] 配置 SSO_ISSUER / SSO_CLIENT_ID / SSO_CLIENT_SECRET 后，
      登录页出现「SSO 登录」按钮；点击跳到 IdP 的授权页；
- [ ] 同意授权后回到站点，浏览器已登录（右上角出现用户名）；
- [ ] 首次 SSO 登录自动建账号：后台用户列表能看到新邮箱；
      该账号在登录页**用密码登录会失败**（这是设计：SSO 账号不能被密码登录）；
- [ ] 在 IdP 里拒绝授权（或等 state 超时）后回到登录页，能看到失败提示
      而不是白屏。

## 4. 组织空间（Epic 端到端）

- [ ] 用户 A 在设置页「组织空间」建空间（成为所有者）；
- [ ] 用户 B 注册后，A 在空间里用 B 的邮箱邀请成功；C 的邮箱（未注册）邀请被拒；
- [ ] A 发送文件时在「传输归属」里选该空间，发送成功；后台「组织」列表可见该空间；
- [ ] 把 `ORG_MAX_RELAY_BYTES` 配小后，A 从该空间发送超额文件被拒，文案指向空间额度；
- [ ] 从空间移除最后一个所有者被拒绝（前端收到 409）。

## 5. 崩溃上报（Go 客户端）

默认关闭，需要显式打开 `settings.json` 的 `"crashReportEnabled": true`
（GUI 设置页的开关尚未加入，是本轮的已知缺口）：

- [ ] 配了 ServerURL 的客户端临时注入一个 panic（或在设置里触发一次已知会
      panic 的路径），服务端日志出现 `client crash reported`；
- [ ] 日志里**不含**设备名 / 对端 / 文件名；
- [ ] 关掉开关后同样的 panic 不产生任何上报请求。

## 6. 生产部署冒烟（docker compose）

- [ ] `docker compose up -d` 后 api 容器 `service_healthy`（MinIO 的
      curl 健康检查通过，api 不再卡在 depends_on）；
- [ ] `curl https://<域名>/ready` 返回 200 且 `checks.storage.write = true`；
      停掉 Redis 容器后 /ready 变 503 且 `checks.redis.ok = false`（15 秒内）；
- [ ] 生产环境**不设** JWT_ACCESS_SECRET 时 api 启动即失败并输出
      「生产环境必须配置 JWT_ACCESS_SECRET」；
- [ ] 浏览器控制台无 CSP 报错（Caddyfile 已启用 CSP；若把
      VITE_API_BASE_URL 指向别的域名，需要把它加进 CSP 的 connect-src）。
