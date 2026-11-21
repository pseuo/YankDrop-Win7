#!/usr/bin/env bash
# 在 macOS 的访达（Finder）右键里挂一个「用拽一下发送」快速操作。
#
# 机制：不写任何扩展。macOS 的「快速操作 / Services」本质上是一个 .workflow
# 包（两个 plist 组成的目录），拷进 ~/Library/Services 即生效：
#   访达选中文件 → 右键 → 快速操作 → 用拽一下发送
# 脚本只做两件事：找到 yankdrop-gui 的可执行文件，把路径写进 workflow 的
# 「运行 Shell 脚本」动作里，然后生成包拷过去。卸载即删目录。
#
# ⚠ 未在真机验证：本仓库的构建/验证机是 Windows（见 README「已知边界」）。
#   plist 按 Automator「快速动作 → 运行 Shell 脚本」的标准格式手写；
#   装完请在访达右键里试一次。万一某一台 macOS 的 Automator 版本对字段
#   挑剔：双击 ~/Library/Services 里的 .workflow 用 Automator 打开检查，
#   它是标准格式，改完保存即可，无需重跑本脚本。
#
# 用法：
#   bash scripts/install-macos-quick-action.sh                    # 自动找 GUI
#   bash scripts/install-macos-quick-action.sh --exe "/Applications/拽一下 YankDrop.app/Contents/MacOS/拽一下 YankDrop"
#   bash scripts/install-macos-quick-action.sh --uninstall

set -euo pipefail

EXE=""
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --exe) EXE="${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

SERVICE_NAME="用拽一下发送.workflow"
SERVICE_DIR="$HOME/Library/Services"
SERVICE_PATH="$SERVICE_DIR/$SERVICE_NAME"

if [ "$UNINSTALL" = "1" ]; then
  rm -rf "$SERVICE_PATH"
  echo "已移除「$SERVICE_NAME」。访达右键菜单可能要几秒才刷新。"
  exit 0
fi

# 找 GUI 可执行文件。只认 yankdrop-gui（窗口版）：Finder 的快速操作
# 需要「把文件塞进待传清单、由人选目标」的语义，CLI 的 send 没有这个交互。
if [ -z "$EXE" ]; then
  for cand in \
    "/Applications/拽一下 YankDrop.app/Contents/MacOS/拽一下 YankDrop" \
    "/Applications/YankDrop.app/Contents/MacOS/YankDrop" \
    "/Applications/YankDrop.app/Contents/MacOS/yankdrop-gui" \
    "$(command -v yankdrop-gui || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then EXE="$cand"; break; fi
  done
fi

if [ -z "$EXE" ] || [ ! -x "$EXE" ]; then
  echo "找不到 yankdrop-gui 可执行文件。先构建并安装 macOS 包（wails3 task package:darwin），或用 --exe 指定路径。" >&2
  exit 1
fi

