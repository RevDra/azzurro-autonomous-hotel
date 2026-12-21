import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { HotelController } from '../src/controller.js';
import { ApiError } from '../src/apiClient.js';
import { parseNoticeDeterministic } from '../src/parsers.js';
import { selectCleanJobs } from '../src/scheduler.js';
import { createEmptyState, inferRoomFloor, inferRoomType } from '../src/stateStore.js';
import { defaultOverrides } from '../src/overrides.js';

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function makeFakeApi({
  statusResponses = [],
  rooms = [],
  bookings = [],
  events = [],
  assignError = null,
} = {}) {
  const calls = { status: 0, rooms: 0, bookings: 0, events: [], assign: [], clean: [], repair: [], reply: [] };
  let onHotelTime = null;
  const api = {
    stats: { total: 0, ok: 0, errors: 0, retries: 0, rateLimited: 0 },
    setOnHotelTime(fn) { onHotelTime = fn; },
    async getStatus() {
      const res = statusResponses[Math.min(calls.status, statusResponses.length - 1)] ?? { hotel_time: '06:38', finished: false };
      calls.status++;
      if (onHotelTime && res.hotel_time) onHotelTime(res.hotel_time);
      return res;
    },
    async getRooms() {
      calls.rooms++;
      return { hotel_time: '06:38', rooms };
    },
    async getBookings() {
      calls.bookings++;
      return { hotel_time: '06:38', bookings };
    },
    async getEvents(after = 0) {
      calls.events.push(after);
      if (after === 0) return { hotel_time: '06:38', events, next: events.length };
      return { hotel_time: '06:38', events: [], next: after };
    },
    async assign(bookingId, room) {
      calls.assign.push({ bookingId, room });
      if (assignError) throw assignError(bookingId, room);
      return { hotel_time: '06:38', ok: true };
    },
    async clean(room) {
      calls.clean.push(room);
      return { hotel_time: '06:38', ok: true };
    },
    async repair(room) {
      calls.repair.push(room);
      return { hotel_time: '06:38', ok: true };
    },
    async reply(payload) {
      calls.reply.push(payload);
      return { hotel_time: '06:38', ok: true };
    },
  };
  return { api, calls };
}

const SAMPLE_ROOMS = [
  { room: 101, floor: 1, type: 'single', occupied_by: null, clean: true, cleaner_inside: false },
  { room: 301, floor: 3, type: 'single', occupied_by: null, clean: true, cleaner_inside: false },
  { room: 404, floor: 4, type: 'double', occupied_by: null, clean: true, cleaner_inside: false },
];

