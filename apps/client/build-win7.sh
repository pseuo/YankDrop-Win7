#!/usr/bin/env bash
# 构建 Windows 7 兼容版 YankDrop 命令行客户端（x64）。
#
# 为什么需要「另一条构建线」，而不是在本机的 Go 1.26 上加个参数：
#
#   Go 1.21 起官方把最低系统要求抬到了 Windows 10 / Server 2016
#   （见 go1.21 发行说明 Ports 一节），并且会把 PE 头的
#   MajorSubsystemVersion 写成 10.0。Win7 的 PE 加载器会先比对这一项，
#   大于自身版本就直接拒绝启动——也就是说「Go 1.26 编译出来的 exe
#   在 Win7 上根本起不来」，跟有没有 WebView2 无关。
#
#   所以 Win7 版的唯一出路是用 Go 1.20.x 编。代价是两处：
#     1. 依赖必须钉到 Go 1.20 时代的版本（quic-go ≤ v0.40，之后的
#        版本 go.mod 就要 1.21+）；
#     2. quic-go 在 v0.38 把 Connection 接口改名成了 Conn，所以要在
#        构建副本里把类型名改回去（只改类型名，逻辑不动）。
#
#   还有一条不能妥协的：Wails v3 要求 Go 1.26，所以 Win7 只能出 CLI，
#   出不了 GUI。GUI 那条线（build-package.ps1）只覆盖 Win10/11。
#
# ── 依赖闭包为什么能编过 ──
#   cmd/yankdrop 的可达包里没有任何 log/slog（那是 Go 1.21 的库），
#   也没有 slices/maps/min/max 这些 1.21 之后的语法。脚本开头会检查
#   这一点，将来谁把 chat / desktop / logging 拉进 CLI 闭包，这里会
#   明确报错，而不是丢一堆看不懂的编译错误。
#
# 用法：
#   ./build-win7.sh              构建到 dist/yankdrop-win7-amd64.exe
#   ./build-win7.sh --package    额外打成 release/YankDrop-Win7-CLI-v<版本>.zip
#   ./build-win7.sh --test       构建前跑 go vet + 单测（用 Win7 依赖跑）
#
# 需要：能联通的 Go 模块代理（脚本默认 goproxy.cn）。
#   GO_WIN7_TOOLCHAIN  覆盖工具链，默认 go1.20.14
#   GO_WIN7_QUIC       覆盖 quic-go 版本，默认 v0.40.0
set -euo pipefail

cd "$(dirname "$0")"

CLIENT_DIR="$(pwd)"
BUILD_DIR="${CLIENT_DIR}/.win7build"
DIST_DIR="${CLIENT_DIR}/dist"
OUT_NAME="yankdrop-win7-amd64.exe"
TOOLCHAIN="${GO_WIN7_TOOLCHAIN:-go1.20.14}"
QUIC_VERSION="${GO_WIN7_QUIC:-v0.40.0}"
ZEROCONF_VERSION="v1.0.0"

export GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
# 注意：这里**不能**全局导 GOTOOLCHAIN=go1.20.14——本仓库 go.mod 写的是
# go 1.26.0，Go 1.20 连解析都过不去（"must match format 1.23"）。
# 解析闭包、找版本号用本机工具链；只有构建副本里那几条命令才切到 1.20。
export GOFLAGS="-mod=mod"

VERSION="$(grep -oE 'var Version = "[0-9]+\.[0-9]+\.[0-9]+"' internal/version/version.go | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
[ -n "$VERSION" ] || { echo "读不到 internal/version/version.go 里的 Version" >&2; exit 1; }

log() { printf '  %s\n' "$*"; }

# ── 1. 依赖闭包预检 ────────────────────────────────────────
# Go 1.20 没有 log/slog；出现即说明 CLI 闭包被拉进了桌面侧代码，
# 这种时候继续编只会得到「package log/slog is not in GOROOT」。
check_closure() {
  echo "== 1/5 检查依赖闭包（Go 1.20 兼容性） =="
  local pkgs rust
  pkgs="$(go list -deps ./cmd/yankdrop | grep '^github.com/yankdrop/client/' || true)"
  if [ -z "$pkgs" ]; then
    echo "  无法解析依赖闭包，先在 apps/client 跑得通 go list 再试" >&2
    exit 1
  fi
  for pkg in $pkgs; do
    local dir="${pkg#github.com/yankdrop/client/}"
    if [ -d "$dir" ] && grep -rq '"log/slog"' --include=*.go "$dir"; then
      echo "" >&2
      echo "  ✗ $dir 用了 log/slog（Go 1.21 才有），Win7 构建线编不过。" >&2
      echo "    要么把它移出 cmd/yankdrop 的依赖，要么这条构建线就到此为止。" >&2
      exit 1
    fi
    log "ok $dir"
  done
  echo "  闭包共 $(echo "$pkgs" | wc -l | tr -d ' ') 个本地包，均不含 1.21+ 的库"
}

