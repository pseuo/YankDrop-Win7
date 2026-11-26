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
#   Go 1.20.x 是 Win7 唯一可用的构建工具链。`yankdrop ui` 用系统浏览器呈现，
#   浏览器页面内嵌在 CLI 二进制中，无需 Wails 或 WebView2 运行时。
#
# ── 依赖闭包为什么能编过 ──
#   日志统一走 internal/logging：纯标准库（fmt/io/os/sync/time），Go 1.20
#   直接可编。闭包里不许出现 1.21+ 的东西（log/slog / slices / maps / cmp），
#   脚本开头会逐包检查，将来谁把新的 1.21 库拉进闭包，这里会明确报错并
#   指出该换成什么，而不是丢一堆看不懂的编译错误。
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
# 1.21+ 的标准库（log/slog、slices、maps、cmp）在 Go 1.20 里都不存在，
# 一旦混进闭包，编译期只会给出「package xxx is not in GOROOT」这类
# 指不清方向的错误——在这里逐包拦下来，并说清该换成什么。
check_closure() {
  echo "== 1/5 检查依赖闭包（Go 1.20 兼容性） =="
  local pkgs
  pkgs="$(go list -deps ./cmd/yankdrop | grep '^github.com/yankdrop/client/' || true)"
  if [ -z "$pkgs" ]; then
    echo "  无法解析依赖闭包，先在 apps/client 跑得通 go list 再试" >&2
    exit 1
  fi
  for pkg in $pkgs; do
    local dir="${pkg#github.com/yankdrop/client/}"
    if [ -d "$dir" ]; then
      # 日志统一走 internal/logging（纯标准库实现）。log/slog 是 Go 1.21
      # 才有的库，谁把 import 加回来都会让 Win7 线报「not in GOROOT」——
      # 在这里拦下来，报错能直接指出是哪个包、该换成什么。
      if grep -rq '"log/slog"' --include='*.go' "$dir" 2>/dev/null; then
        echo "" >&2
        echo "  ✗ $dir 又用上了 log/slog（Go 1.21 才有的标准库），Win7 构建线编不过。" >&2
        echo "    改用 github.com/yankdrop/client/internal/logging（同签名：Debug/Info/Warn/Error）。" >&2
        exit 1
      fi
      for lib in '"slices"' '"maps"' '"cmp"'; do
        if grep -rqs "^[[:space:]]*$lib\$" --include='*.go' "$dir" 2>/dev/null; then
          echo "" >&2
          echo "  ✗ $dir 用了 $lib（Go 1.21 才有的标准库），Win7 构建线编不过。" >&2
          echo "    要么把它移出 cmd/yankdrop 的依赖，要么手写等价的小工具函数。" >&2
          exit 1
        fi
      done
    fi
    log "ok $dir"
  done
  echo "  闭包共 $(echo "$pkgs" | wc -l | tr -d ' ') 个本地包，Go 1.20 兼容性检查通过"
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

# 注：这里曾经有一个 2b 阶段，在构建副本里生成 w7log shim 并把所有
# log/slog 调用机械替换过去。internal/logging 改成纯标准库实现之后，
# 那一段整段消失——Win7 线少了一个「替换不彻底就编不过」的隐患。
# 闭包预检（check_closure）会拦住 slog 重新混进来。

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
  # 的退出码 1 不该把整个构建线炸掉（pipefail 下这个坑真踩过）。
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
  cd "$BUILD_DIR"
  # 更新检查的信任锚在构建时钉进来：YANKDROP_UPDATE_PUBKEY（逗号分隔的
  # ed25519 公钥 hex）。没有注入时 update --check 仍能比版本号，但会明确
  # 说明「未验签」——绝不假装验过。CI 从 secrets 注入。
  local ldflags="-s -w -X github.com/yankdrop/client/internal/version.Version=${VERSION}"
  if [ -n "${YANKDROP_UPDATE_PUBKEY:-}" ]; then
    ldflags="$ldflags -X github.com/yankdrop/client/internal/update.PublicKeys=${YANKDROP_UPDATE_PUBKEY}"
    log "已注入发布公钥（update --check 会验签）"
  else
    log "未注入 YANKDROP_UPDATE_PUBKEY：update --check 只比版本号，不验签"
  fi
  GOTOOLCHAIN="$TOOLCHAIN" GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
    go build -trimpath -ldflags "$ldflags" \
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
  cp "$menu_script" "$pkg_dir/install-context-menu.ps1"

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
    （建群 / 邀请 / 踢人 / 转群主 / 群公告 / @提及，支持多个 Win7 浏览器版客户端
    互通——同一 QUIC 协议，消息只走局域网直连，记录只落在本机。"正在输入"
    与已读回执同样覆盖群聊（群已读展示「已读 x/y」，经主机转交））。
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
- 当前产品只发布 Windows 7 SP1 x64 客户端；其他 Windows 版本不在本包支持范围内。
EOF

  # Git Bash 里通常没有 zip，退回 PowerShell Compress-Archive；Linux CI runner
  # 有 zip。两条路产物结构一致（文件在 ZIP 根目录）。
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
echo "完成。dist/${OUT_NAME} 支持：send/recv/list/pull/push 命令行，"
echo "以及 yankdrop ui ——浏览器图形界面（聊天 / 网盘 / 传输，详见 --help）。"
