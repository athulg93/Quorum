import crypto from 'crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  ensurePrivateDir,
  getDaemonManifestPath,
  getDaemonSocketPath,
  getQuorumDataDir,
} from './dataPaths.ts';

export interface DaemonManifest {
  version: string;
  pid: number;
  host: string;
  port: number;
  baseUrl: string;
  socketPath: string | null;
  token: string;
  startedAt: string;
}

export interface PublicDaemonInfo {
  version: string;
  pid: number;
  host: string;
  port: number;
  localOnly: boolean;
  socketPath: string | null;
  manifestPaths: string[];
  authRequired: boolean;
  originGuardEnabled: boolean;
  startedAt: string;
}

const QUORUM_VERSION = '0.1.0';
const HOME_QUORUM_DIR = path.join(os.homedir(), '.quorum');
const HOME_MANIFEST_PATH = path.join(HOME_QUORUM_DIR, 'daemon.json');

interface SseTicketEntry {
  roomId: string;
  expiresAt: number;
}

interface ParsedHost {
  hostname: string;
  port: string | null;
  normalized: string;
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function safeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  return crypto.timingSafeEqual(sha256Buffer(provided), sha256Buffer(expected));
}

function normalizeHostHeader(raw: string | undefined): string {
  if (!raw) return '';
  return raw.split(',')[0].trim().toLowerCase();
}

function parseHostHeader(raw: string): ParsedHost | null {
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;

  if (clean.startsWith('[')) {
    const ipv6Match = clean.match(/^(\[[0-9a-f:]+\])(?::(\d{1,5}))?$/);
    if (!ipv6Match) return null;
    const hostname = ipv6Match[1].slice(1, -1);
    const port = ipv6Match[2] ?? null;
    if (port && Number(port) > 65535) return null;
    return { hostname, port, normalized: port ? `[${hostname}]:${port}` : `[${hostname}]` };
  }

  const match = clean.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!match) return null;
  const hostname = match[1];
  const port = match[2] ?? null;
  if (port && Number(port) > 65535) return null;
  return { hostname, port, normalized: port ? `${hostname}:${port}` : hostname };
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function isTrustedProxyEnabled(): boolean {
  return process.env.QUORUM_TRUST_PROXY === 'true';
}

