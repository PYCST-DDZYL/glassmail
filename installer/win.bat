@echo off
rem GlassMail installer - double click
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0files\install.ps1" %*
