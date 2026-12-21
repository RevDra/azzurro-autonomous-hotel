import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBookingComment,
  analyzeMessageDeterministic,
  hasRefundPromise,
  scrubRefundPromises,
  parseNoticeDeterministic,
} from '../src/parsers.js';
import { parseHotelTime, extractDeadlineMinutes } from '../src/time.js';

const VALID_ROOMS = new Set([
  101, 102, 103, 104, 105,
  201, 202, 203, 204, 205,
  301, 302, 303, 304, 305,
  401, 402, 403, 404, 405,
]);

test('parseHotelTime parses 24h, 12h, ISO, and numeric times', () => {
  assert.equal(parseHotelTime('08:30'), 510);
  assert.equal(parseHotelTime('22:00'), 1320);
  assert.equal(parseHotelTime('2:15 pm'), 855);
  assert.equal(parseHotelTime('2026-12-21T14:45:00Z'), 885);
  assert.equal(parseHotelTime(600), 600);
});

test('extractDeadlineMinutes extracts explicit and relative deadlines', () => {
  assert.equal(extractDeadlineMinutes('Clear floor 3 by 14:30 please.', 720), 870);
  assert.equal(extractDeadlineMinutes('Must be done before 4pm', 720), 960);
  assert.equal(extractDeadlineMinutes('Resolve within 2 hours', 600), 720);
  assert.equal(extractDeadlineMinutes('Vacate in 45 minutes', 600), 645);
});

test('parseBookingComment handles step-free, floors, negations, rooms, quiet, and groups', () => {
  const c1 = parseBookingComment('My mother uses a wheelchair and cannot do stairs.', { validRooms: VALID_ROOMS });
  assert.equal(c1.mustStepFree, true);
  assert.ok(c1.requiredFloors.includes(1));

  const c2 = parseBookingComment('Please do not put me on the ground floor, I prefer top floor and away from the lift.', { validRooms: VALID_ROOMS });
  assert.equal(c2.mustStepFree, false);
  assert.ok(c2.excludedFloors.includes(1));
  assert.ok(c2.preferredFloors.includes(4));
  assert.equal(c2.awayFromLift, true);
  assert.equal(c2.quiet, true);

  const c3 = parseBookingComment('Avoid room 201 please, traveling with Sarah Chen and would love to be next to Sarah Chen.', {
    validRooms: VALID_ROOMS,
    selfBookingId: 'B1',
    knownBookings: [
      { bookingId: 'B1', guest: 'Mark Lee', status: 'expected' },
      { bookingId: 'B2', guest: 'Sarah Chen', status: 'expected' },
    ],
  });
  assert.ok(c3.excludedRooms.includes(201));
  assert.ok(c3.adjacentTo.includes('Sarah Chen'));
  assert.ok(c3.sameFloorAs.includes('Sarah Chen'));

  const c4 = parseBookingComment('No longer need a step-free room, third floor is great.', { validRooms: VALID_ROOMS });
  assert.equal(c4.mustStepFree, false);
  assert.ok(c4.requiredFloors.includes(3));

  const c5 = parseBookingComment('My sister is joining me now, so we need a bigger bed than I booked.', { validRooms: VALID_ROOMS });
  assert.equal(c5.upgradeRoom, true);
  assert.equal(c5.preferRoomType, 'double');

  const c6 = parseBookingComment('Street noise keeps me awake, so please put us on floor 3 or higher.', { validRooms: VALID_ROOMS });
  assert.deepEqual(c6.requiredFloors, [3, 4]);
  assert.ok(c6.excludedFloors.includes(1));
  assert.ok(c6.excludedFloors.includes(2));

  const c7 = parseBookingComment('Please give us floor 2 or lower.', { validRooms: VALID_ROOMS });
  assert.deepEqual(c7.requiredFloors, [1, 2]);
  assert.ok(c7.excludedFloors.includes(3));
  assert.ok(c7.excludedFloors.includes(4));

  const c8 = parseBookingComment('I am scared of heights, nothing above the second floor please.', { validRooms: VALID_ROOMS });
  assert.deepEqual(c8.requiredFloors, [1, 2]);
  assert.ok(c8.excludedFloors.includes(3));
  assert.ok(c8.excludedFloors.includes(4));
});

