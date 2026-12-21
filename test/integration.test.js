import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHotelSimulator } from './simulator.js';
import { loadConfig } from '../src/config.js';
import { HotelController } from '../src/controller.js';

test('autonomous controller scores 100/100 on full simulated hotel day with stale reports & floor 3 notice', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-test-'));
  const sim = createHotelSimulator({ apiKey: 'sim-key', scenario: 'floor3_vacate' });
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
    const controller = new HotelController(config, {
      logger: { log() {}, warn() {}, error() {} },
    });

    // Run 06:00 -> 22:00 in 10-hotel-minute increments (96 ticks), ticking controller twice per step so reactive actions fire immediately
    for (let step = 0; step < 100; step++) {
      await controller.tick();
      await controller.tick();
      sim.advance(10);
    }

    const score = sim.computeScore();
    assert.equal(score.arrivalScore, 30, `arrivalScore: ${JSON.stringify(score.details)}`);
    assert.equal(score.commentScore, 15, `commentScore: ${JSON.stringify(score.details)}`);
    assert.equal(score.cleanScore, 10, `cleanScore: ${JSON.stringify(score.details)}`);
    assert.equal(score.msgScore, 20, `msgScore: ${JSON.stringify(score.details)}`);
    assert.equal(score.noticeScore, 25, `noticeScore: ${JSON.stringify(score.details)}`);
    assert.equal(score.total, 100);
  } finally {
    await sim.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
