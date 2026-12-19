import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { WorkspaceFileDetail, WorkspaceFileEntry } from '../src/shared/types.ts';

function getDataRoot(): string {
  return process.env.QUORUM_DATA_DIR
    ? path.resolve(process.env.QUORUM_DATA_DIR)
    : path.resolve(process.cwd(), '.quorum-data');
}

export function getWorkspaceRoot(): string {
  return path.resolve(getDataRoot(), 'workspace');
}

const SEED_FILES: Record<string, string> = {
  'README.md': `# Quorum Local Sandbox Workspace

This directory is Quorum's confined project workspace. Agents with read permission can reference files here as shared context, and any proposed file modification requires explicit human approval before being written to disk.

## Directories

- \`architecture/\` — RFCs, system designs, and Architecture Decision Records
- \`src/\` — Implementation source files under multi-agent review
- \`specs/\` — Product briefs, validation criteria, and test plans
`,
  'architecture/payment-gateway-rfc.md': `# RFC-014: Idempotent Payment Gateway Service

## Objective
Design a resilient checkout payment service supporting retries without double-charging customers.

## Current Proposal
1. Accept client-supplied \`Idempotency-Key\` UUIDv4 header on \`POST /v1/charges\`.
2. Store key fingerprint + request payload hash in a transactional ledger table.
3. Return cached response for identical replays; return \`409 Conflict\` if payload differs.
4. Enforce distributed lease lock (30s TTL) while upstream processor call is in flight.

## Open Review Questions
- Should stale locks expire passively or trigger upstream reconciliation first?
- How should webhook delivery interact with in-flight idempotency records?
`,
  'src/payment/idempotency.ts': `export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  status: 'in_flight' | 'completed' | 'failed';
  responseStatus?: number;
  responseBody?: string;
  createdAt: string;
}

export async function resolveIdempotencyKey(
  key: string,
  requestHash: string,
  lookup: (key: string) => Promise<IdempotencyRecord | null>
): Promise<{ action: 'proceed' | 'replay' | 'conflict'; record?: IdempotencyRecord }> {
  const existing = await lookup(key);
  if (!existing) {
    return { action: 'proceed' };
  }
  if (existing.requestHash !== requestHash) {
    return { action: 'conflict', record: existing };
  }
  return { action: 'replay', record: existing };
}
`,
  'specs/startup-validation-brief.md': `# Product Brief: Local-First Developer Sync Engine

## Problem Statement
Small engineering teams want instant local state sync across laptops and CLI tools without managing heavy cloud sync infrastructure or giving third-party SaaS vendors full plaintext custody of workspace secrets.

## Proposed Wedge
- Open-source CLI + lightweight daemon using CRDT snapshots.
- Zero-knowledge encrypted relay option for remote collaborators.
- Paid team tier for SSO, audit log retention, and compliance exports.

## Key Assumptions to Challenge
1. Developers will pay $18/seat/month for local-first sync with zero-knowledge relay.
2. Git-based workflows are too slow for live design/spec/agent collaboration state.
3. Initial go-to-market can grow bottom-up via open-source GitHub adoption.
`,
};

export function inferLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.tsx':
      return 'typescript';
    case '.js':
    case '.jsx':
      return 'javascript';
    case '.json':
      return 'json';
    case '.md':
      return 'markdown';
    case '.py':
      return 'python';
    case '.sql':
      return 'sql';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.css':
      return 'css';
    default:
      return 'text';
  }
}

function normalizeForComparison(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithinDirectory(candidatePath: string, rootDir: string, allowEqual = false): boolean {
  const cand = normalizeForComparison(candidatePath);
  const root = normalizeForComparison(rootDir);
  if (allowEqual && cand === root) return true;
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return cand.startsWith(rootPrefix);
}

export function ensureWorkspaceReady(): void {
  const workspaceRoot = getWorkspaceRoot();
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const existing = fs.readdirSync(workspaceRoot);
  if (existing.length === 0) {
    for (const [relPath, content] of Object.entries(SEED_FILES)) {
      const target = resolveSafeWorkspacePath(relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf-8');
    }
  }
}

export interface WorkspaceFsOps {
  mkdirSync: typeof fs.mkdirSync;
  lstatSync: typeof fs.lstatSync;
  realpathSync: typeof fs.realpathSync;
}

const DEFAULT_WORKSPACE_FS_OPS: WorkspaceFsOps = {
  mkdirSync: fs.mkdirSync,
  lstatSync: fs.lstatSync,
  realpathSync: fs.realpathSync,
};

/**
 * Strictly confines all relative paths inside workspaceRoot, including filesystem links.
 * Blocks absolute paths, drive letters, UNC paths, traversal segments, and symbolic links or
 * Windows junctions that point outside the real workspace root.
 */
export function resolveSafeWorkspacePath(
  relativePath: string,
  fsOps: WorkspaceFsOps = DEFAULT_WORKSPACE_FS_OPS
): string {
  if (!relativePath || typeof relativePath !== 'string') {
    throw new Error('Workspace path must be a non-empty string.');
  }
  if (relativePath.includes('\0')) {
    throw new Error('Invalid characters in workspace path.');
  }
  if (
    path.isAbsolute(relativePath) ||
    /^[a-zA-Z]:/.test(relativePath) ||
    relativePath.startsWith('\\\\')
  ) {
    throw new Error('Access denied: absolute paths are not allowed in workspace.');
  }
  const cleaned = relativePath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid workspace file path.');
  }

  const workspaceRoot = getWorkspaceRoot();
  fsOps.mkdirSync(workspaceRoot, { recursive: true });
  const realWorkspaceRoot = fsOps.realpathSync(workspaceRoot);

  const resolved = path.resolve(workspaceRoot, cleaned);
  if (!isWithinDirectory(resolved, workspaceRoot)) {
    throw new Error('Access denied: path escapes the sandboxed workspace directory.');
  }

  // Inspect every existing prefix segment from workspaceRoot downward to catch
  // symlinks and Windows junctions anywhere along the path before any I/O occurs.
  const relSegments = path.relative(workspaceRoot, resolved).split(path.sep).filter(Boolean);
  let cursor = workspaceRoot;
  let deepestReal = realWorkspaceRoot;

  for (const segment of relSegments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fsOps.lstatSync(cursor);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        break;
      }
      throw err;
    }

    let resolvedSegmentReal: string;
    try {
      resolvedSegmentReal = fsOps.realpathSync(cursor);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && stat.isSymbolicLink()) {
        throw new Error('Access denied: dangling symbolic link escapes or is invalid inside workspace.');
      }
      if (code === 'ENOENT') {
        throw new Error('Access denied: unresolvable filesystem link inside workspace.');
      }
      throw err;
    }

    if (!isWithinDirectory(resolvedSegmentReal, realWorkspaceRoot)) {
      throw new Error('Access denied: filesystem link escapes the sandboxed workspace directory.');
    }
    deepestReal = resolvedSegmentReal;
  }

  if (!isWithinDirectory(deepestReal, realWorkspaceRoot, true)) {
    throw new Error('Access denied: resolved filesystem path escapes workspace boundary.');
  }

  return resolved;
}

