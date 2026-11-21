# YankDrop 原生客户端

同一片局域网里，把文件直接拽到另一台机器。不经过服务器，不用扫码，不用发链接。

## 为什么要有这个客户端

浏览器版本已经能传文件，但它有两个绕不过去的限制：

| 场景 | 浏览器版 | 原生客户端 |
| --- | --- | --- |
| 找到对方 | 扫二维码 / 复制链接发过去 | **mDNS 自动发现，直接看到设备名** |
| 大文件 | 受浏览器内存与标签页限制 | 流式读写，5 GB 也不吃内存 |
| 丢包链路 | WebRTC 靠 SCTP 重传 | QUIC 流级重传，不被队头阻塞拖死 |
| 跨网 | 自动走服务器中转 | **显式使用 `push`**（需配置访问令牌） |

客户端把两种网络路径分成不同命令：`send` 只走局域网 QUIC 直连，文件不经过服务器；`push` 明确上传到服务器中转。`send` 找不到对端时不会自动降级，避免文件在用户不知情时离开局域网。

## 安装

需要 Go 1.26+（Win7 那条构建线例外，用 Go 1.20，见下）。

```bash
cd apps/client

# 本机构建（Windows 上会自动产出 dist/yankdrop.exe，并提示怎么挂右键菜单）
./build.sh

# 或者交叉编译 CLI 全平台（产物在 dist/，7~8 MB 单文件，无运行时依赖）
./build.sh --all

# 桌面版（Wails v3 + WebView2/WebKit）
npm run client:ui:build        # 构建前端并同步到 cmd/yankdrop-gui/dist
go build -o dist/yankdrop-gui.exe ./cmd/yankdrop-gui
```

`./build.sh` 在 Windows 上跑完会打印一行可直接粘的右键菜单安装命令：它优先指向 `dist/yankdrop-gui.exe`（GUI 入口不弹控制台），只有 CLI 时会指向 `dist/yankdrop.exe` 并加 `-Mode cli`。不想看这段提示：`YANKDROP_SKIP_MENU_HINT=1 ./build.sh`。

安装包（Inno Setup，见 `installer/installer.iss`）卸载时默认保留本机数据（聊天记录、附件、配置、传输历史，位于 `%AppData%\yankdrop`），重新安装后可继续使用；卸载页勾选「同时删除本机数据」则连同 WebView2 用户数据与 %TEMP% 残留一并清除，但不碰接收文件目录、网盘与 sync/auto-drop 监视目录。

### Windows 7：浏览器界面（聊天 / 网盘 / 传输）+ CLI

桌面 GUI 是 Wails v3，要求 Go 1.26；而 Go 1.21 起编译器会把 PE 的
MajorSubsystemVersion 写成 10.0，Win7 加载器先比对这一项，直接拒绝启动。
这是 Go 官方划的线，原生窗口在 Win7 上没有出路。

但「界面」不只有原生窗口一条路：`yankdrop ui` 起一个**只绑 127.0.0.1 的
本地页面**，用系统里现成的浏览器当 GUI（Win7 上能装的最后一代浏览器——
Chrome 109 / Firefox 115 ESR——渲染这套页面绰绰有余）。页面随 exe 内嵌，
零外部资源：

```bash
./build-win7.sh            # → dist/yankdrop-win7-amd64.exe（PE 子系统 6.1）
./build-win7.sh --package  # → release/YankDrop-Win7-CLI-v<版本>.zip
```

`yankdrop ui` 的三个区块与 Win10/11 的 GUI **协议完全一致**，可以互相发现、
互传、互聊：

| 区块 | 能力 |
| --- | --- |
| 传输 | mDNS 设备表、发送（浏览器上传 → QUIC 直连）、接收默认开启、进度 / 取消、文本投递（收到进剪贴板）、记录落盘 |
| 聊天 | 1 对 1 文字 / 图片 / 文件 / 语音、大文件卡片（按需拉取）、表情回应、撤回、编辑、已读回执、TOFU 好友；群聊帧按「老客户端」语义明确拒绝 |
| 网盘 | 开关共享、令牌 + 二维码（7 天有效，一键轮换）、上传口令、默认只读 |

实现上的两个关键点：

