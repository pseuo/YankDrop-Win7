# Win7 客户端 · 历史桌面 GUI 实现说明

> 历史档案：本文记录已退役的 Wails 桌面 GUI 及其多平台打包方案，不是当前产品构建指引。
> 当前唯一客户端目标为 Windows 7 SP1 x64；请使用 [`apps/client/README.md`](../README.md) 和 `build-win7.sh`。

## 退役范围

旧版曾包含 Wails v3 窗口、JavaScript 前端、托盘集成、Win10/11 安装包，以及 Linux/macOS/Android/iOS 构建模板。这些源码、依赖和打包资源已从当前客户端删除。

保留的 `internal/chat`、`internal/chatroom` 等共享 Go 包仍由 Win7 浏览器界面使用；浏览器页面实现位于 `internal/webui`，不依赖 Wails。

## 当前验证入口

```bash
cd apps/client
./build-win7.sh --test
./build-win7.sh --package
```

CI 在 Linux runner 上运行测试并使用 Go 1.20.14 构建 Windows 7 x64 ZIP。Linux runner 是构建宿主，不代表 Linux 产品支持。
