import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default async function globalTeardown() {
  fs.rmSync(path.join(os.tmpdir(), 'quorum-playwright-e2e'), {
    recursive: true,
    force: true,
  });
}
