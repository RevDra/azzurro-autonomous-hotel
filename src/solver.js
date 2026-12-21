import { ROOM_TYPE_RANK } from './stateStore.js';
import { resolveConstraintBookingIds } from './parsers.js';

function getRoomUnit(roomNum) {
  return Number(roomNum) % 100;
}

function getEffectiveConstraints(booking, overrides) {
  const base = booking.constraints ?? {};
  const manual = overrides?.bookingConstraints?.[booking.bookingId] ?? {};
  const numUnion = (a, b) => Array.from(new Set([...(a ?? []), ...(b ?? [])].map(Number).filter(Number.isFinite)));
  const strUnion = (a, b) => Array.from(new Set([...(a ?? []), ...(b ?? [])].map(String).filter(Boolean)));
  return {
    mustStepFree: Boolean(booking.stepFree || base.mustStepFree || manual.mustStepFree),
    preferLowFloor: Boolean(base.preferLowFloor || manual.preferLowFloor),
    preferHighFloor: Boolean(base.preferHighFloor || manual.preferHighFloor),
    requiredFloors: numUnion(base.requiredFloors, manual.requiredFloors),
    preferredFloors: numUnion(base.preferredFloors, manual.preferredFloors),
    excludedFloors: numUnion(base.excludedFloors, manual.excludedFloors),
    requiredRooms: numUnion(base.requiredRooms, manual.requiredRooms),
    preferredRooms: numUnion(base.preferredRooms, manual.preferredRooms),
    excludedRooms: numUnion(base.excludedRooms, manual.excludedRooms),
    quiet: Boolean(base.quiet || manual.quiet),
    awayFromLift: Boolean(base.awayFromLift || manual.awayFromLift),
    nearLift: Boolean(base.nearLift || manual.nearLift),
    awayFromChildren: Boolean(base.awayFromChildren || manual.awayFromChildren),
    awayFromStreet: Boolean(base.awayFromStreet || manual.awayFromStreet),
    preferRoomType: manual.preferRoomType ?? base.preferRoomType ?? null,
    upgradeRoom: Boolean(base.upgradeRoom || manual.upgradeRoom),
    sameFloorAs: strUnion(base.sameFloorAs, manual.sameFloorAs),
    adjacentTo: strUnion(base.adjacentTo, manual.adjacentTo),
    awayFromGuests: strUnion(base.awayFromGuests, manual.awayFromGuests),
  };
}

export function isRoomBlockedForAll(room, overrides) {
  if (!room) return true;
  if (room.outOfOrder || room.uninhabitable) return true;
  if (overrides.blockedRooms?.includes(room.room)) return true;
  if (overrides.blockedFloors?.includes(room.floor)) return true;
  if (overrides.vacateRooms?.includes(room.room)) return true;
  if (overrides.vacateFloors?.includes(room.floor)) return true;
  return false;
}

export function isRoomBlockedForNewArrivals(room, booking, overrides) {
  if (isRoomBlockedForAll(room, overrides)) return true;
  const isStayingHere = booking.status === 'checked_in' && (room.occupiedBy === booking.bookingId || booking.room === room.room);
  if (isStayingHere) return false;
  if (overrides.noNewArrivalsRooms?.includes(room.room)) return true;
  if (overrides.noNewArrivalsFloors?.includes(room.floor)) return true;
  // Don't assign a brand-new guest into a room with a pending repair unless forced/no other choice
  if (room.brokenReason && booking.room !== room.room) return true;
  return false;
}

