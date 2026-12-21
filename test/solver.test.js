import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyState, inferRoomFloor, inferRoomType } from '../src/stateStore.js';
import { defaultOverrides } from '../src/overrides.js';
import { parseBookingComment } from '../src/parsers.js';
import { solveAssignments } from '../src/solver.js';

function makeHotelState() {
  const s = createEmptyState();
  s.hotelTimeMinutes = 9 * 60;
  for (let floor = 1; floor <= 4; floor++) {
    for (let u = 1; u <= 5; u++) {
      const room = floor * 100 + u;
      s.rooms.set(room, {
        room,
        floor: inferRoomFloor(room),
        type: inferRoomType(room),
        occupiedBy: null,
        clean: true,
        cleanerInside: false,
        dirtySince: null,
        brokenReason: null,
        uninhabitable: false,
        repairActive: false,
        outOfOrder: false,
        extra: {},
      });
    }
  }
  return s;
}

function addBooking(state, overrides) {
  const b = {
    bookingId: overrides.bookingId,
    guest: overrides.guest ?? overrides.bookingId,
    roomType: overrides.roomType ?? 'single',
    children: overrides.children ?? 0,
    stepFree: overrides.stepFree ?? false,
    nights: 1,
    status: overrides.status ?? 'expected',
    room: overrides.room ?? null,
    comment: overrides.comment ?? '',
    arrivalMinutes: overrides.arrivalMinutes ?? 10 * 60,
    arrivalOverrideMinutes: null,
    checkoutDueMinutes: null,
    constraints: null,
  };
  state.bookings.set(b.bookingId, b);
  return b;
}

function parseAllComments(state) {
  const validRooms = new Set(state.rooms.keys());
  const all = Array.from(state.bookings.values());
  for (const b of all) {
    b.constraints = parseBookingComment(b.comment, { knownBookings: all, validRooms, selfBookingId: b.bookingId });
  }
}

test('solver honors step_free, room size hierarchy, and preserves floor 1 & family rooms', () => {
  const s = makeHotelState();
  addBooking(s, { bookingId: 'B_SINGLE', roomType: 'single' });
  addBooking(s, { bookingId: 'B_STEP', roomType: 'double', stepFree: true });
  addBooking(s, { bookingId: 'B_FAM', roomType: 'family' });
  parseAllComments(s);

  const plan = solveAssignments(s, defaultOverrides());
  const rSingle = s.rooms.get(plan.assignments.get('B_SINGLE'));
  const rStep = s.rooms.get(plan.assignments.get('B_STEP'));
  const rFam = s.rooms.get(plan.assignments.get('B_FAM'));

  assert.equal(rStep.floor, 1);
  assert.ok(['double', 'family'].includes(rStep.type));
  assert.equal(rFam.type, 'family');
  assert.equal(rSingle.type, 'single');
  assert.notEqual(rSingle.floor, 1); // preserved floor 1 for step-free!
});

test('solver places group bookings adjacent on the same floor', () => {
  const s = makeHotelState();
  addBooking(s, { bookingId: 'B1', guest: 'Alice Park', roomType: 'single', comment: 'Please put me next to Bob Park.' });
  addBooking(s, { bookingId: 'B2', guest: 'Bob Park', roomType: 'double', comment: 'Same floor as Alice Park please.' });
  parseAllComments(s);

  const plan = solveAssignments(s, defaultOverrides());
  const r1 = plan.assignments.get('B1');
  const r2 = plan.assignments.get('B2');
  assert.equal(Math.floor(r1 / 100), Math.floor(r2 / 100));
  assert.equal(Math.abs((r1 % 100) - (r2 % 100)), 1);
});

test('solver NEVER moves a staying guest unless room is blocked/vacated/invalid', () => {
  const s = makeHotelState();
  const stay = addBooking(s, { bookingId: 'STAY1', guest: 'Existing Guest', roomType: 'single', status: 'checked_in', room: 101 });
  s.rooms.get(101).occupiedBy = 'STAY1';
  // Incoming non-step-free single guest & step-free single guest
  addBooking(s, { bookingId: 'SF1', guest: 'Wheelchair Guest', roomType: 'single', stepFree: true, status: 'waiting' });
  parseAllComments(s);

  const normalPlan = solveAssignments(s, defaultOverrides());
  assert.equal(normalPlan.assignments.get('STAY1'), 101); // kept in place!
  assert.equal(normalPlan.assignments.get('SF1'), 102); // gets the other floor 1 single!
  assert.equal(normalPlan.forcedMoves.length, 0);

  // Now vacate floor 1 -> MUST move STAY1!
  const ov = { ...defaultOverrides(), vacateFloors: [1], blockedFloors: [1] };
  const vacPlan = solveAssignments(s, ov);
  assert.notEqual(Math.floor(vacPlan.assignments.get('STAY1') / 100), 1);
  assert.equal(vacPlan.forcedMoves.length, 1);
  void stay;
});