export function listWorkspaceFiles(): WorkspaceFileEntry[] {
  ensureWorkspaceReady();
  const workspaceRoot = getWorkspaceRoot();
  const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
  const entries: WorkspaceFileEntry[] = [];

  function walk(dir: string): void {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      const fullPath = path.join(dir, item.name);
      if (item.isSymbolicLink()) {
        try {
          const realTarget = fs.realpathSync(fullPath);
          if (!isWithinDirectory(realTarget, realWorkspaceRoot)) {
            continue;
          }
        } catch {
          continue;
        }
      }
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile()) {
        const stat = fs.statSync(fullPath);
        const rel = path.relative(workspaceRoot, fullPath).split(path.sep).join('/');
        entries.push({
          path: rel,
          name: item.name,
          size: stat.size,
          updatedAt: stat.mtime.toISOString(),
          language: inferLanguage(rel),
        });
      }
    }
  }

  walk(workspaceRoot);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function readWorkspaceFile(relativePath: string): WorkspaceFileDetail {
  ensureWorkspaceReady();
  const workspaceRoot = getWorkspaceRoot();
  const resolved = resolveSafeWorkspacePath(relativePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Workspace file not found: ${relativePath}`);
  }
  const stat = fs.statSync(resolved);
  const rel = path.relative(workspaceRoot, resolved).split(path.sep).join('/');
  return {
    path: rel,
    name: path.basename(resolved),
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    language: inferLanguage(rel),
    content: fs.readFileSync(resolved, 'utf-8'),
  };
}

export function readWorkspaceFileIfExists(relativePath: string): string | undefined {
  ensureWorkspaceReady();
  const resolved = resolveSafeWorkspacePath(relativePath);
  if (!fs.existsSync(resolved)) {
    return undefined;
  }
  return readWorkspaceFile(relativePath).content;
}

export function tryReadWorkspaceFile(relativePath: string): string | undefined {
  try {
    return readWorkspaceFileIfExists(relativePath);
  } catch {
    return undefined;
  }
}

export interface WorkspaceWriteFsOps {
  mkdirSync: typeof fs.mkdirSync;
  writeFileSync: typeof fs.writeFileSync;
  renameSync: typeof fs.renameSync;
  rmSync: typeof fs.rmSync;
}

const DEFAULT_WORKSPACE_WRITE_FS_OPS: WorkspaceWriteFsOps = {
  mkdirSync: fs.mkdirSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
  rmSync: fs.rmSync,
};

export function writeWorkspaceFile(
  relativePath: string,
  content: string,
  writeFsOps: WorkspaceWriteFsOps = DEFAULT_WORKSPACE_WRITE_FS_OPS
): WorkspaceFileDetail {
  ensureWorkspaceReady();
  if (typeof content !== 'string') {
    throw new Error('File content must be a string.');
  }
  const resolved = resolveSafeWorkspacePath(relativePath);
  const targetDir = path.dirname(resolved);
  writeFsOps.mkdirSync(targetDir, { recursive: true });
  const tempPath = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    writeFsOps.writeFileSync(tempPath, content, 'utf-8');
    writeFsOps.renameSync(tempPath, resolved);
  } catch (err) {
    try {
      writeFsOps.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failure for staging temp file
    }
    throw err;
  }
  return readWorkspaceFile(relativePath);
}

export function deleteWorkspaceFile(relativePath: string): void {
  ensureWorkspaceReady();
  const resolved = resolveSafeWorkspacePath(relativePath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    fs.unlinkSync(resolved);
  }
}

export function getWorkspaceRootDisplay(): string {
  return process.env.QUORUM_DATA_DIR
    ? path.join(path.resolve(process.env.QUORUM_DATA_DIR), 'workspace')
    : '.quorum-data/workspace';
}
