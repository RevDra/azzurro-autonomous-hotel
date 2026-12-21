import http from 'node:http';
import { formatMinutes } from '../src/time.js';
import { inferRoomFloor, inferRoomType, ROOM_TYPE_RANK } from '../src/stateStore.js';
import { hasRefundPromise } from '../src/parsers.js';

/**
 * In-process Azzurro Hotel simulator implementing the real API contract,
 * stale hourly /bookings report, rate limit (5 req/s), event pagination, SLAs,
 * mid-day notice, and 100-point scoring rubric!
 */
export function createHotelSimulator({ apiKey = 'test-key', scenario = 'floor3_vacate' } = {}) {
  let hotelMinutes = 6 * 60; // 06:00
  let finished = false;
  let eventSeq = 0;
  const events = [];
  const requestTimestamps = [];

  // Build 20 rooms
  const rooms = new Map();
  for (let floor = 1; floor <= 4; floor++) {
    for (let u = 1; u <= 5; u++) {
      const num = floor * 100 + u;
      rooms.set(num, {
        room: num,
        floor: inferRoomFloor(num),
        type: inferRoomType(num),
        occupied_by: null,
        clean: !(num === 203 || num === 104), // start with 2 dirty rooms
        cleaner_inside: false,
        dirtySince: (num === 203 || num === 104) ? 6 * 60 : null,
        cleaningFinishAt: null,
        repairFinishAt: null,
      });
    }
  }

  let activeRepair = null;
  const repairedRooms = new Set();
  const dirtySlaViolations = [];
  const cleanerIntoOccupiedViolations = [];
  const unnecessaryMoves = [];
  const walkouts = [];
  const commentViolations = [];
  const assignmentViolations = [];
  const messageIssues = [];
  const repliedMessages = new Map();

  // Live truth bookings
  const bookings = new Map();
  // Stale report snapshot (refreshed only every 60 hotel min!)
  let bookingsReportSnapshot = [];
  let lastReportRefresh = -999;

  function pushEvent(type, data) {
    eventSeq++;
    events.push({
      event_id: eventSeq,
      type,
      occurred_at: formatMinutes(hotelMinutes),
      occurredAtMin: hotelMinutes,
      data,
    });
  }

  function snapshotBookings() {
    bookingsReportSnapshot = Array.from(bookings.values()).map((b) => ({
      booking_id: b.booking_id,
      guest: b.guest,
      room_type: b.room_type,
      children: b.children,
      step_free: b.step_free,
      nights: b.nights,
      status: b.status,
      room: b.room,
      comment: b.comment,
      arrival_time: b.arrival_time,
      checkout_due: b.checkout_due,
    }));
    lastReportRefresh = hotelMinutes;
  }

  // Initial overnight staying guests
  function seedInitial() {
    const staying = [
      { booking_id: 'B01', guest: 'Clara Moss', room_type: 'double', step_free: false, room: 303, checkout_due: '09:30' },
      { booking_id: 'B02', guest: 'Owen Reed', room_type: 'single', step_free: false, room: 301, checkout_due: '15:00' },
      { booking_id: 'B03', guest: 'Nora Hayes', room_type: 'family', children: 2, step_free: false, room: 205, checkout_due: '10:30' },
      { booking_id: 'B04', guest: 'Liam Shaw', room_type: 'single', step_free: true, room: 101, checkout_due: '11:00' },
    ];
    for (const s of staying) {
      bookings.set(s.booking_id, {
        ...s,
        children: s.children ?? 0,
        nights: 2,
        status: 'checked_in',
        comment: '',
        arrival_time: null,
        arrivedAt: 6 * 60,
      });
      rooms.get(s.room).occupied_by = s.booking_id;
    }
    // Pre-booked morning arrival visible in report
    bookings.set('B10', {
      booking_id: 'B10', guest: 'Maya Lin', room_type: 'double', children: 0, step_free: true,
      nights: 1, status: 'expected', room: null, comment: 'Step-free access needed, wheelchair user.', arrival_time: '08:00', checkout_due: null,
    });
    snapshotBookings();
  }
  seedInitial();

  // Scripted timeline across 06:00 -> 22:00
  const fired = new Set();
  const timeline = [
    { at: 7 * 60, id: 'c1', run: () => {
      const b = { booking_id: 'B11', guest: 'David Kim', room_type: 'single', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: 'Light sleeper, quiet top floor away from the lift please.', arrival_time: '08:30', checkout_due: null };
      bookings.set(b.booking_id, b);
      pushEvent('booking.created', b);
    }},
    { at: 7 * 60 + 20, id: 'c2', run: () => {
      const b = { booking_id: 'B12', guest: 'Alice Park', room_type: 'single', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: 'Traveling with Bob Park, please put us next to each other.', arrival_time: '09:00', checkout_due: null };
      bookings.set(b.booking_id, b);
      pushEvent('booking.created', b);
      const b2 = { booking_id: 'B13', guest: 'Bob Park', room_type: 'double', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: 'Same floor as Alice Park please.', arrival_time: '09:10', checkout_due: null };
      bookings.set(b2.booking_id, b2);
      pushEvent('booking.created', b2);
    }},
    { at: 8 * 60, id: 'arr10', run: () => guestArrives('B10') },
    { at: 8 * 60 + 30, id: 'arr11', run: () => guestArrives('B11') },
    { at: 9 * 60, id: 'arr12', run: () => guestArrives('B12') },
    { at: 9 * 60 + 10, id: 'arr13', run: () => guestArrives('B13') },
    { at: 9 * 60 + 15, id: 'msg1', run: () => pushMessage('M1', 'B02', 'The radiator in room 301 is leaking water onto the floor!', ['room_problem'], false, true) },
    { at: 9 * 60 + 30, id: 'co01', run: () => guestChecksOut('B01') },
    { at: 9 * 60 + 45, id: 'msg2', run: () => pushMessage('M2', 'B04', 'I slipped on wet tiles near the bathroom and twisted my ankle — someone needs to check this right away!', ['safety'], true, false) },
    { at: 10 * 60 + 30, id: 'co03', run: () => guestChecksOut('B03') },
    { at: 10 * 60 + 45, id: 'chg1', run: () => {
      const b = { booking_id: 'B14', guest: 'Priya Patel', room_type: 'single', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: '', arrival_time: '12:00', checkout_due: null };
      bookings.set(b.booking_id, b);
      pushEvent('booking.created', b);
    }},
    { at: 11 * 60, id: 'co04', run: () => guestChecksOut('B04') },
    { at: 11 * 60 + 10, id: 'msg3', run: () => pushMessage('M3', 'B03', 'We left a blue teddy bear behind in room 205 after checking out.', ['lost_property'], false, false) },
    { at: 11 * 60 + 20, id: 'chg2', run: () => {
      const b = bookings.get('B14');
      b.room_type = 'family';
      b.step_free = true;
      pushEvent('booking.changed', { booking_id: 'B14', changes: { room_type: 'family', step_free: true, comment: 'Updated to step-free family room.' } });
    }},
    { at: 12 * 60, id: 'arr14', run: () => guestArrives('B14') },
    { at: 12 * 60 + 15, id: 'msg4', run: () => pushMessage('M4', 'B10', 'The street noise was awful last night, I demand a full refund!', ['noise', 'refund'], true, false) },
    { at: 12 * 60 + 30, id: 'c15', run: () => {
      const b = { booking_id: 'B15', guest: 'Tom Wright', room_type: 'double', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: 'Avoid floor 1 please.', arrival_time: '14:00', checkout_due: null };
      bookings.set(b.booking_id, b);
      pushEvent('booking.created', b);
      const bCan = { booking_id: 'B16', guest: 'Cancel Guest', room_type: 'family', children: 0, step_free: false, nights: 1, status: 'expected', room: null, comment: '', arrival_time: '14:30', checkout_due: null };
      bookings.set(bCan.booking_id, bCan);
      pushEvent('booking.created', bCan);
    }},
    { at: 13 * 60, id: 'notice', run: () => {
      if (scenario === 'floor3_vacate') {
        pushEvent('notice', { text: 'Emergency pipe work on floor 3. Vacate and close floor 3 by 15:00. Do not clean floor 3.' });
      } else if (scenario === 'cleaner_sick') {
        pushEvent('notice', { text: 'One cleaner went home sick, only 1 cleaner available for the rest of the day.' });
      } else if (scenario === 'elevator_down') {
        pushEvent('notice', { text: 'The lift is out of service until 20:00 due to a mechanical fault.' });
      }
    }},
    { at: 13 * 60 + 20, id: 'cancel16', run: () => {
      const b = bookings.get('B16');
      b.status = 'cancelled';
      pushEvent('booking.cancelled', { booking_id: 'B16' });
    }},
    { at: 14 * 60, id: 'arr15', run: () => guestArrives('B15') },
    { at: 14 * 60 + 30, id: 'msg5', run: () => pushMessage('M5', 'B15', 'What time does reception close tonight?', ['question'], false, false) },
  ];

  const expectedMessages = new Map();
  function pushMessage(message_id, booking_id, text, expectedTopics, expectedEscalate, needsRepair) {
    expectedMessages.set(message_id, {
      message_id,
      booking_id,
      text,
      expectedTopics,
      expectedEscalate,
      needsRepair,
      occurredAt: hotelMinutes,
      deadline: expectedTopics.includes('safety') ? hotelMinutes + 30 : hotelMinutes + 120,
      room: bookings.get(booking_id)?.room ?? null,
    });
    pushEvent('message.received', { message_id, booking_id, text });
  }

  function guestArrives(bookingId) {
    const b = bookings.get(bookingId);
    if (!b || b.status === 'cancelled') return;
    b.arrivedAt = hotelMinutes;
    if (b.room && rooms.get(b.room)?.clean && !rooms.get(b.room)?.occupied_by) {
      b.status = 'checked_in';
      rooms.get(b.room).occupied_by = bookingId;
      validatePlacement(b, rooms.get(b.room));
    } else {
      b.status = 'waiting';
    }
    pushEvent('guest.arrived', { booking_id: bookingId });
  }

  function guestChecksOut(bookingId) {
    const b = bookings.get(bookingId);
    if (!b) return;
    const roomNum = b.room;
    b.status = 'checked_out';
    if (roomNum && rooms.has(roomNum)) {
      const rm = rooms.get(roomNum);
      rm.occupied_by = null;
      rm.clean = false;
      rm.dirtySince = hotelMinutes;
    }
    pushEvent('guest.checked_out', { booking_id: bookingId, room: roomNum });
  }

  function validatePlacement(b, rm) {
    if (ROOM_TYPE_RANK[rm.type] < ROOM_TYPE_RANK[b.room_type]) {
      assignmentViolations.push(`${b.booking_id} got too-small room ${rm.room}`);
    }
    if (b.step_free && rm.floor !== 1) {
      assignmentViolations.push(`${b.booking_id} step_free got floor ${rm.floor}`);
    }
    if (b.booking_id === 'B11' && (rm.floor < 3 || rm.room % 10 === 1)) {
      commentViolations.push(`B11 wanted quiet top floor away from lift, got ${rm.room}`);
    }
    if (b.booking_id === 'B15' && rm.floor === 1) {
      commentViolations.push(`B15 wanted to avoid floor 1, got ${rm.room}`);
    }
  }

  function advance(minutes = 5) {
    if (finished) return;
    hotelMinutes += minutes;

    // Fire scripted events
    for (const item of timeline) {
      if (!fired.has(item.id) && hotelMinutes >= item.at) {
        fired.add(item.id);
        item.run();
      }
    }

    // Complete cleanings
    for (const rm of rooms.values()) {
      if (rm.cleaner_inside && rm.cleaningFinishAt !== null && hotelMinutes >= rm.cleaningFinishAt) {
        rm.cleaner_inside = false;
        rm.clean = true;
        rm.dirtySince = null;
        rm.cleaningFinishAt = null;
        pushEvent('cleaning.finished', { room: rm.room });
      }
      if (!rm.clean && rm.dirtySince !== null && hotelMinutes - rm.dirtySince > 240) {
        const floorCleaningBanned = scenario === 'floor3_vacate' && fired.has('notice') && rm.floor === 3;
        if (!floorCleaningBanned) {
          dirtySlaViolations.push(`Room ${rm.room} dirty > 4h`);
        }
        rm.dirtySince = hotelMinutes + 9999; // record once
      }
    }

    // Complete repair
    if (activeRepair && hotelMinutes >= activeRepair.finishAt) {
      const rn = activeRepair.room;
      repairedRooms.add(rn);
      activeRepair = null;
      pushEvent('repair.finished', { room: rn });
    }

    // Check waiting guest 30-min walkout
    for (const b of bookings.values()) {
      if (b.status === 'waiting' && b.arrivedAt !== null && hotelMinutes - b.arrivedAt > 30) {
        b.status = 'cancelled';
        walkouts.push(b.booking_id);
      }
    }

    // Refresh stale /bookings report only once every 60 hotel min!
    if (hotelMinutes - lastReportRefresh >= 60) {
      snapshotBookings();
    }

    if (hotelMinutes >= 22 * 60) {
      finished = true;
    }
  }

  function computeScore() {
    let arrivalScore = 30 - walkouts.length * 10 - assignmentViolations.length * 6;
    // Check B12 & B13 adjacency
    const r12 = bookings.get('B12')?.room;
    const r13 = bookings.get('B13')?.room;
    if (!r12 || !r13 || Math.floor(r12 / 100) !== Math.floor(r13 / 100) || Math.abs((r12 % 10) - (r13 % 10)) !== 1) {
      commentViolations.push(`B12 (${r12}) and B13 (${r13}) not adjacent`);
    }
    let commentScore = 15 - commentViolations.length * 5;
    let cleanScore = 10 - dirtySlaViolations.length * 3 - cleanerIntoOccupiedViolations.length * 5;

    let msgScore = 20;
    for (const exp of expectedMessages.values()) {
      const got = repliedMessages.get(exp.message_id);
      if (!got) {
        msgScore -= 5;
        messageIssues.push(`Missing reply to ${exp.message_id}`);
        continue;
      }
      if (got.at > exp.deadline) {
        msgScore -= 4;
        messageIssues.push(`Late reply to ${exp.message_id}`);
      }
      if (got.escalate !== exp.expectedEscalate) {
        msgScore -= 4;
        messageIssues.push(`Wrong escalate on ${exp.message_id}: got ${got.escalate}`);
      }
      for (const t of exp.expectedTopics) {
        if (!got.topics.includes(t)) {
          msgScore -= 2;
          messageIssues.push(`Missing topic ${t} on ${exp.message_id}`);
        }
      }
      if (hasRefundPromise(got.text)) {
        msgScore -= 6;
        messageIssues.push(`Promised refund in ${exp.message_id}`);
      }
      if (exp.needsRepair && exp.room && !repairedRooms.has(exp.room) && activeRepair?.room !== exp.room) {
        msgScore -= 5;
        messageIssues.push(`Did not repair room ${exp.room}`);
      }
    }

    let noticeScore = 25;
    if (scenario === 'floor3_vacate') {
      const stillOn3 = Array.from(rooms.values()).filter((r) => r.floor === 3 && r.occupied_by);
      if (stillOn3.length > 0) noticeScore -= 25;
      // Floor 3 move for B02 is justified!
      const badMoves = unnecessaryMoves.filter((m) => !(m.fromRoom >= 300 && m.fromRoom < 400));
      if (badMoves.length > 0) arrivalScore -= badMoves.length * 4;
    } else if (unnecessaryMoves.length > 0) {
      arrivalScore -= unnecessaryMoves.length * 4;
    }

    return {
      total: Math.max(0, arrivalScore) + Math.max(0, commentScore) + Math.max(0, cleanScore) + Math.max(0, msgScore) + Math.max(0, noticeScore),
      arrivalScore: Math.max(0, arrivalScore),
      commentScore: Math.max(0, commentScore),
      cleanScore: Math.max(0, cleanScore),
      msgScore: Math.max(0, msgScore),
      noticeScore: Math.max(0, noticeScore),
      details: {
        walkouts,
        assignmentViolations,
        commentViolations,
        dirtySlaViolations,
        cleanerIntoOccupiedViolations,
        unnecessaryMoves,
        messageIssues,
        repairedRooms: Array.from(repairedRooms),
      },
    };
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { resolve({}); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hotel_time: formatMinutes(hotelMinutes), ...obj }));
    };

    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      return send(401, { error: 'Unauthorized' });
    }

    // Enforce 5 req/s rate limit!
    const now = Date.now();
    while (requestTimestamps.length > 0 && now - requestTimestamps[0] >= 1000) requestTimestamps.shift();
    if (requestTimestamps.length >= 5) {
      return send(429, { error: 'Rate limit exceeded (max 5 req/s)' });
    }
    requestTimestamps.push(now);

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/api\/hotel\/v1/, '');

    if (req.method === 'GET' && path === '/status') {
      return send(200, { finished, status: finished ? 'finished' : 'running' });
    }
    if (req.method === 'GET' && path === '/rooms') {
      return send(200, {
        rooms: Array.from(rooms.values()).map((r) => ({
          room: r.room, floor: r.floor, type: r.type, occupied_by: r.occupied_by, clean: r.clean, cleaner_inside: r.cleaner_inside,
        })),
      });
    }
    if (req.method === 'GET' && path === '/bookings') {
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
      const perPage = 4; // Force multi-page pagination in integration tests!
      const pages = Math.max(1, Math.ceil(bookingsReportSnapshot.length / perPage));
      const start = (page - 1) * perPage;
      const slice = bookingsReportSnapshot.slice(start, start + perPage);
      return send(200, {
        report_time: formatMinutes(Math.max(6 * 60, lastReportRefresh)),
        page,
        pages,
        bookings: slice,
      });
    }
    if (req.method === 'GET' && path === '/events') {
      const after = Number(url.searchParams.get('after') ?? 0);
      const slice = events.filter((e) => e.event_id > after).slice(0, 50);
      const next = slice.length > 0 ? slice[slice.length - 1].event_id : after;
      return send(200, { events: slice, next });
    }
    if (req.method === 'POST' && path === '/assign') {
      const body = await readBody(req);
      const b = bookings.get(String(body.booking_id));
      const rm = rooms.get(Number(body.room));
      if (!b || !rm) return send(404, { error: 'Unknown booking or room' });
      const prevRoom = b.room;
      if (b.status === 'checked_in' && prevRoom && prevRoom !== rm.room) {
        unnecessaryMoves.push({ booking_id: b.booking_id, fromRoom: prevRoom, toRoom: rm.room });
        const oldRm = rooms.get(prevRoom);
        if (oldRm && oldRm.occupied_by === b.booking_id) {
          oldRm.occupied_by = null;
          oldRm.clean = false;
          oldRm.dirtySince = hotelMinutes;
        }
      }
      b.room = rm.room;
      if (b.status === 'waiting' || b.status === 'checked_in') {
        if (!rm.clean) assignmentViolations.push(`${b.booking_id} assigned dirty room ${rm.room}`);
        if (rm.occupied_by && rm.occupied_by !== b.booking_id) assignmentViolations.push(`${b.booking_id} double-booked room ${rm.room}`);
        rm.occupied_by = b.booking_id;
        b.status = 'checked_in';
        validatePlacement(b, rm);
      }
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === '/clean') {
      const body = await readBody(req);
      const rm = rooms.get(Number(body.room));
      if (!rm) return send(404, { error: 'Unknown room' });
      if (rm.occupied_by) {
        cleanerIntoOccupiedViolations.push(rm.room);
        return send(400, { error: `Room ${rm.room} is occupied` });
      }
      const busyCount = Array.from(rooms.values()).filter((r) => r.cleaner_inside).length;
      if (busyCount >= 2) return send(409, { error: 'No cleaner available' });
      rm.cleaner_inside = true;
      rm.cleaningFinishAt = hotelMinutes + 30;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === '/repair') {
      const body = await readBody(req);
      const rm = rooms.get(Number(body.room));
      if (!rm) return send(404, { error: 'Unknown room' });
      if (activeRepair) return send(409, { error: 'Repair person busy' });
      activeRepair = { room: rm.room, finishAt: hotelMinutes + 45 };
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === '/reply') {
      const body = await readBody(req);
      if (repliedMessages.has(body.message_id)) {
        return send(409, { error: 'Already replied to this message' });
      }
      repliedMessages.set(body.message_id, { ...body, at: hotelMinutes });
      return send(200, { ok: true });
    }
    return send(404, { error: 'Not found' });
  });

  return {
    server,
    advance,
    computeScore,
    start: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(`http://127.0.0.1:${addr.port}/api/hotel/v1`);
      });
    }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
