$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Need-Command([string]$Name) {
  return -not [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}
function Install-Winget([string]$Id, [string]$Extra = '', [string]$Location = '') {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw ('winget is required to install {0}. Install App Installer from Microsoft Store, then rerun this script.' -f $Id) }
  $args = @('install','--id',$Id,'--exact','--accept-package-agreements','--accept-source-agreements','--silent')
  if ($Location) { $args += @('--location',$Location) }
  if ($Extra) { $args += @('--override',$Extra) }
  & winget @args
  if ($LASTEXITCODE -ne 0) { throw ('winget could not install {0} (exit {1}). Install it manually and rerun.' -f $Id, $LASTEXITCODE) }
}
function Read-RustcVersionProbe {
  # PowerShell 5.1 turns native stderr into ErrorRecords; with Stop preference an
  # intentionally broken rustup toolchain would abort before the installer can repair it.
  $savedPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & rustc --version --verbose 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    return @{ Output = $output; ExitCode = $exitCode }
  } finally {
    $ErrorActionPreference = $savedPreference
  }
}

$drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($PSScriptRoot))
if (-not $drive.IsReady) { throw ('The SKYDIVE drive is not ready: {0}' -f $PSScriptRoot) }
$buildRoot = Join-Path $PSScriptRoot '.skydive-build'
$toolsRoot = Join-Path $buildRoot 'tools'
$cargoHome = Join-Path $buildRoot 'cargo-home'
$cargoTarget = Join-Path $buildRoot 'target'
$pnpmStore = Join-Path $buildRoot 'pnpm-store'
$tempRoot = Join-Path $buildRoot 'tmp'
New-Item -ItemType Directory -Force -Path $toolsRoot,$cargoHome,$cargoTarget,$pnpmStore,$tempRoot,(Join-Path $cargoHome 'bin') | Out-Null
# CARGO_HOME is redirected to F:, so stage rustup's proxy executables there as well.
# Without these, rustup proxies on C: reject the custom Cargo home even when the toolchain exists.
$userCargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
foreach ($proxy in @('rustup.exe','cargo.exe','rustc.exe')) {
  $sourceProxy = Join-Path $userCargoBin $proxy
  $targetProxy = Join-Path (Join-Path $cargoHome 'bin') $proxy
  if ((Test-Path $sourceProxy) -and -not (Test-Path $targetProxy)) {
    Copy-Item -LiteralPath $sourceProxy -Destination $targetProxy
  }
}
$env:CARGO_HOME = $cargoHome
$env:CARGO_TARGET_DIR = $cargoTarget
# Avoid rustup attempting to self-update a proxy executable in a protected user location.
$env:RUSTUP_NO_UPDATE_CHECK = '1'
$env:npm_config_cache = Join-Path $buildRoot 'npm-cache'
$env:TEMP = $tempRoot
$env:TMP = $tempRoot
$cargoBin = Join-Path $cargoHome 'bin'
$userCargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
$programNodeDir = Join-Path $env:ProgramFiles 'nodejs'
$env:Path = @($cargoBin, $userCargoBin, $programNodeDir, $env:Path) -join ';'

Write-Host ('SKYDIVE setup on {0} — source, Rust target, npm/pnpm caches and temp files stay under {1}.' -f $drive.Name, $PSScriptRoot) -ForegroundColor Cyan
Write-Host 'Existing Node.js, Rust and Visual Studio C++ tools are detected and reused; missing tools are installed only when needed.' -ForegroundColor DarkCyan

if (Need-Command 'node') {
  $nodeDir = Join-Path $toolsRoot 'node'
  New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
  Install-Winget 'OpenJS.NodeJS.LTS' '' $nodeDir
  $nodeBin = Join-Path $nodeDir 'bin'
  $env:Path = @($nodeDir, $nodeBin, $programNodeDir, $env:Path) -join ';'
}
if (Need-Command 'node') { throw 'Node.js is still unavailable. Restart PowerShell and rerun install.ps1.' }
$nodeMajor = [int]((node --version).TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 22) { throw ('Node.js 22+ is required; found {0}. Upgrade it before continuing.' -f (node --version)) }

