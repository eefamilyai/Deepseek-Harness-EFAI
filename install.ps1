# Install (or update) DeepSeek Harness plus the EFAI plugins.
#
#   irm https://raw.githubusercontent.com/eefamilyai/Deepseek-Harness-EFAI/master/install.ps1 | iex
#
# Re-running this is how you update the plugins. The app itself updates from inside: the installer
# embeds this repository's releases as its update feed, so "Check for updates" finds new builds.
#
# What it does, in order:
#   1. Looks up the latest release of the repository.
#   2. Installs the desktop app (the unmodified upstream source of the tag in UPSTREAM) unless one is
#      already installed. Pass -UpdateApp to reinstall it over an older one.
#   3. Unpacks the plugin bundle to %LOCALAPPDATA%\dsh-efai\bundle, keeping the Python environment.
#   4. Registers the bundle in the profile (default: general) with `dsh plugin add`, after removing the
#      entries older builds of this project left behind.
#   5. Provisions the Python runtime that the kernel and Kiln providers use (uv, best effort).
#
# It never touches $DSH_HOME settings, sessions, or keys.
[CmdletBinding()]
param(
  [string] $Repo = $(if ($env:DSH_EFAI_REPO) { $env:DSH_EFAI_REPO } else { 'eefamilyai/Deepseek-Harness-EFAI' }),
  [string] $Tag = '',
  [string] $Profile = 'general',
  [string] $Bundle = '',
  [string] $AppDir = (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
  [switch] $SkipApp,
  [switch] $UpdateApp,
  [switch] $SkipPython
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say { param($m) Write-Host "[efai-install] $m" }
function Die { param($m) Write-Host "[efai-install] ERROR: $m" -ForegroundColor Red; exit 1 }
function Have { param($c) [bool](Get-Command $c -ErrorAction SilentlyContinue) }

$EfaiHome = if ($env:DSH_EFAI_HOME) { $env:DSH_EFAI_HOME } else { Join-Path $env:LOCALAPPDATA 'dsh-efai' }
$AppExe = Join-Path $AppDir 'DeepSeek Harness.exe'
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$BundleDir = Join-Path $EfaiHome 'bundle'

# 1. The release ------------------------------------------------------------------------------------------
# A local -Bundle zip together with -SkipApp needs no release at all (used for testing a build).
$release = $null; $installerAsset = $null; $bundleAsset = $null
if (-not ($Bundle -and $SkipApp)) {
  $api = if ($Tag) { "https://api.github.com/repos/$Repo/releases/tags/$Tag" } else { "https://api.github.com/repos/$Repo/releases/latest" }
  Say "Looking up $api"
  try { $release = Invoke-RestMethod $api -Headers @{ 'User-Agent' = 'dsh-efai-install' } }
  catch { Die "cannot read the release ($($_.Exception.Message)). A release must be published as 'Latest' (not a pre-release), or pass -Tag." }
  $assets = @($release.assets)
  $installerAsset = $assets | Where-Object { $_.name -match '^deepseek-harness-.*-win-x64-unsigned\.exe$' } | Select-Object -First 1
  $bundleAsset = $assets | Where-Object { $_.name -match '^dsh-efai-.*\.zip$' } | Select-Object -First 1
  if (-not $bundleAsset -and -not $Bundle) { Die "release $($release.tag_name) has no dsh-efai-*.zip asset" }
  Say "Release $($release.tag_name)"
}
$releaseName = if ($release) { $release.tag_name } else { 'local bundle' }
function Download { param($asset, $dir)
  $target = Join-Path $dir $asset.name
  Say "Downloading $($asset.name) ($([math]::Round($asset.size / 1MB, 1)) MB)"
  Invoke-WebRequest $asset.browser_download_url -OutFile $target -UseBasicParsing
  return $target
}
$work = Join-Path ([IO.Path]::GetTempPath()) "dsh-efai-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
New-Item -ItemType Directory -Force $work | Out-Null

try {
  # 2. The desktop app ------------------------------------------------------------------------------------
  if (-not $SkipApp) {
    if ((Test-Path $AppExe) -and -not $UpdateApp) {
      Say "Desktop app already installed at $AppDir (the app updates itself; -UpdateApp reinstalls it)"
    } elseif (-not $installerAsset) {
      Die "release $releaseName has no installer asset; re-run with -SkipApp to install only the plugins"
    } else {
      Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object {
        Die 'DeepSeek Harness is running. Close it (also from the system tray), then re-run.'
      }
      $installer = Download $installerAsset $work
      Say 'Running the installer silently...'
      Start-Process -FilePath $installer -ArgumentList '/S' -Wait
      if (-not (Test-Path $AppExe)) { Die "the installer finished but $AppExe is missing" }
    }
  }

  # 3. The plugin bundle ----------------------------------------------------------------------------------
  if ($Bundle) {
    $zip = (Resolve-Path $Bundle).Path
  } else {
    $zip = Download $bundleAsset $work
  }
  $venv = Join-Path $BundleDir 'python\kiln\runtime\.venv'
  $keep = Join-Path $work 'venv-keep'
  if (Test-Path $venv) { Move-Item $venv $keep }
  if (Test-Path $BundleDir) { Remove-Item -Recurse -Force $BundleDir }
  New-Item -ItemType Directory -Force $BundleDir | Out-Null
  Say "Unpacking to $BundleDir"
  Expand-Archive $zip -DestinationPath $BundleDir -Force
  if (Test-Path $keep) {
    New-Item -ItemType Directory -Force (Split-Path $venv) | Out-Null
    Move-Item $keep $venv
  }
  if (-not (Test-Path (Join-Path $BundleDir 'package.json'))) { Die 'the bundle zip has no package.json at its root' }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

# 4. Register it in the profile ----------------------------------------------------------------------------
$profileDir = Join-Path $DshHome "profiles\$Profile"
$manifest = Join-Path $profileDir 'package.json'
if (-not (Test-Path $manifest)) {
  Die "profile '$Profile' does not exist yet ($manifest). Start DeepSeek Harness once so it creates it, close it, then re-run this."
}
$cli = Join-Path $AppDir 'resources\runtime\cli\bin\dsh.cmd'
if (-not (Test-Path $cli)) { Die "the dsh command is missing at $cli; is the desktop app installed?" }

# Entries that older builds of this project (the source fork) left in profiles. They name packages no
# stock install ships; one of them makes every later `dsh plugin add` fail for the whole profile.
$legacy = @(
  '@deepseek-ai/dsh-efai-base', '@deepseek-ai/dsh-efai-web',
  '@deepseek-ai/dsh-experimental-agent-team-profile', '@deepseek-ai/dsh-experimental-schedule-bundle'
)
$json = Get-Content $manifest -Raw | ConvertFrom-Json
$changed = $false
if ($json.dsh.profile.bundles) {
  $kept = @($json.dsh.profile.bundles | Where-Object { $legacy -notcontains $_ })
  if ($kept.Count -ne @($json.dsh.profile.bundles).Count) { $json.dsh.profile.bundles = $kept; $changed = $true }
}
if ($json.dependencies) {
  foreach ($name in $legacy) {
    if ($json.dependencies.PSObject.Properties.Name -contains $name) { $json.dependencies.PSObject.Properties.Remove($name); $changed = $true }
  }
}
if ($changed) {
  Copy-Item $manifest "$manifest.efai-backup" -Force
  [IO.File]::WriteAllText($manifest, ($json | ConvertTo-Json -Depth 10) + "`n", (New-Object Text.UTF8Encoding($false)))
  Say "Removed leftover fork bundle entries from $manifest (backup: package.json.efai-backup)"
}

Say "Registering the bundle in profile '$Profile'"
$prefer = $ErrorActionPreference; $ErrorActionPreference = 'Continue'   # dsh prints warnings on stderr
& $cli plugin --profile $Profile add $BundleDir 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -notmatch 'declares no dsh.bundle|^\s*(profile )?layer\s*$|^\[WARN\]|^\s+- @deepseek|^The linked in|^This might cause|^\s*$|^Update available|^Changelog' }
$bundleExit = $LASTEXITCODE
$ErrorActionPreference = $prefer
if ($bundleExit -ne 0) { Die "dsh plugin add failed (exit $bundleExit); see the diagnostics path it printed" }

# The bundle's rows name its plugins (`@deepseek-ai/dsh-kernel`, ...). A row resolves its package from the
# profile that owns it, so each plugin is linked into the profile as well; the links point into the bundle
# directory, which keeps one physical copy (and one module instance) of every plugin. This also lists
# each plugin on the Plugins page.
$plugins = Get-Content (Join-Path $BundleDir 'plugins.json') -Raw | ConvertFrom-Json
$specs = @($plugins | ForEach-Object { 'link:' + ((Join-Path $BundleDir $_.path) -replace '\\', '/') })
Say "Linking $($specs.Count) plugins into the profile"
$ErrorActionPreference = 'Continue'
& $cli plugin --profile $Profile add @specs 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -notmatch 'declares no dsh.bundle|^\s*(profile )?layer\s*$|^\[WARN\]|^\s+- @deepseek|^The linked in|^This might cause|^\s*$|^Update available|^Changelog' }
$linkExit = $LASTEXITCODE
$ErrorActionPreference = $prefer
if ($linkExit -ne 0) { Die "linking the plugins failed (exit $linkExit)" }

# 5. Python ---------------------------------------------------------------------------------------------
$runtime = Join-Path $BundleDir 'python\kiln\runtime'
if (-not $SkipPython -and (Test-Path (Join-Path $runtime 'pyproject.toml'))) {
  if (-not (Have uv)) {
    Say 'Installing uv for the Python runtime...'
    try { Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression; $env:PATH = "$env:USERPROFILE\.local\bin;$env:PATH" }
    catch { Say 'WARNING: could not install uv; the kernel tool and Kiln providers will be unavailable.' }
  }
  if (Have uv) {
    Say 'Provisioning the Python runtime (first run downloads Python and packages)...'
    Push-Location $runtime
    try { uv sync 2>&1 | ForEach-Object { Say "  $_" } } catch { Say "WARNING: uv sync failed: $_" } finally { Pop-Location }
  }
}

Say "Done ($releaseName). Start DeepSeek Harness; the plugins are listed under Plugins."
