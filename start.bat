@echo off
rem Starts ZScode. The first time, it also sets everything up:
rem Python packages in .venv, Claude Code, and signing in to Claude.
setlocal
cd /d "%~dp0"
title ZScode
set "VPY=.venv\Scripts\python.exe"

rem ----- 1. Python packages -----
if exist "%VPY%" "%VPY%" -c "import flask" >nul 2>&1 && goto :claude

echo.
echo  ZScode setup
echo.
echo  This installs the app's packages into this folder and makes sure
echo  Claude Code is installed and signed in. It only happens once.
echo.
pause

echo.
echo  Looking for Python 3.10 or newer...
set "PY="
py -3 -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1 && set "PY=py -3"
if not defined PY python -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1 && set "PY=python"
if defined PY goto :have_python

echo.
echo  Python 3.10 or newer was not found.
where winget >nul 2>&1 || goto :python_manual
choice /c YN /m "  Install Python now"
if errorlevel 2 goto :python_manual
winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
echo.
echo  Python was installed. Close this window and double-click start.bat again
echo  so it can find the new Python.
echo.
pause
exit /b 0

:python_manual
echo.
echo  Please install Python from the page that is opening now.
echo  On the first installer screen, tick "Add python.exe to PATH".
echo  Then double-click start.bat again.
start "" https://www.python.org/downloads/
echo.
pause
exit /b 1

:have_python
for /f "delims=" %%v in ('%PY% --version') do echo  Found %%v
echo.
echo  Installing packages (this can take a minute)...
if not exist "%VPY%" %PY% -m venv .venv
if not exist "%VPY%" goto :fail_venv
"%VPY%" -m pip install --quiet --disable-pip-version-check --upgrade pip >nul 2>&1
"%VPY%" -m pip install --quiet --disable-pip-version-check flask
if errorlevel 1 goto :fail_pip
"%VPY%" -m pip install --quiet --disable-pip-version-check pywebview
if errorlevel 1 echo  Could not install pywebview, so the app will open in your web browser.

rem ----- 2. Claude Code -----
:claude
set "CLAUDE="
for /f "delims=" %%c in ('where claude 2^>nul') do if not defined CLAUDE set "CLAUDE=%%c"
if not defined CLAUDE if exist "%USERPROFILE%\.local\bin\claude.exe" set "CLAUDE=%USERPROFILE%\.local\bin\claude.exe"
if defined CLAUDE goto :signed_in

echo.
echo  Claude Code is not installed. The app needs it to review code.
choice /c YN /m "  Install Claude Code now"
if errorlevel 2 goto :claude_manual
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"
if exist "%USERPROFILE%\.local\bin\claude.exe" set "CLAUDE=%USERPROFILE%\.local\bin\claude.exe"
if defined CLAUDE goto :signed_in

:claude_manual
echo.
echo  Install Claude Code using the instructions on the page that is opening,
echo  then double-click start.bat again.
start "" https://docs.claude.com/en/docs/claude-code/setup
echo.
pause
exit /b 1

rem ----- 3. Signing in -----
:signed_in
"%CLAUDE%" auth status 2>nul | findstr /c:"\"loggedIn\": true" >nul && goto :run
echo.
echo  You need to sign in to Claude (a paid Claude plan is required).
echo  A browser window will open - sign in there, then come back here.
echo.
pause
"%CLAUDE%" auth login
"%CLAUDE%" auth status 2>nul | findstr /c:"\"loggedIn\": true" >nul && goto :run
echo.
echo  Sign-in did not finish. Run start.bat again to retry.
echo.
pause
exit /b 1

rem ----- 4. Start the app -----
:run
rem pythonw opens the app window without a console behind it.
"%VPY%" -c "import webview" >nul 2>&1 && (start "" ".venv\Scripts\pythonw.exe" app.py & exit /b 0)
rem No pywebview: the app opens in the browser and this window runs the server.
"%VPY%" app.py
pause
exit /b 0

:fail_venv
echo.
echo  Could not create the .venv folder. Delete it if it exists, then run start.bat again.
echo.
pause
exit /b 1

:fail_pip
echo.
echo  Installing failed. Check your internet connection, then run start.bat again.
echo.
pause
exit /b 1
