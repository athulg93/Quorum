import fs from 'fs';
import path from 'path';
import type { WorkspaceFileDetail, WorkspaceFileEntry } from '../src/shared/types.ts';

const DATA_ROOT = path.resolve(process.cwd(), '.quorum-data');
const WORKSPACE_ROOT = path.resolve(DATA_ROOT, 'workspace');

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

export function ensureWorkspaceReady(): void {
  fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
  const existing = fs.readdirSync(WORKSPACE_ROOT);
  if (existing.length === 0) {
    for (const [relPath, content] of Object.entries(SEED_FILES)) {
      const target = resolveSafeWorkspacePath(relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf-8');
    }
  }
}

/**
 * Strictly confines all relative paths inside WORKSPACE_ROOT.
 * Blocks absolute paths, null bytes, and directory traversal segments.
 */
export function resolveSafeWorkspacePath(relativePath: string): string {
  if (!relativePath || typeof relativePath !== 'string') {
    throw new Error('Workspace path must be a non-empty string.');
  }
  if (relativePath.includes('\0')) {
    throw new Error('Invalid characters in workspace path.');
  }
  const cleaned = relativePath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid workspace file path.');
  }
  const resolved = path.resolve(WORKSPACE_ROOT, cleaned);
  if (!resolved.startsWith(WORKSPACE_ROOT + path.sep)) {
    throw new Error('Access denied: path escapes the sandboxed workspace directory.');
  }
  return resolved;
}

export function listWorkspaceFiles(): WorkspaceFileEntry[] {
  ensureWorkspaceReady();
  const entries: WorkspaceFileEntry[] = [];

  function walk(dir: string): void {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile()) {
        const stat = fs.statSync(fullPath);
        const rel = path.relative(WORKSPACE_ROOT, fullPath).split(path.sep).join('/');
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

  walk(WORKSPACE_ROOT);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function readWorkspaceFile(relativePath: string): WorkspaceFileDetail {
  ensureWorkspaceReady();
  const resolved = resolveSafeWorkspacePath(relativePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Workspace file not found: ${relativePath}`);
  }
  const stat = fs.statSync(resolved);
  const rel = path.relative(WORKSPACE_ROOT, resolved).split(path.sep).join('/');
  return {
    path: rel,
    name: path.basename(resolved),
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    language: inferLanguage(rel),
    content: fs.readFileSync(resolved, 'utf-8'),
  };
}

export function tryReadWorkspaceFile(relativePath: string): string | undefined {
  try {
    return readWorkspaceFile(relativePath).content;
  } catch {
    return undefined;
  }
}

export function writeWorkspaceFile(relativePath: string, content: string): WorkspaceFileDetail {
  ensureWorkspaceReady();
  if (typeof content !== 'string') {
    throw new Error('File content must be a string.');
  }
  const resolved = resolveSafeWorkspacePath(relativePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf-8');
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
  return '.quorum-data/workspace';
}
