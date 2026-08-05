@echo off
title VO Studio
cd /d "%~dp0"
node vo-studio.mjs
rem The studio stops itself when you close its browser tab, so a clean exit
rem should take this window with it. Only hold it open to show an error.
if errorlevel 1 pause
