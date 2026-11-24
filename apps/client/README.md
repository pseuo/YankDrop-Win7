# YankDrop Windows 7 客户端

本仓库当前只支持 **Windows 7 SP1 x64**。产品以 Go 1.20.14 构建的 CLI 交付，`yankdrop ui` 在本机浏览器中提供图形界面。Linux runner 只承担 CI 构建和测试，不是受支持的产品平台。

## 构建与打包

所有发行二进制都必须使用 Win7 构建脚本。Go 1.21 起生成的 Windows 程序不能由 Windows 7 加载。

```bash
cd apps/client

# 构建 Win7 x64 可执行文件
./build-win7.sh

# 构建并生成发布 ZIP
./build-win7.sh --package

# 按 Win7 依赖构建副本运行 vet，再构建
./build-win7.sh --test
```

发布包 `release/YankDrop-Win7-CLI-v<版本>.zip` 包含 `yankdrop.exe`、`README.txt`、`VERSION` 和 Win7 兼容的右键菜单安装脚本。发布由 `vX.Y.Z` tag 触发，Release 只上传该 Win7 ZIP，并生成 SHA256SUMS、release metadata 和构建证明。

## 浏览器界面

`yankdrop ui` 启动只绑定 `127.0.0.1` 的本地页面，并尝试打开系统浏览器。页面内嵌在 exe 中，不需另装桌面运行时。Win7 可使用 Chrome 109 或 Firefox 115 ESR。

```powershell
yankdrop.exe ui
```

界面提供传输、聊天和网盘。聊天、群聊、传输和网盘使用共享 Go 包；`build-win7.sh` 会检查 Go 1.20 兼容性，并在隔离构建副本中用 `w7log` 替换 Go 1.21 才引入的 `log/slog`。

管理页只绑定本机回环地址，所有 POST 要求 `X-Yankdrop-UI` 自定义头。局域网开放的网盘页面另由私网来源检查、令牌和口令保护。

## CLI

接收端启动监听：

```powershell
yankdrop.exe recv --dest "$env:USERPROFILE\Downloads"
yankdrop.exe list
```

发送文件或目录：

```powershell
yankdrop.exe send report.pdf photos\
yankdrop.exe send --to 192.168.1.9:45888 archive.zip
yankdrop.exe pull 192.168.1.9:45888 remote\report.pdf
```

跨网中转需先保存网页版设置中创建的访问令牌：

```powershell
yankdrop.exe login --server https://yank.example.com
yankdrop.exe push report.pdf
yankdrop.exe whoami
yankdrop.exe logout
```

`send` 使用局域网 QUIC 直连；`push` 显式走服务器中转。直连失败不会自动上传文件。

## 右键菜单

脚本兼容 Windows 7 自带的 PowerShell 2.0，不需要管理员权限：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 `
  -ExePath "C:\Tools\yankdrop\yankdrop.exe"

# 卸载
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
```

文件或目录菜单调用 CLI 发送；文件夹背景和桌面菜单启动接收，文件保存在当前用户的 Downloads 目录。控制台会保留传输结果。

## 验证

```bash
cd apps/client
go vet ./...
go test -short ./...
```

GitHub Actions 的 `Client CI` 在 Linux runner 执行检查、race 测试并构建 Win7 包。Linux/macOS、移动平台及 Win10/11 Wails 原生 GUI 均不属于当前产品支持范围；历史设计和路线记录仅供追溯。
