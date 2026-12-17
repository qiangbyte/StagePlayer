@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if /i "%~1"=="--with-songs" (
  if not exist "data\score-library\songs.db" (
    echo 找不到 data\score-library\songs.db，未生成含离线诗歌库的安装包。
    exit /b 1
  )
  set "STAGEPLAYER_SONGS_PATH=%~dp0data\score-library\songs.db"
  echo 本次将内置离线诗歌库 songs.db
)
echo ==============================================
echo   正在打包演出播放器安装包（release + NSIS）
echo   首次或改动较多时需要几分钟，请耐心等待...
echo ==============================================
call npm run build
if errorlevel 1 (
  echo.
  echo 打包失败，请把上面的报错截图发给我。
  pause
  exit /b 1
)
echo.
echo 打包完成！安装包所在文件夹已打开：
echo   src-tauri\target\release\bundle\nsis
explorer "%~dp0src-tauri\target\release\bundle\nsis"
pause
