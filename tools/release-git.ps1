# BRASA — publica versao nova no GitHub Releases
# uso: tools\release-git.ps1 1.0.1 "o que mudou"

param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Notes = "release $Version"
)

$ErrorActionPreference = "Stop"
$ROOT = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $ROOT

Write-Host "== 1/7 versao $Version" -ForegroundColor Cyan
$pkg = Get-Content package.json -Raw | ConvertFrom-Json
$pkg.version = $Version
$pkg | ConvertTo-Json -Depth 10 | Set-Content package.json

Write-Host "== 2/7 build" -ForegroundColor Cyan
& "$ROOT\tools\release.cmd"
if ($LASTEXITCODE -ne 0) { throw "build falhou" }

Write-Host "== 3/7 copiando APK" -ForegroundColor Cyan
New-Item -ItemType Directory -Force "$ROOT\dist" | Out-Null
$apk = "$ROOT\dist\BRASA-$Version.apk"
Copy-Item "$ROOT\dist\BRASA.apk" $apk -Force

Write-Host "== 4/7 version.json" -ForegroundColor Cyan
$repo = (git remote get-url origin 2>$null) -replace '\.git$', ''
if (-not $repo) { $repo = "https://github.com/SEU-USUARIO/BRASA" }
@{ version = $Version; notes = $Notes; url = "$repo/releases/latest" } |
  ConvertTo-Json | Set-Content -Encoding UTF8 "$ROOT\data\version.json"

Write-Host "== 5/7 commit + tag" -ForegroundColor Cyan
git add -A
git commit -m "release $Version — $Notes" | Out-Null
git tag "v$Version" -Force
git push origin main
git push origin "v$Version" --force

Write-Host "== 6/7 GitHub release" -ForegroundColor Cyan
gh release create "v$Version" $apk --title "BRASA $Version" --notes $Notes

Write-Host "== 7/7 ok" -ForegroundColor Green
gh release view "v$Version" --json url -q .url