1. **聊天与网盘直接复用 `internal/chat` / `internal/drive`**（GUI 同款包），
   协议、落盘格式（会话 JSONL、附件目录）与桌面版一致——两个版本可以共用
   同一台机器的聊天历史。唯一障碍是这两个包用了 `log/slog`（Go 1.21 才有），
   构建副本里用同签名的 `w7log` shim 整体替换（12 处调用全是
   `Debug/Warn/Error(msg, kv...)` 形态，替换后断言副本里不再出现 `slog.`）。
2. **`internal/webui` 自身不碰任何 1.21+ 的库**，`build-win7.sh` 的闭包预检
   对 `slices` / `maps` / `cmp` 保持硬失败——将来谁把新的 1.21 库拉进闭包，
   报错会出现在预检里，而不是一堆「not in GOROOT」。

安全口径：管理页面只绑 127.0.0.1，且所有 POST 要求 `X-Yankdrop-UI`
自定义头（跨站请求带不了自定义头，预检即被拦）；对局域网开放的只有
网盘页面——走 `internal/drive` 自己的 netguard + 令牌 + 口令闸。

## 用法

**接收方**先开一个等待：

```bash
yankdrop recv                      # 存到当前目录
yankdrop recv --dest ~/Downloads    # 指定目录
yankdrop recv --name "我的 MacBook"  # 局域网里显示的名字
yankdrop recv --port 45888          # 固定端口（默认自动分配）
```

**发送方**直接给文件：

```bash
yankdrop send report.pdf photos/    # 目录会递归，结构保留
yankdrop send --to "我的 MacBook" a.zip   # 指定接收方
yankdrop list                       # 先看看局域网里有谁
```

## 脚本化

CLI 的输出与退出码按「能进 CI」的标准设计：JSON 走 stdout，人读的错误走 stderr，
两者互不污染。退出码约定：**0** 成功 · **1** 业务失败 · **2** 参数错误 · **130** 用户中断（Ctrl+C）。

```bash
# 局域网里有没有可收设备（jq 取地址与是否兼容）
yankdrop list --json | jq -r '.peers[] | select(.compatible) | .addr'

# 发送并拿到结构化结论：逐文件 sha256 在 digests 里，可直接落台账
yankdrop send --json --quiet --to 192.168.1.9:45888 report.pdf \
  | jq -r '.ok, (.digests[]?.sha256)'

# 失败也是 JSON（ok=false + error），退出码非 0——脚本里一行判断
yankdrop send --json a.zip > result.json || echo "发送失败：$(jq -r .error result.json)"

# 接收端给脚本加一道与 GUI 同款的闸：单批上限（超出直接拒收）
yankdrop recv --dest /srv/inbox --max-mb 2048
```

`send --json` 的字段：`ok` / `peer{name,addr,fingerprint}` / `fileCount` /
`totalBytes` / `durationMs` / `verified` / `mismatches[]`（内容不一致的文件名）/
`digests[]{name,sha256}` / `error`。`list --json` 的字段：`count` /
`peers[]{name,addr,version,appVersion,fingerprint,compatible,os,lastSeen}`。

## 工作方式

```
发送方                         接收方
  │                              │
  ├─ mDNS 查询 _yankdrop._tcp ──→ │  （发现，拿到 IP:port）
  │                              │
  ├─ QUIC 连接（TLS 1.3）────────→ │
  │                              │
  ├─ 控制流：manifest ───────────→ │
  ├─ 数据流 1：文件 0 字节 ──────→ │  每文件一条独立流
  ├─ 控制流：file-end ──────────→ │
  ├─ 数据流 2：文件 1 字节 ──────→ │
  ├─ 控制流：transfer-end ──────→ │
  │                              │
  │ ←──────────── 控制流：digests │  逐文件 sha256
  │                              │
  └─ 比对 → 一致则 verified       │
```

几个关键设计：

**控制帧与文件字节走不同的流**。混在一个流里就得自己造分帧协议；分开之后控制帧天然可靠有序，文件字节只管灌，实现简单得多。

**1 MiB 分片**。浏览器版用 64 KiB 是因为 RTCDataChannel 的帧开销相对高；QUIC 的流控按字节给，小分片纯属增加调度开销。1 MiB 在千兆网约 8ms 传完，够快也不至于让进度条迟钝。

**流控窗口 32 MiB / 64 MiB**。窗口太小会让高速网络上的吞吐被 RTT 锁死（窗口 ÷ RTT = 最大吞吐）。这和浏览器版的背压水位是同一个道理，只是换了个名字。

