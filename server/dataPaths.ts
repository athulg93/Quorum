import fs from 'fs';
import path from 'path';

/**
 * Single authoritative resolver for Quorum's local runtime data directory.
 * Always evaluated dynamically so tests and CLI wrappers overriding
 * `QUORUM_DATA_DIR` after module import get consistent paths for the store,
 * workspace, daemon manifest, and POSIX IPC socket.
 */
export function getQuorumDataDir(): string {
  const override = process.env.QUORUM_DATA_DIR?.trim();
  return override
    ? path.resolve(override)
    : path.resolve(process.cwd(), '.quorum-data');
}

export function getStoreFilePath(): string {
  return path.resolve(getQuorumDataDir(), 'store.json');
}

export function getBackupStoreFilePath(): string {
  return path.resolve(getQuorumDataDir(), 'store.bak.json');
}

export function getApprovalTxFilePath(): string {
  return path.resolve(getQuorumDataDir(), 'approval-tx.json');
}

export function getWorkspaceDirPath(): string {
  return path.resolve(getQuorumDataDir(), 'workspace');
}

export function getDaemonManifestPath(): string {
  return path.resolve(getQuorumDataDir(), 'daemon.json');
}

export function getDaemonSocketPath(): string {
  return path.resolve(getQuorumDataDir(), 'quorum.sock');
}

/**
 * Ensures `dirPath` exists and enforces owner-only permissions (0700) on POSIX,
 * including when the directory already existed with looser permissions.
 */
export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // Best-effort on filesystems that do not support POSIX chmod
    }
  }
}
