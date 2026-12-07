# Build everything a release needs and print the command that publishes it.
#
#   pwsh scripts/release.ps1 [-SkipBuild]
#
# Output: dist/release/ holding the desktop installer, its blockmap, the channel feed files and
# dsh-efai-<version>.zip (the plugin bundle). Publishing is left to the operator:
# the printed `gh release create` is the whole step.
[CmdletBinding()]
param([switch] $SkipBuild)
$ErrorActionPreference = 'Stop'
$Repo = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $Repo 'package.json') -Raw | ConvertFrom-Json).version
$upstream = (Get-Content (Join-Path $Repo 'UPSTREAM') -Raw).Trim()
$out = Join-Path $Repo 'dist\release'

if (-not $SkipBuild) {
  & (Join-Path $PSScriptRoot 'build.ps1') -Stage all
  & (Join-Path $PSScriptRoot 'build.ps1') -Stage desktop
}

if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item (Join-Path $Repo 'dist\desktop\*') $out -Exclude 'builder-debug.yml'
$zip = Join-Path $out "dsh-efai-$version.zip"
# bsdtar writes a zip with forward-slash entries, which Expand-Archive reads on any host.
tar.exe -a -c -f $zip -C (Join-Path $Repo 'dist\dsh-efai') .
if ($LASTEXITCODE -ne 0) { throw 'zip failed' }

$tag = "efai-v$version-$($upstream -replace '^dsh-v', '')"
$files = (Get-ChildItem $out -File | ForEach-Object { "'$($_.FullName)'" }) -join ' '
Write-Host ''
Write-Host "Release files in $out"
Get-ChildItem $out -File | ForEach-Object { Write-Host ("  {0,10:N1} MB  {1}" -f ($_.Length / 1MB), $_.Name) }
Write-Host ''
Write-Host 'Publish it (must be the Latest release, NOT a pre-release, or the in-app updater cannot see it):'
Write-Host "  gh release create $tag $files --repo eefamilyai/Deepseek-Harness-EFAI --target master --latest --title 'EFAI plugins $version on DeepSeek Harness $($upstream -replace '^dsh-v', '')'"