test('analyzeMessageDeterministic accurately classifies all 8 topics and escalation rule', () => {
  const safety = analyzeMessageDeterministic('There is water pouring onto an electrical socket in room 203 and it is sparking!', {
    booking: { bookingId: 'B1', guest: 'Ana', room: 203 },
    validRooms: VALID_ROOMS,
  });
  assert.ok(safety.topics.includes('safety'));
  assert.ok(safety.topics.includes('room_problem'));
  assert.equal(safety.escalate, true);
  assert.equal(safety.needsRepair, true);
  assert.equal(safety.uninhabitable, true);
  assert.equal(safety.affectedRoom, 203);

  const refund = analyzeMessageDeterministic('The shower had no hot water so I want a partial refund for last night.', {
    booking: { bookingId: 'B2', guest: 'Ben', room: 304 },
    validRooms: VALID_ROOMS,
  });
  assert.ok(refund.topics.includes('refund'));
  assert.ok(refund.topics.includes('room_problem'));
  assert.equal(refund.escalate, true);
  assert.equal(refund.needsRepair, true);
  assert.equal(hasRefundPromise(refund.replyText), false);

  const refundOnly = analyzeMessageDeterministic('Can I get a refund?', { validRooms: VALID_ROOMS });
  assert.deepEqual(refundOnly.topics, ['refund']);
  assert.equal(refundOnly.escalate, true);
  assert.equal(hasRefundPromise(refundOnly.replyText), false);

  const noise = analyzeMessageDeterministic('The music from room 204 is really loud and keeping us awake.', {
    booking: { bookingId: 'B3', guest: 'Cathy', room: 203 },
    validRooms: VALID_ROOMS,
  });
  assert.ok(noise.topics.includes('noise'));
  assert.equal(noise.escalate, false);
  assert.deepEqual(noise.noiseSourceRooms, [204]);

  const late = analyzeMessageDeterministic('Our flight is delayed, arriving late around 20:30.', { validRooms: VALID_ROOMS });
  assert.ok(late.topics.includes('late_arrival'));
  assert.equal(late.escalate, false);
  assert.equal(late.arrivalTimeOverrideMinutes, 20 * 60 + 30);

  const early = analyzeMessageDeterministic('Can we do an early check-in around 09:30 to drop our bags?', { validRooms: VALID_ROOMS });
  assert.ok(early.topics.includes('early_checkin'));
  assert.equal(early.escalate, false);

  const lost = analyzeMessageDeterministic('I left my phone charger behind in room 102 after checkout.', { validRooms: VALID_ROOMS });
  assert.ok(lost.topics.includes('lost_property'));
  assert.equal(lost.escalate, false);

  const leak = analyzeMessageDeterministic('The radiator in room 301 is leaking water onto the floor!', {
    booking: { bookingId: 'B02', guest: 'Owen', room: 301 },
    validRooms: VALID_ROOMS,
  });
  assert.ok(leak.topics.includes('room_problem'));
  assert.equal(leak.escalate, false);
  assert.equal(leak.needsRepair, true);
  assert.equal(leak.affectedRoom, 301);

  const early2 = analyzeMessageDeterministic('Any chance we can get into the room a couple of hours before check-in?', { validRooms: VALID_ROOMS });
  assert.ok(early2.topics.includes('early_checkin'));
  assert.equal(early2.escalate, false);
  assert.doesNotMatch(early2.replyText, /06:00 to 22:00/);

  const late2 = analyzeMessageDeterministic("My flight is delayed, I'll only get to you around 11pm. Will someone be there?", { validRooms: VALID_ROOMS });
  assert.ok(late2.topics.includes('late_arrival'));
  assert.ok(late2.topics.includes('question'));
  assert.match(late2.replyText, /22:00/);

  const park = analyzeMessageDeterministic('Is there parking near the hotel, and how much is it?', { validRooms: VALID_ROOMS });
  assert.deepEqual(park.topics, ['question']);
  assert.match(park.replyText, /parking/i);

  const es = analyzeMessageDeterministic('La ducha no funciona, sale muy poca agua. ¿Pueden venir a arreglarla?', { validRooms: VALID_ROOMS });
  assert.ok(es.topics.includes('room_problem'));
  assert.equal(es.needsRepair, true);

  const q = analyzeMessageDeterministic('What time is checkout tomorrow and what is the wifi password?', {
    booking: { bookingId: 'B4', guest: 'Dan', room: 401, checkoutDueRaw: '11:00' },
    validRooms: VALID_ROOMS,
  });
  assert.deepEqual(q.topics, ['question']);
  assert.equal(q.escalate, false);
  assert.match(q.replyText, /11:00/);
});

test('hasRefundPromise and scrubRefundPromises block accidental refund promises', () => {
  assert.equal(hasRefundPromise('We will refund your stay immediately.'), true);
  assert.equal(hasRefundPromise('Happy to offer a discount of 20% off your bill.'), true);
  assert.equal(hasRefundPromise('Only a manager can approve a refund, so I have escalated your request.'), false);

  const scrubbed = scrubRefundPromises('We will give you your money back right away.', { refundRequested: true });
  assert.equal(hasRefundPromise(scrubbed), false);
  assert.match(scrubbed, /manager/i);
});

test('parseNoticeDeterministic detects floor closures, room closures, elevator outages, and staffing', () => {
  const n1 = parseNoticeDeterministic('Emergency pipe work: vacate and close floor 3 by 14:30. No cleaning on floor 3.', {
    nowMinutes: 720,
    validRooms: VALID_ROOMS,
  });
  assert.equal(n1.confidence, 'high');
  assert.equal(n1.autoApplySafe, true);
  assert.deepEqual(n1.actions.vacateFloors, [3]);
  assert.deepEqual(n1.actions.blockedFloors, [3]);
  assert.deepEqual(n1.actions.blockCleaningFloors, [3]);
  assert.equal(n1.deadlineMinutes, 870);

  const n2 = parseNoticeDeterministic('The lift is out of service until 19:00 due to a fault.', { validRooms: VALID_ROOMS });
  assert.equal(n2.actions.outOfServiceElevator, true);
  assert.equal(n2.autoApplySafe, true);

  const n3 = parseNoticeDeterministic('One cleaner went home sick, only 1 cleaner available for the rest of the day.', { validRooms: VALID_ROOMS });
  assert.equal(n3.actions.maxCleaners, 1);
  assert.equal(n3.autoApplySafe, true);

  const n4 = parseNoticeDeterministic('Flood in rooms 201 and 202. Move guests out immediately.', { validRooms: VALID_ROOMS });
  assert.deepEqual(n4.actions.vacateRooms, [201, 202]);
  assert.deepEqual(n4.actions.blockedRooms, [201, 202]);

  const n5 = parseNoticeDeterministic('A safety inspector is coming. Rooms 103 and 405 must be empty and clean at 17:20 and stay that way for one hour. Guests in those rooms need to be moved.', {
    nowMinutes: 14 * 60 + 20,
    validRooms: VALID_ROOMS,
  });
  assert.equal(n5.deadlineMinutes, 17 * 60 + 20);
  assert.equal(n5.expiresAtMinutes, 18 * 60 + 20);
});
