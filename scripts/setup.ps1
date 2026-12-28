param(
  [switch]$WithClis,
  [switch]$SkipCliInstall,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $RepoRoot

if ($SkipCliInstall) { $WithClis = $false }

Write-Host ""
Write-Host "Quorum Lean Setup (Windows)" -ForegroundColor Cyan
Write-Host "===========================" -ForegroundColor Cyan

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "[ERROR] Node.js 22+ is required but was not found." -ForegroundColor Red
  Write-Host "Install it with: winget install --id OpenJS.NodeJS.LTS -e" -ForegroundColor Yellow
  Write-Host "Or download it from https://nodejs.org/ and re-run setup." -ForegroundColor Yellow
  exit 1
}

$nodeVersion = (& node -v).TrimStart('v')
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 22) {
  Write-Host "[ERROR] Node.js 22+ is required; found v$nodeVersion." -ForegroundColor Red
  Write-Host "Upgrade with: winget upgrade --id OpenJS.NodeJS.LTS -e" -ForegroundColor Yellow
  Write-Host "Or install a current release from https://nodejs.org/." -ForegroundColor Yellow
  exit 1
}
Write-Host "[OK] Node.js v$nodeVersion detected." -ForegroundColor Green

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Host "[ERROR] npm was not found. Install npm with Node.js 22+ and re-run setup." -ForegroundColor Red
  exit 1
}

& node (Join-Path $RepoRoot "scripts\preflight.mjs") --install
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($WithClis) {
  Write-Host ""
  Write-Host "Optional provider CLI installation requested. Existing CLIs are preserved." -ForegroundColor Cyan

  if (Get-Command claude -ErrorAction SilentlyContinue) {
    Write-Host "[OK] Claude Code CLI is already installed." -ForegroundColor Green
  } else {
    Write-Host "[INSTALL] Claude Code CLI" -ForegroundColor Cyan
    try {
      if (Get-Command winget -ErrorAction SilentlyContinue) {
        & winget install --id Anthropic.ClaudeCode -e --accept-source-agreements --accept-package-agreements
      } else {
        Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
      }
    } catch {
      Write-Host "[WARN] Claude Code installation failed. Manual Relay remains available: $_" -ForegroundColor Yellow
    }
  }

  if (Get-Command codex -ErrorAction SilentlyContinue) {
    Write-Host "[OK] OpenAI Codex CLI is already installed." -ForegroundColor Green
  } else {
    Write-Host "[INSTALL] OpenAI Codex CLI" -ForegroundColor Cyan
    try { & npm install -g @openai/codex } catch {
      Write-Host "[WARN] OpenAI Codex installation failed. Manual Relay remains available: $_" -ForegroundColor Yellow
    }
  }

  if (Get-Command agy -ErrorAction SilentlyContinue) {
    Write-Host "[OK] Antigravity CLI is already installed." -ForegroundColor Green
  } else {
    Write-Host "[INSTALL] Antigravity CLI (agy)" -ForegroundColor Cyan
    try { Invoke-RestMethod https://antigravity.google/cli/install.ps1 | Invoke-Expression } catch {
      Write-Host "[WARN] Antigravity CLI installation failed. Manual Relay remains available: $_" -ForegroundColor Yellow
    }
  }

  if (-not (Get-Command ollama -ErrorAction SilentlyContinue)) {
    Write-Host "[INFO] Ollama is optional; install it explicitly from https://ollama.com/download/windows." -ForegroundColor Yellow
  }
} else {
  Write-Host ""
  Write-Host "Optional provider CLIs were not installed." -ForegroundColor DarkGray
  Write-Host "Manual Relay is ready with zero vendor credentials." -ForegroundColor DarkGray
  Write-Host "Install CLIs later with: .\setup.cmd -NoStart -WithClis" -ForegroundColor DarkGray
}

if ($NoStart) {
  Write-Host ""
  Write-Host "Setup complete. Start Quorum with: npm run dev" -ForegroundColor Green
  Write-Host "Open: http://127.0.0.1:3000" -ForegroundColor Green
  exit 0
}

Write-Host ""
Write-Host "Starting Quorum at http://127.0.0.1:3000 ..." -ForegroundColor Green
$env:QUORUM_HOST = "127.0.0.1"
if (-not $env:PORT) { $env:PORT = "3000" }
& npm run dev
exit $LASTEXITCODE
