import fs from 'fs';
import path from 'path';

const ALLOWED_RUNTIME_BINARIES = new Set(['codex', 'claude', 'agy', 'ollama']);

export interface BinaryDetectionResult {
  binaryName: string;
  detected: boolean;
  resolvedPath?: string;
}

/**
 * Pure filesystem PATH lookup for fixed allowlisted official runtime binaries.
 * Never spawns a shell or executes user-supplied input.
 */
export function detectOfficialRuntimeBinary(binaryName?: string): BinaryDetectionResult {
  if (!binaryName || !ALLOWED_RUNTIME_BINARIES.has(binaryName)) {
    return { binaryName: binaryName ?? '', detected: false };
  }

  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);

  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return {
        binaryName,
        detected: true,
        resolvedPath: candidate,
      };
    } catch {
      // Continue scanning PATH directories
    }
  }

  return { binaryName, detected: false };
}
