@echo off
setlocal
cd /d "%~dp0\.."

if defined GPU_AGENT_NODE (
  set "NODE_EXE=%GPU_AGENT_NODE%"
  if not exist "%GPU_AGENT_NODE%" (
    echo [GPU Agent] GPU_AGENT_NODE does not exist: %GPU_AGENT_NODE%
    exit /b 1
  )
) else (
  where node >nul 2>nul
  if not errorlevel 1 (
    set "NODE_EXE=node"
  ) else (
    set "NODE_EXE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
  )
)

if not exist "%NODE_EXE%" if "%NODE_EXE%"=="node" goto run
if not exist "%NODE_EXE%" (
  echo [GPU Agent] Node.js ^>=22.13.0 is missing. Install Node.js, set GPU_AGENT_NODE, or run from Codex with its bundled runtime.
  exit /b 1
)

:run
call "%NODE_EXE%" "%CD%\scripts\launch-gpu-agent.mjs" %*
exit /b %ERRORLEVEL%
