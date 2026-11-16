# Windows 右键「拽一下」

## 为什么是右键 + CLI，而不是右键 + 网页

这是这个入口唯一诚实的设计，先说清楚：

**浏览器不允许网页接收「本地文件路径」。** 你不能让「右键一个文件 →
网页打开并把这个文件填进去」——那等于允许任意网站读取任意本地文件，
浏览器从第一天就把这条路封死了（`<input type=file>` 必须由用户亲手点）。

所以 Windows 右键菜单能做的只有两件事之一：

| 方案 | 实际行为 | 问题 |
| --- | --- | --- |
| 右键 → 打开网页 | 网页打开，但**文件不在里面** | 骗人：用户以为已经带过去了 |
| 右键 → 调本地 CLI | `yankdrop send 文件` 真的开始传 | 需要装 CLI（`apps/client`） |

选后者。多一步安装，换来的是「点了就真的在传」——
而这正是右键菜单存在的意义。

> 如果只是想「把东西甩给同事」，PWA 的分享菜单（`apps/web/public/manifest.webmanifest`）
> 已经覆盖了「先有内容、再选目标」的顺序；右键菜单覆盖的是相反的顺序
> 「在文件上、就地发起」。两者不是替代关系。

## 安装

```powershell
# 1) 先装 CLI（五平台单文件，无运行时依赖）
cd apps\client
.\build.sh --all          # 产物在 dist/，把 yankdrop.exe 放到 PATH 里

# 2) 再挂右键菜单（需要写 HKCU，不需要管理员）
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1
```

卸载：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
```

## 挂在哪几个位置

| 位置 | 注册表键 | 说明 |
| --- | --- | --- |
| 文件右键 | `HKCU\Software\Classes\*\shell\YankDrop` | 单个文件 |
| 目录右键 | `HKCU\Software\Classes\Directory\shell\YankDrop` | 整个目录（CLI 递归，结构保留） |
| 桌面背景 | `HKCU\Software\Classes\DesktopBackground\Shell\YankDrop` | 打开接收端等对方 |

三处都用 `HKCU` 而不是 `HKLM`：
写机器级注册表要管理员权限，而这个功能是「个人偏好」级别的增强，
不该为了一个右键菜单弹 UAC。

## 一个必须写明的取舍

右键启动的是**一个控制台窗口**，不是静默后台进程。

为什么不让它静默：传输要显示进度、要能看到「对方还没接收」、
要能在出错时给出可读的原因。一个没有窗口的传输，失败时用户只知道
「点了没反应」。CLI 里那句 `拽不动：<原因>` 比任何静默都值钱。

代价是屏幕上会多一个黑框。这是有意的。
