param(
  [switch]$SkipCliInstall,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $RepoRoot

Write-Host ""
Write-Host "Quorum One-Command Setup & Launcher (Windows)" -ForegroundColor Cyan
Write-Host "=============================================" -ForegroundColor Cyan

function Refresh-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user"
  foreach ($extraDir in @(
    "C:\Program Files\nodejs",
    "$env:LOCALAPPDATA\agy\bin",
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links",
    "$env:USERPROFILE\.local\bin",
    "$env:APPDATA\npm"
  )) {
    if ((Test-Path $extraDir) -and ($env:Path -notlike "*$extraDir*")) {
      $env:Path = "$extraDir;$env:Path"
    }
  }
}

function Find-CodexBinary {
  $cmd = Get-Command codex -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  foreach ($p in @("$env:APPDATA\npm\codex.cmd", "$env:USERPROFILE\.local\bin\codex.exe")) {
    if (Test-Path $p) { return $p }
  }

  $programFiles = $env:ProgramFiles
  if (-not $programFiles) { $programFiles = "C:\Program Files" }
  $regOutput = & reg.exe query "HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages" /f "OpenAI.Codex_" /k 2>$null
  if ($regOutput) {
    foreach ($line in $regOutput) {
      $pkg = ($line.Trim() -split "\\")[-1]
      if ($pkg -match "^OpenAI\.Codex_") {
        $candidate = Join-Path $programFiles "WindowsApps\$pkg\app\resources\codex.exe"
        if (Test-Path $candidate) { return $candidate }
      }
    }
  }
  return $null
}

function Find-ClaudeBinary {
  $cmd = Get-Command claude -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  foreach ($p in @(
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links\claude.exe",
    "$env:USERPROFILE\.local\bin\claude.exe",
    "$env:APPDATA\npm\claude.cmd",
    "$env:LOCALAPPDATA\Programs\claude\claude.exe"
  )) {
    if (Test-Path $p) { return $p }
  }

  $wgPkgs = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages"
  if (Test-Path $wgPkgs) {
    $match = Get-ChildItem -Path $wgPkgs -Directory -Filter "Anthropic.ClaudeCode*" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($match) {
      $exe = Join-Path $match.FullName "claude.exe"
      if (Test-Path $exe) { return $exe }
    }
  }
  return $null
}

function Find-AgyBinary {
  $cmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  foreach ($p in @(
    "$env:LOCALAPPDATA\agy\bin\agy.exe",
    "$env:USERPROFILE\.antigravity\bin\agy.exe",
    "$env:USERPROFILE\.local\bin\agy.exe",
    "$env:LOCALAPPDATA\Programs\antigravity-cli\agy.exe"
  )) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

Refresh-SessionPath

# 1. Ensure Node.js 22+ is installed
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$needNode = $true
if ($nodeCmd) {
  $ver = (& node -v).TrimStart('v')
  $major = [int]($ver.Split('.')[0])
  if ($major -ge 22) {
    Write-Host "[OK] Node.js v$ver detected." -ForegroundColor Green
    $needNode = $false
  } else {
    Write-Host "[WARN] Node.js v$ver is older than v22; upgrading via winget..." -ForegroundColor Yellow
  }
} else {
  Write-Host "[MISSING] Node.js 22+ not found. Installing Node.js LTS..." -ForegroundColor Yellow
}

if ($needNode) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] winget is not available. Please install Node.js 22+ from https://nodejs.org and re-run." -ForegroundColor Red
    exit 1
  }
  & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  Refresh-SessionPath
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] Node.js installation completed, but 'node' was not found on PATH. Open a new terminal and re-run." -ForegroundColor Red
    exit 1
  }
}

