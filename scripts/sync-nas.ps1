# Mirror this repository's source to (or from) the NAS copy over SSH.
#
#   pwsh scripts/sync-nas.ps1 -Direction push   # local -> NAS (default)
#   pwsh scripts/sync-nas.ps1 -Direction pull   # NAS -> local
#
# The NAS has no git, so this streams a tar over ssh. Build outputs (`.upstream`, `node_modules`,
# `lib`, `dist`, logs) never travel. Settings come from the environment so no key path or host is
# committed:
#   DSH_NAS_KEY   private key file
#   DSH_NAS_HOST  user@host (LAN address; the NAS name does not resolve from every network)
#   DSH_NAS_DIR   absolute directory on the NAS
[CmdletBinding()]
param([ValidateSet('push', 'pull')] [string] $Direction = 'push')
$ErrorActionPreference = 'Stop'
$Repo = Split-Path $PSScriptRoot -Parent
foreach ($name in 'DSH_NAS_KEY', 'DSH_NAS_HOST', 'DSH_NAS_DIR') {
  if (-not [Environment]::GetEnvironmentVariable($name)) { throw "set $name first" }
}
$key = $env:DSH_NAS_KEY
$sshHost = $env:DSH_NAS_HOST
$dir = $env:DSH_NAS_DIR.Replace("'", "'\''")
$exclude = '--exclude=.upstream --exclude=node_modules --exclude=lib --exclude=dist --exclude=*.log'
$ssh = "ssh -i `"$key`" -o BatchMode=yes $sshHost"
if ($Direction -eq 'push') {
  cmd /c "tar -cf - $exclude -C `"$Repo`" . | $ssh `"mkdir -p '$dir' && tar -xf - -C '$dir'`""
} else {
  cmd /c "$ssh `"tar -cf - $exclude -C '$dir' .`" | tar -xf - -C `"$Repo`""
}
if ($LASTEXITCODE -ne 0) { throw "sync $Direction failed ($LASTEXITCODE)" }
Write-Host "[sync-nas] $Direction ok"
