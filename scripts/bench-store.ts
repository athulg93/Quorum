import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  getPersistenceDiagnostics,
  loadStore,
  resetStoreToSeed,
  saveStore,
} from '../server/persistence.ts';

function runScenario(messageCount: number): {
  messageCount: number;
  storeSizeKb: number;
  saveAvgMs: number;
  loadAvgMs: number;
  lastFsMs: number;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `quorum-bench-${messageCount}-`));
  const prevDir = process.env.QUORUM_DATA_DIR;
  process.env.QUORUM_DATA_DIR = tmpDir;

  try {
    const store = resetStoreToSeed();
    const room = store.rooms[0];
    const baseAgent = room.agents[0];
    const now = new Date().toISOString();

    room.messages = Array.from({ length: messageCount }, (_, i) => ({
      id: `msg_bench_${i}`,
      roomId: room.id,
      senderType: i % 2 === 0 ? 'human' : 'agent',
      senderId: i % 2 === 0 ? 'human' : baseAgent.id,
      senderName: i % 2 === 0 ? 'Human Conductor' : baseAgent.name,
      senderRole: i % 2 === 0 ? 'Conductor' : baseAgent.role,
      content: `Benchmark turn ${i}: discussing idempotency keys, retry backoff, and approval-gated edits across services. `.repeat(4),
      status: 'complete',
      createdAt: now,
    }));

    const iterations = 5;
    const saveStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      saveStore(store);
    }
    const saveAvgMs = (performance.now() - saveStart) / iterations;

    const storePath = path.join(tmpDir, 'store.json');
    const storeSizeKb = fs.statSync(storePath).size / 1024;

    const loadStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      // Clear QUORUM_DATA_DIR cache effect by forcing fresh read via path check
      JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    }
    const loadAvgMs = (performance.now() - loadStart) / iterations;
    loadStore();

    return {
      messageCount,
      storeSizeKb: Math.round(storeSizeKb * 10) / 10,
      saveAvgMs: Math.round(saveAvgMs * 10) / 10,
      loadAvgMs: Math.round(loadAvgMs * 10) / 10,
      lastFsMs: getPersistenceDiagnostics().lastWriteDurationMs,
    };
  } finally {
    if (prevDir === undefined) delete process.env.QUORUM_DATA_DIR;
    else process.env.QUORUM_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('Quorum JSON Store Benchmark');
console.log('───────────────────────────');
const results = [100, 1000, 5000].map(runScenario);
for (const r of results) {
  console.log(
    `  messages=${String(r.messageCount).padStart(4)}  size=${String(r.storeSizeKb).padStart(7)} KB  save_avg=${String(r.saveAvgMs).padStart(6)} ms  parse_avg=${String(r.loadAvgMs).padStart(5)} ms  last_save=${r.lastFsMs} ms`
  );
}
const maxSave = Math.max(...results.map((r) => r.saveAvgMs));
console.log(
  `\nRecommendation: ${
    maxSave < 100
      ? 'RETAIN JSON persistence for 0.1.0 (well within local-first interactive budgets); revisit SQLite only for >5k-message rooms or multi-process writes.'
      : 'CONSIDER starting a SQLite spike post-0.1.0 (synchronous JSON save exceeded 100ms at peak test size).'
  }`
);
