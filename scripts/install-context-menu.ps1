<#
.SYNOPSIS
    给 Windows 资源管理器挂上「拽一下」右键菜单。

.DESCRIPTION
    四条入口，全部写在 HKCU（不需要管理员）：
      *  文件           →  yankdrop-gui.exe --send "<选中的文件…>"
      Directory        →  同上（发整个文件夹）
      Directory\Background（Shift）→ 打开 YankDrop 接收文件
      DesktopBackground（Shift）  → 同上

    菜单调的是本地 exe，不是打开网页 —— 浏览器不允许网页拿到本地文件路径，
    「右键 → 打开网页」做不到「文件已经在里面」，那种入口比没有入口更坏
    （用户以为传了，其实没传）。

    为什么默认调 GUI 而不是 CLI：GUI 走单实例锁，文件会推进「待传清单」，
    窗口自动到前台；CLI 是另一条独立通道，会额外弹一个控制台窗口。
    想挂 CLI（例如没有 WebView2 的机器）用 -Mode cli。

.PARAMETER ExePath
    yankdrop-gui.exe / yankdrop.exe 的完整路径。省略时依次找：
    脚本旁边的 apps\client\dist、当前目录、PATH。

.PARAMETER Mode
    gui（默认）或 cli。

.PARAMETER Lang
    菜单文字语言：auto（默认，读客户端已保存的语言）、zh、en。
    auto 读 %AppData%\yankdrop\settings.json 里的 language，读不到就用中文。

.PARAMETER Uninstall
    移除全部菜单项。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -ExePath "C:\Tools\yankdrop-gui.exe" -Lang en

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-context-menu.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$ExePath,
    [ValidateSet('gui', 'cli')][string]$Mode = 'gui',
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
        $cfgPath = Join-Path $env:APPDATA 'yankdrop\settings.json'
        if (Test-Path -LiteralPath $cfgPath) {
            $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($cfg.language -eq 'en') { return 'en' }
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

function Uninstall-Menus {
    $removed = 0
    foreach ($t in $Targets) {
        try {
            $RegRoot.DeleteSubKeyTree($t.Sub, $false)
            $removed++
            Write-Host "  已移除 $($t.Sub)" -ForegroundColor DarkGray
        } catch [System.ArgumentException] {
            # 键不存在时 .NET 抛 ArgumentException，属于正常情况
        }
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
    $names = if ($Mode -eq 'gui') { @('yankdrop-gui.exe', 'yankdrop.exe') } else { @('yankdrop.exe', 'yankdrop-gui.exe') }
    $candidates = @()
    foreach ($n in $names) {
        $candidates += (Join-Path $PSScriptRoot "..\apps\client\dist\$n")
        $candidates += (Join-Path (Get-Location) $n)
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) { $ExePath = (Resolve-Path -LiteralPath $c).Path; break }
    }
    if (-not $ExePath) {
        foreach ($n in $names) {
            $cmd = Get-Command $n -ErrorAction SilentlyContinue
            if ($cmd) { $ExePath = $cmd.Source; break }
        }
    }
}

if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
    Write-Host ''
    Write-Host '没找到客户端可执行文件。' -ForegroundColor Red
    Write-Host ''
    Write-Host '先构建，再把路径显式传进来：' -ForegroundColor Cyan
    Write-Host '  cd apps\client' -ForegroundColor Gray
    Write-Host '  npm --prefix frontend run build' -ForegroundColor Gray
    Write-Host '  go build -o dist\yankdrop-gui.exe .\cmd\yankdrop-gui' -ForegroundColor Gray
    Write-Host '  powershell -File scripts\install-context-menu.ps1 -ExePath "apps\client\dist\yankdrop-gui.exe"' -ForegroundColor Gray
    Write-Host ''
    Write-Host '（没有 WebView2、只用 CLI 的机器可以加 -Mode cli）' -ForegroundColor DarkGray
    exit 1
}

$ExePath = (Resolve-Path -LiteralPath $ExePath).Path
$Language = Resolve-MenuLanguage $Lang

Write-Host "目标程序: $ExePath" -ForegroundColor DarkGray
Write-Host "调用方式: $Mode   菜单语言: $Language" -ForegroundColor DarkGray
Write-Host ''

foreach ($t in $Targets) {
    # 幂等：先删掉旧项，避免叠加出两条一模一样的菜单。
    try { $RegRoot.DeleteSubKeyTree($t.Sub, $false) } catch [System.ArgumentException] { }

    $key = $RegRoot.CreateSubKey($t.Sub)
    if (-not $key) {
        Write-Host "  ✗ 无法创建 $($t.Sub)" -ForegroundColor Red
        continue
    }

    $label = Get-MenuLabel $Language $t.Scope
    $key.SetValue('', $label, [Microsoft.Win32.RegistryValueKind]::String)
    $key.SetValue('Icon', "$ExePath,0", [Microsoft.Win32.RegistryValueKind]::String)

    # 多选：Player 允许一次选很多文件（上限约 100 个）。
    # 设了它之后 %1 会被展开成「所有选中项的完整路径列表」，每个都自带引号，
    # 于是 --send 后面直接就是一串路径，GUI 那边按参数顺序全部入队。
    if ($t.Scope -eq 'file' -or $t.Scope -eq 'dir') {
        $key.SetValue('MultiSelectModel', 'Player', [Microsoft.Win32.RegistryValueKind]::String)
    }

    # 桌面/文件夹背景是高频右键位置，挂一个传输工具会挤掉系统项：
    # 加 Extended 让它只在按住 Shift 时出现。
    if ($t.Scope -eq 'dirbg' -or $t.Scope -eq 'desktop') {
        $key.SetValue('Extended', '', [Microsoft.Win32.RegistryValueKind]::String)
    }

    if ($Mode -eq 'gui') {
        # GUI 自己不弹控制台，也不需要 pause：窗口就是反馈。
        $commandLine = if ($t.Scope -eq 'file' -or $t.Scope -eq 'dir') {
            "`"$ExePath`" --send `"%1`""
        } else {
            # 不带参数启动 = 打开窗口并自动开始接收（默认行为）。
            "`"$ExePath`""
        }
    } else {
        # CLI 把进度写在控制台上：用 cmd /c ... & pause 让窗口留住，
        # 否则传输一结束窗口就消失，用户看不到结果。
        $commandLine = if ($t.Scope -eq 'file' -or $t.Scope -eq 'dir') {
            "cmd.exe /c `"`"$ExePath`" send `"%1`" & echo. & pause`""
        } else {
            "cmd.exe /c `"`"$ExePath`" recv --dest `"%USERPROFILE%\Downloads`"`""
        }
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
Write-Host '  · Windows 11 的右键菜单默认折叠：点「显示更多选项」，或直接按 Shift+F10。' -ForegroundColor DarkGray
Write-Host '  · 已打开的文件夹窗口如果还没出现，关掉重开一个。' -ForegroundColor DarkGray
Write-Host '  · 卸载：powershell -File scripts\install-context-menu.ps1 -Uninstall' -ForegroundColor DarkGray
