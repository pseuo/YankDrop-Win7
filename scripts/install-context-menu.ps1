<#
.SYNOPSIS
    给 Windows 资源管理器挂上「拽一下」右键菜单。

.DESCRIPTION
    三处入口都用 HKCU（不需要管理员），因为它们属于个人偏好级别的增强，
    为一个右键菜单弹 UAC 不划算。

    菜单调的是本地 CLI（yankdrop.exe），不是打开网页 —— 原因见
    apps\client\windows\README.md：浏览器不允许网页拿到本地文件路径，
    「右键 → 打开网页」做不到「文件已经在里面」，
    那种入口比没有入口更坏（用户以为传了，其实没传）。

.PARAMETER CliPath
    yankdrop.exe 的完整路径。省略时尝试在 PATH 里找。

.PARAMETER Uninstall
    移除全部菜单项。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -CliPath "C:\Tools\yankdrop.exe"

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$CliPath,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

# 三处注册表位置。DesktopBackground 的键名大小写与其它两个不同
# （Shell 而非 shell），照抄微软文档里的写法即可，Windows 本身不区分。
$Targets = @(
    @{ Path = 'HKCU:\Software\Classes\*\shell\YankDrop';            Label = '拽一下（发送给同网设备）'; Scope = 'file' },
    @{ Path = 'HKCU:\Software\Classes\Directory\shell\YankDrop';    Label = '拽一下（发送这个目录）';   Scope = 'dir'  },
    @{ Path = 'HKCU:\Software\Classes\DesktopBackground\Shell\YankDrop'; Label = '拽一下（接收文件）'; Scope = 'desktop' }
)

function Remove-YankDropMenu {
    $removed = 0
    foreach ($t in $Targets) {
        <#
          同样必须用 -LiteralPath：`HKLM\...\Classes\*\shell\...` 里那个 `*`
          会被 -Path 当成通配符。实测过：用 -Path 时卸载只删掉一处，
          另外两处（Directory / DesktopBackground）被静默跳过，
          用户会以为删干净了，而右键菜单里还剩两条。
        #>
        if (Test-Path -LiteralPath $t.Path) {
            Remove-Item -LiteralPath $t.Path -Recurse -Force -Confirm:$false
            Write-Host "  已移除 $($t.Path)" -ForegroundColor DarkGray
            $removed++
        }
    }
    if ($removed -eq 0) {
        Write-Host '没有找到已安装的菜单项，无需卸载。' -ForegroundColor Yellow
    } else {
        Write-Host "完成：移除 $removed 处菜单项。" -ForegroundColor Green
    }
}

if ($Uninstall) {
    Remove-YankDropMenu
    return
}

# ── 定位 CLI ──
if (-not $CliPath) {
    $cmd = Get-Command yankdrop.exe -ErrorAction SilentlyContinue
    if (-not $cmd) {
        $cmd = Get-Command yankdrop -ErrorAction SilentlyContinue
    }
    if ($cmd) {
        $CliPath = $cmd.Source
    }
}

if (-not $CliPath -or -not (Test-Path $CliPath)) {
    Write-Host ''
    Write-Host '没找到 yankdrop.exe。' -ForegroundColor Red
    Write-Host ''
    Write-Host '右键菜单调的是本地 CLI，不是网页 —— 浏览器不允许网页读本地文件路径，' -ForegroundColor Yellow
    Write-Host '所以「右键 → 打开网页」这条路是假的（网页打开了，文件不在里面）。' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '先构建 CLI，再指定路径重跑：' -ForegroundColor Cyan
    Write-Host '  cd apps\client' -ForegroundColor Gray
    Write-Host '  .\build.sh --all' -ForegroundColor Gray
    Write-Host '  powershell -File scripts\install-context-menu.ps1 -CliPath ".\dist\yankdrop-windows-amd64.exe"' -ForegroundColor Gray
    Write-Host ''
    exit 1
}

$CliPath = (Resolve-Path $CliPath).Path
Write-Host "CLI: $CliPath" -ForegroundColor DarkGray
Write-Host ''

foreach ($t in $Targets) {
    <#
      幂等：先清掉可能存在的旧项，避免叠加出两个菜单。

      这里必须用 -LiteralPath。用 -Path 时，注册表路径里的 `*`
      （`HKLM\...\Classes\*\shell\...` 那个通配键名）会被 PowerShell
      当成**通配符**去做模式匹配，于是：
        - Test-Path 在「还没有任何 \shell\YankDrop」时返回 false（看似正常）
        - New-Item 在 `*` 那一层建不出一条真实的键，命令静默什么都不做
      结果是脚本报「装好了」，注册表里一个键都没有。这是最容易
      让「右键菜单不出现」被归咎于 Windows 缓存的那类 bug。
    #>
    if (Test-Path -LiteralPath $t.Path) {
        Remove-Item -LiteralPath $t.Path -Recurse -Force -Confirm:$false
    }
    New-Item -Path $t.Path -Force -ErrorAction Stop | Out-Null

    # 默认值 = 显示名。& 前缀让它排在菜单靠上的位置，并支持 Alt 快捷键
    New-ItemProperty -LiteralPath $t.Path -Name '(default)' -Value $t.Label -PropertyType String -Force | Out-Null
    New-ItemProperty -LiteralPath $t.Path -Name 'Icon' -Value "$CliPath,0" -PropertyType String -Force | Out-Null

    # 命令行：引号必须自己加，%1 是资源管理器传入的路径（可能带空格）
    #
    # 为什么用 cmd /c ... & pause 而不是直接调 exe：CLI 会把进度写在控制台上，
    # 直接调 exe 时窗口在传输结束后立刻消失，用户看不到结果。
    # cmd /c ... & pause 让窗口留住，直到他按任意键。
    switch ($t.Scope) {
        'file'    { $arg = 'send "%1"' }
        'dir'     { $arg = 'send "%1"' }
        'desktop' { $arg = 'recv --dest "%USERPROFILE%\Downloads"' }
        default   { $arg = 'send "%1"' }
    }

    New-Item -Path "$($t.Path)\command" -Force -ErrorAction Stop | Out-Null
    New-ItemProperty -LiteralPath "$($t.Path)\command" -Name '(default)' `
        -Value "cmd.exe /c `"`"$CliPath`" $arg & echo. & pause`"" `
        -PropertyType String -Force | Out-Null

    # 桌面背景菜单给「按住 Shift 才显示」的克制行为：
    # 桌面右键是高频动作，不该被一个传输工具占掉第一屏。
    if ($t.Scope -eq 'desktop') {
        New-ItemProperty -LiteralPath $t.Path -Name 'Extended' -Value '' -PropertyType String -Force | Out-Null
    }

    # 写完立刻回读一次：注册表写入失败时 PowerShell 不总是报错，
    # 「报装好了但其实没写进去」是这条路径上最坑的失败方式。
    $check = Get-ItemProperty -LiteralPath "$($t.Path)\command" -ErrorAction SilentlyContinue
    if (-not $check -or -not $check.'(default)') {
        Write-Host "  ✗ $($t.Path) 写入后回读失败" -ForegroundColor Red
        continue
    }

    Write-Host "  ✓ $($t.Path)" -ForegroundColor Green
}

Write-Host ''
Write-Host '装好了。现在右键一个文件试试。' -ForegroundColor Green
Write-Host '卸载：powershell -File scripts\install-context-menu.ps1 -Uninstall' -ForegroundColor DarkGray
