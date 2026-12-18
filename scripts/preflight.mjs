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
  const ok = major >= 22;
  return { ok, version: process.version };
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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
        // WindowsApps restricts directory listing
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
        // Ignore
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
        // Ignore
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

function main() {
  const nodeCheck = checkNodeVersion();
  const nodeModulesDir = path.join(repoRoot, 'node_modules');
  const envPath = path.join(repoRoot, '.env');
  const envExamplePath = path.join(repoRoot, '.env.example');

  let hasDeps = fs.existsSync(nodeModulesDir);
  if (!hasDeps && autoInstall) {
    log('Installing npm dependencies...');
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const res = spawnSync(npmCmd, ['install'], { cwd: repoRoot, stdio: 'inherit' });
    hasDeps = res.status === 0 && fs.existsSync(nodeModulesDir);
  }

  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath) && autoInstall) {
    fs.copyFileSync(envExamplePath, envPath);
    log('Created .env from .env.example');
  }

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
  log(`  [${nodeCheck.ok ? 'OK' : 'WARN'}] Node.js ${nodeCheck.version} (22+ recommended)`);
  log(
    `  [${hasDeps ? 'OK' : 'MISSING'}] node_modules ${
      hasDeps ? 'installed' : '(run: npm install)'
    }`
  );
  log(
    `  [${hasEnv ? 'OK' : 'INFO'}] .env ${
      hasEnv ? 'present' : '(optional — Manual Relay works without it)'
    }`
  );

  log('');
  log('Optional AI Runtimes & API Keys:');
  const runtimes = [
    { name: 'OpenAI Codex CLI (codex)', bin: 'codex', hint: 'npm i -g @openai/codex && codex login' },
    { name: 'Google Antigravity CLI (agy)', bin: 'agy', hint: 'irm https://antigravity.google/cli/install.ps1 | iex' },
    { name: 'Anthropic Claude Code (claude)', bin: 'claude', hint: 'winget install Anthropic.ClaudeCode && claude auth login' },
    { name: 'Ollama Local (ollama)', bin: 'ollama', hint: 'https://ollama.com' },
  ];

  for (const rt of runtimes) {
    const found = detectBinary(rt.bin);
    log(`  [${found ? 'OK' : '--'}] ${rt.name}: ${found ?? `not found (optional — ${rt.hint})`}`);
  }

  for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OLLAMA_BASE_URL']) {
    log(`  [${hasKey(key) ? 'OK' : '--'}] ${key}`);
  }

  if (!hasDeps) {
    console.error('\nMissing node_modules. Run `npm install` (or `node scripts/preflight.mjs --install`).');
    process.exit(1);
  }
}

main();