**边读边发边算 sha256**。用 `io.TeeReader` 的思路让「写出去」与「算摘要」共享同一份字节流，不读两遍、不整块进内存。

**自签证书（v0.5 起落盘持久化）**。QUIC 强制 TLS，局域网里没有 PKI 可用。证书存在用户配置目录（`cert.pem` / `key.pem`，0600），指纹写进 mDNS TXT 并用于拨号时校验——这样「记住这台设备」才有意义，冒充同名设备也会在握手阶段失败。v0.4 每次启动重新生成，指纹每次都变，TOFU 无从谈起。

## 安全上做了什么

**路径穿越防护**（`safeNames`）。对端可以在文件名里写 `../../.ssh/authorized_keys`，直接落盘就是任意文件写入。清理规则：反斜杠统一成斜杠、去掉盘符与根、`.` 与 `..` 段直接丢弃（不是替换，是删除）、Windows 非法字符换 `_`、深度上限 16 层。同时保留子目录结构——用户发一个目录就该收到一个目录。

**mDNS TXT 转义还原**（`unescapeTXT`）。`miekg/dns` 把非 ASCII 字节转成 `\NNN`，而且用的是**十进制**（`\127..\255` 就是 ASCII 127..255）。按八进制解会把 `230` 解成 `0x98`，中文设备名直接乱码。这个坑实现时真踩过一次，所以有专门的回归测试钉住。

**分片大小校验**。每个文件的实收字节数必须等于清单里声明的大小，不符立即失败——宁可报错，也不产出「能打开但内容残缺」的文件。

## 测试

```bash
go vet ./...
go test ./...

# 跳过依赖环境的两项（mDNS 组播、24MB 大文件）
go test -short ./...
```

覆盖：

| 文件 | 覆盖 |
| --- | --- |
| `internal/transfer/quic_test.go` | 单/多文件往返、空文件、跨分片、进度单调、路径穿越、非法规格字符、大文件流式、连接失败 |
| `internal/api/client_test.go` | 注册/登录、401 自动刷新重放、建单（relay 带过期 / lan 不带）、匿名凭码取件、分片发原始字节 |
| `internal/discovery/mdns_test.go` | 真实 mDNS 注册+自发现、中文名还原、TXT 转义往返、超时语义 |

真实双进程验证（本项目开发时跑过）：

```bash
# 终端 1
./yankdrop recv --port 45888 --dest /tmp/inbox

# 终端 2
./yankdrop send a.txt big.bin empty.dat
# → 3 个文件 · 5.0 MB · 82ms · 83.4 MB/s · sha256 已与对方核对一致
```

## 已知边界

- **只在同一片局域网**。跨网直接报错，不降级中转。
- **断点续传以 `.ydpart` 为准（v0.5 起）**。要点：
  - 传输中的文件写成 `<名字>.ydpart`，**完成才改名**到最终路径。所以收件目录里出现的文件一定是完整的，不会出现「能打开但内容残缺」；
  - 续传判据是 `.ydpart` 的长度，与同名冲突策略**无关**——v0.4 用目标文件长度，在默认的「自动改名」策略下永远命不中（第二次会算成 `report (2).pdf`，于是从 0 重传），等于没做；
  - 进程被 kill、机器重启后重跑同一条 `send`，会从断点继续；
  - 目标里遗留的、超过 7 天没续传的 `.ydpart` 会在接收端启动时被清掉。
- **不参与浏览器的传输**。两条通道完全独立：浏览器版走信令 + WebRTC，客户端走 mDNS + QUIC。它们能在同一片网里共存，但互相发现不到。
- **mDNS 依赖组播**。某些企业网络或容器环境禁用组播，此时 `list`/`send` 找不到对端。可以用 `--to` 配合已知 IP 直连（端口固定时）。

## 桌面版（v0.5）

`cmd/yankdrop-gui` 是常驻托盘的同功能图形界面，命令行版仍然保留（排查、脚本、服务器上都能用）。

