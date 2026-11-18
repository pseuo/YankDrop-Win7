# YankDrop Desktop Client - Windows packaging script (Win10/11 GUI)
# Run: powershell -ExecutionPolicy Bypass -File apps/client/build-package.ps1
# Output:
#   apps/client/release/YankDrop-Windows-x64-v<ver>.zip   (GUI + WebView2 bootstrapper)
#   apps/client/release/YankDrop-Setup-x64-v<ver>.exe     (Inno Setup installer, if ISCC found)
#
# Windows 7 is NOT covered here. The GUI is built with Wails v3, which needs
# Go 1.26; Go 1.21+ stamps PE MajorSubsystemVersion=10.0 and the Win7 loader
# refuses to start such binaries. Win7 gets the CLI-only build line instead:
#   bash apps/client/build-win7.sh --package

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$CLIENT_DIR  = Split-Path -Parent $MyInvocation.MyCommand.Path
$ROOT_DIR    = Split-Path -Parent (Split-Path -Parent $CLIENT_DIR)
$GUI_DIR     = Join-Path $CLIENT_DIR "cmd\yankdrop-gui"
$RELEASE_DIR = Join-Path $CLIENT_DIR "release"

$env:PATH = "C:\Program Files\Go\bin;C:\Users\$env:USERNAME\go\bin;" + $env:PATH
$env:CGO_ENABLED = "0"
$env:GOPROXY = "https://goproxy.cn,direct"

# Version: single source is internal/version/version.go. Never hardcode it here
# again - that is exactly how 0.3.0 / 0.6.2 / 0.1.0 drifted apart before.
$versionSrc = Get-Content (Join-Path $CLIENT_DIR "internal\version\version.go") -Raw
if ($versionSrc -notmatch 'var Version = "([0-9]+\.[0-9]+\.[0-9]+)"') {
  throw "cannot read Version from internal/version/version.go"
}
$VERSION = $Matches[1]
$PKG_NAME = "YankDrop-Windows-x64-v$VERSION"
$PKG_DIR = Join-Path $RELEASE_DIR $PKG_NAME
# 发布公钥信任锚（release_sign.go 的 updatePubKeysDefault）：设置了
# YANKDROP_UPDATE_PUBKEY（逗号分隔 ed25519 公钥 hex）时经 ldflags 烘进
# 二进制——用户装上即强制验签。不设置则保持退化行为（仅 sha256 校验）。
$PUBKEY_FLAG = ""
if ($env:YANKDROP_UPDATE_PUBKEY) {
  $PUBKEY_FLAG = " -X github.com/yankdrop/client/internal/desktop.updatePubKeysDefault=" + $env:YANKDROP_UPDATE_PUBKEY.Trim()
}
$LDFLAGS = "-s -w -X github.com/yankdrop/client/internal/version.Version=$VERSION$PUBKEY_FLAG"

Write-Host "== 0/6 version $VERSION =="

Write-Host "== 1/6 build frontend =="
Push-Location $ROOT_DIR
try {
  & npm run client:ui:build
  if ($LASTEXITCODE -ne 0) { throw "frontend build failed" }
} finally { Pop-Location }

Write-Host "== 2/6 sync version resource + windows resources =="
Push-Location $CLIENT_DIR
try {
  & go run ./tools/syncversion
  if ($LASTEXITCODE -ne 0) { throw "syncversion failed" }
} finally { Pop-Location }

Push-Location $GUI_DIR
try {
  & wails3 generate syso -arch amd64 -icon "build\windows\icon.ico" -manifest "build\windows\wails.exe.manifest" -info "build\windows\info.json" -out "wails.syso"
  if ($LASTEXITCODE -ne 0) { throw "syso generation failed" }
} finally { Pop-Location }

