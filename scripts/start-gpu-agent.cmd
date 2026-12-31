@echo off
call "%~dp0run-gpu-launcher.cmd" --mode desktop %*
exit /b %ERRORLEVEL%
