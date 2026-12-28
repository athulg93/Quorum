#!/usr/bin/env node
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), '..');
const args = new Set(process.argv.slice(2));
const autoInstall = args.has('--install') || args.has('--auto-install');
const quiet = args.has('--quiet');

function log(line = '') {
  if (!quiet) console.log(line);
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0] || 0);
  return { ok: major >= 22, version: process.version };
}

function nodeInstallHint() {
  if (process.platform === 'win32') {
    return 'Install Node.js 22+ with winget: winget install --id OpenJS.NodeJS.LTS -e, or use https://nodejs.org/';
  }
  if (process.platform === 'darwin') {
    return 'Install Node.js 22+ with Homebrew (`brew install node`), nvm (`nvm install 22`), or https://nodejs.org/';
  }
  return 'Install Node.js 22+ with your package manager or nvm (`nvm install 22`), then re-run setup: https://nodejs.org/';
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function secureEnvFile(envPath) {
  if (process.platform !== 'win32') {
    fs.chmodSync(envPath, 0o600);
  }
}

function initializeEnv(envPath, envExamplePath) {
  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
    fs.copyFileSync(envExamplePath, envPath, fs.constants.COPYFILE_EXCL);
    secureEnvFile(envPath);
    return true;
  }
  if (fs.existsSync(envPath) && process.platform !== 'win32') {
    secureEnvFile(envPath);
  }
  return false;
}

function detectBinary(binaryName) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of [...exts.map((e) => e.toLowerCase()), ...exts]) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }

  if (process.platform === 'win32') {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const extra = [];
    if (binaryName === 'codex') {
      const wa = path.join(programFiles, 'WindowsApps');
      const pkgNames = new Set();
      try {
        for (const d of fs.readdirSync(wa, { withFileTypes: true })) {
          if (d.isDirectory() && /^OpenAI\.Codex_/i.test(d.name)) pkgNames.add(d.name);
        }
      } catch {
        // WindowsApps restricts directory listing.
      }
      try {
        const regOut = execFileSync(
          'reg.exe',
          [
            'query',
            'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages',
            '/f',
            'OpenAI.Codex_',
            '/k',
          ],
          { encoding: 'utf-8', timeout: 2000, windowsHide: true }
        );
        for (const line of regOut.split(/\r?\n/)) {
          const pkg = line.trim().split('\\').pop() || '';
          if (/^OpenAI\.Codex_/i.test(pkg)) pkgNames.add(pkg);
        }
      } catch {
        // Ignore registry lookup failures.
      }
      for (const d of Array.from(pkgNames).sort().reverse()) {
        extra.push(path.join(wa, d, 'app', 'resources', 'codex.exe'));
      }
      extra.push(path.join(appData, 'npm', 'codex.cmd'));
    } else if (binaryName === 'agy') {
      extra.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(home, '.antigravity', 'bin', 'agy.exe'),
        path.join(home, '.local', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'antigravity-cli', 'agy.exe')
      );
    } else if (binaryName === 'claude') {
      extra.push(
        path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(appData, 'npm', 'claude.cmd')
      );
      try {
        const wg = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
        for (const d of fs.readdirSync(wg, { withFileTypes: true })) {
          if (d.isDirectory() && /^Anthropic\.ClaudeCode/i.test(d.name)) {
            extra.push(path.join(wg, d.name, 'claude.exe'));
          }
        }
      } catch {
        // Ignore missing WinGet package locations.
      }
    } else if (binaryName === 'ollama') {
      extra.push(path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'));
    }
    for (const candidate of extra) {
      if (isFile(candidate)) return candidate;
    }
  }

  return null;
}