export function checkHardSuitability(room, booking, constraints, overrides, { relaxSoftCommentHardness = false } = {}) {
  if (!room) return { ok: false, reason: 'missing_room' };

  // Absolute physical & policy rules (never relax!)
  const requiredRank = ROOM_TYPE_RANK[booking.roomType] ?? 1;
  const roomRank = ROOM_TYPE_RANK[room.type] ?? 1;
  if (roomRank < requiredRank) return { ok: false, reason: 'room_too_small' };

  if (booking.stepFree && room.floor !== 1) return { ok: false, reason: 'step_free_requires_floor_1' };

  // Avoid rooms silently rejected by POST /assign for this booking
  if (Array.isArray(booking.rejectedRooms) && booking.rejectedRooms.includes(room.room)) {
    return { ok: false, reason: 'silently_rejected_by_server' };
  }

  if (isRoomBlockedForNewArrivals(room, booking, overrides)) {
    return { ok: false, reason: 'room_blocked_or_unavailable' };
  }

  // If elevator is out of service, non-staying guests needing mobility / elderly / low floor should use floor 1
  if (
    overrides.outOfServiceElevator &&
    booking.status !== 'checked_in' &&
    (constraints.mustStepFree || constraints.preferLowFloor) &&
    room.floor !== 1
  ) {
    if (!relaxSoftCommentHardness || constraints.mustStepFree) {
      return { ok: false, reason: 'elevator_out_floor_1' };
    }
  }

  if (constraints.mustStepFree && room.floor !== 1) {
    return { ok: false, reason: 'comment_step_free_floor_1' };
  }

  // Comment-based hard constraints (can be relaxed only as a last resort if physically impossible)
  if (!relaxSoftCommentHardness) {
    if (constraints.requiredRooms.length > 0 && !constraints.requiredRooms.includes(room.room)) {
      return { ok: false, reason: 'required_room' };
    }
    if (constraints.requiredFloors.length > 0 && !constraints.requiredFloors.includes(room.floor)) {
      return { ok: false, reason: 'required_floor' };
    }
    if (constraints.excludedRooms.includes(room.room)) {
      return { ok: false, reason: 'excluded_room' };
    }
    if (constraints.excludedFloors.includes(room.floor)) {
      return { ok: false, reason: 'excluded_floor' };
    }
  }

  return { ok: true, reason: null };
}

