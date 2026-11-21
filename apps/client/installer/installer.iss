; ═══════════════════════════════════════════════════════════════
;  拽一下 · YankDrop  Windows 安装包
;  Inno Setup 7  ·  自定义 stellar 样式（非原生向导）
;
;  设计说明
;  ─ 延续《YankDrop 设计系统 v1》方案 C「冷暖对置」：
;    深色画布 #0a0e14 + 青 #4fd1e5 / 暖橙 #ff7a45 光斑背景图
;  ─ WizardStyle stellar：白字设计，专为深色背景定制
;  ─ 卸载器同一深色主题（WizardBackColor 同时作用于卸载）
;  ─ 每用户安装（免管理员），落位 %LocalAppData%\Programs\YankDrop
;
;  编译：ISCC.exe /DMyAppVersion=x.y.z installer\installer.iss
;  产物：release\YankDrop-Setup-x64-v<ver>.exe
; ═══════════════════════════════════════════════════════════════

#define MyAppNameCn "拽一下"
#define MyAppNameEn "YankDrop"
#define MyAppName "拽一下 YankDrop"
; 版本由构建脚本通过 /DMyAppVersion= 传入（单一源在 internal/version）。
; 这里的默认值只是为了手动编译时能过，别当发布版本用。
#ifndef MyAppVersion
#define MyAppVersion "0.0.0"
#endif
#define MyAppExeName "YankDrop.exe"
#define AppTitleCn "拽一下 YankDrop"
#define AppTitleEn "YankDrop"
#define ClientDir ".."
#define GuiBuildDir "..\cmd\yankdrop-gui\build\windows"