function runtimeInstallHint(binaryName) {
  const hints = {
    codex: {
      win32: 'npm i -g @openai/codex',
      darwin: 'npm i -g @openai/codex',
      linux: 'npm i -g @openai/codex',
    },
    claude: {
      win32: 'winget install Anthropic.ClaudeCode',
      darwin: 'curl -fsSL https://claude.ai/install.sh | bash',
      linux: 'curl -fsSL https://claude.ai/install.sh | bash',
    },
    agy: {
      win32: 'irm https://antigravity.google/cli/install.ps1 | iex',
      darwin: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      linux: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    },
    ollama: {
      win32: 'See https://ollama.com/download/windows',
      darwin: 'brew install --cask ollama',
      linux: 'curl -fsSL https://ollama.com/install.sh | sh',
    },
  };
  return hints[binaryName]?.[process.platform] ?? hints[binaryName]?.linux ?? 'See official vendor documentation.';
}

function installDependencies() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const hasLock = fs.existsSync(path.join(repoRoot, 'package-lock.json'));
  const npmArgs = hasLock ? ['ci'] : ['install'];
  log(`Installing Quorum dependencies with npm ${npmArgs[0]}...`);
  const res = spawnSync(npmCmd, npmArgs, { cwd: repoRoot, stdio: 'inherit' });
  return res.status === 0 && fs.existsSync(path.join(repoRoot, 'node_modules'));
}

function main() {
  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.ok) {
    console.error(`\nNode.js 22+ is required. Current version: ${nodeCheck.version}.`);
    console.error(nodeInstallHint());
    process.exit(1);
  }

  const nodeModulesDir = path.join(repoRoot, 'node_modules');
  const envPath = path.join(repoRoot, '.env');
  const envExamplePath = path.join(repoRoot, '.env.example');

  let hasDeps = fs.existsSync(nodeModulesDir);
  if (!hasDeps && autoInstall && !installDependencies()) {
    console.error('\nDependency installation failed. Check npm output, then re-run setup.');
    process.exit(1);
  }
  hasDeps = fs.existsSync(nodeModulesDir);
  if (!hasDeps) {
    console.error('\nMissing node_modules. Run `node scripts/preflight.mjs --install` or the platform setup script.');
    process.exit(1);
  }

  const createdEnv = autoInstall ? initializeEnv(envPath, envExamplePath) : false;
  const hasEnv = fs.existsSync(envPath);
  const envContent = hasEnv ? fs.readFileSync(envPath, 'utf-8') : '';
  const hasKey = (name) => {
    const fromEnv = Boolean(process.env[name]?.trim());
    const match = envContent.match(new RegExp(`^${name}=["']?([^"'\\r\\n]+)["']?`, 'm'));
    const fromFile = Boolean(match && match[1] && !match[1].startsWith('MY_'));
    return fromEnv || fromFile;
  };

  log('Quorum Environment Preflight');
  log('────────────────────────────');
  log(`  [OK] Node.js ${nodeCheck.version}`);
  log(`  [${hasDeps ? 'OK' : 'MISSING'}] node_modules`);
  log(
    `  [${hasEnv ? 'OK' : 'INFO'}] .env ${
      createdEnv ? '(created with private permissions where supported)' : hasEnv ? 'present' : '(optional — Manual Relay works without it)'
    }`
  );

  log('');
  log('Optional AI Runtimes & API Keys:');
  const runtimes = [
    { name: 'OpenAI Codex CLI (codex)', bin: 'codex' },
    { name: 'Google Antigravity CLI (agy)', bin: 'agy' },
    { name: 'Anthropic Claude Code (claude)', bin: 'claude' },
    { name: 'Ollama Local (ollama)', bin: 'ollama' },
  ];

  for (const runtime of runtimes) {
    const found = detectBinary(runtime.bin);
    log(
      `  [${found ? 'OK' : '--'}] ${runtime.name}: ${
        found ?? `not found (optional — ${runtimeInstallHint(runtime.bin)})`
      }`
    );
  }

  for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OLLAMA_BASE_URL']) {
    log(`  [${hasKey(key) ? 'OK' : '--'}] ${key}`);
  }

  log('');
  log('Ready for Manual Relay with no provider CLI or API key.');
  log('Start Quorum with: npm run dev');
  log('Then open: http://127.0.0.1:3000');
}

main();