function scoreSinglePlacement(booking, room, constraints, overrides, { noisyRoomsSet, noisyFloorsSet, isCurrentlyOccupying, nowMin, currentAssignedRoom, preAssignedToOther }) {
  let score = 0;
  const reqRank = ROOM_TYPE_RANK[booking.roomType] ?? 1;
  const roomRank = ROOM_TYPE_RANK[room.type] ?? 1;

  // HUGE stability incentive: NEVER move a currently staying guest if their room is still hard-valid!
  if (isCurrentlyOccupying) {
    score += 100000;
  } else if (currentAssignedRoom === room.room) {
    // Small stability bonus to avoid churn on already-preassigned unarrived guests
    score += 40;
  }

  // Prefer pinned bookings to stay where they are
  if (overrides.pinnedBookings?.includes(booking.bookingId) && currentAssignedRoom === room.room) {
    score += 80000;
  }

  // Cleanliness preference
  const arrivalMin = booking.arrivalOverrideMinutes ?? booking.arrivalMinutes;
  const isWaiting = booking.status === 'waiting';
  const arrivingSoon = arrivalMin !== null && nowMin !== null && arrivalMin - nowMin <= 60;
  if (isWaiting) {
    if (room.clean && !room.occupiedBy) score += 20000;
    else if (room.cleanerInside) score += 3000;
    else score -= 4000;
  } else if (arrivingSoon) {
    if (room.clean && !room.occupiedBy) score += 2500;
    else if (room.cleanerInside) score += 500;
    else score -= 300;
  } else {
    if (room.clean) score += 60;
  }

  // Room size efficiency vs requested upgrade / unknown placeholder booking protection
  if (booking.hasAuthoritativeDetails === false) {
    // Unknown booking arrived between hourly reports: strongly prefer family/double on floor 1
    // so we NEVER trigger "room too small" or "step_free wrong floor" walkouts!
    if (roomRank === 3) score += 4500;
    else if (roomRank === 2) score += 2200;
    else score -= 3500;
    if (room.floor === 1) score += 1600;
  } else if (constraints.upgradeRoom || constraints.preferRoomType) {
    const requestedRank = constraints.preferRoomType ? (ROOM_TYPE_RANK[constraints.preferRoomType] ?? reqRank) : reqRank;
    const upgradedRank = constraints.upgradeRoom ? Math.min(3, reqRank + 1) : reqRank;
    const prefRank = Math.max(requestedRank, upgradedRank);
    if (roomRank >= prefRank) score += 3500;
    else score -= 3000;
    if (roomRank === prefRank) score += 250;
  } else if (roomRank === reqRank) {
    score += 220;
  } else if (roomRank === reqRank + 1) {
    // Mildly penalize using double for single (preserve doubles!)
    score -= reqRank === 1 ? 140 : 280;
  } else {
    // Strongly penalize wasting a family room on a single!
    score -= 650;
  }

  // Strongly avoid taking a room already pre-assigned on the server to a different expected guest!
  if (preAssignedToOther) {
    score -= 15000;
  }

  // Preserve Floor 1 rooms for step_free / mobility guests!
  // Room 105 (floor 1 family) is the ONLY wheelchair-accessible family room in the hotel — protect it even harder!
  if (!booking.stepFree && !constraints.mustStepFree && !constraints.preferLowFloor && !constraints.requiredFloors.includes(1) && !constraints.preferredFloors.includes(1)) {
    if (room.floor === 1 && room.type === 'family') score -= 4000;
    else if (room.floor === 1) score -= 360;
  }

  // Explicit comment room/floor constraints (also scored so relaxed fallback still ranks best!)
  if (constraints.requiredRooms.includes(room.room)) score += 3000;
  if (constraints.preferredRooms.includes(room.room)) score += 900;
  if (constraints.excludedRooms.includes(room.room)) score -= 5000;

  if (constraints.requiredFloors.includes(room.floor)) score += 2000;
  if (constraints.preferredFloors.includes(room.floor)) score += 650;
  if (constraints.excludedFloors.includes(room.floor)) score -= 4500;

  if (constraints.preferHighFloor) {
    score += room.floor * 180;
  }
  if (constraints.preferLowFloor) {
    score += (5 - room.floor) * 180;
  }

  // Quiet / away from noise / street / lift heuristics
  const unit = getRoomUnit(room.room);
  if (constraints.quiet || constraints.awayFromStreet || constraints.awayFromLift) {
    // Higher floors are quieter and away from lobby/street
    score += (room.floor - 1) * 140;
    if (room.floor === 1) score -= 220;
    if (noisyRoomsSet.has(room.room)) score -= 1800;
    if (noisyFloorsSet.has(room.floor)) score -= 900;
    if (constraints.awayFromLift) {
      // Assume unit 1 is closest to lift/stairs unless extra API fields specify otherwise
      const nearLiftMeta = Boolean(room.extra?.near_lift || room.extra?.nearLift);
      if (nearLiftMeta || unit === 1) score -= 700;
      else if (unit >= 3) score += 220;
    } else if (constraints.quiet) {
      if (unit === 1) score -= 90;
      else if (unit === 3 || unit === 4) score += 90;
    }
    if (room.extra?.quiet) score += 450;
  }

  if (constraints.nearLift) {
    const nearLiftMeta = Boolean(room.extra?.near_lift || room.extra?.nearLift);
    if (nearLiftMeta || unit === 1) score += 500;
    else if (unit === 2) score += 220;
    if (room.floor === 1) score += 160;
  }

  if (constraints.awayFromChildren && room.type === 'family') {
    score -= 220;
  }

  // Prefer rooms that aren't currently reported broken
  if (room.brokenReason) score -= 1200;

  return score;
}

