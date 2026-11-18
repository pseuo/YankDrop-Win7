#!/usr/bin/env bash
# YankDrop 桌面客户端 · 跨平台打包脚本（macOS / Linux）
#
# 用法（在对应平台的 apps/client 目录下运行）：
#   bash build-package.sh mac         # 在 macOS 上：生成 .app + .dmg
#   bash build-package.sh linux       # 在 Linux 上：生成 AppImage + deb
#   bash build-package.sh mac universal  # macOS 通用二进制（Intel + Apple Silicon）
#
# 前置：
#   - Go 1.26+、Node/npm、wails3 CLI（go install github.com/wailsapp/wails/v3/cmd/wails3@v3.0.0）
#   - macOS：Xcode Command Line Tools（xcode-select --install）
#   - Linux：GTK4 + WebKitGTK 6.0 开发库（wails3 doctor 会提示）
#   - 国内网络：export GOPROXY=https://goproxy.cn,direct
#
# Windows 请用 build-package.ps1。

set -euo pipefail
cd "$(dirname "$0")"

# 版本单一源在 internal/version/version.go（与 build.sh、build-win7.sh 同一口径）；
# 曾经手写在这里，发布 0.4.0 时 dmg 里还是 0.3.0。
VERSION="$(sed -nE 's/^var Version = "([^"]+)"/\1/p' internal/version/version.go)"
if [ -z "$VERSION" ]; then
  echo "无法从 internal/version/version.go 提取版本号（应有一行 var Version = \"…\"）" >&2
  exit 1
fi
RELEASE="release"
GUI_DIR="cmd/yankdrop-gui"
PLATFORM="${1:-}"
EXTRA="${2:-}"

export GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
export CGO_ENABLED=1   # macOS/Linux 需 CGO 调系统 WebView

build_frontend() {
  echo "== 构建前端 =="
  (cd ../.. && npm run client:ui:build)
}

build_mac() {
  echo "== 构建 macOS 应用 =="
  build_frontend
  local arch="${EXTRA:-$(uname -m)}"
  # Apple Silicon 的 uname 是 arm64，Go 也用 arm64
  (cd "$GUI_DIR" && GOOS=darwin GOARCH="$arch" go build -tags production -trimpath \
    -ldflags "-s -w" -o "../../$RELEASE/YankDrop.app/Contents/MacOS/yankdrop" ./)
  # 生成标准 .app 结构
  mkdir -p "$RELEASE/YankDrop.app/Contents/Resources"
  cp "$GUI_DIR/build/darwin/icons.icns" "$RELEASE/YankDrop.app/Contents/Resources/appicon.icns"
  cat > "$RELEASE/YankDrop.app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>拽一下 YankDrop</string>
  <key>CFBundleIdentifier</key><string>com.yankdrop.client</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleIconFile</key><string>appicon.icns</string>
  <key>CFBundleExecutable</key><string>yankdrop</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
  # 用 Wails 生成 DMG（需 hdiutil，仅 macOS）
  if command -v hdiutil >/dev/null 2>&1; then
    (cd "$GUI_DIR" && wails3 task darwin:create:dmg) || echo "  ! DMG 生成失败，.app 已可用"
  fi
  echo "完成：$RELEASE/YankDrop.app"
}

build_linux() {
  echo "== 构建 Linux 应用 =="
  build_frontend
  (cd "$GUI_DIR" && GOOS=linux go build -tags production -trimpath \
    -ldflags "-s -w" -o "../../$RELEASE/yankdrop" ./)
  mkdir -p "$RELEASE"
  cp "$GUI_DIR/build/appicon.png" "$RELEASE/yankdrop.png"
  # 生成 .desktop
  cat > "$RELEASE/yankdrop.desktop" <<DESKTOP
[Desktop Entry]
Name=拽一下 YankDrop
Comment=局域网文件直传 · 不经服务器
Exec=yankdrop
Icon=yankdrop
Type=Application
Categories=Network;FileTransfer;
DESKTOP
  # Wails 打包 AppImage/deb（需对应工具，失败不阻断）
  (cd "$GUI_DIR" && wails3 task linux:package) || echo "  ! wails3 打包失败，二进制与 .desktop 已可用"
  echo "完成：$RELEASE/yankdrop（如需 .deb/AppImage 见上方 wails3 输出）"
}

case "$PLATFORM" in
  mac|darwin|osx) build_mac ;;
  linux) build_linux ;;
  *)
    echo "用法：$0 <mac|linux> [arch]"
    echo "  mac [arm64|amd64|universal]  生成 macOS .app/.dmg"
    echo "  linux                        生成 Linux 二进制/AppImage/deb"
    echo "Windows 请用 build-package.ps1"
    exit 1
    ;;
esac
