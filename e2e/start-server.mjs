import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const dataDir = path.join(os.tmpdir(), 'quorum-playwright-e2e');
const port = process.env.QUORUM_E2E_PORT || '43310';
const production = process.env.QUORUM_E2E_PRODUCTION === 'true';

fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(npm, ['run', production ? 'start' : 'dev'], {
  cwd: root,
  env: {
    ...process.env,
    ...(production ? { NODE_ENV: 'production' } : {}),
    PORT: port,
    QUORUM_HOST: '127.0.0.1',
    QUORUM_DATA_DIR: dataDir,
    QUORUM_DISABLE_HOME_MANIFEST: 'true',
  },
  shell: false,
  stdio: 'inherit',
});

let stopping = false;
const stop = (signal = 'SIGTERM') => {
  if (stopping) return;
  stopping = true;
  if (!child.killed) child.kill(signal);
};

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