function buildPairConstraints(activeBookings, bookingsMap, constraintsById) {
  const sameFloorPairs = [];
  const adjacentPairs = [];
  const awayPairs = [];
  const seenSame = new Set();
  const seenAdj = new Set();
  const seenAway = new Set();

  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const activeIds = new Set(activeBookings.map((b) => b.bookingId));

  for (const b of activeBookings) {
    const c = constraintsById.get(b.bookingId);
    if (!c) continue;
    for (const targetId of resolveConstraintBookingIds(c.sameFloorAs, bookingsMap, b.bookingId)) {
      if (!activeIds.has(targetId)) continue;
      const k = pairKey(b.bookingId, targetId);
      if (!seenSame.has(k)) {
        seenSame.add(k);
        sameFloorPairs.push([b.bookingId, targetId]);
      }
    }
    for (const targetId of resolveConstraintBookingIds(c.adjacentTo, bookingsMap, b.bookingId)) {
      if (!activeIds.has(targetId)) continue;
      const k = pairKey(b.bookingId, targetId);
      if (!seenAdj.has(k)) {
        seenAdj.add(k);
        adjacentPairs.push([b.bookingId, targetId]);
      }
    }
    for (const targetId of resolveConstraintBookingIds(c.awayFromGuests, bookingsMap, b.bookingId)) {
      if (!activeIds.has(targetId)) continue;
      const k = pairKey(b.bookingId, targetId);
      if (!seenAway.has(k)) {
        seenAway.add(k);
        awayPairs.push([b.bookingId, targetId]);
      }
    }
  }

  return { sameFloorPairs, adjacentPairs, awayPairs };
}

function scorePairBonus(assignment, roomsMap, pairConstraints, activeBookings, constraintsById, noisyRoomsSet) {
  let bonus = 0;

  for (const [aId, bId] of pairConstraints.sameFloorPairs) {
    const ra = roomsMap.get(assignment.get(aId));
    const rb = roomsMap.get(assignment.get(bId));
    if (!ra || !rb) continue;
    if (ra.floor === rb.floor) bonus += 1400;
    else bonus -= 600 * Math.abs(ra.floor - rb.floor);
  }

  for (const [aId, bId] of pairConstraints.adjacentPairs) {
    const ra = roomsMap.get(assignment.get(aId));
    const rb = roomsMap.get(assignment.get(bId));
    if (!ra || !rb) continue;
    const dist = Math.abs(getRoomUnit(ra.room) - getRoomUnit(rb.room));
    if (ra.floor === rb.floor && dist === 1) bonus += 1800;
    else if (ra.floor === rb.floor) bonus += 400 - dist * 80;
    else bonus -= 800;
  }

  for (const [aId, bId] of pairConstraints.awayPairs) {
    const ra = roomsMap.get(assignment.get(aId));
    const rb = roomsMap.get(assignment.get(bId));
    if (!ra || !rb) continue;
    const dist = Math.abs(getRoomUnit(ra.room) - getRoomUnit(rb.room));
    if (ra.floor === rb.floor && dist <= 1) bonus -= 1800;
    else if (ra.floor === rb.floor && dist === 2) bonus -= 400;
    else bonus += 200;
  }

  // Quiet / awayFromChildren guests should avoid being adjacent to children or reported noisy rooms
  const childRooms = [];
  for (const b of activeBookings) {
    if (b.children > 0) {
      const r = roomsMap.get(assignment.get(b.bookingId));
      if (r) childRooms.push(r);
    }
  }
  const noisyRoomObjs = Array.from(noisyRoomsSet).map((num) => roomsMap.get(num)).filter(Boolean);

  for (const b of activeBookings) {
    const c = constraintsById.get(b.bookingId);
    if (!c) continue;
    const r = roomsMap.get(assignment.get(b.bookingId));
    if (!r) continue;
    if (c.awayFromChildren || c.quiet) {
      const pen = c.awayFromChildren ? 700 : 180;
      for (const cr of childRooms) {
        if (cr.room === r.room) continue;
        if (cr.floor === r.floor && Math.abs(getRoomUnit(cr.room) - getRoomUnit(r.room)) === 1) {
          bonus -= pen;
        }
      }
    }
    if (c.quiet) {
      for (const nr of noisyRoomObjs) {
        if (nr.room === r.room) continue;
        if (nr.floor === r.floor && Math.abs(getRoomUnit(nr.room) - getRoomUnit(r.room)) === 1) {
          bonus -= 850;
        }
      }
    }
  }

  return bonus;
}