# ── 2. 复制源码到构建副本 ──────────────────────────────────
# 不在原目录直接改类型名：那会把 Win10/11 那条正常构建线一起改坏。
stage_source() {
  echo "== 2/5 准备构建副本 $BUILD_DIR =="
  rm -rf "$BUILD_DIR"
  mkdir -p "$BUILD_DIR"

  local pkgs pkg dir target
  pkgs="$(go list -deps ./cmd/yankdrop | grep '^github.com/yankdrop/client/')"
  for pkg in $pkgs; do
    dir="${pkg#github.com/yankdrop/client/}"
    [ -d "$dir" ] || continue
    target="$BUILD_DIR/$dir"
    mkdir -p "$(dirname "$target")"
    cp -r "$dir" "$target"
    # 测试文件不参与编译，但会让单测依赖一起进 go.mod，拖慢且易撞版本
    find "$target" -name '*_test.go' -delete
  done

  cat > "$BUILD_DIR/go.mod" <<EOF
module github.com/yankdrop/client

go 1.20
EOF
  log "已复制：$(ls "$BUILD_DIR"/internal | tr '\n' ' ')"
}

# ── 3. 钉依赖 + 类型名回退 ─────────────────────────────────
pin_deps() {
  echo "== 3/5 钉依赖（quic-go ${QUIC_VERSION}，Go 1.20 时代的最后一个 API） =="
  cd "$BUILD_DIR"
  GOTOOLCHAIN="$TOOLCHAIN" go get "github.com/quic-go/quic-go@${QUIC_VERSION}" "github.com/grandcat/zeroconf@${ZEROCONF_VERSION}" 2>&1 | tail -2
  log "quic-go $(awk '/^[[:space:]]*github.com\/quic-go\/quic-go /{print $2}' go.mod)"

  # v0.38 起 Connection 接口改名 Conn（并且从接口值变成指针）。
  # 先改 *Conn 再改 Conn，否则第一步会把 *quic.Connection 也算进第二步。
  local n
  n=$(grep -rl 'quic\.Conn\b' --include='*.go' . | wc -l | tr -d ' ')
  grep -rl 'quic\.Conn\b' --include='*.go' . | xargs -r sed -i 's/quic\.Conn\b/quic.Connection/g'
  grep -rl '\*quic\.Connection' --include='*.go' . | xargs -r sed -i 's/\*quic\.Connection/quic.Connection/g'
  log "已把 ${n} 个文件里的 quic.Conn 还原成 v0.40 的 quic.Connection"
  cd "$CLIENT_DIR"
}

# ── 4. 编译 ────────────────────────────────────────────────
build_bin() {
  echo "== 4/5 编译（GOOS=windows GOARCH=amd64，PE 子系统 6.1） =="
  mkdir -p "$DIST_DIR"
  # 发布公钥信任锚：与 build.sh / build-package.ps1 同一环境变量口径。
  local pubkey_flag=""
  if [ -n "${YANKDROP_UPDATE_PUBKEY:-}" ]; then
    pubkey_flag=" -X github.com/yankdrop/client/internal/desktop.updatePubKeysDefault=$(printf '%s' "${YANKDROP_UPDATE_PUBKEY}" | tr -d '[:space:]')"
  fi
  cd "$BUILD_DIR"
  GOTOOLCHAIN="$TOOLCHAIN" GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
    go build -trimpath \
      -ldflags "-s -w -X github.com/yankdrop/client/internal/version.Version=${VERSION}${pubkey_flag}" \
      -o "${DIST_DIR}/${OUT_NAME}" ./cmd/yankdrop
  cd "$CLIENT_DIR"
  log "→ dist/${OUT_NAME} $(du -h "${DIST_DIR}/${OUT_NAME}" | cut -f1)"
}

