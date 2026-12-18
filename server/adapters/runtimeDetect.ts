import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ALLOWED_RUNTIME_BINARIES = new Set(['codex', 'claude', 'agy', 'ollama']);

export interface BinaryDetectionResult {
  binaryName: string;
  detected: boolean;
  resolvedPath?: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getCandidateNames(binaryName: string): string[] {
  if (process.platform !== 'win32') {
    return [binaryName];
  }
  if (path.extname(binaryName)) {
    return [binaryName];
  }
  const pathExtRaw = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const extensions = pathExtRaw
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);
  return [
    ...extensions.map((e) => `${binaryName}${e.toLowerCase()}`),
    ...extensions.map((e) => `${binaryName}${e}`),
    binaryName,
  ];
}

function findWindowsExtraPaths(binaryName: string): string[] {
  if (process.platform !== 'win32') return [];
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates: string[] = [];

  if (binaryName === 'codex') {
    // OpenAI Codex Windows Store (MSIX) desktop app bundles codex.exe under app\resources\codex.exe.
    // WindowsApps denies directory listing (EPERM) to standard users, so also resolve package names via HKCU registry.
    const windowsAppsDir = path.join(programFiles, 'WindowsApps');
    const packageNames = new Set<string>();
    try {
      for (const d of fs.readdirSync(windowsAppsDir, { withFileTypes: true })) {
        if (d.isDirectory() && /^OpenAI\.Codex_/i.test(d.name)) {
          packageNames.add(d.name);
        }
      }
    } catch {
      // Expected EPERM on WindowsApps directory listing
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
        if (/^OpenAI\.Codex_/i.test(pkg)) {
          packageNames.add(pkg);
        }
      }
    } catch {
      // Registry lookup optional
    }
    for (const dir of Array.from(packageNames).sort().reverse()) {
      candidates.push(path.join(windowsAppsDir, dir, 'app', 'resources', 'codex.exe'));
    }
    candidates.push(
      path.join(appData, 'npm', 'codex.cmd'),
      path.join(home, '.local', 'bin', 'codex.exe')
    );
  } else if (binaryName === 'agy') {
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(home, '.antigravity', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity-cli', 'agy.exe'),
      path.join(localAppData, 'antigravity-cli', 'agy.exe')
    );
  } else if (binaryName === 'claude') {
    candidates.push(
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
      path.join(home, '.local', 'bin', 'claude.exe'),
      path.join(appData, 'npm', 'claude.cmd'),
      path.join(localAppData, 'Programs', 'claude', 'claude.exe')
    );
    const wingetPackages = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(wingetPackages, { withFileTypes: true })) {
        if (d.isDirectory() && /^Anthropic\.ClaudeCode/i.test(d.name)) {
          candidates.push(path.join(wingetPackages, d.name, 'claude.exe'));
        }
      }
    } catch {
      // Ignore if WinGet Packages dir is absent
    }
  } else if (binaryName === 'ollama') {
    candidates.push(path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'));
  }

  return candidates;
}

/**
 * Pure filesystem lookup for fixed allowlisted official runtime binaries.
 * Scans PATH (with Windows PATHEXT support) and known Windows install locations
 * such as the OpenAI Codex WindowsApps bundle without spawning a shell.
 */
export function detectOfficialRuntimeBinary(binaryName?: string): BinaryDetectionResult {
  if (!binaryName || !ALLOWED_RUNTIME_BINARIES.has(binaryName)) {
    return { binaryName: binaryName ?? '', detected: false };
  }

  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = Array.from(new Set(getCandidateNames(binaryName)));

  for (const dir of dirs) {
    for (const candidateName of candidates) {
      const candidate = path.join(dir, candidateName);
      if (isExecutableFile(candidate)) {
        return {
          binaryName,
          detected: true,
          resolvedPath: candidate,
        };
      }
    }
  }

  for (const extraPath of findWindowsExtraPaths(binaryName)) {
    if (isExecutableFile(extraPath)) {
      return {
        binaryName,
        detected: true,
        resolvedPath: extraPath,
      };
    }
  }

  return { binaryName, detected: false };
}
