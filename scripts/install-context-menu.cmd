@echo off
rem 双击入口：带 BOM 的 .ps1 需要 UTF-8 控制台，否则中文菜单名会变乱码。
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-context-menu.ps1" %*
if errorlevel 1 (
  echo.
  pause
)
