import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHotelSimulator } from './simulator.js';
import { loadConfig } from '../src/config.js';
import { HotelController } from '../src/controller.js';

const scenario = process.argv[2] || 'floor3_vacate';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-sim-'));
const sim = createHotelSimulator({ apiKey: 'sim-key', scenario });
const baseUrl = await sim.start();

try {
  const config = loadConfig({
    rootDir: tmpDir,
    apiBase: baseUrl,
    apiKey: 'sim-key',
    maxRequestsPerSecond: 4,
    preAssignLeadMinutes: 60,
    autoApplyNotices: true,
    dashboardEnabled: false,
    aiProvider: 'none',
  });
  const controller = new HotelController(config);
  for (let step = 0; step < 100; step++) {
    await controller.tick();
    await controller.tick();
    sim.advance(10);
  }
  console.log('\n=== SIMULATION SCORE ===');
  console.log(JSON.stringify(sim.computeScore(), null, 2));
} finally {
  await sim.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
