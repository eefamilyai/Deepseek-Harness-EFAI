# Build the EFAI plugins against the upstream DeepSeek Harness tag named in UPSTREAM.
#
#   pwsh scripts/build.ps1 [-Stage prepare|artifacts|plugins|all] [-WorkDir <dir>]
#
# prepare    clone upstream, lay the plugin packages over it, pnpm install
# artifacts  upstream's own `build:artifacts` (typert output the plugins compile against)
# plugins    stage dist/dsh-efai from the built packages (artifacts compiles and bundles them)
# desktop    build the stock desktop installer from an untouched clone (.stock) with the update feed
#
# The upstream checkout is a build input under <WorkDir> (default: .upstream beside this
# repository) and is never committed. Everything heavy stays on a local disk.
[CmdletBinding()]
param(
  [ValidateSet('prepare', 'artifacts', 'plugins', 'desktop', 'all')] [string] $Stage = 'all',
  [string] $WorkDir = (Join-Path (Split-Path $PSScriptRoot -Parent) '.upstream'),
  [string] $Store = $env:DSH_PNPM_STORE
)
$ErrorActionPreference = 'Stop'
$Repo = Split-Path $PSScriptRoot -Parent
$Tag = (Get-Content (Join-Path $Repo 'UPSTREAM') -Raw).Trim()

function Say { param($m) Write-Host "[build] $m" }

# Node and pnpm: prefer what is on PATH, fall back to the DeepSeek Harness runtime.
$runtime = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies'
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { $Node = Join-Path $runtime 'node\bin\node.exe' }
$PnpmJs = Join-Path $runtime 'pnpm\bin\pnpm.mjs'
if (-not (Test-Path $PnpmJs)) { $PnpmJs = $null }
function Pnpm {
  if ($PnpmJs) { & $Node $PnpmJs @args } else { & pnpm @args }
  if ($LASTEXITCODE -ne 0) { throw "pnpm $($args -join ' ') failed ($LASTEXITCODE)" }
}
$env:PATH = (Split-Path $Node) + ';' + $env:PATH
$env:CI = '1'
# Node's DEP0190 warning from upstream scripts goes to stderr, which Windows PowerShell treats as a failure.
$env:NODE_OPTIONS = '--no-deprecation'

function Prepare {
  if (-not (Test-Path (Join-Path $WorkDir '.git'))) {
    Say "cloning upstream $Tag"
    git -c advice.detachedHead=false clone -q --depth 1 --branch $Tag https://github.com/deepseek-ai/deepseek-harness.git $WorkDir
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
  } else {
    $have = (git -C $WorkDir describe --tags --exact-match 2>$null)
    if ($have -ne $Tag) { throw "$WorkDir is at '$have', UPSTREAM wants $Tag; delete it and re-run" }
  }
  & $Node (Join-Path $Repo 'scripts\overlay.mjs') --upstream $WorkDir --copy-only
  if ($LASTEXITCODE -ne 0) { throw 'overlay failed' }
  Push-Location $WorkDir
  try {
    $pnpmArgs = @('install', '--no-frozen-lockfile', '--config.engine-strict=false')
    if ($Store) { $pnpmArgs += @('--store-dir', $Store) }
    Pnpm @pnpmArgs
  } finally { Pop-Location }
  # tsconfig aliases need upstream's tsx, which exists only after the install.
  & $Node (Join-Path $Repo 'scripts\overlay.mjs') --upstream $WorkDir
  if ($LASTEXITCODE -ne 0) { throw 'overlay (tsconfig paths) failed' }
}

function Artifacts {
  # The Computer Use animator restores .NET packages; a stale machine-wide NuGet source fails it, so the tree pins nuget.org alone.
  $nuget = Join-Path $WorkDir 'nuget.config'
  if (-not (Test-Path $nuget)) {
    Set-Content $nuget -Encoding utf8 '<?xml version="1.0" encoding="utf-8"?><configuration><packageSources><clear /><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>'
  }
  Push-Location $WorkDir
  try { Pnpm run build:artifacts } finally { Pop-Location }
}

function Plugins {
  & $Node (Join-Path $Repo 'scripts\stage.mjs') --upstream $WorkDir
  if ($LASTEXITCODE -ne 0) { throw 'stage failed' }
}

function Desktop {
  # PowerShell 7 is required by upstream's packaging gate, and the packaging builds the whole workspace,
  # so it runs on an untouched clone: the installer is then exactly upstream's source at the tag.
  if (-not (Get-Command pwsh -ErrorAction SilentlyContinue)) { throw 'desktop packaging needs PowerShell 7 (pwsh) on PATH' }
  # The Windows app-cast helper includes C++/WinRT headers that use <experimental/coroutine>; MSVC 14.51 and newer reject it unless silenced.
  $env:CL = (($env:CL + ' /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS').Trim())
  $stock = Join-Path $Repo '.stock'
  if (-not (Test-Path (Join-Path $stock '.git'))) {
    Say "cloning a clean upstream $Tag"
    git -c advice.detachedHead=false clone -q --depth 1 --branch $Tag https://github.com/deepseek-ai/deepseek-harness.git $stock
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
  }
  Push-Location $stock
  try {
    $pnpmArgs = @('install', '--frozen-lockfile', '--config.engine-strict=false')
    if ($Store) { $pnpmArgs += @('--store-dir', $Store) }
    Pnpm @pnpmArgs
  } finally { Pop-Location }
  & $Node (Join-Path $Repo 'scripts\desktop.mjs') --upstream $stock
  if ($LASTEXITCODE -ne 0) { throw 'desktop build failed' }
}

switch ($Stage) {
  'prepare' { Prepare }
  'artifacts' { Artifacts }
  'plugins' { Plugins }
  'desktop' { Desktop }
  'all' { Prepare; Artifacts; Plugins }
}