| 能力 | 说明 |
| --- | --- |
| 拖放发送 | 走系统级拖放（`EnableFileDrop` + `data-file-drop-target`），拿到的是绝对路径。HTML5 的 `File.path` 在 WebView2 里不存在，不能靠它 |
| 收件进度 / 取消 | 收和发共用一张进度卡片，随时可取消（每笔独立 ctx） |
| 收件确认 | 可选「投递前确认」：对方要发东西时先问你接不接；白名单设备自动放行 |
| 发文本 | 把一段话/链接发给对方，接收端直接进剪贴板，不落盘 |
| 多选群发 | 勾选多台设备，依次发送，逐台汇报结果 |
| 固定端口 | 端口不再每次随机，复制出去的 `IP:端口` 重启后仍然有效 |
| 身份证 / 防冒充 | 证书落盘持久化，指纹写进 mDNS TXT；发送时校验对端指纹，指纹不符直接握手失败 |
| 单实例 | 第二次启动把参数转给已在运行的实例并退出，不会出现两个托盘图标 |
| 右键发送 | `yankdrop-gui.exe --send <路径...>` 直接把文件塞进待传清单，配套安装脚本见下 |
| 中英双语 | 界面默认中文，可切英文并记住；托盘菜单、系统通知、窗口标题一起切 |
| 接收保护 | 单次接收上限（MB）、磁盘剩余空间预检、`.ydpart` 定时清扫 |
| 记录操作 | 打开所在位置 / 复制路径 / 再发一次 |

安全性上仍有一条明确的边界：**证书是自签的，信任模型是 TOFU（首次使用即信任）**。第一次连接时你看到的指纹就是你要核对的东西；指纹变了说明换了机器（或有人冒充）。

## 界面语言

默认中文，切换入口在「设置 → 外观 → 语言 / Language」，选择写进 `settings.json` 的 `language` 字段，重启后照旧。

不是只翻前端：托盘菜单、托盘提示、系统通知标题与正文、通知动作「打开所在目录」、窗口标题、选目录对话框都由 Go 侧创建，`SetSettings` 检测到语言变化时会一并重建（`internal/desktop/i18n.go` + `runtime.go` 的 `applyLanguageChrome`）。否则会出现「主界面英文、托盘中文」这种切了一半的状态。

翻译文案在 `frontend/src/i18n.js`，`zh` 与 `en` 是两张同键的表：

- 静态文案在 `index.html` 上用 `data-i18n` / `data-i18n-html` / `data-i18n-placeholder` / `data-i18n-title` / `data-i18n-aria` 标注；
- 动态文案（toast、设备卡、记录表、传输卡片）统一走 `t('key', { 占位符 })`；
- 占位符是 `{name}`，不做复数变形——英文里的 `file(s)` 直接写进句子，比引一套 plural 规则简单，也不会出现「1 files」。
- 漏译不会显示原始 key：`t()` 会回落到中文，再回落到 key 本身。

加文案时改三处：`i18n.js` 的 `zh`、`i18n.js` 的 `en`、使用点。两张表缺键会让界面露出中文（而不是崩），所以新增功能时最好顺手 grep 一下 `data-i18n`。

## 资源管理器右键菜单（Windows）

```powershell
# 装（默认调 GUI，菜单跟随客户端已保存的语言）
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1

# 指定 exe / 强制英文 / 挂 CLI
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -ExePath "apps\client\dist\yankdrop-gui.exe" -Lang en
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Mode cli

# 卸
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
```

也可以直接双击 `scripts\install-context-menu.cmd`。`./build.sh` 构建完会把上面第一条命令原样打出来，复制即用。

装四条入口（全部 HKCU，不需要管理员）：

| 位置 | 行为 |
| --- | --- |
| 文件（可多选） | `yankdrop-gui.exe --send "<选中的文件…>"` → 窗口到前台，待传清单已就绪 |
| 文件夹 | 同上，目录会被递归展开并保留相对结构 |
| 文件夹空白处（Shift） | 打开客户端接收文件 |
| 桌面空白处（Shift） | 同上 |

几个实现上的取舍：

- **默认调 GUI 而不是 CLI**：GUI 有单实例锁，第二次启动只会把参数转给已运行的实例；CLI 是另一条独立通道，会额外弹一个控制台窗口。没有 WebView2 的机器用 `-Mode cli`。
- **多选靠 `MultiSelectModel=Player`**：设了它，Explorer 才会把 `%1` 展开成「所有选中项的完整路径」，每个自带引号。上限约 100 个。
- **必须用 .NET 的 Registry API**：注册表路径里有 `*`（所有文件类型），PowerShell 的 `-Path` 会把它当通配符 —— `Test-Path` 说没有、`New-Item` 静默不建键，最后脚本报「装好了」而菜单里什么都没有。这是「右键菜单不出现」最容易被误判成 Windows 缓存的一类 bug。
- **桌面/背景入口加了 `Extended`**：只在按住 Shift 时出现，桌面右键是高频动作，不该被一个传输工具占掉第一屏。
- **写完回读**：注册表写入失败时 .NET 不一定抛异常，脚本会读回 `command` 的值确认，失败就报红。
- **Windows 11** 的右键菜单默认折叠，要「显示更多选项」或 Shift+F10；走注册表的静态动词进不了 Win11 的一级菜单（那需要 MSIX 稀疏包），这是系统限制，不是脚本没装好。

