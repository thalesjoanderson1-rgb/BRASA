@echo off
REM abre o gerador de chaves como app de janela (sem barra do navegador)
cd /d "%~dp0"

set "CHROME="
for %%p in (
  "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
  "%LocalAppData%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
  "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
) do if exist %%p set "CHROME=%%p"

if defined CHROME (
  start "" %CHROME% --app="file:///%~dp0index.html" --window-size=620,780 --user-data-dir="%TEMP%\brasa-keygen"
) else (
  start "" "%~dp0index.html"
)
