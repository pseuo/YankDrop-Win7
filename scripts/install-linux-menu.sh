#!/usr/bin/env bash
# 在 Linux 文件管理器里挂一个「用 YankDrop 发送」入口。
#
# 支持两条路：
#   1. Nautilus / Nemo / Caja 的 scripts 目录（右键 → 脚本 → YankDrop 发送）
#      —— 不需要 root，装完立刻生效（Nautilus 3.28+ 需要在偏好里打开脚本菜单）。
#   2. XDG 桌面项（应用菜单里能搜到，也可以拖到任务栏）
#
# 用法：
#   bash scripts/install-linux-menu.sh                     # 自动找 yankdrop-gui / yankdrop
#   bash scripts/install-linux-menu.sh --mode cli          # 用 CLI（无 WebView 依赖）
#   bash scripts/install-linux-menu.sh --exe /opt/yankdrop/yankdrop-gui
#   bash scripts/install-linux-menu.sh --uninstall

set -euo pipefail

MODE="gui"
EXE=""
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:-gui}"; shift 2 ;;
    --exe) EXE="${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIRS=(
  "$HOME/.local/share/nautilus/scripts"
  "$HOME/.local/share/nemo/scripts"
  "$HOME/.config/caja/scripts"
)
ENTRY_DIR="$HOME/.local/share/applications"
ENTRY="$ENTRY_DIR/yankdrop.desktop"

if [ "$UNINSTALL" = "1" ]; then
  for d in "${SCRIPT_DIRS[@]}"; do rm -f "$d/YankDrop 发送"; done
  rm -f "$ENTRY"
  echo "已移除 YankDrop 的 Linux 菜单入口。"
  exit 0
fi

if [ -z "$EXE" ]; then
  for cand in \
    "$(cd "$(dirname "$0")/.." && pwd)/dist/yankdrop-gui" \
    "$(cd "$(dirname "$0")/.." && pwd)/dist/yankdrop" \
    "$(command -v yankdrop-gui || true)" \
    "$(command -v yankdrop || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then EXE="$cand"; break; fi
  done
fi

if [ -z "$EXE" ] || [ ! -x "$EXE" ]; then
  echo "找不到可执行文件。先构建（cd apps/client && ./build.sh --all），或用 --exe 指定路径。" >&2
  exit 1
fi

# GUI 入口不弹控制台；CLI 需要终端跑 recv，所以显式开终端。
if [ "$MODE" = "gui" ]; then FLAGS="--send"; else FLAGS="send"; fi

for d in "${SCRIPT_DIRS[@]}"; do
  mkdir -p "$d"
  cat > "$d/YankDrop 发送" <<EOF
#!/usr/bin/env bash
# 由 scripts/install-linux-menu.sh 生成。
# Nautilus 会把选中项作为参数逐个传进来（含空格也安全）。
if [ "\$1" = "--help" ]; then echo "用 YankDrop 发送选中的文件"; exit 0; fi
exec "$EXE" $FLAGS "\$@"
EOF
  chmod +x "$d/YankDrop 发送"
done

mkdir -p "$ENTRY_DIR"
cat > "$ENTRY" <<EOF
[Desktop Entry]
Type=Application
Name=拽一下 YankDrop
Comment=局域网直传 · 不经服务器
Exec="$EXE"
Terminal=false
Categories=Utility;Network;
StartupWMClass=yankdrop
EOF

echo "已安装："
echo "  · 文件管理器右键 → 脚本 → YankDrop 发送（Nautilus/Nemo/Caja）"
echo "  · 应用菜单：拽一下 YankDrop"
echo "可执行文件：$EXE"
echo "卸载：bash scripts/install-linux-menu.sh --uninstall"
