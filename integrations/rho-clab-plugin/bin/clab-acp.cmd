@echo off
setlocal
if not defined RHO_NODE set "RHO_NODE=node"
"%RHO_NODE%" "%~dp0clab-acp.mjs" %*
exit /b %ERRORLEVEL%