# 2. Check & install AI CLIs (Claude Code, OpenAI Codex, Antigravity agy)
if (-not $SkipCliInstall) {
  Write-Host ""
  Write-Host "Checking AI CLIs (Claude Code, OpenAI Codex, Antigravity)..." -ForegroundColor Cyan

  # 2a. Claude Code CLI
  $claudeBin = Find-ClaudeBinary
  if ($claudeBin) {
    Write-Host "[OK] Claude Code CLI: $claudeBin" -ForegroundColor Green
  } else {
    Write-Host "[MISSING] Claude Code CLI — downloading & installing..." -ForegroundColor Yellow
    try {
      if (Get-Command winget -ErrorAction SilentlyContinue) {
        & winget install --id Anthropic.ClaudeCode -e --accept-source-agreements --accept-package-agreements
      } else {
        Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
      }
      Refresh-SessionPath
      $claudeBin = Find-ClaudeBinary
      if ($claudeBin) {
        Write-Host "[OK] Installed Claude Code CLI: $claudeBin" -ForegroundColor Green
      } else {
        Write-Host "[WARN] Claude Code CLI install finished; restart your shell if not detected yet." -ForegroundColor Yellow
      }
    } catch {
      Write-Host "[WARN] Failed to install Claude Code CLI (you can still use Manual Relay or install later): $_" -ForegroundColor Yellow
    }
  }

  # 2b. OpenAI Codex CLI
  $codexBin = Find-CodexBinary
  if ($codexBin) {
    Write-Host "[OK] OpenAI Codex CLI: $codexBin" -ForegroundColor Green
  } else {
    Write-Host "[MISSING] OpenAI Codex CLI — downloading & installing..." -ForegroundColor Yellow
    try {
      & npm install -g @openai/codex
      Refresh-SessionPath
      $codexBin = Find-CodexBinary
      if ($codexBin) {
        Write-Host "[OK] Installed OpenAI Codex CLI: $codexBin" -ForegroundColor Green
      } else {
        Write-Host "[WARN] Codex install finished; restart your shell if not detected yet." -ForegroundColor Yellow
      }
    } catch {
      Write-Host "[WARN] Failed to install OpenAI Codex CLI (you can still use Manual Relay or install later): $_" -ForegroundColor Yellow
    }
  }

  # 2c. Google Antigravity CLI (agy)
  $agyBin = Find-AgyBinary
  if ($agyBin) {
    Write-Host "[OK] Antigravity CLI (agy): $agyBin" -ForegroundColor Green
  } else {
    Write-Host "[MISSING] Antigravity CLI (agy) — downloading & installing..." -ForegroundColor Yellow
    try {
      Invoke-RestMethod https://antigravity.google/cli/install.ps1 | Invoke-Expression
      Refresh-SessionPath
      $agyBin = Find-AgyBinary
      if ($agyBin) {
        Write-Host "[OK] Installed Antigravity CLI: $agyBin" -ForegroundColor Green
      } else {
        Write-Host "[WARN] Antigravity CLI install finished; restart your shell if not detected yet." -ForegroundColor Yellow
      }
    } catch {
      Write-Host "[WARN] Failed to install Antigravity CLI (you can still use Manual Relay or install later): $_" -ForegroundColor Yellow
    }
  }
}

# 3. Install Quorum npm dependencies
Write-Host ""
if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
  Write-Host "Installing Quorum product dependencies (npm install)..." -ForegroundColor Cyan
  if (Test-Path (Join-Path $RepoRoot "package-lock.json")) {
    & npm ci
  } else {
    & npm install
  }
} else {
  Write-Host "[OK] Quorum dependencies (node_modules) already installed." -ForegroundColor Green
}

# 4. Initialize .env from .env.example if missing
if (-not (Test-Path (Join-Path $RepoRoot ".env")) -and (Test-Path (Join-Path $RepoRoot ".env.example"))) {
  Copy-Item (Join-Path $RepoRoot ".env.example") (Join-Path $RepoRoot ".env")
  Write-Host "[OK] Created .env from .env.example." -ForegroundColor Green
}

# 5. Summary preflight check
Write-Host ""
& node (Join-Path $RepoRoot "scripts\preflight.mjs")

Write-Host ""
Write-Host "Tip: To sign into installed CLIs anytime, run:" -ForegroundColor DarkGray
Write-Host "  claude auth login   |   codex login   |   agy login" -ForegroundColor DarkGray
Write-Host "(Or click 'Launch Terminal Sign-In' inside Quorum -> Vendors & Models.)" -ForegroundColor DarkGray

if ($NoStart) {
  Write-Host ""
  Write-Host "Setup complete! Start Quorum anytime with: npm run dev" -ForegroundColor Green
  exit 0
}

Write-Host ""
Write-Host "Starting Quorum at http://127.0.0.1:3000 ..." -ForegroundColor Green
$env:QUORUM_HOST = "127.0.0.1"
if (-not $env:PORT) { $env:PORT = "3000" }
& npm run dev
