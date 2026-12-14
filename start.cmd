@echo off
title NOVA
cd /d "%~dp0"
if not exist data\catalog.json (
  echo gerando catalogo...
  node scraper\scrape.mjs --pages 3
)
node server.mjs
pause