# 路径要嵌进 plist：转义反斜杠与双引号，防住目录名里的特殊字符
#（用户的 app 路径很可能带空格甚至中文）。
EXE_Q=$(printf '%s' "$EXE" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')

# XML 文本节点只兜这层底：& < > 必须转义才能进 plist。与其在 sed 里
# 堆三层转义再祈祷顺序正确，不如直接拒绝这类路径——正常安装位置
# （/Applications/拽一下 YankDrop.app）不会出现这些字符。
if printf '%s' "$EXE" | grep -q '[&<>]'; then
  echo "可执行文件路径含 XML 特殊字符（& < >）：$EXE" >&2
  echo "请把 app 安装到常规位置，或用 --exe 指定一个不含这些字符的路径。" >&2
  exit 1
fi

# 「运行 Shell 脚本」动作体：所有选中项一次转发（--send 支持多路径，
# 单实例锁会把它们并进已开窗口的待传清单）。inputMethod=1 = 作为参数传入。
SHELL_BODY='GUI="'"$EXE_Q"'"
if [ "$#" -eq 0 ]; then
  exec "$GUI"
fi
exec "$GUI" --send "$@"'

# uuid 兜底链：macOS 自带 uuidgen；脚本也可能在别的类 Unix 环境里被预览/
# 改写，缺它时退到 python3，再退到 /dev/urandom 手拼 8-4-4-4-12。
uuid() {
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr 'A-Z' 'a-z'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -I -c 'import uuid; print(uuid.uuid4())'
  else
    od -An -N16 -tx1 /dev/urandom | tr -d ' \n' \
      | awk '{print substr($0,1,8)"-"substr($0,9,4)"-"substr($0,13,4)"-"substr($0,17,4)"-"substr($0,21,12)}'
  fi
}

WORKFLOW_UUID1=$(uuid)
WORKFLOW_UUID2=$(uuid)
WORKFLOW_UUID3=$(uuid)

mkdir -p "$SERVICE_PATH/Contents"

cat > "$SERVICE_PATH/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSBackgroundColorName</key>
			<string>background</string>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>用拽一下发送</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSRequiredContext</key>
			<dict>
				<key>NSApplicationIdentifier</key>
				<string>com.apple.finder</string>
			</dict>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
PLIST

cat > "$SERVICE_PATH/Contents/document.wflow" <<WFLOW
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.path</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.path</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>${SHELL_BODY}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/zsh</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>${WORKFLOW_UUID1}</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
				</array>
				<key>OutputUUID</key>
				<string>${WORKFLOW_UUID2}</string>
				<key>UUID</key>
				<string>${WORKFLOW_UUID3}</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
				<key>arguments</key>
				<array>
					<dict>
						<key>0</key>
						<dict>
							<key>default value</key>
							<integer>1</integer>
							<key>name</key>
							<string>inputMethod</string>
							<key>required</key>
							<string>0</string>
							<key>type</key>
							<string>1</string>
							<key>uuid</key>
							<string>0</string>
						</dict>
					</dict>
					<dict>
						<key>0</key>
						<dict>
							<key>default value</key>
							<true/>
							<key>name</key>
							<string>CheckedForUserDefaultShell</string>
							<key>required</key>
							<string>0</string>
							<key>type</key>
							<string>0</string>
							<key>uuid</key>
							<string>1</string>
						</dict>
					</dict>
					<dict>
						<key>0</key>
						<dict>
							<key>default value</key>
							<string></string>
							<key>name</key>
							<string>source</string>
							<key>required</key>
							<string>0</string>
							<key>type</key>
							<string>0</string>
							<key>uuid</key>
							<string>2</string>
						</dict>
					</dict>
					<dict>
						<key>0</key>
						<dict>
							<key>default value</key>
							<string>/bin/zsh</string>
							<key>name</key>
							<string>shell</string>
							<key>required</key>
							<string>0</string>
							<key>type</key>
							<string>0</string>
							<key>uuid</key>
							<string>3</string>
						</dict>
					</dict>
					<dict>
						<key>0</key>
						<dict>
							<key>default value</key>
							<string>cat</string>
							<key>name</key>
							<string>COMMAND_STRING</string>
							<key>required</key>
							<string>0</string>
							<key>type</key>
							<string>0</string>
							<key>uuid</key>
							<string>4</string>
						</dict>
					</dict>
				</array>
				<key>isViewVisible</key>
				<integer>1</integer>
				<key>location</key>
				<string>309.000000:273.000000</string>
				<key>nibPath</key>
				<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>
			</dict>
			<key>isViewVisible</key>
			<integer>1</integer>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleIDsByPath</key>
		<dict/>
		<key>applicationPaths</key>
		<array/>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>processesInput</key>
		<integer>0</integer>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject.serviceInput</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>systemImageName</key>
		<string>NSActionTemplate</string>
		<key>useAutomaticInputType</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
WFLOW

# XML 转义兜底：SHELL_BODY 里的 & < > 必须过一遍，否则 plist 解析会炸。
# 上面的 heredoc 已经写进文件，这里用 plutil 校验（macOS 自带），
# 失败就报错退出，绝不留一个坏 workflow 在 Services 里。
if command -v plutil >/dev/null 2>&1; then
  if ! plutil -lint "$SERVICE_PATH/Contents/Info.plist" >/dev/null 2>&1 \
     || ! plutil -lint "$SERVICE_PATH/Contents/document.wflow" >/dev/null 2>&1; then
    # 中文/反斜杠等字符在 plist 里需要转义的场景：报错并回收，
    # 让用户改用 --exe 指定一个不含特殊字符的路径。
    rm -rf "$SERVICE_PATH"
    echo "生成的 plist 校验失败（可执行文件路径可能含需转义的字符）。已回收，请改用 --exe 指定路径。" >&2
    exit 1
  fi
fi

echo "已安装：$SERVICE_PATH"
echo "在访达里选中文件 → 右键 → 快速操作 → 「用拽一下发送」。"
echo "首次使用如果菜单里没有，到 系统设置 → 通用 → 登录项与扩展 → 快速操作 里勾上它。"
echo "卸载：bash scripts/install-macos-quick-action.sh --uninstall"
