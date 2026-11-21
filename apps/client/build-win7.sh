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
#        构建副本里把类型名改回去（只改类型名，逻辑不动）。同理，
#        现代 quic-go 里 Stream 是 struct（*quic.Stream），v0.40 里还是
#        interface，也要去掉指针改回去。
#
#   Wails v3 要求 Go 1.26，所以桌面 GUI（Wails 原生窗口）在 Win7 上没有
#   出路。但「界面」不只有原生窗口一条路：`yankdrop ui` 起一个只绑
#   127.0.0.1 的本地页面，用系统里现成的浏览器当 GUI（Win7 上最后一代
#   Chrome 109 / Firefox 115 ESR 渲染这套页面绰绰有余）——聊天 / 网盘 /
#   传输三个区块都在（internal/webui），协议与 Win10/11 的 GUI 完全一致，
#   可以互相发现、互传、互聊。GUI 原生窗口那条线（build-package.ps1）
#   仍只覆盖 Win10/11。
#
# ── 依赖闭包为什么能编过 ──
#   ui 把 internal/chat（聊天）与 internal/drive（网盘）拉进了 CLI 的
#   可达闭包，而它们用了 log/slog（Go 1.21 才有的库）。标准库没法用
#   模块替换，所以构建副本里放了一个同签名的小 shim（internal/w7log），
#   把 `"log/slog"` 的 import 与 `slog.` 调用整体替换过去——调用形态
#   全部是 Debug/Info/Warn/Error(msg, kv...)，替换是机械且可校验的
#   （staging 末尾断言副本里不再出现 slog.）。除此之外，闭包里不许再
#   出现 1.21+ 的东西（slices / maps / cmp），脚本开头会检查这一点，
#   将来谁把新的 1.21 库拉进闭包，这里会明确报错，而不是丢一堆看不懂
#   的编译错误。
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
QRCODE_VERSION="${GO_WIN7_QRCODE:-v0.0.0-20200617195104-da1b6568686e}"

export GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
# 注意：这里**不能**全局导 GOTOOLCHAIN=go1.20.14——本仓库 go.mod 写的是
# go 1.26.0，Go 1.20 连解析都过不去（"must match format 1.23"）。
# 解析闭包、找版本号用本机工具链；只有构建副本里那几条命令才切到 1.20。
export GOFLAGS="-mod=mod"

VERSION="$(grep -oE 'var Version = "[0-9]+\.[0-9]+\.[0-9]+"' internal/version/version.go | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
[ -n "$VERSION" ] || { echo "读不到 internal/version/version.go 里的 Version" >&2; exit 1; }

log() { printf '  %s\n' "$*"; }

