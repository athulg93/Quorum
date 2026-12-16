import crypto from 'crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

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
const PROJECT_DATA_DIR = path.resolve(process.cwd(), '.quorum-data');
const PROJECT_MANIFEST_PATH = path.resolve(PROJECT_DATA_DIR, 'daemon.json');
const PROJECT_SOCKET_PATH = path.resolve(PROJECT_DATA_DIR, 'quorum.sock');

const HOME_QUORUM_DIR = path.join(os.homedir(), '.quorum');
const HOME_MANIFEST_PATH = path.join(HOME_QUORUM_DIR, 'daemon.json');

interface SseTicketEntry {
  roomId: string;
  expiresAt: number;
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
  // X-Forwarded-Host may contain comma-separated proxy hops; take the first entry
  return raw.split(',')[0].trim().toLowerCase();
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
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
    // Default to 0.0.0.0 in hosted/preview containers; `quorum start` passes QUORUM_HOST=127.0.0.1
    return '0.0.0.0';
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
    const forwardedHost = normalizeHostHeader(req.header('x-forwarded-host'));
    const directHost = normalizeHostHeader(req.header('host'));
    const expectedHost = forwardedHost || directHost;

    // Allow requests arriving over local Unix Domain Socket without Host restrictions
    const isUnixSocket = Boolean(req.socket && !req.socket.remoteAddress);

    if (!isUnixSocket && !expectedHost) {
      res.status(400).json({ error: 'Missing Host header.' });
      return;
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
      const sameOrigin = originHost === expectedHost || originHost === directHost;
      const isAllowedWebview = parsedOrigin.protocol === 'vscode-webview:';
      const isLocalOrigin =
        (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
        isLoopbackHost(parsedOrigin.hostname) &&
        isLoopbackHost(expectedHost.split(':')[0] || '');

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

    const forwardedHost = normalizeHostHeader(req.header('x-forwarded-host'));
    const directHost = normalizeHostHeader(req.header('host'));
    const expectedHost = forwardedHost || directHost;

    const referer = req.header('referer');
    const origin = req.header('origin');
    const sourceUrl = origin || referer;

    if (sourceUrl) {
      try {
        const parsed = new URL(sourceUrl);
        const sourceHost = parsed.host.toLowerCase();
        if (sourceHost !== expectedHost && sourceHost !== directHost) {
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
      const roomId = decodeURIComponent(sseMatch[1]);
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

    // 1. Optional POSIX Unix Domain Socket (0600) for zero-TCP local CLI/IDE communication
    if (process.platform !== 'win32' && process.env.QUORUM_IPC_SOCKET !== 'false') {
      try {
        fs.mkdirSync(PROJECT_DATA_DIR, { recursive: true, mode: 0o700 });
        if (fs.existsSync(PROJECT_SOCKET_PATH)) {
          fs.unlinkSync(PROJECT_SOCKET_PATH);
        }
        const server = http.createServer(app);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(PROJECT_SOCKET_PATH, () => {
            try {
              fs.chmodSync(PROJECT_SOCKET_PATH, 0o600);
            } catch {
              // Best-effort permission tightening
            }
            resolve();
          });
        });
        this.ipcServer = server;
        this.socketPath = PROJECT_SOCKET_PATH;
      } catch {
        this.socketPath = null;
      }
    }

    // 2. Write atomic 0600 discovery manifests for CLI & IDE auto-discovery
    const clientHost = host === '0.0.0.0' ? '127.0.0.1' : host;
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
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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

    writeManifestAtomic(PROJECT_DATA_DIR, PROJECT_MANIFEST_PATH);
    writeManifestAtomic(HOME_QUORUM_DIR, HOME_MANIFEST_PATH);
    this.manifestPaths = writtenPaths;

    this.registerCleanupHooks();
  }

  private registerCleanupHooks(): void {
    if (this.cleanupRegistered) return;
    this.cleanupRegistered = true;

    const cleanup = () => {
      if (this.ipcServer) {
        try {
          this.ipcServer.close();
        } catch {
          // Ignore
        }
        this.ipcServer = null;
      }
      if (this.socketPath && fs.existsSync(this.socketPath)) {
        try {
          fs.unlinkSync(this.socketPath);
        } catch {
          // Ignore
        }
      }
      for (const manifestPath of this.manifestPaths) {
        try {
          if (!fs.existsSync(manifestPath)) continue;
          const raw = fs.readFileSync(manifestPath, 'utf-8');
          const parsed = JSON.parse(raw) as Partial<DaemonManifest>;
          if (parsed.pid === process.pid) {
            fs.unlinkSync(manifestPath);
          }
        } catch {
          // Ignore
        }
      }
    };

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
  return [PROJECT_MANIFEST_PATH, HOME_MANIFEST_PATH];
}
