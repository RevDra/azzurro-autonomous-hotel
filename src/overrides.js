import fs from 'node:fs';

export function defaultOverrides() {
  return {
    blockedRooms: [],
    blockedFloors: [],
    blockCleaningRooms: [],
    blockCleaningFloors: [],
    vacateRooms: [],
    vacateFloors: [],
    vacateDeadline: null,
    noNewArrivalsFloors: [],
    noNewArrivalsRooms: [],
    outOfServiceElevator: false,
    noisyRooms: [],
    noisyFloors: [],
    maxCleaners: 2,
    repairAvailable: true,
    pauseAssign: false,
    pauseClean: false,
    pauseRepair: false,
    pauseReply: false,
    pinnedBookings: [],
    forceAssign: {},
    bookingConstraints: {},
    notes: '',
  };
}

function uniqueNums(arr) {
  return Array.from(new Set((arr ?? []).map(Number).filter((n) => Number.isFinite(n))));
}

function uniqueStrings(arr) {
  return Array.from(new Set((arr ?? []).map(String).filter(Boolean)));
}

export class OverridesManager {
  constructor(filePath) {
    this.filePath = filePath;
    this.lastMtimeMs = -1;
    this.manual = defaultOverrides();
  }

  loadIfChanged() {
    if (!fs.existsSync(this.filePath)) {
      this.manual = defaultOverrides();
      this.lastMtimeMs = -1;
      return this.manual;
    }
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.mtimeMs !== this.lastMtimeMs) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.manual = { ...defaultOverrides(), ...raw };
        this.lastMtimeMs = stat.mtimeMs;
      }
    } catch {
      // Keep last valid manual overrides if file is mid-edit
    }
    return this.manual;
  }

  saveManual(nextOverrides) {
    const merged = { ...defaultOverrides(), ...nextOverrides };
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
    this.manual = merged;
    try {
      this.lastMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = -1;
    }
    return this.manual;
  }

  patchManual(patch) {
    this.loadIfChanged();
    const cur = this.manual;
    const next = { ...cur };
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === 'forceAssign' || k === 'bookingConstraints') {
        next[k] = { ...(cur[k] ?? {}), ...(v ?? {}) };
      } else {
        next[k] = v;
      }
    }
    return this.saveManual(next);
  }

  /**
   * Merge auto-generated notice overrides (oldest -> newest) with manual overrides (highest precedence).
   * Automatically skips expired temporary notice overrides once `nowMinutes >= entry.expiresAtMinutes`.
   */
  getEffective(autoOverrides = [], nowMinutes = null) {
    this.loadIfChanged();
    const eff = defaultOverrides();

    for (const entry of autoOverrides) {
      if (!entry || entry.disabled || !entry.actions) continue;
      if (
        nowMinutes !== null &&
        Number.isFinite(entry.expiresAtMinutes) &&
        nowMinutes >= entry.expiresAtMinutes
      ) {
        continue;
      }
      const a = entry.actions;
      eff.blockedRooms = uniqueNums([...eff.blockedRooms, ...(a.blockedRooms ?? [])]);
      eff.blockedFloors = uniqueNums([...eff.blockedFloors, ...(a.blockedFloors ?? [])]);
      eff.blockCleaningRooms = uniqueNums([...eff.blockCleaningRooms, ...(a.blockCleaningRooms ?? [])]);
      eff.blockCleaningFloors = uniqueNums([...eff.blockCleaningFloors, ...(a.blockCleaningFloors ?? [])]);
      eff.vacateRooms = uniqueNums([...eff.vacateRooms, ...(a.vacateRooms ?? [])]);
      eff.vacateFloors = uniqueNums([...eff.vacateFloors, ...(a.vacateFloors ?? [])]);
      eff.noNewArrivalsFloors = uniqueNums([...eff.noNewArrivalsFloors, ...(a.noNewArrivalsFloors ?? [])]);
      eff.noNewArrivalsRooms = uniqueNums([...eff.noNewArrivalsRooms, ...(a.noNewArrivalsRooms ?? [])]);
      eff.noisyRooms = uniqueNums([...eff.noisyRooms, ...(a.noisyRooms ?? [])]);
      eff.noisyFloors = uniqueNums([...eff.noisyFloors, ...(a.noisyFloors ?? [])]);
      if (a.vacateDeadline !== null && a.vacateDeadline !== undefined) {
        eff.vacateDeadline = a.vacateDeadline;
      }
      if (typeof a.outOfServiceElevator === 'boolean') eff.outOfServiceElevator = a.outOfServiceElevator;
      if (Number.isFinite(a.maxCleaners)) eff.maxCleaners = a.maxCleaners;
      if (typeof a.repairAvailable === 'boolean') eff.repairAvailable = a.repairAvailable;
    }

    // Layer manual overrides on top (manual wins!)
    const m = this.manual;
    eff.blockedRooms = uniqueNums([...eff.blockedRooms, ...(m.blockedRooms ?? [])]);
    eff.blockedFloors = uniqueNums([...eff.blockedFloors, ...(m.blockedFloors ?? [])]);
    eff.blockCleaningRooms = uniqueNums([...eff.blockCleaningRooms, ...(m.blockCleaningRooms ?? [])]);
    eff.blockCleaningFloors = uniqueNums([...eff.blockCleaningFloors, ...(m.blockCleaningFloors ?? [])]);
    eff.vacateRooms = uniqueNums([...eff.vacateRooms, ...(m.vacateRooms ?? [])]);
    eff.vacateFloors = uniqueNums([...eff.vacateFloors, ...(m.vacateFloors ?? [])]);
    eff.noNewArrivalsFloors = uniqueNums([...eff.noNewArrivalsFloors, ...(m.noNewArrivalsFloors ?? [])]);
    eff.noNewArrivalsRooms = uniqueNums([...eff.noNewArrivalsRooms, ...(m.noNewArrivalsRooms ?? [])]);
    eff.noisyRooms = uniqueNums([...eff.noisyRooms, ...(m.noisyRooms ?? [])]);
    eff.noisyFloors = uniqueNums([...eff.noisyFloors, ...(m.noisyFloors ?? [])]);
    if (m.vacateDeadline !== null && m.vacateDeadline !== undefined) eff.vacateDeadline = m.vacateDeadline;
    if (typeof m.outOfServiceElevator === 'boolean' && m.outOfServiceElevator) eff.outOfServiceElevator = true;
    if (Number.isFinite(m.maxCleaners) && m.maxCleaners !== 2) eff.maxCleaners = m.maxCleaners;
    if (m.repairAvailable === false) eff.repairAvailable = false;
    eff.pauseAssign = Boolean(m.pauseAssign);
    eff.pauseClean = Boolean(m.pauseClean);
    eff.pauseRepair = Boolean(m.pauseRepair);
    eff.pauseReply = Boolean(m.pauseReply);
    eff.pinnedBookings = uniqueStrings(m.pinnedBookings);
    eff.forceAssign = m.forceAssign ?? {};
    eff.bookingConstraints = m.bookingConstraints ?? {};
    eff.notes = m.notes ?? '';

    return eff;
  }
}