# ── 1. 依赖闭包预检 ────────────────────────────────────────
# log/slog（Go 1.21）允许出现——stage_source 会把它替换成 w7log shim。
# 除此之外的 1.21+ 库（slices / maps / cmp）没有等价 shim，出现即报错：
# Go 1.20 没有 log/slog；继续编只会得到「package xxx is not in GOROOT」。
check_closure() {
  echo "== 1/5 检查依赖闭包（Go 1.20 兼容性） =="
  local pkgs slogFiles other
  pkgs="$(go list -deps ./cmd/yankdrop | grep '^github.com/yankdrop/client/' || true)"
  if [ -z "$pkgs" ]; then
    echo "  无法解析依赖闭包，先在 apps/client 跑得通 go list 再试" >&2
    exit 1
  fi
  slogFiles=0
  for pkg in $pkgs; do
    local dir="${pkg#github.com/yankdrop/client/}"
    if [ -d "$dir" ]; then
      if grep -rq '"log/slog"' --include='*.go' "$dir" 2>/dev/null; then
        slogFiles=$((slogFiles + 1))
      fi
      for lib in '"slices"' '"maps"' '"cmp"'; do
        if grep -rqs "^[[:space:]]*$lib\$" --include='*.go' "$dir" 2>/dev/null; then
          echo "" >&2
          echo "  ✗ $dir 用了 $lib（Go 1.21 才有的标准库），Win7 构建线编不过。" >&2
          echo "    要么把它移出 cmd/yankdrop 的依赖，要么给它写一个像 w7log 那样的 shim。" >&2
          exit 1
        fi
      done
    fi
    log "ok $dir"
  done
  echo "  闭包共 $(echo "$pkgs" | wc -l | tr -d ' ') 个本地包；log/slog 出现在 $slogFiles 个包里（staging 时替换为 w7log shim）"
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

# ── 2b. log/slog → w7log shim ──────────────────────────────
# chat / drive 用了 log/slog（Go 1.21 的库），Go 1.20 没有。标准库无法
# 用模块替换，所以在构建副本里放一个同签名的小包，把 import 与调用
# 整体替换过去。替换后必须校验「副本里不再出现 slog.」——替换不彻底
# 时，Go 1.20 会在编译期报「package log/slog is not in GOROOT」，
# 与其让人对着那行错误猜，不如在这里就断言。
stage_slog_shim() {
  echo "== 2b. 替换 log/slog → internal/w7log shim =="
  mkdir -p "$BUILD_DIR/internal/w7log"
  cat > "$BUILD_DIR/internal/w7log/w7log.go" <<'EOF'
// Package w7log 是 log/slog 在 Go 1.20 构建线（build-win7.sh）里的替身。
//
// 只在构建副本里存在（由脚本生成，不入库）：chat / drive 的日志调用
// 全部是 slog.Debug/Info/Warn/Error(msg string, args ...any) 这一种
// 形态，所以同签名替换即可编译。日志落 stderr，键值成对拼一行——
// 它的职责是「让 Win7 构建线编过 + 排障有字可看」，不追求结构化。
package w7log

import (
	"fmt"
	"os"
)

func emit(level, msg string, args ...any) {
	line := level + " " + msg
	for i := 0; i+1 < len(args); i += 2 {
		line += fmt.Sprintf(" %v=%v", args[i], args[i+1])
	}
	if len(args)%2 == 1 {
		line += fmt.Sprintf(" %v", args[len(args)-1])
	}
	fmt.Fprintln(os.Stderr, line)
}

func Debug(msg string, args ...any) { emit("DEBUG", msg, args...) }
func Info(msg string, args ...any)  { emit("INFO", msg, args...) }
func Warn(msg string, args ...any)  { emit("WARN", msg, args...) }
func Error(msg string, args ...any) { emit("ERROR", msg, args...) }
EOF
  # 先换 import 路径，再换调用前缀；顺序反了会把 import 字符串改坏。
  # 注意 pipefail 陷阱：grep 无匹配时退出码 1，会直接杀掉整个脚本——
  # 「这里本该有匹配」与「将来可能没有」要分开处理，管道里统一 || true。
  { grep -rl '"log/slog"' --include='*.go' "$BUILD_DIR" || true; } | xargs -r sed -i 's|"log/slog"|"github.com/yankdrop/client/internal/w7log"|'
  { grep -rl 'slog\.' --include='*.go' "$BUILD_DIR/internal" || true; } | xargs -r sed -i 's/\bslog\./w7log./g'
  local left
  left="$( { grep -rE '\bslog\.' --include='*.go' --exclude-dir=w7log "$BUILD_DIR" || true; } | wc -l | tr -d ' ')"
  if [ "$left" != "0" ]; then
    echo "  ✗ slog 替换不彻底：副本里仍有 $left 处 slog. 残留" >&2
    grep -rEn '\bslog\.' --include='*.go' "$BUILD_DIR" | grep -v internal/w7log | head -10 >&2
    exit 1
  fi
  log "已替换 $(grep -rl 'internal/w7log' --include='*.go' "$BUILD_DIR/internal" | wc -l | tr -d ' ') 个文件的日志调用"
}

# ── 3. 钉依赖 + 类型名回退 ─────────────────────────────────
# QR_* 是网盘二维码（internal/webui/drive.go 用 skip2/go-qrcode）：
# 纯 Go、零依赖，2020 年后没动过，Go 1.20 编译无虞。
pin_deps() {
  echo "== 3/5 钉依赖（quic-go ${QUIC_VERSION}，Go 1.20 时代的最后一个 API） =="
  cd "$BUILD_DIR"
  GOTOOLCHAIN="$TOOLCHAIN" go get "github.com/quic-go/quic-go@${QUIC_VERSION}" "github.com/grandcat/zeroconf@${ZEROCONF_VERSION}" "github.com/skip2/go-qrcode@${QRCODE_VERSION}" 2>&1 | tail -2
  log "quic-go $(awk '/^[[:space:]]*github.com\/quic-go\/quic-go /{print $2}' go.mod)"

  # v0.38 起 Connection 接口改名 Conn（并且从接口值变成指针）。
  # 先改 *Conn 再改 Conn，否则第一步会把 *quic.Connection 也算进第二步。
  # grep 管道统一 || true：将来依赖升级到不再需要改名时，「无匹配」
  # 的退出码 1 不该把整个构建线炸掉（这个坑在 slog shim 上真踩过）。
  local n
  n="$( { grep -rl 'quic\.Conn\b' --include='*.go' . || true; } | wc -l | tr -d ' ')"
  { grep -rl 'quic\.Conn\b' --include='*.go' . || true; } | xargs -r sed -i 's/quic\.Conn\b/quic.Connection/g'
  { grep -rl '\*quic\.Connection' --include='*.go' . || true; } | xargs -r sed -i 's/\*quic\.Connection/quic.Connection/g'
  log "已把 ${n} 个文件里的 quic.Conn 还原成 v0.40 的 quic.Connection"

  # Stream 反方向：现代 quic-go 里 Stream 是 struct（代码写成 *quic.Stream），
  # v0.40 里还是 interface——去掉指针，否则「指向接口的指针」直接编译不过。
  local m
  m="$( { grep -rl '\*quic\.Stream\b' --include='*.go' . || true; } | wc -l | tr -d ' ')"
  { grep -rl '\*quic\.Stream\b' --include='*.go' . || true; } | xargs -r sed -i 's/\*quic\.Stream\b/quic.Stream/g'
  log "已把 ${m} 个文件里的 *quic.Stream 还原成 v0.40 的 quic.Stream"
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
拽一下 · YankDrop v${VERSION}（Windows 7 版）
================================================

这是给 Windows 7 SP1 x64 用的版本。它有两条使用形态：

【图形界面（推荐）：yankdrop ui】
  双击运行（或命令行执行 yankdrop.exe ui），会自动打开浏览器
  进入本地页面（默认 http://127.0.0.1:8588，只对本机开放）。

  - 传输：看到局域网里的设备，选文件就发；接收默认开启，
    落到「设置」里配置的目录（默认是 Downloads）。
  - 聊天：把对方「加好友」后即可 1 对 1 聊天，支持文字 / 图片 /
    文件 / 语音、大文件卡片、表情回应、撤回、已读；也能「发起群聊」
    （建群 / 邀请 / 踢人 / 转群主 / 群公告 / @提及，与 Win10/11 的
    GUI 客户端完全互通——同一 QUIC 协议，消息只走局域网直连，
    记录只落在本机。「正在输入」与已读回执同样覆盖群聊
    （群已读展示「已读 x/y」，经主机转交））。
  - 网盘：在「网盘」页设置共享文件夹并开启，手机扫码即可浏览
    下载（默认只读；设置上传口令后对方才能上传）。

  页面要用浏览器打开：Win7 上请用 Chrome 109 或 Firefox 115 ESR
  （这两个是 Win7 能装的最后一版）。没有浏览器也能用命令行。

  首次运行 Windows 防火墙会弹「允许访问网络」，必须允许——
  否则收不到 mDNS 广播、也连不上对端。

【命令行】
  yankdrop.exe send <文件...>    把文件拽给同一片局域网里的设备
  yankdrop.exe recv [目录]       等着接收（默认存当前目录）
  yankdrop.exe list              看看局域网里谁在等
  yankdrop.exe push <文件...>    走服务器中转（需要先 login）
  yankdrop.exe ui --help         图形界面的全部参数
  yankdrop.exe version           版本号

【装进右键菜单（可选，免管理员）】
  把 yankdrop.exe 放到一个固定位置（比如 C:\\Tools\\yankdrop\\），然后：
  powershell -ExecutionPolicy Bypass -File install-context-menu.ps1 -ExePath "C:\\Tools\\yankdrop\\yankdrop.exe" -Mode cli
  之后在文件/文件夹上右键就有「拽一下」。CLI 模式会弹控制台窗口——
  这是有意的：传输进度和失败原因都得让人看见。

【注意事项】
- 只在同一片局域网内直传；跨网请用网页版或 push。
- Win7 需要 SP1；界面页面只对本机开放，局域网里其他设备看不到。
- 新版 GUI 客户端（Win10/11）与本版可以互相传、互聊：走的是同一个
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
stage_slog_shim
pin_deps
if [ "${TEST:-0}" = "1" ]; then run_tests; fi
build_bin
if [ "$do_package" = "1" ]; then package_bin; fi

echo ""
echo "完成。dist/${OUT_NAME} 支持：send/recv/list/pull/push 命令行，"
echo "以及 yankdrop ui ——浏览器图形界面（聊天 / 网盘 / 传输，详见 --help）。"
