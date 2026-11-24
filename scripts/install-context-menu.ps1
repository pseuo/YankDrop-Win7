<#
.SYNOPSIS
    给 Windows 资源管理器挂上「拽一下」右键菜单。

.DESCRIPTION
    四条入口，全部写在 HKCU（不需要管理员）：
      *  文件           →  yankdrop.exe send "<选中的文件…>"
      Directory        →  同上（发整个文件夹）
      Directory\Background（Shift）→ yankdrop.exe recv --dest Downloads
      DesktopBackground（Shift）  → 同上

    Win7 版本是 CLI + 浏览器界面，不包含 Wails 原生 GUI。

.PARAMETER ExePath
    yankdrop.exe 的完整路径。省略时依次找：
    脚本旁边的 apps\client\dist、当前目录、PATH。

.PARAMETER Mode
    cli（唯一支持模式）。

.PARAMETER Lang
    菜单文字语言：auto（默认，读客户端已保存的语言）、zh、en。
    auto 读 %AppData%\yankdrop\settings.json 里的 language，读不到就用中文。

.PARAMETER Uninstall
    移除全部菜单项。

.PARAMETER SendTo
    额外在「发送到」菜单中创建指向 CLI 的快捷方式（单个文件）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -ExePath "C:\Tools\yankdrop.exe" -Lang en

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$ExePath,
    [ValidateSet('cli')][string]$Mode = 'cli',
    [ValidateSet('auto', 'zh', 'en')][string]$Lang = 'auto',
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$VerbKey = 'YankDrop'

# 注册表路径里有个 `*`（所有文件类型），这决定了必须用 .NET 的 Registry API：
# PowerShell 的 `HKLM:\...\Classes\*\shell\...` 在 -Path 下会把 `*` 当通配符，
# 于是 Test-Path 说没有、New-Item 静默不建键，最后脚本报「装好了」，
# 右键菜单里却什么都没有 —— 这类问题最容易被误判成 Windows 缓存。
$RegRoot = [Microsoft.Win32.Registry]::CurrentUser

