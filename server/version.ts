import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const FALLBACK_VERSION = '0.1.0-rc.1';

function readPackageVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), 'package.json'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as { version?: string };
      if (typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return FALLBACK_VERSION;
}

export const QUORUM_VERSION: string = readPackageVersion();