/**
 * Compute optimal room assignments for all active bookings (checked_in, waiting, expected).
 *
 * Returns:
 * - assignments: Map<bookingId, roomNum>
 * - reasons: Map<bookingId, string> (why assigned/moved)
 * - unassigned: Array<{ bookingId, reason }>
 * - forcedMoves: Array<{ bookingId, fromRoom, toRoom, reason }>
 * - roomDemand: Map<roomNum, { bookingId, arrivalMinutes, isWaiting, urgent }>
 */
export function solveAssignments(state, overrides, { preAssignHorizonMinutes = 960 } = {}) {
  const nowMin = state.hotelTimeMinutes;
  const rooms = Array.from(state.rooms.values()).sort((a, b) => a.room - b.room);
  const roomsMap = state.rooms;

  const noisyRoomsSet = new Set(overrides.noisyRooms ?? []);
  const noisyFloorsSet = new Set(overrides.noisyFloors ?? []);

  // Gather active bookings within planning horizon (all checked_in, waiting, and expected bookings!)
  const activeBookings = [];
  for (const b of state.bookings.values()) {
    if (b.status === 'cancelled' || b.status === 'checked_out') continue;
    // Ignore far-future bookings only if beyond horizon (keep all within hotel day anyway!)
    const arr = b.arrivalOverrideMinutes ?? b.arrivalMinutes;
    if (b.status === 'expected' && arr !== null && nowMin !== null && arr - nowMin > preAssignHorizonMinutes) {
      continue;
    }
    activeBookings.push(b);
  }

  // Also ensure any room physically occupied by a booking we might have missed isn't double-booked
  const occupiedByUnknown = new Set();
  for (const r of rooms) {
    if (r.occupiedBy && !activeBookings.some((b) => b.bookingId === r.occupiedBy)) {
      occupiedByUnknown.add(r.room);
    }
  }

  const constraintsById = new Map();
  for (const b of activeBookings) {
    constraintsById.set(b.bookingId, getEffectiveConstraints(b, overrides));
  }

  const pairConstraints = buildPairConstraints(activeBookings, state.bookings, constraintsById);

  // Determine rooms currently occupied by each staying booking
  const stayingRoomByBooking = new Map();
  for (const r of rooms) {
    if (r.occupiedBy) stayingRoomByBooking.set(r.occupiedBy, r.room);
  }
  for (const b of activeBookings) {
    if (b.status === 'checked_in' && b.room !== null && !stayingRoomByBooking.has(b.bookingId)) {
      const rm = roomsMap.get(b.room);
      if (rm && (!rm.occupiedBy || rm.occupiedBy === b.bookingId)) {
        stayingRoomByBooking.set(b.bookingId, b.room);
      }
    }
  }

  // Build candidate room list for every booking
  const assignment = new Map();
  const usedRooms = new Set(occupiedByUnknown);
  const lockedBookings = new Set();
  const forcedMoveReasons = new Map();

  // 1) Honor manual forceAssign overrides FIRST
  for (const b of activeBookings) {
    const forced = overrides.forceAssign?.[b.bookingId];
    if (forced !== undefined && forced !== null && forced !== '') {
      const rNum = Number(forced);
      if (roomsMap.has(rNum) && !usedRooms.has(rNum)) {
        assignment.set(b.bookingId, rNum);
        usedRooms.add(rNum);
        lockedBookings.add(b.bookingId);
        forcedMoveReasons.set(b.bookingId, `manual forceAssign -> ${rNum}`);
      }
    }
  }

  // 2) Pin checked-in staying guests whose current room is STILL hard-valid!
  for (const b of activeBookings) {
    if (lockedBookings.has(b.bookingId)) continue;
    if (b.status !== 'checked_in') continue;
    const curRoomNum = stayingRoomByBooking.get(b.bookingId) ?? b.room;
    const curRoom = curRoomNum !== null ? roomsMap.get(curRoomNum) : null;
    if (!curRoom || usedRooms.has(curRoom.room)) continue;

    const c = constraintsById.get(b.bookingId);
    const check = checkHardSuitability(curRoom, b, c, overrides, { relaxSoftCommentHardness: true });
    if (check.ok) {
      assignment.set(b.bookingId, curRoom.room);
      usedRooms.add(curRoom.room);
      lockedBookings.add(b.bookingId);
    } else {
      forcedMoveReasons.set(b.bookingId, `Current room ${curRoom.room} invalid: ${check.reason}`);
    }
  }

  // 3) Sort remaining bookings by tightness / priority:
  //    waiting > forced-move checked_in > step_free > requiredRoom/Floor > family > group-linked > earliest arrival > double > single
  const unplaced = activeBookings.filter((b) => !lockedBookings.has(b.bookingId));
  unplaced.sort((a, b) => {
    const urgency = (bk, c) => {
      if (bk.status === 'waiting') return 0;
      if (bk.status === 'checked_in' && c.mustStepFree) return 0;
      // Reserve uniquely constrained rooms (e.g. room 105 = only step-free family room) before non-step-free moves!
      if (c.mustStepFree && bk.roomType === 'family') return 1;
      if (bk.status === 'checked_in') return 2; // needs forced relocation ASAP
      return 3;
    };
    const ca = constraintsById.get(a.bookingId);
    const cb = constraintsById.get(b.bookingId);
    const ua = urgency(a, ca);
    const ub = urgency(b, cb);
    if (ua !== ub) return ua - ub;
    const tightness = (bk, c) =>
      (c.mustStepFree ? 100 : 0) +
      (c.requiredRooms.length > 0 ? 80 : 0) +
      (c.requiredFloors.length > 0 ? 50 : 0) +
      (ROOM_TYPE_RANK[bk.roomType] ?? 1) * 15 +
      (c.adjacentTo.length + c.sameFloorAs.length > 0 ? 12 : 0) +
      (c.excludedFloors.length + c.excludedRooms.length) * 5;
    const ta = tightness(a, ca);
    const tb = tightness(b, cb);
    if (ta !== tb) return tb - ta;

    const arrA = a.arrivalOverrideMinutes ?? a.arrivalMinutes ?? 9999;
    const arrB = b.arrivalOverrideMinutes ?? b.arrivalMinutes ?? 9999;
    return arrA - arrB;
  });

  // Track rooms currently pre-assigned to expected bookings (so forced moves avoid stealing them!)
  const preAssignedOwner = new Map();
  for (const b of activeBookings) {
    if (b.status === 'expected' && b.room !== null) {
      preAssignedOwner.set(b.room, b.bookingId);
    }
  }

  // Helper to evaluate a room for a booking
  const evalRoom = (b, r, relaxed = false) => {
    const c = constraintsById.get(b.bookingId);
    const check = checkHardSuitability(r, b, c, overrides, { relaxSoftCommentHardness: relaxed });
    if (!check.ok) return null;
    // Do not assign an unarrived/waiting booking to a room currently occupied by someone else!
    if (r.occupiedBy && r.occupiedBy !== b.bookingId) return null;
    const isCurrentlyOccupying = b.status === 'checked_in' && (stayingRoomByBooking.get(b.bookingId) === r.room);
    const preOwner = preAssignedOwner.get(r.room);
    return scoreSinglePlacement(b, r, c, overrides, {
      noisyRoomsSet,
      noisyFloorsSet,
      isCurrentlyOccupying,
      nowMin,
      currentAssignedRoom: b.room,
      preAssignedToOther: Boolean(preOwner && preOwner !== b.bookingId),
    });
  };

  // Greedy pass 1 (strict comment hard constraints), then pass 2 (relax soft comment constraints only if needed)
  const stillUnplaced = [];
  for (const b of unplaced) {
    let bestRoom = null;
    let bestScore = -Infinity;
    for (const r of rooms) {
      if (usedRooms.has(r.room)) continue;
      const sc = evalRoom(b, r, false);
      if (sc !== null && sc > bestScore) {
        bestScore = sc;
        bestRoom = r;
      }
    }
    if (bestRoom) {
      assignment.set(b.bookingId, bestRoom.room);
      usedRooms.add(bestRoom.room);
    } else {
      stillUnplaced.push(b);
    }
  }

  // Pass 2: if a booking couldn't fit with strict comment constraints, try a 1-swap / eviction of a lower-priority unlocked booking first!
  const finalUnplaced = [];
  for (const b of stillUnplaced) {
    let solved = false;
    // Try swapping out an already-assigned unlocked booking so `b` gets a valid strict room
    for (const r of rooms) {
      const cB = constraintsById.get(b.bookingId);
      if (!checkHardSuitability(r, b, cB, overrides, { relaxSoftCommentHardness: false }).ok) continue;
      if (r.occupiedBy && r.occupiedBy !== b.bookingId) continue;

      const occupantId = Array.from(assignment.entries()).find(([, rn]) => rn === r.room)?.[0];
      if (!occupantId || lockedBookings.has(occupantId)) continue;
      const occ = activeBookings.find((x) => x.bookingId === occupantId);
      if (!occ) continue;

      // Find an alternate free room for `occ`
      let altRoom = null;
      let altBest = -Infinity;
      for (const r2 of rooms) {
        if (usedRooms.has(r2.room) || r2.room === r.room) continue;
        const sc = evalRoom(occ, r2, false);
        if (sc !== null && sc > altBest) {
          altBest = sc;
          altRoom = r2;
        }
      }
      if (altRoom) {
        assignment.set(occupantId, altRoom.room);
        assignment.set(b.bookingId, r.room);
        usedRooms.add(altRoom.room);
        solved = true;
        break;
      }
    }

    if (solved) continue;

    // Fallback: relax comment-only hard rules (still NEVER relaxes step_free, room size, or blocked floors/rooms!)
    let bestRoom = null;
    let bestScore = -Infinity;
    for (const r of rooms) {
      if (usedRooms.has(r.room)) continue;
      const sc = evalRoom(b, r, true);
      if (sc !== null && sc > bestScore) {
        bestScore = sc;
        bestRoom = r;
      }
    }
    if (bestRoom) {
      assignment.set(b.bookingId, bestRoom.room);
      usedRooms.add(bestRoom.room);
    } else {
      finalUnplaced.push({ bookingId: b.bookingId, reason: 'no_suitable_free_room' });
    }
  }

  // 4) Local search optimization (1-moves and 2-swaps) across unlocked bookings to optimize total objective + groups!
  const adjustable = activeBookings.filter((b) => !lockedBookings.has(b.bookingId) && assignment.has(b.bookingId));
  const totalObjective = () => {
    let total = 0;
    for (const b of activeBookings) {
      const rNum = assignment.get(b.bookingId);
      if (rNum === undefined) continue;
      const r = roomsMap.get(rNum);
      const c = constraintsById.get(b.bookingId);
      const isCur = b.status === 'checked_in' && stayingRoomByBooking.get(b.bookingId) === rNum;
      total += scoreSinglePlacement(b, r, c, overrides, {
        noisyRoomsSet,
        noisyFloorsSet,
        isCurrentlyOccupying: isCur,
        nowMin,
        currentAssignedRoom: b.room,
        preAssignedToOther: Boolean(preAssignedOwner.get(rNum) && preAssignedOwner.get(rNum) !== b.bookingId),
      });
    }
    total += scorePairBonus(assignment, roomsMap, pairConstraints, activeBookings, constraintsById, noisyRoomsSet);
    return total;
  };

  if (adjustable.length > 0) {
    let bestObj = totalObjective();
    for (let pass = 0; pass < 6; pass++) {
      let improved = false;

      // Try 1-moves into empty valid rooms
      for (const b of adjustable) {
        const curRoom = assignment.get(b.bookingId);
        const c = constraintsById.get(b.bookingId);
        for (const r of rooms) {
          if (r.room === curRoom) continue;
          if (usedRooms.has(r.room)) continue;
          if (r.occupiedBy && r.occupiedBy !== b.bookingId) continue;
          const strictOk = checkHardSuitability(r, b, c, overrides, { relaxSoftCommentHardness: false }).ok;
          const curStrictOk = checkHardSuitability(roomsMap.get(curRoom), b, c, overrides, { relaxSoftCommentHardness: false }).ok;
          if (curStrictOk && !strictOk) continue;
          if (!checkHardSuitability(r, b, c, overrides, { relaxSoftCommentHardness: true }).ok) continue;

          assignment.set(b.bookingId, r.room);
          const candidateObj = totalObjective();
          if (candidateObj > bestObj + 1) {
            usedRooms.delete(curRoom);
            usedRooms.add(r.room);
            bestObj = candidateObj;
            improved = true;
            break;
          }
          assignment.set(b.bookingId, curRoom);
        }
      }

      // Try 2-swaps between pairs of unlocked bookings
      for (let i = 0; i < adjustable.length; i++) {
        for (let j = i + 1; j < adjustable.length; j++) {
          const ba = adjustable[i];
          const bb = adjustable[j];
          const raNum = assignment.get(ba.bookingId);
          const rbNum = assignment.get(bb.bookingId);
          const ra = roomsMap.get(raNum);
          const rb = roomsMap.get(rbNum);
          if (!ra || !rb) continue;

          const ca = constraintsById.get(ba.bookingId);
          const cb = constraintsById.get(bb.bookingId);
          if (rb.occupiedBy && rb.occupiedBy !== ba.bookingId) continue;
          if (ra.occupiedBy && ra.occupiedBy !== bb.bookingId) continue;

          const okA = checkHardSuitability(rb, ba, ca, overrides, { relaxSoftCommentHardness: true }).ok;
          const okB = checkHardSuitability(ra, bb, cb, overrides, { relaxSoftCommentHardness: true }).ok;
          if (!okA || !okB) continue;

          assignment.set(ba.bookingId, rbNum);
          assignment.set(bb.bookingId, raNum);
          const candidateObj = totalObjective();
          if (candidateObj > bestObj + 1) {
            bestObj = candidateObj;
            improved = true;
          } else {
            assignment.set(ba.bookingId, raNum);
            assignment.set(bb.bookingId, rbNum);
          }
        }
      }

      if (!improved) break;
    }
  }

  // Build forcedMoves and roomDemand metadata
  const forcedMoves = [];
  const roomDemand = new Map();
  for (const b of activeBookings) {
    const targetRoom = assignment.get(b.bookingId);
    if (targetRoom === undefined) continue;
    const prevRoom = stayingRoomByBooking.get(b.bookingId) ?? null;
    if (b.status === 'checked_in' && prevRoom !== null && prevRoom !== targetRoom) {
      forcedMoves.push({
        bookingId: b.bookingId,
        fromRoom: prevRoom,
        toRoom: targetRoom,
        reason: forcedMoveReasons.get(b.bookingId) ?? 'Forced move by constraint/override',
      });
    }
    if (b.status !== 'checked_in') {
      roomDemand.set(targetRoom, {
        bookingId: b.bookingId,
        arrivalMinutes: b.arrivalOverrideMinutes ?? b.arrivalMinutes,
        isWaiting: b.status === 'waiting',
        urgent: b.status === 'waiting',
        stepFree: Boolean(b.stepFree || constraintsById.get(b.bookingId)?.mustStepFree),
      });
    }
  }

  return {
    assignments: assignment,
    unassigned: finalUnplaced,
    forcedMoves,
    roomDemand,
    forcedMoveReasons,
    constraintsById,
  };
}