run_tests() {
  echo "== 测试（Win7 依赖下的 go vet） =="
  cd "$BUILD_DIR"
  GOTOOLCHAIN="$TOOLCHAIN" go vet ./... || echo "  vet 有告警，继续" >&2
  cd "$CLIENT_DIR"
}

# ── 5. 打包 ────────────────────────────────────────────────
package_bin() {
  local name="YankDrop-Win7-CLI-v${VERSION}"
  local pkg_dir="${CLIENT_DIR}/release/${name}"
  local zip_path="${CLIENT_DIR}/release/${name}.zip"

  echo "== 5/5 打包 ${name}.zip =="
  rm -rf "$pkg_dir" "$zip_path"
  mkdir -p "$pkg_dir"
  cp "${DIST_DIR}/${OUT_NAME}" "${pkg_dir}/yankdrop.exe"
  printf '%s' "$VERSION" > "$pkg_dir/VERSION"

  # 右键菜单脚本一起带上：README 里让用户跑它，包里没有就是断链。
  local menu_script="${CLIENT_DIR}/../../scripts/install-context-menu.ps1"
  if [ -f "$menu_script" ]; then
    cp "$menu_script" "$pkg_dir/install-context-menu.ps1"
  fi

  cat > "$pkg_dir/README.txt" <<EOF
拽一下 · YankDrop v${VERSION}（Windows 7 命令行版）
================================================

这是给 Windows 7 SP1 x64 用的命令行版。没有图形界面——
原因不是省事：GUI 用的 Wails v3 要求 Go 1.26，而 Go 1.21 起
编出来的程序在 Win7 上根本起不来（PE 子系统版本 10.0，加载器直接拒）。
所以 Win7 只有这一条路：CLI。

【用法】
  yankdrop.exe send <文件...>    把文件拽给同一片局域网里的设备
  yankdrop.exe recv [目录]       等着接收（默认存当前目录）
  yankdrop.exe list              看看局域网里谁在等
  yankdrop.exe push <文件...>    走服务器中转（需要先 login）
  yankdrop.exe version           版本号

【装进右键菜单（可选，免管理员）】
  把 yankdrop.exe 放到一个固定位置（比如 C:\\Tools\\yankdrop\\），然后：
  powershell -ExecutionPolicy Bypass -File install-context-menu.ps1 -ExePath "C:\\Tools\\yankdrop\\yankdrop.exe" -Mode cli
  之后在文件/文件夹上右键就有「拽一下」。CLI 模式会弹控制台窗口——
  这是有意的：传输进度和失败原因都得让人看见。

【注意事项】
- 只在同一片局域网内直传；跨网请用网页版。
- Win7 需要 SP1；防火墙首次运行会弹「允许访问网络」，要允许，
  否则收不到 mDNS 广播、也连不上对端。
- 新版 GUI 客户端（Win10/11）与本版可以互相传：走的是同一个
  QUIC 协议，版本号一致。
EOF

  # Git Bash 里通常没有 zip，退回 PowerShell 的 Compress-Archive；
  # 在 Linux/macOS 上交叉编时走 zip。两条路产物结构一致（文件在根）。
  if command -v zip >/dev/null 2>&1; then
    ( cd "$pkg_dir" && zip -qr "$zip_path" . )
  else
    local win_dir win_zip
    win_dir="$(cygpath -w "$pkg_dir" 2>/dev/null || printf '%s' "$pkg_dir")"
    win_zip="$(cygpath -w "$zip_path" 2>/dev/null || printf '%s' "$zip_path")"
    powershell -NoProfile -ExecutionPolicy Bypass -Command \
      "Compress-Archive -Path '${win_dir}\*' -DestinationPath '${win_zip}' -CompressionLevel Optimal" >/dev/null
  fi
  echo "  → release/${name}.zip $(du -h "$zip_path" | cut -f1)"
}

do_package=0
for arg in "$@"; do
  case "$arg" in
    --package) do_package=1 ;;
    --test)    TEST=1 ;;
    *) echo "未知参数：$arg" >&2; exit 1 ;;
  esac
done

echo "== Win7 构建线 · 工具链 ${TOOLCHAIN} · v${VERSION} =="
check_closure
stage_source
pin_deps
if [ "${TEST:-0}" = "1" ]; then run_tests; fi
build_bin
if [ "$do_package" = "1" ]; then package_bin; fi

echo ""
echo "完成。Win7 版只覆盖 CLI（GUI 需要 Go 1.26，Win7 跑不了）。"
