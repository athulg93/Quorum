#!/usr/bin/env node
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
const version = pkg.version;

const releaseDir = path.join(repoRoot, 'release');
const stageName = `quorum-${version}`;
const stageDir = path.join(releaseDir, stageName);
const archivePath = path.join(releaseDir, `${stageName}.tar.gz`);
const checksumPath = path.join(releaseDir, 'sha256sums.txt');
const manifestPath = path.join(releaseDir, `${stageName}-manifest.json`);

function run(cmd, args) {
  const npmCmd = process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd;
  const res = spawnSync(npmCmd, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32' && cmd === 'npm',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  console.log(`\nBuilding Quorum RC artifact: ${stageName}`);
  run('npm', ['run', 'build']);
  run('npm', ['run', 'build:server']);

  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const itemsToCopy = [
    'dist',
    'dist-server',
    'bin',
    'scripts',
    'setup.cmd',
    'package.json',
    'package-lock.json',
    '.env.example',
    'README.md',
    'CHANGELOG.md',
  ];

  for (const item of itemsToCopy) {
    const src = path.join(repoRoot, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(stageDir, item), { recursive: true });
  }

  const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', releaseDir, stageName], {
    stdio: 'inherit',
  });
  if (tarRes.status !== 0) {
    console.error('Failed to create release tarball with tar.');
    process.exit(tarRes.status ?? 1);
  }

  const serverBundle = path.join(repoRoot, 'dist-server', 'server.mjs');
  const entries = [
    { file: `${stageName}.tar.gz`, path: archivePath },
    { file: 'dist-server/server.mjs', path: serverBundle },
  ];

  const checksumLines = entries.map((e) => `${sha256File(e.path)}  ${e.file}`);
  fs.writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf-8');

  const manifest = {
    name: pkg.name,
    version,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    createdAt: new Date().toISOString(),
    artifacts: entries.map((e) => ({
      file: e.file,
      sizeBytes: fs.statSync(e.path).size,
      sha256: sha256File(e.path),
    })),
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');

  console.log(`\n[OK] Release candidate artifacts created in release/:`);
  console.log(`  - ${stageName}.tar.gz (${fs.statSync(archivePath).size} bytes)`);
  console.log(`  - sha256sums.txt`);
  console.log(`  - ${stageName}-manifest.json`);
}

main();