# scope: file / dir / dirbg / desktop
$Targets = @(
    @{ Sub = 'Software\Classes\*\shell\' + $VerbKey;                  Scope = 'file' },
    @{ Sub = 'Software\Classes\Directory\shell\' + $VerbKey;          Scope = 'dir' },
    @{ Sub = 'Software\Classes\Directory\Background\shell\' + $VerbKey; Scope = 'dirbg' },
    @{ Sub = 'Software\Classes\DesktopBackground\Shell\' + $VerbKey;  Scope = 'desktop' }
)

function Resolve-MenuLanguage {
    param([string]$Want)
    if ($Want -ne 'auto') { return $Want }
    try {
        # ConvertFrom-Json 和 Get-Content -Raw 都是 PS 3.0 才有的；
        # Win7 出厂自带 PowerShell 2.0，走到这里会直接报错。读整份文本
        # 再挑 language 字段，PS 2.0 → 5.x 都能用。
        $cfgPath = Join-Path $env:APPDATA 'yankdrop\settings.json'
        if (Test-Path -LiteralPath $cfgPath) {
            $text = [IO.File]::ReadAllText($cfgPath)
            if ($text -match '"language"\s*:\s*"en"') { return 'en' }
        }
    } catch {
        # 配置读不出来不是错误：装个右键菜单不该因为 JSON 坏掉而失败。
    }
    return 'zh'
}

function Get-MenuLabel {
    param([string]$Language, [string]$Scope)
    if ($Language -eq 'en') {
        switch ($Scope) {
            'file'   { return 'Send with YankDrop' }
            'dir'    { return 'Send this folder with YankDrop' }
            default  { return 'YankDrop - receive files here' }
        }
    }
    switch ($Scope) {
        'file'  { return '用「拽一下」发送' }
        'dir'   { return '用「拽一下」发送这个文件夹' }
        default { return '拽一下 · 在此接收文件' }
    }
}

function Remove-SubKeyTreeCompat {
    param([Microsoft.Win32.RegistryKey]$Root, [string]$Sub)
    # DeleteSubKeyTree 的两参重载（带 throwOnMissing）是 .NET 4.0 才加的；
    # Win7 出厂的 PowerShell 2.0 跑在 .NET 3.5 上，绑定不到这个重载，会报
    # 「找不到 DeleteSubKeyTree 的重载，参数计数为 2」然后整个脚本中断。
    # 先探测存在性，再走 .NET 2.0 就有的单参版本，各版本通用。
    $existing = $Root.OpenSubKey($Sub)
    if ($null -eq $existing) { return $false }
    $existing.Close()
    try { $Root.DeleteSubKeyTree($Sub) } catch { return $false }
    return $true
}

function Uninstall-Menus {
    $removed = 0
    foreach ($t in $Targets) {
        if (Remove-SubKeyTreeCompat $RegRoot $t.Sub) {
            $removed++
            Write-Host "  已移除 $($t.Sub)" -ForegroundColor DarkGray
        }
    }
    # 「发送到」快捷方式一并移除（与安装侧对称；文件不存在算作没装过）。
    $sendToLnk = Join-Path ([Environment]::GetFolderPath('SendTo')) '拽一下 YankDrop.lnk'
    if (Test-Path -LiteralPath $sendToLnk) {
        Remove-Item -LiteralPath $sendToLnk -Force
        $removed++
        Write-Host "  已移除 $sendToLnk" -ForegroundColor DarkGray
    }
    if ($removed -eq 0) {
        Write-Host '没有找到已安装的菜单项，无需卸载。' -ForegroundColor Yellow
    } else {
        Write-Host "完成：移除 $removed 处菜单项。" -ForegroundColor Green
    }
}

if ($Uninstall) {
    Uninstall-Menus
    return
}

# ── 定位 exe ──
if (-not $ExePath) {
    # $PSScriptRoot 在 PS 2.0 只对模块生效，普通脚本里是空值（PS 3.0 起才有）；
    # MyInvocation 两条版本都拿得到脚本所在目录。
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $names = @('yankdrop.exe')
    $candidates = @()
    foreach ($n in $names) {
        $candidates += (Join-Path $scriptDir "..\apps\client\dist\$n")
        $candidates += (Join-Path (Get-Location) $n)
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) { $ExePath = (Resolve-Path -LiteralPath $c).Path; break }
    }
    if (-not $ExePath) {
        foreach ($n in $names) {
            $cmd = Get-Command $n -ErrorAction SilentlyContinue
            # .Source 是 PS 3.0 才加的属性；PS 2.0 的 ApplicationInfo 只有 .Path / .Definition
            if ($cmd) { $ExePath = $cmd.Path }
            if (-not $ExePath -and $cmd) { $ExePath = $cmd.Definition }
            if ($ExePath) { break }
        }
    }
}

if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
    Write-Host ''
    Write-Host '没找到客户端可执行文件。' -ForegroundColor Red
    Write-Host ''
    Write-Host '先构建，再把路径显式传进来：' -ForegroundColor Cyan
    Write-Host '  cd apps\client' -ForegroundColor Gray
    Write-Host '  bash apps\client\build-win7.sh --package' -ForegroundColor Gray
    Write-Host '  powershell -File scripts\install-context-menu.ps1 -ExePath "apps\client\release\YankDrop-Win7-CLI-v<版本>\yankdrop.exe"' -ForegroundColor Gray
    Write-Host ''
    Write-Host ''
    exit 1
}

$ExePath = (Resolve-Path -LiteralPath $ExePath).Path
$Language = Resolve-MenuLanguage $Lang

Write-Host "目标程序: $ExePath" -ForegroundColor DarkGray
Write-Host "调用方式: $Mode   菜单语言: $Language" -ForegroundColor DarkGray
Write-Host ''

foreach ($t in $Targets) {
    # 幂等：先删掉旧项，避免叠加出两条一模一样的菜单。
    # （走 PS2 兼容的删除 helper：两参重载在 Win7 的 .NET 3.5 上不存在。）
    [void](Remove-SubKeyTreeCompat $RegRoot $t.Sub)

    $key = $RegRoot.CreateSubKey($t.Sub)
    if (-not $key) {
        Write-Host "  ✗ 无法创建 $($t.Sub)" -ForegroundColor Red
        continue
    }

    $label = Get-MenuLabel $Language $t.Scope
    $key.SetValue('', $label, [Microsoft.Win32.RegistryValueKind]::String)
    $key.SetValue('Icon', "$ExePath,0", [Microsoft.Win32.RegistryValueKind]::String)

        # CLI 启动接收后保持控制台窗口，供用户观察接收状态。
    if ($t.Scope -eq 'file' -or $t.Scope -eq 'dir') {
        $key.SetValue('MultiSelectModel', 'Player', [Microsoft.Win32.RegistryValueKind]::String)
    }

    # 桌面/文件夹背景是高频右键位置，挂一个传输工具会挤掉系统项：
    # 加 Extended 让它只在按住 Shift 时出现。
    if ($t.Scope -eq 'dirbg' -or $t.Scope -eq 'desktop') {
        $key.SetValue('Extended', '', [Microsoft.Win32.RegistryValueKind]::String)
    }

    $commandLine = if ($t.Scope -eq 'file' -or $t.Scope -eq 'dir') {
        "cmd.exe /c `"`"$ExePath`" send `"%1`" & echo. & pause`""
    } else {
        "cmd.exe /c `"`"$ExePath`" recv --dest `"%USERPROFILE%\Downloads`" & echo. & pause`""
    }

    $cmdKey = $key.CreateSubKey('command')
    $cmdKey.SetValue('', $commandLine, [Microsoft.Win32.RegistryValueKind]::String)
    $cmdKey.Close()
    $key.Close()

    # 写完立刻回读：注册表写入失败时 .NET 偶尔不抛异常，
    # 「报装好了但其实没写进去」是这条路径上最坑的失败方式。
    $check = $RegRoot.OpenSubKey("$($t.Sub)\command")
    $written = if ($check) { $check.GetValue('') } else { $null }
    if ($check) { $check.Close() }
    if (-not $written) {
        Write-Host "  ✗ $($t.Sub) 写入后回读失败" -ForegroundColor Red
        continue
    }
    Write-Host "  ✓ $($t.Sub)  →  $label" -ForegroundColor Green
}

# 让资源管理器立刻重新读关联。不重启 explorer 也能生效，
# 只是已经打开的窗口可能要等下一次右键才刷新。
try {
    Add-Type -Namespace YankDrop -Name Shell -MemberDefinition @'
[DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, int flags, IntPtr item1, IntPtr item2);
'@ -ErrorAction Stop
    [YankDrop.Shell]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
} catch {
    # 通知失败不影响菜单本身，下次打开资源管理器照样能读到。
}

Write-Host ''
Write-Host '装好了。现在右键一个文件试试。' -ForegroundColor Green
Write-Host '  · Windows 7 SP1 x64：使用 Go 1.20 构建版；界面在系统浏览器中打开。' -ForegroundColor DarkGray
Write-Host '  · 已打开的文件夹窗口如果还没出现，关掉重开一个。' -ForegroundColor DarkGray
Write-Host '  · 卸载：powershell -File scripts\install-context-menu.ps1 -Uninstall' -ForegroundColor DarkGray

# SendTo 安装暂不提供：CLI 没有 GUI 的多路径入队协议。