## v0.6：并发、忙碌态与「对方没装也能收」

这一轮的目标不是加快传输，而是把三件长期存在的事补上：**多目标并发**、
**失败可见性**、**没有客户端的人怎么参与**。

### 传输任务模型

以前是一次传输一张卡。群发时每台设备的 `transfer:done` 都会把卡片改成
「已完成」，下一台的进度又把它拉回来；收、发同时进行时还会互相盖掉。
现在每笔传输有 `taskId`，`transfer:start` / `progress` / `done` 三个事件都带上它，
前端按 id 维护任务行：

- 多台设备**并发**发送（`sendTo` 里每台一个 goroutine），不再排队等前一台；
- 批次进行中再点发送会直接返回 `yd:busy`，不再静默起第二笔；
- 整批全部成功后清空待传清单；有失败则保留，方便直接重试。

### 接收端：忙就明说

旧实现「收完一笔才 accept 下一笔」，第二台设备握手成功了却卡在队列里，
发送端 5 秒拿不到 `resume` 就退化成「无续传、无确认」硬灌，大文件时看着像死了。
现在 accept 循环 + 容量 1 的信号量：第二笔进来立刻读掉清单、回 `error` 帧
（「对方正在接收另一笔」），对端看到的是一句人话，而不是超时。

`StopReceive` 也从「cancel 就返回」改成「等监听真正关闭」。旧版靠
`SetSettings` 里 `sleep(120ms)` 兜住端口占用，快速连点开关必现 `EADDRINUSE`。

### 失败也要留痕

接收失败以前只弹一条 toast，不进历史——于是「成功率」只统计了发送失败，
数字永远偏高。现在成功/失败/被拒都写 `history.jsonl`（带 `ok:false` 与原因），
`history.jsonl` 超过 3 MB 自动重写成最近 2000 条（旧版只读时截断，文件无限增长）。

### 手机扫码互传（零安装）

`internal/lanshare` 是一个只跑在局域网里的 HTTP 页面：

| 能力 | 说明 |
| --- | --- |
| 手机 → 电脑 | 浏览器选文件即传，落 `<名字>.ydpart` 收完才改名 |
| 电脑 → 手机 | 「开放待传清单」把选中的文件挂成下载项，绝不列目录 |
| 手机 → 剪贴板 | 页面里发一段文字，直接进电脑剪贴板 |

三条硬边界：**只认私网来源**（公网转发一律 403）、**一次性令牌**（写在二维码
URL 里，落到 HttpOnly Cookie）、**不落内存**（裸 body 直接流到磁盘，不走 multipart）。

### 其它

| 能力 | 说明 |
| --- | --- |
| 全局热键 | `CmdOrCtrl+Shift+V` 把剪贴板发给上次那台设备 |
| 发送限速 | 按累计字节节流；分片会缩到约 100ms 数据量，取消最多等 100ms |
| 每日接收配额 | 单批上限之外的第二道闸，按天累计（历史里算，重启不清零） |
| 只接受信任设备 | 不在白名单里的投递直接拒，比「每次问一句」更适合开放工位 |
| 地址簿 | 手动 `IP:端口` 记下来；首次成功发送后自动记住对端指纹（TOFU） |
| 网络自检 | 接收状态 / mDNS 组播 / 网卡 / 空间 / 防火墙逐项体检，防火墙可一键加规则 |
| 记录搜索 | 文件名、设备、路径全文搜索 + 方向/时间窗过滤 + CSV 导出（UTF-8 BOM / RFC 4180 / CSV 注入防护，与 web 审计导出同口径） |
| 托盘「最近收到」 | 收到即入菜单，点一下定位文件 |
| 接收三态 | 在线 / 勿扰（自动拒收投递，本机零打扰）/ 隐身（停止广播，仍可发送）；设置页与托盘一键切换 |
| 托盘未读角标 | 有人发消息时托盘图标变红点，菜单直达「跳到未读会话」 |
| 传输报告 | 发送成功的任务卡与记录页一键复制「清单 + 逐文件 sha256 + 耗时」，贴给对方当凭证 |
| 自动更新 | 后台下载 + sha256 强制校验；配了发布公钥（`YANKDROP_UPDATE_PUBKEY`）再加 ed25519 验签，验不过拒绝自动安装；用户点「立即升级」才原地替换并重启 |
| Linux 菜单 | `scripts/install-linux-menu.sh`（Nautilus/Nemo/Caja 脚本 + 桌面项） |
| macOS 快速操作 | `scripts/install-macos-quick-action.sh`（访达右键「用拽一下发送」，未在真机验证） |