test('solver swaps pre-assigned unlocked guest so strict room/floor comment succeeds', () => {
  const s = makeHotelState();
  // Occupy all floor 4 rooms except 401 and 402
  for (const r of [403, 404, 405]) {
    s.rooms.get(r).occupiedBy = `OCC_${r}`;
  }
  addBooking(s, { bookingId: 'B_FLEX', guest: 'Flex Guest', roomType: 'single', arrivalMinutes: 10 * 60 });
  addBooking(s, { bookingId: 'B_TOP', guest: 'Top Guest', roomType: 'single', arrivalMinutes: 11 * 60, comment: 'Must be on floor 4, quiet please.' });
  parseAllComments(s);

  const plan = solveAssignments(s, defaultOverrides());
  assert.equal(Math.floor(plan.assignments.get('B_TOP') / 100), 4);
  assert.notEqual(plan.assignments.get('B_FLEX'), plan.assignments.get('B_TOP'));
});

test('solver upgrades guest requesting a bigger bed and protects unknown placeholder bookings', () => {
  const s = makeHotelState();
  addBooking(s, { bookingId: 'YUSUF', guest: 'Yusuf Young', roomType: 'single', status: 'waiting', comment: 'My sister is joining me now, so we need a bigger bed than I booked.' });
  const unk = addBooking(s, { bookingId: 'UNK1', guest: 'Guest', roomType: 'single', status: 'waiting', comment: '' });
  unk.hasAuthoritativeDetails = false;
  parseAllComments(s);

  const plan = solveAssignments(s, defaultOverrides());
  const yusufRoom = s.rooms.get(plan.assignments.get('YUSUF'));
  const unkRoom = s.rooms.get(plan.assignments.get('UNK1'));
  assert.ok(['double', 'family'].includes(yusufRoom.type), `Yusuf got ${yusufRoom.room} (${yusufRoom.type})`);
  assert.equal(unkRoom.type, 'family', `Unknown booking got ${unkRoom.room} (${unkRoom.type})`);
  assert.notEqual(unkRoom.room, 105, 'unknown placeholder should leave room 105 protected for confirmed wheelchair+family');
});

test('solver protects room 105 for step-free family and avoids stealing pre-assigned rooms', () => {
  const s = makeHotelState();
  s.hotelTimeMinutes = 14 * 60 + 20;
  // 305 occupied; 405 vacated; 205 pre-assigned to Will Gupta; 105 free
  s.rooms.get(305).occupiedBy = 'OCC_305';
  s.rooms.get(405).occupiedBy = 'UMAR';
  addBooking(s, { bookingId: 'UMAR', guest: 'Umar Quinn', roomType: 'family', status: 'checked_in', room: 405 });
  addBooking(s, { bookingId: 'WILL', guest: 'Will Gupta', roomType: 'family', status: 'expected', room: 205, arrivalMinutes: 14 * 60 + 48 });
  addBooking(s, { bookingId: 'DEV', guest: 'Dev Ahmed', roomType: 'family', status: 'expected', room: null, arrivalMinutes: 18 * 60 + 20, comment: 'My father uses a wheelchair.' });
  parseAllComments(s);

  const ov = { ...defaultOverrides(), vacateRooms: [405], blockedRooms: [405] };
  const plan = solveAssignments(s, ov);

  assert.equal(plan.assignments.get('DEV'), 105, 'room 105 must stay reserved for wheelchair + family guest Dev Ahmed');
  assert.equal(plan.assignments.get('UMAR'), 205, 'Umar moves out of 405 into 205 rather than taking 105');
});

test('solver moves staying guest out of uninhabitable room', () => {
  const s = makeHotelState();
  addBooking(s, { bookingId: 'G1', guest: 'Sam', roomType: 'double', status: 'checked_in', room: 203 });
  s.rooms.get(203).occupiedBy = 'G1';
  s.rooms.get(203).uninhabitable = true;
  parseAllComments(s);

  const plan = solveAssignments(s, defaultOverrides());
  assert.notEqual(plan.assignments.get('G1'), 203);
  assert.equal(plan.forcedMoves.length, 1);
  assert.equal(plan.forcedMoves[0].fromRoom, 203);
});
