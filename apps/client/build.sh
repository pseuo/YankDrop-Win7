#!/usr/bin/env bash
# 构建 YankDrop 原生客户端。
#
# 用法：
#   ./build.sh              构建本机版本到 dist/
#   ./build.sh --all        交叉编译各平台（Linux/macOS/Windows）
#   ./build.sh --test       先跑测试再构建
#
# 需要 Go 1.24+。
set -euo pipefail

cd "$(dirname "$0")"

BIN_DIR="dist"
NAME="yankdrop"
VERSION="$(grep -oE '[0-9]+\.[0-9]+\.[0-9]+' cmd/yankdrop/main.go | head -1 || echo "0.0.0")"

build_one() {
  local goos="$1" goarch="$2" ext="$3"
  local out="${BIN_DIR}/${NAME}-${goos}-${goarch}${ext}"
  echo "  → ${out}"
  GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 \
    go build -trimpath \
      -ldflags "-s -w" \
      -o "$out" ./cmd/yankdrop
}

run_tests() {
  echo "== 测试 =="
  go vet ./...
  # -short 跳过依赖 mDNS 组播与 24MB 大文件的用例，CI 里更稳
  go test ./... "$@"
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
    go build -trimpath -ldflags "-s -w" -o "${BIN_DIR}/${NAME}" ./cmd/yankdrop
    echo "  → ${BIN_DIR}/${NAME}"
  fi

  echo ""
  echo "完成。产物在 ${BIN_DIR}/"
  ls -lh "$BIN_DIR" | tail -n +2
}

main "$@"