### 0.6.1：把上一版自己挖的坑填掉

| 缺陷 | 后果 | 修法 |
| --- | --- | --- |
| 每日额度用尽时 `MaxBytes=0` | 0 在协议里表示「不限」——**配额完全失效**，且无任何报错 | 新增 `ReceiveOptions.RejectReason`，拒绝是独立信号；额度用尽回一句人话 |
| 拒收理由写完立刻断连 | 对端看到 `Application error 0x0`，真实原因（额度/超限/空间）永远到不了用户眼前 | `rejectAndWait`：关控制流后等对端断开，最多 1.2 秒 |
| 手机页面一次性并发所有上传 | 选 5 个文件有 3 个立刻 429，显示「失败」，用户以为多选就坏 | 页面内队列（最多 2 并发）+ 429 退避重排 |
| 同名并发上传 | 两条流写同一个 `.ydpart`，落盘一张拼坏的图，两边都显示「已送达」 | `reservePart` 用 `O_EXCL` 抢占，候选名同时避开 `.ydpart` |
| 下载无锁遍历 `shared` | 与「开放待传清单」并发时是未定义行为 | 先取快照再放锁 |
| 下载不支持 Range | 手机断线/系统下载器分片时只能从头再来 | 改用 `http.ServeContent` |
| 超长中文名按字节截断 | 汉字被劈成两半，文件名在 Windows/手机上显示成「□」 | 按字节预算、按 rune 边界切（`maxNameBytes=200`） |
| 停接收时在途传输不留 done | 前端任务行永远停在「进行中」，点「全部取消」却说「没有进行中的传输」 | 取消路径统一发 `transfer:done` |
| 历史追加与压缩竞态 | 压缩窗口内追加的那条随 rename 消失，不报错 | `historyMu` 串行化追加/压缩/清空；地址簿同理由 `bookmarkMu` 保护 |
| 换收件目录不重建接收端 | 界面写着新目录，文件继续落进旧目录 | `PickDestDir` 重启接收循环与手机页面 |
| 「近 7 天送达」含失败字节 | 传一半断开的 2 GB 会抬高指标 | 统计口径只取 `ok` 记录 |
| 发送计数靠 +1/-1 | 丢一条 done 事件就永久变灰 | 改为从任务表派生 `runningSends()` |
| 自检 2.5 秒只听到 1 台 | 列表里明明有三台，却报「没听到其他设备」 | 探测结果与已知设备取并集，文案分开说 |
| 端口占用只试一次 | 升级换版/快速连点开关时误报 EADDRINUSE | `listenWithRetry`（固定端口时重试 3 次，约 1.2 秒） |
| 续传前缀一次性哈希 | GB 级续传时有十几秒既无进度、也无法取消，看着像卡死 | 分段读 + `ctx` 检查；新增 `Progress.Verifying`，界面显示「校验已有数据 3.2 GB / 8.0 GB」 |

前端顺带做了两件优化：任务行从「整块 innerHTML 重建」改为增量更新（进度条的
transition 不再每 120ms 重来一次，焦点也不会被踢掉），并补上速度与剩余时间
——进度条说明「到哪了」，用户真正想知道的是「还要多久」。群发时不再逐台弹
「已发送」，结论由批次总结给一句。

### 这一轮没做的

- **暂停 / 继续**：协议层只有「取消」，暂停需要收发两端约定「停在这里等我」，
  不是加个按钮的事。现在取消后再发一次会命中 `.ydpart` 续传，效果接近，但语义不同。