# Reuse a working installed MSVC Rust toolchain. Only bootstrap one into F: when missing.
$hasRust = $false
if (-not (Need-Command 'rustc') -and -not (Need-Command 'cargo')) {
  $rustProbe = Read-RustcVersionProbe
  $rustVersionOutput = $rustProbe.Output
  $hasRust = ($rustProbe.ExitCode -eq 0) -and ($rustVersionOutput -match '(?m)^host: .*windows-msvc\s*$') -and ($rustVersionOutput -match '(?m)^release: ')
}
$rustupCommand = Get-Command rustup -ErrorAction SilentlyContinue
$existingRustupHome = $null
$hasMsvcToolchain = $false
if ($rustupCommand) {
  $existingRustupHome = (& rustup show home 2>$null | Select-Object -First 1)
  $toolchains = & rustup toolchain list 2>$null
  $hasMsvcToolchain = [bool]($toolchains | Select-String '^stable-x86_64-pc-windows-msvc')
  # rustup can list an interrupted toolchain as installed even when rustc is unusable.
  # Validate the compiler itself before reusing it; repair into this checkout's drive if broken.
  if ($hasMsvcToolchain) {
    $rustProbe = Read-RustcVersionProbe
    $rustVersionOutput = $rustProbe.Output
    $hasMsvcToolchain = ($rustProbe.ExitCode -eq 0) -and ($rustVersionOutput -match '(?m)^host: .*windows-msvc\s*$') -and ($rustVersionOutput -match '(?m)^release: ')
    if (-not $hasMsvcToolchain) {
      Write-Warning 'The existing stable Rust toolchain is incomplete or unreadable. Installing a clean MSVC toolchain under .skydive-build on this drive.'
      $env:RUSTUP_HOME = Join-Path $buildRoot 'rustup-home'
      New-Item -ItemType Directory -Force -Path $env:RUSTUP_HOME | Out-Null
    }
  }
}
if (-not $hasRust -and -not $hasMsvcToolchain) {
  if ($rustupCommand) {
    # Keep existing rustup installation intact; put the required MSVC toolchain on this drive.
    $env:RUSTUP_HOME = Join-Path $buildRoot 'rustup-home'
  } else {
    $env:RUSTUP_HOME = Join-Path $buildRoot 'rustup-home'
    Install-Winget 'Rustlang.Rustup' '' $toolsRoot
  }
  $env:Path = @($cargoBin, $toolsRoot, $userCargoBin, $env:Path) -join ';'
  if (Need-Command 'rustup') { throw 'Rustup was installed but is not available in this PowerShell session. Restart PowerShell and rerun install.ps1.' }
  & rustup toolchain install stable-x86_64-pc-windows-msvc --profile minimal
  if ($LASTEXITCODE -ne 0) { throw 'Could not install the Rust MSVC toolchain on the SKYDIVE drive.' }
  & rustup default stable-x86_64-pc-windows-msvc
  if ($LASTEXITCODE -ne 0) { throw 'Could not select the Rust MSVC toolchain.' }
} elseif ($hasMsvcToolchain) {
  $env:RUSTUP_HOME = $existingRustupHome
  & rustup default stable-x86_64-pc-windows-msvc
  if ($LASTEXITCODE -ne 0) { throw 'Could not select the already-installed Rust MSVC toolchain.' }
} else {
  $rustInfo = & rustc -vV
  if (-not ($rustInfo | Select-String '^host: .*windows-msvc')) { throw 'An MSVC Rust toolchain or rustup is required. Install Rust MSVC and rerun.' }
}
$env:Path = @($cargoBin, $userCargoBin, $env:Path) -join ';'
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) { throw 'Corepack is missing. Install Node.js 22+ or pnpm 10, then rerun.' }
  corepack enable
  if ($LASTEXITCODE -ne 0) { throw 'Could not enable Corepack. Install pnpm 10 and rerun.' }
  corepack prepare pnpm@10.12.1 --activate
  if ($LASTEXITCODE -ne 0) { throw 'Could not prepare pnpm.' }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$hasCppTools = $false
