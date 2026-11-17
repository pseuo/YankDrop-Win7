# YankDrop Desktop Client - Windows packaging script
# Run: powershell -ExecutionPolicy Bypass -File apps/client/build-package.ps1
# Output: apps/client/release/YankDrop-Windows-x64-v0.3.0.zip

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$CLIENT_DIR = Split-Path -Parent $MyInvocation.MyCommand.Path
$ROOT_DIR = Split-Path -Parent (Split-Path -Parent $CLIENT_DIR)
$GUI_DIR = Join-Path $CLIENT_DIR "cmd\yankdrop-gui"
$RELEASE_DIR = Join-Path $CLIENT_DIR "release"
$VERSION = "0.3.0"
$PKG_NAME = "YankDrop-Windows-x64-v$VERSION"
$PKG_DIR = Join-Path $RELEASE_DIR $PKG_NAME

$env:PATH = "C:\Program Files\Go\bin;" + $env:PATH
$env:CGO_ENABLED = "0"
$env:GOPROXY = "https://goproxy.cn,direct"

Write-Host "== 1/5 build frontend =="
Push-Location $ROOT_DIR
try {
  & npm run client:ui:build
  if ($LASTEXITCODE -ne 0) { throw "frontend build failed" }
} finally { Pop-Location }

Write-Host "== 2/5 generate windows resources =="
Push-Location $GUI_DIR
try {
  & wails3 generate syso -arch amd64 -icon "build\windows\icon.ico" -manifest "build\windows\wails.exe.manifest" -info "build\windows\info.json" -out "wails.syso"
  if ($LASTEXITCODE -ne 0) { throw "syso generation failed" }
} finally { Pop-Location }

Write-Host "== 3/5 compile GUI binary =="
Push-Location $CLIENT_DIR
try {
  & go build -trimpath -ldflags "-s -w -H windowsgui" -o "yankdrop-gui.exe" ./cmd/yankdrop-gui
  if ($LASTEXITCODE -ne 0) { throw "go build failed" }
} finally { Pop-Location }

Write-Host "== 4/5 assemble release dir =="
Remove-Item -Recurse -Force $PKG_DIR -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $PKG_DIR | Out-Null
Copy-Item (Join-Path $CLIENT_DIR "yankdrop-gui.exe") (Join-Path $PKG_DIR "YankDrop.exe") -Force

$bootstrapper = Join-Path $GUI_DIR "build\windows\nsis\MicrosoftEdgeWebView2Setup.exe"
if (-not (Test-Path $bootstrapper)) {
  Push-Location $GUI_DIR
  try { & wails3 generate webview2bootstrapper -dir "build\windows\nsis" } finally { Pop-Location }
}
if (Test-Path $bootstrapper) {
  Copy-Item $bootstrapper (Join-Path $PKG_DIR "MicrosoftEdgeWebView2Setup.exe") -Force
}

$tpl = Join-Path $GUI_DIR "build\windows\README.template.txt"
if (Test-Path $tpl) { Copy-Item $tpl (Join-Path $PKG_DIR "README.txt") -Force }
"$VERSION" | Set-Content -Path (Join-Path $PKG_DIR "VERSION") -Encoding ASCII

Write-Host "== 5/5 compress zip =="
$zipPath = Join-Path $RELEASE_DIR "$PKG_NAME.zip"
Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $PKG_DIR "*") -DestinationPath $zipPath -CompressionLevel Optimal

Write-Host ""
Write-Host "DONE: $zipPath"
Get-Item $zipPath | Select-Object FullName, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}
