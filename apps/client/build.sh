#!/usr/bin/env bash
# 构建 YankDrop 原生客户端。
#
# 用法：
#   ./build.sh              构建本机版本到 dist/
#   ./build.sh --all        交叉编译各平台（Linux/macOS/Windows）
#   ./build.sh --test       先跑测试再构建
#
# Windows 上构建完会提示怎么挂「资源管理器右键菜单」；
# 不想看这段提示：YANKDROP_SKIP_MENU_HINT=1 ./build.sh
#
# 需要 Go 1.24+。
set -euo pipefail

cd "$(dirname "$0")"

BIN_DIR="dist"
NAME="yankdrop"
# 版本单一源在 internal/version/version.go。以前从 cmd/yankdrop/main.go grep
# 版本字面量——单一源迁走后 grep 必然扑空，而 `head` 退出码恒为 0，
# `|| echo` 兜底永远不触发；宁可硬失败也不静默打出 v0.0.0 的包。
VERSION="$(sed -nE 's/^var Version = "([^"]+)"/\1/p' internal/version/version.go)"
if [ -z "$VERSION" ]; then
  echo "无法从 internal/version/version.go 提取版本号（应有一行 var Version = \"…\"）" >&2
  exit 1
fi
# ldflags 注入：即使将来 Version 默认值与文件内容脱钩，二进制也以这里提取的为准。
# 设置了 YANKDROP_UPDATE_PUBKEY 时同时注入发布公钥信任锚（release_sign.go 的
# updatePubKeysDefault），用户装上即强制验签；不设置则保持退化行为（仅 sha256 校验）。
LDFLAGS="-s -w -X github.com/yankdrop/client/internal/version.Version=${VERSION}"
if [ -n "${YANKDROP_UPDATE_PUBKEY:-}" ]; then
  LDFLAGS="${LDFLAGS} -X github.com/yankdrop/client/internal/desktop.updatePubKeysDefault=$(printf '%s' "${YANKDROP_UPDATE_PUBKEY}" | tr -d '[:space:]')"
fi

build_one() {
  local goos="$1" goarch="$2" ext="$3"
  local out="${BIN_DIR}/${NAME}-${goos}-${goarch}${ext}"
  echo "  → ${out}"
  GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 \
    go build -trimpath \
      -ldflags "$LDFLAGS" \
      -o "$out" ./cmd/yankdrop
}

run_tests() {
  echo "== 测试 =="
  go vet ./...
  # -short 跳过依赖 mDNS 组播与 24MB 大文件的用例，CI 里更稳
  go test ./... "$@"
}

# ── 构建收尾：提示挂「资源管理器右键菜单」 ──
#
# 为什么放在构建脚本里：右键菜单指向的是 dist 里的 exe，构建完不装上，
# 用户下次发版还是要点开窗口选文件——而这个入口的意义就是「不用打开它」。
#
# 只在 Windows 提示：HKCU 注册表 + Explorer 静态动词是 Windows 专有，
# 在 Linux/macOS 上打这段只会变成噪音。
#
# 脚本自己会去 apps/client/dist 找 exe；这里仍显式传 -ExePath，
# 因为 --all 的产物叫 yankdrop-windows-amd64.exe，脚本猜不到这个名字。
print_menu_hint() {
  if [ -n "${YANKDROP_SKIP_MENU_HINT:-}" ]; then
    return 0
  fi
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) ;;
    *) return 0 ;;
  esac

  local script="../../scripts/install-context-menu.ps1"
  [ -f "$script" ] || return 0   # 裁剪过的仓库里没有这个脚本，不必提示

  local exe="" mode="gui"
  if [ -f "${BIN_DIR}/${NAME}-gui.exe" ]; then
    exe="${BIN_DIR}/${NAME}-gui.exe"
  elif [ -f "${BIN_DIR}/${NAME}.exe" ]; then
    exe="${BIN_DIR}/${NAME}.exe"; mode="cli"
  elif [ -f "${BIN_DIR}/${NAME}-windows-amd64.exe" ]; then
    exe="${BIN_DIR}/${NAME}-windows-amd64.exe"; mode="cli"
  elif [ -f "${BIN_DIR}/${NAME}" ]; then
    # 老版本 build.sh 在 Windows 上产出过无后缀的二进制，留着兜底。
    exe="${BIN_DIR}/${NAME}"; mode="cli"
  else
    return 0
  fi

  # 反斜杠是给 PowerShell 看的：/ 在 -File 参数里能用，但人去资源管理器里
  # 粘路径时习惯反斜杠，两边保持一致少一次困惑。
  local win_exe="${exe//\//\\}"
  local cmd="powershell -ExecutionPolicy Bypass -File ..\\..\\scripts\\install-context-menu.ps1 -ExePath \"${win_exe}\" -Mode ${mode}"

  echo ""
  echo "== 资源管理器右键菜单（可选） =="
  echo "  装一次，以后右键文件/文件夹就能直接发，不用先开窗口："
  echo "    ${cmd}"
  if [ "$mode" = "cli" ]; then
    echo "  当前指向 CLI（${exe}），会额外弹一个控制台窗口。"
    echo "  想要 GUI 版入口：先按 README 构建 yankdrop-gui.exe，脚本会自动优先用它。"
  fi
  echo "  卸载：把 -Mode ${mode} 换成 -Uninstall"
  echo "  不想看到这段提示：YANKDROP_SKIP_MENU_HINT=1 ./build.sh"
}

main() {
  local do_all=0
  local do_test=0
  for arg in "$@"; do
    case "$arg" in
      --all) do_all=1 ;;
      --test) do_test=1 ;;
      *) echo "未知参数：$arg" >&2; exit 1 ;;
    esac
  done

  mkdir -p "$BIN_DIR"

  if [ "$do_test" = "1" ]; then
    run_tests
  fi

  echo "== 构建 v${VERSION} =="
  if [ "$do_all" = "1" ]; then
    # CGO_ENABLED=0 + 纯 Go 依赖 → 单个静态二进制，不依赖系统库
    build_one linux   amd64 ""
    build_one linux   arm64 ""
    build_one darwin  amd64 ""
    build_one darwin  arm64 ""
    build_one windows amd64 ".exe"
  else
    # Windows 上必须自己补 .exe：`go build -o` 一旦显式给了名字就不再自动加后缀，
    # 产出 dist/yankdrop 在资源管理器里不能双击，右键菜单也指不过去。
    local out="${BIN_DIR}/${NAME}"
    case "$(uname -s)" in
      MINGW*|MSYS*|CYGWIN*) out="${out}.exe" ;;
    esac
    go build -trimpath -ldflags "$LDFLAGS" -o "$out" ./cmd/yankdrop
    echo "  → ${out}"
  fi

  echo ""
  echo "完成。产物在 ${BIN_DIR}/"
  ls -lh "$BIN_DIR" | tail -n +2

  print_menu_hint
}

main "$@"
