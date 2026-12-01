@echo off
setlocal
set "SCMS_EXE=%LOCALAPPDATA%\Programs\SCMS\SCMS.exe"

if not exist "%SCMS_EXE%" (
    echo SCMS is not installed for this Windows user.
    echo Run the installer first: desktop\dist\SCMS-Setup-1.0.0.exe
    pause
    exit /b 1
)

start "" "%SCMS_EXE%"
exit /b 0