[Setup]
AppId={{8E6D3A60-9C1B-4F6E-A7D2-51C0B4E9F1A3}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher=YankDrop
; 卸载列表里显示的品牌名
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
; 每用户安装：免管理员、免 UAC，落位 {localappdata}\Programs\YankDrop
PrivilegesRequired=lowest
DefaultDirName={autopf}\YankDrop
DefaultGroupName={#MyAppName}
; 最低 Win10：GUI 用 Wails v3（Go 1.26）编译，Go 1.21 起 PE 子系统版本就是
; 10.0，Win7 的加载器会直接拒绝启动。给 Win7 装这个包只会得到一个双击没反应
; 的 exe，所以这里直接拦住；Win7 用户走 release 里的 YankDrop-Win7-CLI 包。
MinVersion=10.0
ArchitecturesInstallIn64BitMode=x64compatible
ArchitecturesAllowed=x64compatible

; ── 界面设计：非原生深色向导 ──────────────────────────────
; stellar：白字样式，专为深色背景打造；excludelightcontrols：
; 控件保持原生浅色，与深色背景形成现代对比
WizardStyle=modern stellar excludelightcontrols hidebevels includetitlebar
; 品牌深色底（同时作用于安装器所有窗口与卸载器）
WizardBackColor=#0a0e14
; 品牌背景图（三档 DPI，比例 497:360）
WizardBackImageFile=assets\back-100.png,assets\back-150.png,assets\back-250.png
WizardBackImageFileDynamicDark=assets\back-100.png,assets\back-150.png,assets\back-250.png
; 背景图独立成景：隐藏大/小向导位图
WizardImageFile=
WizardSmallImageFile=

; ── 图标与产物 ────────────────────────────────────────────
SetupIconFile={#GuiBuildDir}\icon.ico
Compression=lzma2/max
SolidCompression=yes
; 输出目录可被编译开关覆盖：CI 用 /DSetupOutputDir=dist 产到 apps/client/dist
; （发布工作流的上传路径），本地默认仍落 release/。相对路径基于本 .iss 所在目录。
#ifndef SetupOutputDir
#define SetupOutputDir "..\release"
#endif
OutputDir={#SetupOutputDir}
OutputBaseFilename=YankDrop-Setup-x64-v{#MyAppVersion}

[Languages]
Name: "chinese";   MessagesFile: "compiler:Languages\ChineseSimplified.isl"
Name: "english";   MessagesFile: "compiler:Default.isl"

; ── 品牌文案 ──────────────────────────────────────────────
[Messages]
chinese.WelcomeLabel2=这将从这台电脑安装「拽一下 YankDrop」v%1。%n%n局域网内直连互传，文件不经过服务器，快到只用拽一下。%n%n建议关闭正在运行的拽一下后继续。
chinese.FinishedHeadingLabel=拽一下已就位
chinese.FinishedLabelNoIcons=「拽一下」已安装到这台电脑。%n%n现在就可以把文件拽给同网设备了。
chinese.FinishedLabel=「拽一下」已安装到这台电脑。%n%n现在就可以把文件拽给同网设备了。
chinese.SelectDirDesc=选择安装位置
chinese.SelectDirLabel3=安装程序将把「拽一下」安装到下列文件夹，点「下一步」继续。
chinese.ReadyLabel2b=确认设置后点「安装」。
chinese.UninstallAppFullTitle=卸载 拽一下 YankDrop
chinese.UninstallStatusLabel=正在移除拽一下，请稍候…
english.WelcomeLabel2=This will install YankDrop v%1 on this computer.%n%nYankDrop transfers files directly over your LAN - nothing passes through a server. Fast as a yank.%n%nIt is recommended to close a running YankDrop instance first.

; ── 卸载「是否删除本机数据」文案（[Code] 卸载页引用） ───────
[CustomMessages]
chinese.UninstallDataNote=感谢使用拽一下。你的聊天记录、附件、配置与传输历史默认保留在本机（%AppData%\yankdrop），勾选下方选项可在卸载时一并删除。
chinese.UninstallDeleteData=同时删除本机数据（聊天记录、附件、配置与传输历史）
chinese.UninstallDeletingData=正在删除本机数据…
english.UninstallDataNote=Thanks for using YankDrop. Your chat history, attachments, settings and transfer history are kept on this machine by default (%AppData%\yankdrop). Tick the option below to also delete them when uninstalling.
english.UninstallDeleteData=Also delete local data (chat history, attachments, settings, transfer history)
english.UninstallDeletingData=Deleting local data…

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; \
    GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce
Name: "autostart"; Description: "开机自动运行拽一下"; \
    GroupDescription: "后台任务："; Flags: unchecked
; ── 系统集成（均可选，默认开启；HKCU 写入，卸载自动清理） ──
Name: "urlprotocol"; Description: "注册 yankdrop:// 链接（脚本/网页一键唤起直传）"; \
    GroupDescription: "系统集成："; Flags: checkedonce
Name: "contextmenu"; Description: "文件右键菜单「用拽一下发送」（Shift+右键目录空白处 = 唤起接收）"; \
    GroupDescription: "系统集成："; Flags: checkedonce
Name: "sendto"; Description: "「发送到」菜单里的拽一下（右键 → 发送到 → 拽一下，支持多选）"; \
    GroupDescription: "系统集成："; Flags: checkedonce

; ── URL 协议：yankdrop://open · yankdrop://send?text=… / send?path=… ──
[Registry]
Root: HKCU; Subkey: "Software\Classes\yankdrop"; ValueType: string; ValueData: "URL:YankDrop Protocol"; \
    Flags: uninsdeletekey; Tasks: urlprotocol
Root: HKCU; Subkey: "Software\Classes\yankdrop"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; \
    Tasks: urlprotocol
Root: HKCU; Subkey: "Software\Classes\yankdrop\DefaultIcon"; ValueType: string; ValueData: "{app}\{#MyAppExeName},0"; \
    Tasks: urlprotocol
Root: HKCU; Subkey: "Software\Classes\yankdrop\shell\open\command"; ValueType: string; \
    ValueData: """{app}\{#MyAppExeName}"" ""%1"""; Tasks: urlprotocol

; ── 资源管理器右键菜单（与 scripts/install-context-menu.ps1 同一套键位） ──
; 文件：选中文件 → --send "%1"（单实例锁转发给运行中的实例）。
Root: HKCU; Subkey: "Software\Classes\*\shell\YankDrop"; ValueType: string; ValueData: "用拽一下发送"; \
    Flags: uninsdeletekey; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\*\shell\YankDrop"; ValueType: string; ValueName: "Icon"; \
    ValueData: "{app}\{#MyAppExeName},0"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\*\shell\YankDrop"; ValueType: string; ValueName: "MultiSelectModel"; \
    ValueData: "Player"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\*\shell\YankDrop\command"; ValueType: string; \
    ValueData: """{app}\{#MyAppExeName}"" --send ""%1"""; Tasks: contextmenu
; 目录：选中文件夹 → 整个文件夹发过去。
Root: HKCU; Subkey: "Software\Classes\Directory\shell\YankDrop"; ValueType: string; ValueData: "用拽一下发送"; \
    Flags: uninsdeletekey; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\YankDrop"; ValueType: string; ValueName: "Icon"; \
    ValueData: "{app}\{#MyAppExeName},0"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\YankDrop"; ValueType: string; ValueName: "MultiSelectModel"; \
    ValueData: "Player"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\YankDrop\command"; ValueType: string; \
    ValueData: """{app}\{#MyAppExeName}"" --send ""%1"""; Tasks: contextmenu
; 目录空白处（Shift+右键才显示，与 ps1 的 Extended 语义一致）：唤起主窗口进入接收。
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\YankDrop"; ValueType: string; ValueData: "打开拽一下"; \
    Flags: uninsdeletekey; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\YankDrop"; ValueType: string; ValueName: "Icon"; \
    ValueData: "{app}\{#MyAppExeName},0"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\YankDrop"; ValueType: string; ValueName: "Extended"; \
    ValueData: ""; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\YankDrop\command"; ValueType: string; \
    ValueData: """{app}\{#MyAppExeName}"""; Tasks: contextmenu
; 桌面空白处：同上。
Root: HKCU; Subkey: "Software\Classes\DesktopBackground\Shell\YankDrop"; ValueType: string; ValueData: "打开拽一下"; \
    Flags: uninsdeletekey; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\DesktopBackground\Shell\YankDrop"; ValueType: string; ValueName: "Icon"; \
    ValueData: "{app}\{#MyAppExeName},0"; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\DesktopBackground\Shell\YankDrop"; ValueType: string; ValueName: "Extended"; \
    ValueData: ""; Tasks: contextmenu
Root: HKCU; Subkey: "Software\Classes\DesktopBackground\Shell\YankDrop\command"; ValueType: string; \
    ValueData: """{app}\{#MyAppExeName}"""; Tasks: contextmenu

[Files]
; 主程序（GUI 客户端）
Source: "{#ClientDir}\yankdrop-gui.exe"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion
; 使用说明
Source: "{#GuiBuildDir}\README.txt"; DestDir: "{app}"; DestName: "README.txt"; Flags: ignoreversion
; WebView2 引导器：仅在系统缺少 WebView2 运行时才会被运行。
; 文件由 wails3 generate webview2bootstrapper 生成（NSIS 体系已删除，
; 目录从 nsis/ 改名 webview2/，避免误导出「还有另一条安装包线」）。
Source: "{#GuiBuildDir}\webview2\MicrosoftEdgeWebview2Setup.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall

[Icons]
; 开始菜单
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载拽一下"; Filename: "{uninstallexe}"
; 可选：桌面快捷方式
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
; 可选：开机自启（当前用户）
Name: "{userstartup}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: autostart
; 可选：「发送到」菜单（SendTo 文件夹快捷方式）。Windows 会把右键选中的
; 路径追加到快捷方式的固定参数之后，形成 `... --send "路径1" "路径2"`，
; 与 parseLaunchIntent 的多路径解析直接兼容——不需要 %1 占位。
Name: "{usersendto}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--send"; Tasks: sendto

[Run]
; 缺 WebView2 运行时则先静默安装（引导器按需在线下载，Win10/11 多数自带）
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; \
    Parameters: "/install /quiet /norestart"; \
    StatusMsg: "正在安装 WebView2 运行时（一次性，约 1-2 分钟）…"; \
    BeforeInstall: BeginMarquee; AfterInstall: EndMarquee; \
    Check: NeedsWebView2; Flags: waituntilterminated skipifdoesntexist
; 安装完成页：立即运行
Filename: "{app}\{#MyAppExeName}"; \
    Description: "立即运行拽一下"; \
    Flags: nowait postinstall skipifdoesntexist runasoriginaluser

[UninstallDelete]
; 安装目录整体移除（含安装后产生的日志等残留）
Type: filesandordirs; Name: "{app}"

[Code]
const
  WM_CLOSE = $0010;
  WebView2Key = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  WebView2KeyWOW = 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
var
  DataChk: TNewCheckBox;

{ ── 不确定阶段：进度条切原生跑马灯 ───────────────────────── }
procedure BeginMarquee;
begin
  WizardForm.ProgressGauge.Style := npbstMarquee;
end;

procedure EndMarquee;
begin
  WizardForm.ProgressGauge.Style := npbstNormal;
end;

{ ── 运行中的客户端：优雅关闭 ─────────────────────────────── }
function FindAppWindow: HWND;
begin
  Result := FindWindowByWindowName(ExpandConstant('{#AppTitleCn}'));
  if Result = 0 then
    Result := FindWindowByWindowName(ExpandConstant('{#AppTitleEn}'));
end;

procedure CloseRunningApp;
var
  H: HWND;
  I: Integer;
begin
  H := FindAppWindow;
  if H <> 0 then
  begin
    PostMessage(H, WM_CLOSE, 0, 0);
    { 最多等 6 秒让窗口自己退出 }
    for I := 0 to 29 do
    begin
      if FindAppWindow = 0 then
        Break;
      Sleep(200);
    end;
    { 仍未退出则结束进程（配置均为落盘写入，无缓冲丢失风险） }
    if FindAppWindow <> 0 then
      Exec(ExpandConstant('{cmd}'), '/C taskkill /IM YankDrop.exe /F', '',
           SW_HIDE, ewWaitUntilTerminated, I);
  end;
end;

{ ── WebView2 运行时检测 ──────────────────────────────────── }
function IsWebView2Installed: Boolean;
var
  PV: string;
  Found: Boolean;
begin
  Found :=
    RegQueryStringValue(HKLM, WebView2Key, 'pv', PV) or
    RegQueryStringValue(HKLM, WebView2KeyWOW, 'pv', PV) or
    RegQueryStringValue(HKCU, WebView2Key, 'pv', PV);
  Result := Found and (PV <> '') and (PV <> '0.0.0.0');
end;

function NeedsWebView2: Boolean;
begin
  Result := not IsWebView2Installed;
end;

{ ── 安装前：关闭运行中的客户端 ───────────────────────────── }
function PrepareToInstall(var NeedsRestart: Boolean): string;
begin
  Result := '';
  CloseRunningApp;
end;

{ ── 卸载界面：品牌化 + 可选删除本机数据 ─────────────────── }
{ %TEMP% 下的应用残留（截图/粘贴中转、更新包缓存） }
procedure DelTemp(const Name: string);
begin
  DelTree(AddBackslash(GetEnv('TEMP')) + Name, True, True, True);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Form: TUninstallProgressForm;
  PageLbl: TNewStaticText;
begin
  case CurUninstallStep of
    usUninstall:
      begin
        { 开始移除前确保客户端已退出 }
        CloseRunningApp;

        { 窗体此时已创建并显示，可以挂自定义控件 }
        Form := UninstallProgressForm;
        Form.Caption := ExpandConstant('卸载 {#MyAppName}');

        { 品牌说明：按钮区上方 }
        PageLbl := TNewStaticText.Create(Form);
        PageLbl.Parent := Form;
        PageLbl.Left := ScaleX(40);
        PageLbl.Top := Form.ClientHeight - ScaleY(122);
        PageLbl.Width := Form.ClientWidth - ScaleX(80);
        PageLbl.WordWrap := True;
        PageLbl.Caption := ExpandConstant('{cm:UninstallDataNote}');

        { 可选：一并删除本机数据（默认保留，opt-in） }
        DataChk := TNewCheckBox.Create(Form);
        DataChk.Parent := Form;
        DataChk.Left := ScaleX(40);
        DataChk.Top := Form.ClientHeight - ScaleY(86);
        DataChk.Width := ScaleX(400);
        DataChk.Caption := ExpandConstant('{cm:UninstallDeleteData}');
      end;
    usPostUninstall:
      begin
        if (DataChk <> nil) and DataChk.Checked then
        begin
          UninstallProgressForm.StatusLabel.Caption :=
            ExpandConstant('{cm:UninstallDeletingData}');
          { 数据根目录：聊天记录/附件/设置/传输历史/设备证书/令牌/日志
            （internal/config/paths.go 的 config.Dir()，与安装包外的
            接收文件、网盘目录、sync/auto-drop 监视目录无关） }
          DelTree(ExpandConstant('{userappdata}\yankdrop'), True, True, True);
          { WebView2 用户数据（localStorage、缓存），Wails 默认按 exe 名命名 }
          DelTree(ExpandConstant('{userappdata}\YankDrop.exe'), True, True, True);
          { %TEMP% 残留 }
          DelTemp('yankdrop-shot');
          DelTemp('yankdrop-paste');
          DelTemp('yankdrop-update.zip');
          DelTemp('yankdrop-update.zip.meta.json');
        end;
      end;
  end;
end;
