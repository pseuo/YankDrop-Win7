# YankDrop Win7 客户端

YankDrop Win7 是一个**独立的 Windows 客户端项目**。当前支持 Windows 7 SP1 x64，以单个 Go 可执行文件交付；图形界面由客户端启动本机浏览器呈现，不依赖 Wails、WebView2 或其他桌面运行时。

本仓库不是 YankDrop 完整产品仓库：它不包含公网服务端、网站、管理后台、部署配置或其他平台客户端。跨网发送功能需要连接一个已部署且兼容的 YankDrop 服务；服务端不在本项目中构建或运行。

## 项目定位

- **运行平台**：Windows 7 SP1 x64。
- **交付形式**：命令行程序 `yankdrop.exe`，可选安装 Windows 资源管理器右键菜单。
- **图形界面**：运行 `yankdrop.exe ui`，使用本机浏览器打开嵌入在程序中的界面。Win7 可使用 Chrome 109 或 Firefox 115 ESR。
- **构建要求**：发行版使用 Go 1.20.14 构建。Go 1.21 及之后版本构建的 Windows 程序不支持 Windows 7。
- **数据位置**：默认在当前用户的系统配置目录下建立 `yankdrop` 目录；可通过 `YANKDROP_CONFIG_DIR` 指定目录，或用 `.yankdrop-portable` 文件 / `YANKDROP_PORTABLE=1` 启用便携目录。

## 功能

### 文件传输

- **局域网直传**：通过设备发现和 QUIC 传输，在设备之间直接发送文件或目录。
- **接收与续传**：接收文件、查看记录，并在支持的传输场景中恢复未完成传输。
- **显式跨网中转**：登录兼容服务并使用访问令牌，通过 `push` 上传，再由接收方凭取件信息下载。
- **安全边界清晰**：`send` 使用局域网直连；`push` 才使用服务器中转。直连失败不会自动上传文件。

### 本机浏览器界面

`ui` 提供客户端的传输、聊天和网盘操作界面。界面服务只监听本机回环地址，不作为网站托管或公网服务使用。部分页面可按配置开放给局域网设备访问，并使用客户端提供的访问控制。

聊天支持设备间私聊与群聊；网盘用于本机客户端提供的局域网文件访问。它们是客户端功能，不代表本仓库包含相应的中央服务端。

- **受信设备**：接收时可记住提供身份码的设备，在「设置 → 受信设备」查看、填写本机备注或撤销免确认。撤销后，后续投递在接收确认开启时重新询问，已经获准的传输继续完成。
- **暂停与继续**：直传发送任务支持暂停、继续及暂停后取消；文件、文本与历史转寄共用当前发送任务控制。
- **收发限速**：在「设置 → 传输限速」分别设置发送和接收上限，单位为 MiB/s，`0` 表示不限速。设置会保存，运行中的任务也会采用新值，无需重启接收端；范围为本进程 WebUI 的直传文件、文本和历史转寄。

### Windows 资源管理器入口

可选的右键菜单适用于文件、目录和接收入口。文件或目录右键会调用本地 CLI 发起发送；接收入口会启动接收端。安装脚本写入当前用户注册表，不需要管理员权限，并兼容 Windows 7 自带的 PowerShell 2.0。

## 快速使用

以下命令在 PowerShell 中运行。`yankdrop.exe` 可使用当前目录路径，也可替换成安装位置的完整路径。

启动图形界面：

```powershell
.\yankdrop.exe ui
```

启动 CLI 接收端，并将文件保存到 Downloads：

```powershell
.\yankdrop.exe recv --dest "$env:USERPROFILE\Downloads"
.\yankdrop.exe list
```

向局域网设备发送文件或目录：

```powershell
.\yankdrop.exe send report.pdf photos\
.\yankdrop.exe send --to 192.168.1.9:45888 archive.zip
```

从局域网设备拉取文件：

```powershell
.\yankdrop.exe pull 192.168.1.9:45888 remote\report.pdf
```

跨网中转需要先在兼容的 YankDrop 服务中创建访问令牌：

```powershell
.\yankdrop.exe login --server https://yank.example.com
.\yankdrop.exe push report.pdf
.\yankdrop.exe whoami
.\yankdrop.exe logout
```

## 构建与验证

在仓库根目录执行：

```bash
cd apps/client

# 构建 Windows 7 SP1 x64 可执行文件
./build-win7.sh

# 构建并打包发布 ZIP
./build-win7.sh --package

# 构建前执行 Win7 依赖下的 vet
./build-win7.sh --test

# 使用当前开发工具链运行检查和测试
go vet ./...
go test -short ./...
```

构建脚本会在隔离目录中准备 Win7 兼容的依赖和源码副本，不会为了兼容 Go 1.20 而改写工作区源码。生成的可执行文件位于 `apps/client/dist/`；发布包位于 `apps/client/release/`。

项目 CI 使用 Linux runner 执行检查、测试和交叉构建。Linux 是自动化构建环境，不是受支持的客户端运行平台。发布由版本 tag 触发，提供 Win7 ZIP、SHA-256 校验文件和发布元数据。

## 右键菜单安装

将 `yankdrop.exe` 放在固定位置后，在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 `
  -ExePath "C:\Tools\yankdrop\yankdrop.exe"
```

卸载：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
```

右键菜单启动的是带控制台的 CLI，传输进度和错误会显示在窗口中。若从发布 ZIP 安装，也可以使用包内附带的 `install-context-menu.ps1`。

## 项目结构

- `apps/client/cmd/yankdrop`：CLI 命令入口。
- `apps/client/internal`：传输、设备发现、聊天、网盘、本机 Web UI、配置和更新签名等客户端实现。
- `apps/client/build-win7.sh`：Win7 兼容构建与打包脚本。
- `scripts/install-context-menu.ps1`：Windows 右键菜单安装与卸载脚本。
- `docs/manual-acceptance.md`：需要真实 Win7 设备或外部服务配合的手工验收项目。
- `apps/client/design`：客户端设计与实现记录，不是独立的桌面 GUI 产品。

## 支持范围与边界

当前发布支持 **Windows 7 SP1 x64**。Linux、macOS、移动平台以及 Windows 10/11 原生桌面 GUI 不属于本项目的产品支持范围。旧版产品文档中的网站、服务端、管理后台和桌面 GUI 设计，不表示这些组件包含在此客户端项目中。

跨网中转需要外部兼容服务和有效访问令牌；局域网直传不要求经过该服务。除明确执行 `push` 等中转操作外，客户端不会因为局域网直传失败而静默改走中转。

## License

本项目采用 **YankDrop Non-Commercial License 1.0**（源可用，非 OSI 开源）。
- 个人学习、研究、教学及企业内部自用：免费，但必须保留 YankDrop 版权声明。
- 二次开发：允许，衍生作品须继续适用本协议并标注修改内容。
- 商业使用 / 商业销售：须事先获得书面许可，见 [LICENSE](LICENSE) 第五条。

This project is **source-available, not OSI open source**. Free for non-commercial use
with copyright retained; commercial use requires prior written permission.

## 相关文档

- [客户端构建与使用说明](apps/client/README.md)
- [Windows 右键菜单说明](apps/client/windows/README.md)