- **拖文件到托盘图标**：Wails 的托盘没有文件拖放事件，做不了。
- **macOS Quick Action 真机验证**：脚本已提供（`scripts/install-macos-quick-action.sh`，
  手写标准 .workflow 包，生成端做了 plist 结构校验），但本机是 Windows，仍未在
  真机上点过一次——装完如有出入，用 Automator 打开该 workflow 检查即可。
- **Win11 一级右键菜单**：需要 MSIX 稀疏包与签名工具链，静态动词进不去一级菜单。
- **前端增量渲染**：仍是 `innerHTML` 全量重绘。这轮只做了两件止血的事：
  设备列表重建后用 `data-addr` 恢复键盘焦点；记录表按搜索/方向过滤后再渲染。
  真要做虚拟列表，等记录真的成为主要视图再说。

### 0.6.2：暂停、探测、手机入口，以及把「等」变成可见的东西

这一轮全部是「让用户少猜」：能不能连、还要多久、为什么被拒、去哪个界面扫码。

| 能力 | 说明 |
| --- | --- |
| **暂停 / 继续** | 每笔发送任务可单独暂停。停的是「读盘→写流」循环，连接保持不动（keepalive 20s 让空闲超时永不触发），因此**不需要任何协议支持**，对旧版本完全透明 |
| **测试连接** | 手动地址旁边一个按钮：QUIC 握手 + ping/pong，1 秒内分清「通 / 对方在忙 / 连不上」，并给出 RTT。以前要等 5 秒超时才知道粘错了 |
| **手机入口上移** | 「手机扫码发给我」放到接收页，不再藏在 设置 → 手机互传 → 显示 三层之后 |
| **忙碌自动重试** | 撞上对方忙时自动退避 5 秒重试 2 次，把硬失败变成「等一下就好」；`ctrlBusy` 是独立帧，不再靠匹配文案判断 |
| **忙碌本地提示** | 有人想发给你而你在收另一笔时，本机也会提示「谁试过」，而不是只有发送方知道 |
| **二维码换令牌** | 「换个链接」立即作废旧二维码（会议大屏投过码、群里转发过之后用得上） |
| **托盘剪贴板项** | 「把剪贴板发给 <设备名>」进托盘菜单，热键不再是唯一入口 |

优化：

- **进度事件合并**：Go 侧按 100ms 把「每笔任务的最新一帧」合成一条 `transfer:progress:batch`，帧数不再随并发设备数增长（10 台并发恒为 10 帧/秒，而非 80 帧/秒）。
- **记录页虚拟滚动**：只渲染视口 + 上下各 5 行，用占位块撑滚动条；2000 条记录切筛选不再重建一万个节点。
- **自检提前结束**：听到第一台设备后再收 800ms 就返回，不必死等 2.5 秒；一台都没听到才等满。
- **首次运行引导**：只对「配置文件里没有 `onboardingDone` 键」的新装用户弹一次（老用户升级不会被打扰），一步完成「确认名字/目录 → 开接收 → 自检 + 加防火墙规则」。

## 协议向后兼容

协议版本仍是 `ver=1`，ALPN 仍是 `yankdrop/1`，新增字段全部可选：

- `fp`（TXT）：老客户端忽略，发送端拿不到就只能退化为「不校验指纹」；
- `await=ask` / `decision` 帧：只在接收端要求确认时出现。老发送端不认识 `await`，会直接开流（数据最多积压一个流控窗口）；老接收端不发 `await`，新发送端照旧立即开始；
- `manifest.from` / `text`：老客户端忽略未知字段，行为不变。

## 发版流程

版本号的单一源在 `internal/version/version.go`，其余一切从它派生——

1. 改 `internal/version/version.go` 里的 `Version`，跑一次同步：
   `go run ./tools/syncversion -ts ../../packages/shared/src/version.ts`
   （info.json 与 TS 侧镜像一起对齐；CI 的 version single-source check 会校验）；
2. 提交后打 tag：`git tag vX.Y.Z && git push origin vX.Y.Z`——
   release workflow 由 `v*` tag 触发，按 tag 名构建 Windows 便携包 + NSIS 安装包；
3. 服务端配套更新三个环境变量（api 侧）：
   `CLIENT_VERSION`（可省，默认已跟单一源同步）、`CLIENT_UPDATE_SHA256`、
   `CLIENT_RELEASE_SIGNATURE`（ed25519 对 `"yankdrop-release-v1\n" + sha256hex`
   的签名 hex；配了客户端公钥 `YANKDROP_UPDATE_PUBKEY` 的用户会强制验签）。