test('auto-detects new day on clock rollback (17:45 -> 06:38) and resets state + overrides.json', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-reset-clock-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const fake = makeFakeApi({
      statusResponses: [{ hotel_time: '06:38', finished: false }],
      rooms: SAMPLE_ROOMS,
      bookings: [
        { booking_id: 'B9001', guest: 'New Day Guest', room_type: 'single', step_free: false, status: 'expected', room: null, comment: '', arrival_time: '07:00' },
      ],
      events: [
        { event_id: 'E1', type: 'booking.created', occurred_at: '06:10', data: { booking_id: 'B9002', guest: 'Fresh Guest', room_type: 'double', step_free: false, arrival_time: '08:00' } },
      ],
    });
    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: fake.api });
    // Mimic real HotelApiClient calling onHotelTime INSIDE getStatus BEFORE _checkAndResetForNewDay runs!
    fake.api.setOnHotelTime((raw) => controller.store.updateHotelTime(raw));

    // Seed stale Day 1 state + stale manual overrides
    controller.store.state.hotelTimeRaw = '17:45';
    controller.store.state.hotelTimeMinutes = 17 * 60 + 45;
    controller.store.state.lastEventId = 52;
    controller.store.state.seenEventIds.add('E1');
    controller.store.state.bookings.set('B2364', { bookingId: 'B2364', guest: 'Yusuf Brown', roomType: 'double', status: 'expected', room: null, comment: '' });
    controller.store.save();
    controller.overrides.saveManual({ blockedRooms: [401, 303], maxCleaners: 1, outOfServiceElevator: true });

    await controller.tick();

    assert.equal(controller.store.state.bookings.has('B2364'), false, 'stale B2364 should be wiped');
    assert.equal(controller.store.state.bookings.has('B9001'), true, 'new day booking B9001 should load');
    assert.equal(controller.store.state.bookings.has('B9002'), true, 'fresh E1 should be ingested despite old Day 1 E1');
    assert.deepEqual(controller.overrides.loadIfChanged().blockedRooms, [], 'manual blockedRooms should reset on new day');
    assert.equal(controller.overrides.loadIfChanged().maxCleaners, 2, 'maxCleaners should reset to 2');
    assert.equal(controller.overrides.loadIfChanged().outOfServiceElevator, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-detects new day at identical hotel time via zero booking overlap (even with null firstEventSignature)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-reset-overlap-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const fake = makeFakeApi({
      statusResponses: [{ hotel_time: '12:00', finished: false }],
      rooms: SAMPLE_ROOMS,
      bookings: [
        { booking_id: 'DAY2_A', guest: 'A', room_type: 'single', step_free: false, status: 'expected', room: null, comment: '', arrival_time: '14:00' },
        { booking_id: 'DAY2_B', guest: 'B', room_type: 'double', step_free: false, status: 'expected', room: null, comment: '', arrival_time: '15:00' },
      ],
      events: [],
    });
    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: fake.api });
    fake.api.setOnHotelTime((raw) => controller.store.updateHotelTime(raw));

    controller.store.state.hotelTimeRaw = '12:00';
    controller.store.state.hotelTimeMinutes = 12 * 60;
    controller.store.state.firstEventSignature = null; // old state format!
    controller.store.state.bookings.set('B2361', { bookingId: 'B2361', guest: 'Kavya Khan', roomType: 'single', status: 'expected', room: null, comment: '' });
    controller.store.state.bookings.set('B2364', { bookingId: 'B2364', guest: 'Yusuf Brown', roomType: 'double', status: 'expected', room: null, comment: '' });
    controller.store.save();
    controller.overrides.saveManual({ blockedFloors: [3], vacateFloors: [3] });

    await controller.tick();

    assert.equal(controller.store.state.bookings.has('B2361'), false);
    assert.equal(controller.store.state.bookings.has('B2364'), false);
    assert.equal(controller.store.state.bookings.has('DAY2_A'), true);
    assert.deepEqual(controller.overrides.loadIfChanged().blockedFloors, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /assign 404 No such booking removes booking permanently and never retries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-404-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const fake = makeFakeApi({
      statusResponses: [{ hotel_time: '12:14', finished: false }],
      rooms: SAMPLE_ROOMS,
      bookings: [
        { booking_id: 'B2364', guest: 'Yusuf Brown', room_type: 'double', step_free: false, status: 'waiting', room: null, comment: '', arrival_time: '12:00' },
      ],
      assignError: (id) => {
        if (id === 'B2364') {
          return new ApiError('No such booking.', { status: 404, method: 'POST', path: '/assign', retryable: false });
        }
        return null;
      },
    });
    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: fake.api });
    fake.api.setOnHotelTime((raw) => controller.store.updateHotelTime(raw));

    await controller.tick();
    assert.equal(fake.calls.assign.length, 1);
    assert.equal(controller.store.state.bookings.has('B2364'), false);
    assert.equal(controller.store.state.cancelledBookingIds.has('B2364'), true);

    // Tick again — even if stale /bookings still contains B2364, it must NEVER be assigned again!
    await controller.tick();
    await controller.tick();
    assert.equal(fake.calls.assign.length, 1, 'should never retry 404 missing booking');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('out-of-order booking.created arriving after booking.cancelled stays cancelled', () => {
  const s = createEmptyState();
  s.bookings = new Map();
  // Simulate E38 arriving BEFORE E36
  const storeLike = {
    state: s,
    _appendJsonl() {},
    clearCooldown() {},
  };
  void storeLike;

  // Use real StateStore in temp dir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-ooo-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const controller = new HotelController(config, { logger: makeSilentLogger() });
    controller.store.applyEvent({ event_id: 'E38', type: 'booking.cancelled', occurred_at: '15:37', data: { booking_id: 'B2906' } });
    controller.store.applyEvent({
      event_id: 'E36',
      type: 'booking.created',
      occurred_at: '15:22',
      data: { booking_id: 'B2906', guest: 'Ben Fischer', room_type: 'double', step_free: false, status: 'expected', room: null, comment: '', arrival_time: '18:15' },
    });
    assert.equal(controller.store.state.bookings.get('B2906').status, 'cancelled');
    assert.equal(controller.store.state.bookings.get('B2906').room, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('vacated inspection rooms (303, 401) are still cleaned automatically unless cleaning is forbidden', () => {
  const s = createEmptyState();
  s.hotelTimeMinutes = 14 * 60 + 10;
  for (const num of [303, 401, 202]) {
    s.rooms.set(num, {
      room: num,
      floor: inferRoomFloor(num),
      type: inferRoomType(num),
      occupiedBy: null,
      clean: false,
      cleanerInside: false,
      dirtySince: 14 * 60 + 5,
      brokenReason: null,
      uninhabitable: false,
      repairActive: false,
      outOfOrder: false,
      extra: {},
    });
  }
  const notice = parseNoticeDeterministic(
    'A safety inspector is coming. Rooms 303 and 401 must be empty and clean at 17:03 and stay that way for one hour. Guests in those rooms need to be moved.',
    { nowMinutes: 14 * 60 + 3, validRooms: new Set([303, 401, 202]) }
  );
  const ov = { ...defaultOverrides(), ...notice.actions };
  const jobs = selectCleanJobs(s, ov, { roomDemand: new Map() });
  assert.deepEqual(jobs.map((j) => j.room).sort((a, b) => a - b), [303, 401]);

  // Verify cleaning IS skipped when notice explicitly bans cleaning floor 3
  const bannedJobs = selectCleanJobs(s, { ...ov, blockCleaningFloors: [3] }, { roomDemand: new Map() });
  assert.equal(bannedJobs.some((j) => j.room === 303), false);
});

test('controller fetches all paginated GET /bookings pages (page 1..pages)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-pages-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const fakePages = [
      [{ booking_id: 'P1_A', guest: 'Page One Guest', room_type: 'single', step_free: false, status: 'in_house', room: 101, comment: '' }],
      [{ booking_id: 'P2_B', guest: 'Tara Fischer', room_type: 'family', step_free: false, status: 'expected', room: null, comment: 'Street noise keeps me awake, so please put us on floor 3 or higher.', arrival_time: '12:30' }],
      [{ booking_id: 'P3_C', guest: 'Ines Patel', room_type: 'family', step_free: false, status: 'expected', room: null, comment: '', arrival_time: '14:50' }],
    ];
    const requestedPages = [];
    const api = {
      stats: { total: 0, ok: 0, errors: 0, retries: 0, rateLimited: 0 },
      async getStatus() { return { hotel_time: '10:00', finished: false }; },
      async getRooms() { return { hotel_time: '10:00', rooms: [{ room: 101, floor: 1, type: 'single', occupied_by: 'P1_A', clean: true, cleaner_inside: false }] }; },
      async getBookings(_p, page = 1) {
        requestedPages.push(page);
        return { hotel_time: '10:00', report_time: '10:00', page, pages: fakePages.length, bookings: fakePages[page - 1] ?? [] };
      },
      async getAllBookings(priority = 'low') {
        const first = await this.getBookings(priority, 1);
        const all = [...first.bookings];
        for (let p = 2; p <= first.pages; p++) {
          const nxt = await this.getBookings(priority, p);
          all.push(...nxt.bookings);
        }
        return { ...first, bookings: all, page: 1 };
      },
      async getEvents(after = 0) { return { hotel_time: '10:00', events: [], next: after }; },
    };

    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: api });
    await controller.tick();

    assert.deepEqual(requestedPages, [1, 2, 3]);
    assert.equal(controller.store.state.bookings.get('P2_B')?.guest, 'Tara Fischer');
    assert.deepEqual(controller.store.state.bookings.get('P2_B')?.constraints?.requiredFloors, [3, 4]);
    assert.equal(controller.store.state.bookings.get('P3_C')?.roomType, 'family');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('controller detects silent POST /assign rejection via GET /rooms and retries larger room', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-reject-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const assigned = [];
    const api = {
      stats: { total: 0, ok: 0, errors: 0, retries: 0, rateLimited: 0 },
      async getStatus() { return { hotel_time: '14:51', finished: false }; },
      async getRooms() {
        return {
          hotel_time: '14:51',
          rooms: [
            { room: 103, floor: 1, type: 'double', occupied_by: null, clean: true, cleaner_inside: false },
            { room: 305, floor: 3, type: 'family', occupied_by: null, clean: true, cleaner_inside: false },
          ],
        };
      },
      async getAllBookings() {
        return {
          hotel_time: '14:51',
          report_time: '14:00',
          page: 1,
          pages: 1,
          bookings: [{ booking_id: 'B_FAM', guest: 'Ines Patel', room_type: 'family', step_free: false, status: 'waiting', room: null, comment: '', arrival_time: '14:50' }],
        };
      },
      async getEvents(after = 0) { return { hotel_time: '14:51', events: [], next: after }; },
      async assign(bookingId, room) {
        assigned.push({ bookingId, room });
        return { hotel_time: '14:51', ok: true };
      },
    };

    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: api });
    // Seed a stale rejection state directly: B_FAM was sent to 103 > 2s ago, yet GET /rooms still shows 103 occupied_by=null
    controller.store.state.dayStatus = 'running';
    controller.store.state.bookings.set('B_FAM', {
      bookingId: 'B_FAM', guest: 'Ines Patel', roomType: 'double', stepFree: false,
      status: 'checked_in', room: 103, comment: '', hasAuthoritativeDetails: false, constraints: null,
    });
    controller.pendingSeatVerifications.set('B_FAM', {
      room: 103, assignedAtMs: Date.now() - 3000, roomType: 'double', floor: 1,
    });
    controller.forceRoomsRefresh = true;
    controller.lastBookingsPollMs = Date.now(); // skip overwriting roomType

    await controller.tick();

    const b = controller.store.state.bookings.get('B_FAM');
    assert.ok(b.rejectedRooms?.includes(103), 'room 103 should be marked rejected');
    assert.equal(assigned.length, 1);
    assert.equal(assigned[0].room, 305, 'should retry with family room 305');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /reply "This message already has a reply." resolves cleanly without retry error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-already-replied-'));
  try {
    const server = await import('node:http').then(({ createServer }) => {
      const s = createServer((req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hotel_time: '13:52', error: 'This message already has a reply.' }));
      });
      return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
    });
    try {
      const { HotelApiClient } = await import('../src/apiClient.js');
      const client = new HotelApiClient({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        apiKey: 'test',
        maxRequestsPerSecond: 4,
      });
      const res = await client.reply({ message_id: 'M105', text: 'Escalated', topics: ['refund'], escalate: true });
      assert.equal(res.already_replied, true);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('burning socket safety message escalates and queues urgent repair WITHOUT moving staying guest', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-no-automove-'));
  try {
    const config = loadConfig({ rootDir: tmpDir, apiKey: 'test', dashboardEnabled: false, aiProvider: 'none' });
    const assigned = [];
    const repaired = [];
    const replied = [];
    const api = {
      stats: { total: 0, ok: 0, errors: 0, retries: 0, rateLimited: 0 },
      async getStatus() { return { hotel_time: '16:15', finished: false }; },
      async getRooms() {
        return {
          hotel_time: '16:15',
          rooms: [
            { room: 404, floor: 4, type: 'double', occupied_by: 'B_LIAM', clean: true, cleaner_inside: false },
            { room: 405, floor: 4, type: 'family', occupied_by: null, clean: true, cleaner_inside: false },
          ],
        };
      },
      async getAllBookings() {
        return {
          hotel_time: '16:15',
          report_time: '16:00',
          page: 1,
          pages: 1,
          bookings: [{ booking_id: 'B_LIAM', guest: 'Liam Ito', room_type: 'double', step_free: false, status: 'in_house', room: 404, comment: '' }],
        };
      },
      async getEvents(after = 0) {
        if (after === 0) {
          return {
            hotel_time: '16:15',
            next: 1,
            events: [{ event_id: 'E1', type: 'message.received', occurred_at: '16:14', data: { message_id: 'M108', booking_id: 'B_LIAM', text: 'There is a burning smell coming from the power socket by my bed.' } }],
          };
        }
        return { hotel_time: '16:15', next: after, events: [] };
      },
      async assign(bookingId, room) { assigned.push({ bookingId, room }); return { hotel_time: '16:15', ok: true }; },
      async repair(room) { repaired.push(room); return { hotel_time: '16:15', ok: true }; },
      async reply(payload) { replied.push(payload); return { hotel_time: '16:15', ok: true }; },
      async clean() { return { hotel_time: '16:15', ok: true }; },
    };

    const controller = new HotelController(config, { logger: makeSilentLogger(), apiClient: api });
    await controller.tick();

    assert.equal(replied.length, 1);
    assert.ok(replied[0].topics.includes('safety'));
    assert.equal(replied[0].escalate, true);
    assert.deepEqual(repaired, [404], 'should dispatch urgent repair to room 404');
    assert.deepEqual(assigned, [], 'should NOT move Liam Ito out of room 404');
    assert.equal(controller.store.state.rooms.get(404).uninhabitable, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('temporary inspection notice auto-expires after duration (17:20 + 1h -> 18:20)', async () => {
  const { OverridesManager } = await import('../src/overrides.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-expiry-'));
  try {
    const om = new OverridesManager(path.join(tmpDir, 'overrides.json'));
    const auto = [{
      id: 'auto-notice-E40',
      noticeId: 'E40',
      disabled: false,
      expiresAtMinutes: 18 * 60 + 20,
      actions: { blockedRooms: [103, 405], vacateRooms: [103, 405] },
    }];
    const during = om.getEffective(auto, 17 * 60 + 30);
    assert.deepEqual(during.blockedRooms, [103, 405]);
    const after = om.getEffective(auto, 18 * 60 + 20);
    assert.deepEqual(after.blockedRooms, []);
    assert.deepEqual(after.vacateRooms, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