Write-Host "== 3/6 compile GUI binary =="
Push-Location $CLIENT_DIR
try {
  & go build -trimpath -ldflags "$LDFLAGS -H windowsgui" -o "yankdrop-gui.exe" ./cmd/yankdrop-gui
  if ($LASTEXITCODE -ne 0) { throw "go build (gui) failed" }
  # dist/ 放一份，和 dist/yankdrop.exe 并列，方便直接跑或挂右键菜单
  New-Item -ItemType Directory -Force (Join-Path $CLIENT_DIR "dist") | Out-Null
  Copy-Item (Join-Path $CLIENT_DIR "yankdrop-gui.exe") (Join-Path $CLIENT_DIR "dist\yankdrop-gui.exe") -Force
} finally { Pop-Location }

Write-Host "== 4/6 compile CLI binary (Win10+) =="
Push-Location $CLIENT_DIR
try {
  & go build -trimpath -ldflags "$LDFLAGS" -o "dist\yankdrop.exe" ./cmd/yankdrop
  if ($LASTEXITCODE -ne 0) { throw "go build (cli) failed" }
} finally { Pop-Location }

Write-Host "== 5/6 assemble release dir =="
Remove-Item -Recurse -Force $PKG_DIR -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $PKG_DIR | Out-Null
Copy-Item (Join-Path $CLIENT_DIR "yankdrop-gui.exe") (Join-Path $PKG_DIR "YankDrop.exe") -Force

$bootstrapper = Join-Path $GUI_DIR "build\windows\webview2\MicrosoftEdgeWebview2Setup.exe"
if (-not (Test-Path $bootstrapper)) {
  Push-Location $GUI_DIR
  try { & wails3 generate webview2bootstrapper -dir "build\windows\webview2" } finally { Pop-Location }
}
if (Test-Path $bootstrapper) {
  Copy-Item $bootstrapper (Join-Path $PKG_DIR "MicrosoftEdgeWebview2Setup.exe") -Force
} else {
  Write-Host "  WARNING: WebView2 bootstrapper missing - package will need WebView2 preinstalled"
}

# README: the template carries {{VERSION}} so the version lives in one place.
# The rendered copy also feeds the Inno Setup script (Source points at README.txt).
$tpl = Join-Path $GUI_DIR "build\windows\README.template.txt"
$readmeSrc = Join-Path $GUI_DIR "build\windows\README.txt"
if (Test-Path $tpl) {
  $text = (Get-Content $tpl -Raw -Encoding UTF8).Replace('{{VERSION}}', $VERSION)
  [System.IO.File]::WriteAllText($readmeSrc, $text, (New-Object System.Text.UTF8Encoding $true))
  Copy-Item $readmeSrc (Join-Path $PKG_DIR "README.txt") -Force
}
"$VERSION" | Set-Content -Path (Join-Path $PKG_DIR "VERSION") -Encoding ASCII

$zipPath = Join-Path $RELEASE_DIR "$PKG_NAME.zip"
Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $PKG_DIR "*") -DestinationPath $zipPath -CompressionLevel Optimal

Write-Host "== 6/6 build installer (optional) =="
# 向导背景图上的「SETUP vX.Y.Z」是画在 PNG 里的，不重渲染就还留在上一个版本。
$renderScript = Join-Path $CLIENT_DIR "installer\assets\render.js"
if (Test-Path $renderScript) {
  Push-Location $CLIENT_DIR
  try {
    & node $renderScript "--version=$VERSION"
    if ($LASTEXITCODE -ne 0) { Write-Host "  WARNING: 背景图渲染失败，安装包徽标可能还是旧版本" }
  } finally { Pop-Location }
}
$isccCandidates = @(
  (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 7\ISCC.exe"),
  "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
  "C:\Program Files\Inno Setup 6\ISCC.exe"
)
$iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($iscc) {
  & $iscc "/DMyAppVersion=$VERSION" (Join-Path $CLIENT_DIR "installer\installer.iss") | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "ISCC failed" }
  Write-Host "  installer built"
} else {
  Write-Host "  ISCC.exe not found - skipped installer (zip is still complete)"
}

Write-Host ""
Write-Host "DONE v$VERSION"
Get-ChildItem $RELEASE_DIR -Filter "*$VERSION*" |
  Select-Object Name, @{N='SizeMB';E={ if ($_.PSIsContainer) { '' } else { [math]::Round($_.Length/1MB,2) } }}