if (Test-Path $vswhere) {
  $vsPath = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  $hasCppTools = -not [string]::IsNullOrWhiteSpace($vsPath)
}
if (-not $hasCppTools) {
  $vsInstall = Join-Path $toolsRoot 'VSBuildTools'
  $vsCache = Join-Path $buildRoot 'vs-cache'
  $vsShared = Join-Path $buildRoot 'vs-shared'
  Write-Warning ('C++ build tools are missing. Installing them on {0}; this is the largest prerequisite.' -f $drive.Name)
  New-Item -ItemType Directory -Force -Path $vsInstall,$vsCache,$vsShared | Out-Null
  $vsArgs = '--wait --quiet --installPath "{0}" --path cache="{1}" --path shared="{2}" --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 --add Microsoft.VisualStudio.Component.Windows10SDK.19041 --norestart' -f $vsInstall, $vsCache, $vsShared
  Install-Winget 'Microsoft.VisualStudio.2022.BuildTools' $vsArgs
  Write-Warning 'Build Tools installed. If the Windows SDK or compiler is not detected, restart Windows and rerun this script.'
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { throw 'pnpm is not available. Install pnpm 10, then rerun install.ps1.' }
Write-Host 'Installing JavaScript dependencies into the SKYDIVE drive...' -ForegroundColor Cyan
pnpm install --frozen-lockfile --store-dir $pnpmStore
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
Write-Host 'Building the portable SKYDIVE desktop app on this drive (installer packaging is skipped to save space)...' -ForegroundColor Cyan
pnpm exec tauri build --no-bundle
if ($LASTEXITCODE -ne 0) {
  Write-Warning 'Tauri CLI failed during startup. Retrying the same release build directly through Cargo (no installer/bundle).'
  pnpm build
  if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed. See errors above.' }
  cargo build --release --manifest-path (Join-Path $PSScriptRoot 'src-tauri\Cargo.toml')
  if ($LASTEXITCODE -ne 0) { throw 'Native Rust build also failed. Capture rustc --version --verbose and RUST_BACKTRACE=full output for diagnosis.' }
}

# Prompt in this terminal and encrypt the key with Windows DPAPI for this Windows user.
Add-Type -AssemblyName System.Security
$vaultDir = Join-Path $env:USERPROFILE '.overfly'
$vaultPath = Join-Path $vaultDir 'secrets.dpapi'
$secrets = @{}
if (Test-Path $vaultPath) {
  try {
    [byte[]]$oldCipher = [System.IO.File]::ReadAllBytes($vaultPath)
    [byte[]]$oldPlain = [System.Security.Cryptography.ProtectedData]::Unprotect($oldCipher, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    $oldJson = [System.Text.Encoding]::UTF8.GetString($oldPlain) | ConvertFrom-Json
    foreach ($property in $oldJson.PSObject.Properties) { $secrets[$property.Name] = [string]$property.Value }
    [Array]::Clear($oldPlain, 0, $oldPlain.Length)
  } catch { throw 'Could not read the existing SKYDIVE credential vault for this Windows account.' }
}
$apiKey = [string]$secrets['geminiApiKey']
if ([string]::IsNullOrWhiteSpace($apiKey)) {
  $secureKey = Read-Host 'Enter your Gemini API key (hidden input)' -AsSecureString
  $keyPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
  try { $apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPtr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPtr) }
  if ([string]::IsNullOrWhiteSpace($apiKey)) { throw 'A Gemini API key is required to start SKYDIVE.' }
  $secrets['geminiApiKey'] = $apiKey
  $plainJson = ConvertTo-Json -InputObject $secrets -Compress
  [byte[]]$plainBytes = [System.Text.Encoding]::UTF8.GetBytes($plainJson)
  [byte[]]$cipherBytes = [System.Security.Cryptography.ProtectedData]::Protect($plainBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  New-Item -ItemType Directory -Force -Path $vaultDir | Out-Null
  [System.IO.File]::WriteAllBytes($vaultPath, $cipherBytes)
  [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  Write-Host 'Gemini key encrypted and saved for this Windows account.' -ForegroundColor Green
} else {
  Write-Host 'Reusing the Gemini key already saved for this Windows account.' -ForegroundColor DarkCyan
}
$apiKey = $null; $plainJson = $null; $secrets = $null

$app = Join-Path $cargoTarget 'release\overfly.exe'
if (-not (Test-Path $app)) { throw ('SKYDIVE executable not found: {0}' -f $app) }
# Create a conventional Desktop launcher so future starts do not require a terminal command.
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop 'SKYDIVE.lnk'
try {
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $app
  $shortcut.WorkingDirectory = Split-Path -Parent $app
  $shortcut.Description = 'Launch SKYDIVE desktop agent'
  $shortcut.Save()
  Write-Host ('Desktop shortcut created: {0}' -f $shortcutPath) -ForegroundColor Cyan
} catch {
  $shortcutError = $_.Exception.Message
  Write-Warning ('Could not create the Desktop shortcut automatically: ' + $shortcutError)
}
$alreadyRunning = Get-Process -Name 'overfly','SKYDIVE' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $alreadyRunning) {
  Write-Host 'Starting SKYDIVE. Say your request after the app appears. Press Esc to stop a task or close the app to end listening.' -ForegroundColor Green
  Start-Process -FilePath $app
} else {
  Write-Host 'SKYDIVE is already running. Say your request; press Esc to stop a task.' -ForegroundColor Green
}