function getExplicitAllowedHosts(): string[] {
  const raw = process.env.QUORUM_ALLOWED_HOSTS?.trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export class QuorumDaemonSecurity {
  private readonly daemonToken: string;
  private readonly webSessionToken: string;
  private readonly startedAt: string;
  private readonly sseTickets = new Map<string, SseTicketEntry>();

  private bindHost = '127.0.0.1';
  private bindPort = 3000;
  private socketPath: string | null = null;
  private ipcServer: http.Server | null = null;
  private manifestPaths: string[] = [];
  private cleanupRegistered = false;

  constructor() {
    const envToken = process.env.QUORUM_DAEMON_TOKEN?.trim();
    this.daemonToken = envToken && envToken.length >= 16
      ? envToken
      : crypto.randomBytes(32).toString('hex');
    this.webSessionToken = crypto.randomBytes(32).toString('hex');
    this.startedAt = new Date().toISOString();
  }

  public getBindHost(): string {
    const envHost = process.env.QUORUM_HOST?.trim();
    if (envHost) return envHost;
    // Safe local-first default: bind loopback only unless explicitly opted in via QUORUM_HOST.
    return '127.0.0.1';
  }

  private resolveRequestHost(req: Request): ParsedHost | null {
    const rawDirect = normalizeHostHeader(req.header('host'));
    const rawForwarded = isTrustedProxyEnabled()
      ? normalizeHostHeader(req.header('x-forwarded-host'))
      : '';
    return parseHostHeader(rawForwarded || rawDirect);
  }

  private isAllowedHost(parsed: ParsedHost): boolean {
    const explicit = getExplicitAllowedHosts();
    if (explicit.includes(parsed.normalized) || explicit.includes(parsed.hostname)) {
      return true;
    }

    if (isLoopbackHost(parsed.hostname)) {
      return true;
    }

    const bindClean = this.bindHost.toLowerCase().replace(/^\[|\]$/g, '');
    if (bindClean && bindClean !== '0.0.0.0' && bindClean !== '::') {
      return parsed.hostname === bindClean;
    }

    return false;
  }

  public isValidDaemonToken(candidate: string): boolean {
    return safeTokenMatch(candidate, this.daemonToken);
  }

  public isValidAnyToken(candidate: string): boolean {
    return (
      safeTokenMatch(candidate, this.daemonToken) ||
      safeTokenMatch(candidate, this.webSessionToken)
    );
  }

  public extractBearerToken(req: Request): string | null {
    const header = req.header('authorization');
    if (!header) return null;
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
  }

  public issueSseTicket(roomId: string): { ticket: string; expiresInMs: number } {
    this.pruneExpiredTickets();
    const ticket = crypto.randomBytes(24).toString('hex');
    const expiresInMs = 30_000;
    this.sseTickets.set(ticket, {
      roomId,
      expiresAt: Date.now() + expiresInMs,
    });
    return { ticket, expiresInMs };
  }

  public consumeSseTicket(ticket: string, roomId: string): boolean {
    this.pruneExpiredTickets();
    const entry = this.sseTickets.get(ticket);
    if (!entry) return false;
    this.sseTickets.delete(ticket);
    return entry.roomId === roomId && entry.expiresAt >= Date.now();
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [key, entry] of this.sseTickets.entries()) {
      if (entry.expiresAt < now) {
        this.sseTickets.delete(key);
      }
    }
  }

  public getPublicInfo(): PublicDaemonInfo {
    return {
      version: QUORUM_VERSION,
      pid: process.pid,
      host: this.bindHost,
      port: this.bindPort,
      localOnly: isLoopbackHost(this.bindHost),
      socketPath: this.socketPath,
      manifestPaths: this.manifestPaths,
      authRequired: true,
      originGuardEnabled: true,
      startedAt: this.startedAt,
    };
  }

  /**
   * Strict Origin + Host DNS-rebinding protection middleware for /api/v1/*
   */
  public originGuardMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const isUnixSocket = Boolean(req.socket && !req.socket.remoteAddress);
    const expectedHost = this.resolveRequestHost(req);
    const directHost = parseHostHeader(normalizeHostHeader(req.header('host')));

    if (!isUnixSocket) {
      if (!expectedHost) {
        res.status(400).json({ error: 'Missing or invalid Host header.' });
        return;
      }
      if (!this.isAllowedHost(expectedHost)) {
        res.status(403).json({
          error: 'Untrusted Host header blocked by Quorum local daemon security policy.',
        });
        return;
      }
    }

    const originHeader = req.header('origin');
    if (originHeader) {
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(originHeader);
      } catch {
        res.status(403).json({ error: 'Malformed Origin header rejected.' });
        return;
      }

      const originHost = parsedOrigin.host.toLowerCase();
      const sameOrigin =
        Boolean(expectedHost && originHost === expectedHost.normalized) ||
        Boolean(directHost && this.isAllowedHost(directHost) && originHost === directHost.normalized);
      const isExpectedLoopback = Boolean(expectedHost && isLoopbackHost(expectedHost.hostname));
      const isAllowedWebview =
        parsedOrigin.protocol === 'vscode-webview:' &&
        process.env.QUORUM_ALLOW_VSCODE_WEBVIEW !== 'false' &&
        isExpectedLoopback;
      const isLocalOrigin =
        (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
        isLoopbackHost(parsedOrigin.hostname) &&
        isExpectedLoopback;

      if (!sameOrigin && !isAllowedWebview && !isLocalOrigin) {
        res.status(403).json({
          error: 'Cross-origin request blocked by Quorum local daemon security policy.',
        });
        return;
      }

      // Reflect strictly validated IDE/local origins only — never wildcard '*'
      if (isAllowedWebview || isLocalOrigin) {
        res.setHeader('Access-Control-Allow-Origin', parsedOrigin.origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };

  /**
   * Same-origin session bootstrap for the local Quorum Web UI.
   * Issues an in-memory session bearer token strictly to same-origin browser pages (never stored in localStorage).
   */
  public handleWebSessionBootstrap = (req: Request, res: Response): void => {
    const isUnixSocket = Boolean(req.socket && !req.socket.remoteAddress);
    const bearer = this.extractBearerToken(req);

    if (isUnixSocket || (bearer && this.isValidDaemonToken(bearer))) {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ token: this.webSessionToken, scope: 'web_ui' });
      return;
    }

    const secFetchSite = (req.header('sec-fetch-site') || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.status(403).json({ error: 'Cross-site session bootstrap denied.' });
      return;
    }

    const expectedHost = this.resolveRequestHost(req);
    const directHost = parseHostHeader(normalizeHostHeader(req.header('host')));
    if (!expectedHost || !this.isAllowedHost(expectedHost)) {
      res.status(403).json({ error: 'Untrusted Host header on session bootstrap.' });
      return;
    }

    const referer = req.header('referer');
    const origin = req.header('origin');
    const sourceUrl = origin || referer;

    if (sourceUrl) {
      try {
        const parsed = new URL(sourceUrl);
        const sourceHost = parsed.host.toLowerCase();
        const matchesExpected = sourceHost === expectedHost.normalized;
        const matchesDirect =
          Boolean(directHost && this.isAllowedHost(directHost) && sourceHost === directHost.normalized);
        if (!matchesExpected && !matchesDirect) {
          res.status(403).json({ error: 'Origin mismatch on session bootstrap.' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Invalid Origin/Referer on session bootstrap.' });
        return;
      }
    } else if (secFetchSite !== 'same-origin') {
      res.status(403).json({
        error: 'CLI and external tools must authenticate with Authorization: Bearer <daemon_token>.',
      });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ token: this.webSessionToken, scope: 'web_ui' });
  };

  /**
   * Bearer auth guard for all protected /api/v1/* endpoints.
   * SSE endpoints additionally accept a single-use short-lived ?ticket= bound to roomId.
   */
  public requireAuthMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    // Public liveness probe (zero sensitive data) and same-origin bootstrap route
    if (
      req.path === '/health' ||
      req.path === '/session'
    ) {
      next();
      return;
    }

    const bearer = this.extractBearerToken(req);
    if (bearer && this.isValidAnyToken(bearer)) {
      next();
      return;
    }

    // EventSource SSE route: accept single-use room-scoped ticket query parameter
    const sseMatch = req.path.match(/^\/rooms\/([^/]+)\/events$/);
    if (sseMatch && req.method === 'GET') {
      let roomId: string;
      try {
        roomId = decodeURIComponent(sseMatch[1]);
      } catch {
        res.status(400).json({ error: 'Malformed room ID in SSE URL.' });
        return;
      }
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (ticket && this.consumeSseTicket(ticket, roomId)) {
        next();
        return;
      }
    }

    res.status(401).json({
      error: 'Authentication required. Supply Authorization: Bearer <token> from ~/.quorum/daemon.json.',
    });
  };

  /**
   * Starts optional POSIX Unix Domain Socket IPC listener and writes 0600 daemon discovery manifests.
   */
  public async publishDaemon(app: Express, host: string, port: number): Promise<void> {
    this.bindHost = host;
    this.bindPort = port;

    const projectDataDir = getQuorumDataDir();
    const projectManifestPath = getDaemonManifestPath();
    const projectSocketPath = getDaemonSocketPath();

    // 1. Optional POSIX Unix Domain Socket (0600 inside 0700 dir) for zero-TCP local CLI/IDE communication
    if (process.platform !== 'win32' && process.env.QUORUM_IPC_SOCKET !== 'false') {
      try {
        // Enforce 0700 on parent directory before creating the socket so other local users cannot traverse it
        ensurePrivateDir(projectDataDir);
        let socketOccupiedByLivePid = false;
        if (fs.existsSync(projectSocketPath)) {
          try {
            if (fs.existsSync(projectManifestPath)) {
              const existing = JSON.parse(
                fs.readFileSync(projectManifestPath, 'utf-8')
              ) as Partial<DaemonManifest>;
              if (
                existing.pid &&
                existing.pid !== process.pid &&
                existing.socketPath === projectSocketPath &&
                isPidAlive(existing.pid)
              ) {
                socketOccupiedByLivePid = true;
              }
            }
          } catch {
            // Unreadable stale manifest — treat socket as stale
          }
          if (!socketOccupiedByLivePid) {
            fs.unlinkSync(projectSocketPath);
          }
        }
        if (!socketOccupiedByLivePid) {
          const server = http.createServer(app);
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(projectSocketPath, () => {
              try {
                fs.chmodSync(projectSocketPath, 0o600);
              } catch {
                // Best-effort permission tightening
              }
              resolve();
            });
          });
          this.ipcServer = server;
          this.socketPath = projectSocketPath;
        } else {
          this.socketPath = null;
        }
      } catch {
        this.socketPath = null;
      }
    }

    // 2. Write atomic 0600 discovery manifests for CLI & IDE auto-discovery
    const clientHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const manifest: DaemonManifest = {
      version: QUORUM_VERSION,
      pid: process.pid,
      host,
      port,
      baseUrl: `http://${clientHost}:${port}`,
      socketPath: this.socketPath,
      token: this.daemonToken,
      startedAt: this.startedAt,
    };

    const writtenPaths: string[] = [];
    const writeManifestAtomic = (dir: string, targetPath: string) => {
      try {
        ensurePrivateDir(dir);
        const tmpPath = `${targetPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), {
          encoding: 'utf-8',
          mode: 0o600,
        });
        fs.chmodSync(tmpPath, 0o600);
        fs.renameSync(tmpPath, targetPath);
        writtenPaths.push(targetPath);
      } catch {
        // Ignore if directory is read-only (e.g. restricted container home)
      }
    };

    writeManifestAtomic(projectDataDir, projectManifestPath);
    if (process.env.QUORUM_DISABLE_HOME_MANIFEST !== 'true') {
      writeManifestAtomic(HOME_QUORUM_DIR, HOME_MANIFEST_PATH);
    }
    this.manifestPaths = writtenPaths;

    this.registerCleanupHooks();
  }

  public close(): void {
    if (this.ipcServer) {
      try {
        this.ipcServer.close();
      } catch {
        // Ignore
      }
      this.ipcServer = null;
    }

    let ownsSocket = true;
    for (const manifestPath of this.manifestPaths) {
      try {
        if (!fs.existsSync(manifestPath)) continue;
        const raw = fs.readFileSync(manifestPath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<DaemonManifest>;
        if (parsed.pid && parsed.pid !== process.pid && parsed.socketPath === this.socketPath) {
          ownsSocket = false;
        }
        if (parsed.pid === process.pid) {
          fs.unlinkSync(manifestPath);
        }
      } catch {
        // Ignore
      }
    }

    if (ownsSocket && this.socketPath && fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore
      }
    }
    this.socketPath = null;
    this.manifestPaths = [];
  }

  private registerCleanupHooks(): void {
    if (this.cleanupRegistered) return;
    this.cleanupRegistered = true;

    const cleanup = () => this.close();

    process.once('exit', cleanup);
    process.once('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    process.once('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
  }
}

export function getCandidateManifestPaths(): string[] {
  return [getDaemonManifestPath(), HOME_MANIFEST_PATH];
}
