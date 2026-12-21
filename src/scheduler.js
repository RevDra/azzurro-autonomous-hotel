import { isRoomBlockedForAll } from './solver.js';

/**
 * Select dirty unoccupied rooms to start cleaning now (respects maxCleaners, defaults to 2).
 */
export function selectCleanJobs(state, overrides, plan, { isOnCooldown = () => false } = {}) {
  if (overrides.pauseClean) return [];
  const maxCleaners = Number.isFinite(overrides.maxCleaners) ? Math.max(0, overrides.maxCleaners) : 2;

  // Count active cleanings from both our tracking and live /rooms.cleaner_inside
  const busyRooms = new Set();
  for (const rNum of state.activeCleanings.keys()) busyRooms.add(rNum);
  for (const r of state.rooms.values()) {
    if (r.cleanerInside) busyRooms.add(r.room);
  }

  const freeSlots = maxCleaners - busyRooms.size;
  if (freeSlots <= 0) return [];

  const nowMin = state.hotelTimeMinutes ?? 0;

  // Count clean free rooms per class so we prioritize scarce types (floor 1 & family!)
  let cleanFloor1 = 0;
  let cleanFamily = 0;
  let cleanDouble = 0;
  for (const r of state.rooms.values()) {
    if (!r.clean || r.occupiedBy || isRoomBlockedForAll(r, overrides)) continue;
    if (r.floor === 1) cleanFloor1++;
    if (r.type === 'family') cleanFamily++;
    if (r.type === 'double') cleanDouble++;
  }

  // Check if any waiting guest currently has NO clean room available
  const waitingBookings = Array.from(state.bookings.values()).filter((b) => b.status === 'waiting');

  const candidates = [];
  for (const r of state.rooms.values()) {
    if (r.clean) continue;
    if (r.occupiedBy) continue; // CRITICAL RULE: never send cleaner into occupied room!
    if (r.cleanerInside || busyRooms.has(r.room)) continue;
    if (overrides.blockCleaningRooms?.includes(r.room)) continue;
    if (overrides.blockCleaningFloors?.includes(r.floor)) continue;
    if (isOnCooldown(`clean:${r.room}`)) continue;

    // Only skip cleaning if explicitly forbidden for cleaning (do NOT skip vacated rooms that need to be empty AND clean!)
    const isVacated = overrides.vacateRooms?.includes(r.room) || overrides.vacateFloors?.includes(r.floor);
    const isBlockedOnly = (overrides.blockedRooms?.includes(r.room) || overrides.blockedFloors?.includes(r.floor)) && !isVacated;
    if (isBlockedOnly) continue;

    // Check if any checked_in booking still claims this room (extra defense in depth!)
    const claimedByStaying = Array.from(state.bookings.values()).some(
      (b) => b.status === 'checked_in' && b.room === r.room
    );
    if (claimedByStaying) continue;

    let priority = 0;
    const reasons = [];

    if (isVacated) {
      priority += 4000;
      reasons.push('vacated room — clean for notice/inspection');
    }

    const demand = plan?.roomDemand?.get(r.room);
    if (demand?.isWaiting) {
      priority += 10000;
      reasons.push(`waiting guest ${demand.bookingId}`);
    } else if (waitingBookings.length > 0) {
      // Could satisfy a waiting guest needing this floor/type
      const helpsWaiting = waitingBookings.some((w) => {
        const typeOk = (r.type === 'family') || (r.type === 'double' && w.roomType !== 'family') || (r.type === w.roomType);
        const stepOk = !w.stepFree || r.floor === 1;
        return typeOk && stepOk;
      });
      if (helpsWaiting) {
        priority += 6500;
        reasons.push('helps waiting guest');
      }
    }

    if (demand && !demand.isWaiting && demand.arrivalMinutes !== null) {
      const minsUntil = demand.arrivalMinutes - nowMin;
      if (minsUntil <= 45) {
        priority += 4500;
        reasons.push(`arrival in ${Math.round(minsUntil)}m`);
      } else if (minsUntil <= 90) {
        priority += 2200;
        reasons.push(`arrival in ${Math.round(minsUntil)}m`);
      } else if (minsUntil <= 180) {
        priority += 900;
        reasons.push(`upcoming arrival ${demand.bookingId}`);
      } else {
        priority += 250;
      }
    }

    // SLA urgency: must clean within 4 hours (240 min) of checkout!
    const dirtyAge = r.dirtySince !== null ? Math.max(0, nowMin - r.dirtySince) : 0;
    if (dirtyAge >= 180) {
      priority += 5000 + dirtyAge * 5;
      reasons.push(`SLA critical (${Math.round(dirtyAge)}m dirty)`);
    } else if (dirtyAge >= 120) {
      priority += 1500 + dirtyAge * 3;
      reasons.push(`SLA aging (${Math.round(dirtyAge)}m dirty)`);
    } else {
      priority += dirtyAge * 2;
    }

    // Scarcity bonus: keep step-free (floor 1) and family rooms ready
    if (r.floor === 1 && cleanFloor1 <= 1) {
      priority += 380;
      reasons.push('scarce floor 1');
    } else if (r.floor === 1) {
      priority += 120;
    }
    if (r.type === 'family' && cleanFamily === 0) {
      priority += 350;
      reasons.push('no clean family room');
    }
    if (r.type === 'double' && cleanDouble <= 1) {
      priority += 180;
      reasons.push('scarce double');
    }

    candidates.push({ room: r.room, priority, reason: reasons.join(', ') || `dirty ${Math.round(dirtyAge)}m` });
  }

  candidates.sort((a, b) => b.priority - a.priority || a.room - b.room);
  return candidates.slice(0, freeSlots);
}

/**
 * Select the highest-priority pending repair job if the repair person is free.
 */
export function selectRepairJob(state, overrides, { isOnCooldown = () => false } = {}) {
  if (overrides.pauseRepair || overrides.repairAvailable === false) return null;
  if (state.activeRepair) return null;
  if (!state.repairQueue || state.repairQueue.length === 0) return null;

  const nowMin = state.hotelTimeMinutes ?? 0;

  const ranked = state.repairQueue
    .filter((j) => {
      const room = state.rooms.get(j.room);
      if (!room) return false;
      if (isOnCooldown(`repair:${j.room}`)) return false;
      // Don't dispatch into manually/notice blocked rooms unless urgent safety or explicitly unblocked?
      // Actually repair IS often why a room is broken, so only skip if cleaning/access explicitly blocked by unsafe evacuation
      return true;
    })
    .map((j) => {
      const room = state.rooms.get(j.room);
      const slaLeft = j.deadlineAt !== null ? j.deadlineAt - nowMin : 120;
      let priority = 0;
      if (j.urgent) priority += 5000;
      if (slaLeft <= 30) priority += 4000;
      else if (slaLeft <= 60) priority += 1800;
      priority += Math.max(0, 240 - slaLeft) * 10;
      if (room?.occupiedBy) priority += 300;
      return { ...j, priority };
    })
    .sort((a, b) => b.priority - a.priority || a.occurredAt - b.occurredAt);

  return ranked[0] ?? null;
}
