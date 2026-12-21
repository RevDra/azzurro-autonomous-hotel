import { extractDeadlineMinutes, extractTimesFromText } from './time.js';

export const ALL_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
];

const WORD_TO_FLOOR = {
  ground: 1,
  first: 1,
  '1st': 1,
  one: 1,
  '1': 1,
  second: 2,
  '2nd': 2,
  two: 2,
  '2': 2,
  third: 3,
  '3rd': 3,
  three: 3,
  '3': 3,
  fourth: 4,
  '4th': 4,
  four: 4,
  '4': 4,
  top: 4,
  highest: 4,
};

function uniqueNums(arr) {
  return Array.from(new Set(arr.filter((n) => Number.isFinite(n))));
}

function uniqueStrings(arr) {
  return Array.from(new Set(arr.map((s) => String(s).trim()).filter(Boolean)));
}

function normalizeName(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findMatchingGuestNames(fragment, knownBookings = []) {
  const cleaned = normalizeName(fragment);
  if (!cleaned) return [];
  const matches = [];
  for (const b of knownBookings) {
    const guestNorm = normalizeName(b.guest);
    const idNorm = normalizeName(b.bookingId);
    if (!guestNorm && !idNorm) continue;
    if (idNorm && cleaned.includes(idNorm)) {
      matches.push(b.bookingId);
      continue;
    }
    if (guestNorm && (cleaned.includes(guestNorm) || guestNorm === cleaned)) {
      matches.push(b.guest);
      continue;
    }
    // Try matching distinctive surname (>= 3 chars) or first+last
    const parts = guestNorm.split(' ').filter((p) => p.length >= 3);
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      const first = parts[0];
      if (new RegExp(`\\b${first}\\b`).test(cleaned) || new RegExp(`\\b${last}\\b`).test(cleaned)) {
        matches.push(b.guest);
      }
    }
  }
  return uniqueStrings(matches);
}

/**
 * Deterministically extract structured room constraints from a booking comment.
 */
export function parseBookingComment(comment, { knownBookings = [], validRooms = null, selfBookingId = null } = {}) {
  const c = {
    mustStepFree: false,
    preferLowFloor: false,
    preferHighFloor: false,
    requiredFloors: [],
    preferredFloors: [],
    excludedFloors: [],
    requiredRooms: [],
    preferredRooms: [],
    excludedRooms: [],
    quiet: false,
    awayFromLift: false,
    nearLift: false,
    awayFromChildren: false,
    awayFromStreet: false,
    preferRoomType: null,
    upgradeRoom: false,
    sameFloorAs: [],
    adjacentTo: [],
    awayFromGuests: [],
    earlyCheckin: false,
    lateArrival: false,
    arrivalTimeMinutes: null,
    notes: [],
  };

  if (!comment || !String(comment).trim()) return c;
  const text = String(comment).trim();
  const lower = text.toLowerCase();
  const isValidRoom = (num) => {
    if (!Number.isFinite(num)) return false;
    if (validRooms && validRooms.size > 0) return validRooms.has(num);
    return /^[1-4]0[1-5]$/.test(String(num));
  };

  // Negated mobility / step-free mention check
  const stepFreeNegated = /\b(?:no longer need|don'?t need|do not need|not requiring|no need for)\s+(?:a\s+)?(?:step[- ]?free|ground floor|floor 1|accessible)/i.test(lower);
  if (!stepFreeNegated) {
    if (/\b(?:step[- ]?free|wheelchair|mobility|crutch(?:es)?|walker|zimmer|scooter|cane|broken (?:leg|foot|ankle|hip|knee)|sprained ankle|bad (?:knees?|back|hip|legs?)|knee (?:surgery|replacement|injury)|hip replacement|cannot (?:do|use|manage|climb) stairs|can'?t (?:do|use|manage|climb) stairs|no stairs|unable to (?:use|climb) stairs|difficulty with stairs|stairs are (?:a problem|hard|difficult)|stroller|pram|buggy|pushchair)\b/i.test(lower)) {
      c.mustStepFree = true;
      c.requiredFloors.push(1);
      c.notes.push('step-free / floor 1');
    }
  }

  // Elderly/less mobile: prefer low floor (floor 1 if possible)
  if (/\b(?:elderly|senior|grandma|grandmother|grandpa|grandfather|older guest|heavy luggage|big suitcases?|lots of luggage|pregnant|heavily pregnant)\b/i.test(lower)) {
    c.preferLowFloor = true;
    c.preferredFloors.push(1);
    c.notes.push('prefer low floor / floor 1');
  }

  // Explicit ground floor negation vs preference/requirement
  const negateGround = /\b(?:not|no|avoid|never|hate|don'?t|do not|anything except|except|away from)\s+(?:(?:put|place|assign|book|give)\s+(?:me|us)\s+(?:on|in)\s+|want\s+(?:to be\s+)?(?:on\s+)?)?(?:the\s+)?(?:ground|first|1st|lowest|bottom)\s*floor\b/i.test(lower) ||
    /\b(?:not|no|avoid|never|hate|don'?t|do not|except|away from)\s+(?:(?:put|place|assign|book|give)\s+(?:me|us)\s+(?:on|in)\s+|want\s+(?:to be\s+)?(?:on\s+)?)?floor\s*1\b/i.test(lower);
  if (negateGround) {
    c.excludedFloors.push(1);
    c.notes.push('avoid floor 1');
  } else if (/\b(?:ground|lowest|bottom)\s*floor\b|\b(?:downstairs|no stairs)\b/i.test(lower)) {
    c.requiredFloors.push(1);
    c.notes.push('ground floor (floor 1)');
  }

  // Negated top floor vs preference/requirement
  const negateTop = /\b(?:not|no|avoid|never|hate|don'?t|do not|anything except|except|away from)\s+(?:(?:put|place|assign|book|give)\s+(?:me|us)\s+(?:on|in)\s+|want\s+(?:to be\s+)?(?:on\s+)?)?(?:the\s+)?(?:top|highest|4th|fourth)\s*floor\b/i.test(lower) ||
    /\b(?:not|no|avoid|never|hate|don'?t|do not|except|away from)\s+(?:(?:put|place|assign|book|give)\s+(?:me|us)\s+(?:on|in)\s+|want\s+(?:to be\s+)?(?:on\s+)?)?floor\s*4\b/i.test(lower);
  if (negateTop) {
    c.excludedFloors.push(4);
    c.notes.push('avoid floor 4');
  } else if (/\b(?:top|highest)\s*floor\b/i.test(lower)) {
    c.preferHighFloor = true;
    c.preferredFloors.push(4);
    c.notes.push('prefer top floor (4)');
  }

  // High / upper / low / lower floor preferences
  if (/\b(?:high(?:er)?|upper)\s*floor\b|\b(?:higher up|up high|above the (?:street|noise|road))\b/i.test(lower)) {
    c.preferHighFloor = true;
    c.preferredFloors.push(4, 3);
    c.notes.push('prefer high floor');
  }
  if (/\b(?:low(?:er)?)\s*floor\b/i.test(lower) && !negateGround) {
    c.preferLowFloor = true;
    c.preferredFloors.push(1, 2);
    c.notes.push('prefer low floor');
  }

  // Explicit excluded floors: "avoid floor 2", "not on the 3rd floor", "don't put me on floor 4"
  for (const m of lower.matchAll(/\b(?:not|no|avoid|never|don'?t|do not|anything except|except|hate|dislike|without)\s+(?:(?:put|place|assign|book|give)\s+(?:me|us)\s+(?:on|in)\s+|want\s+(?:to be\s+)?(?:on\s+)?)?(?:on\s+)?(?:the\s+)?(?:floor\s*([1-4])|(ground|first|second|third|fourth|1st|2nd|3rd|4th|top)\s*floor)\b/g)) {
    const f = m[1] ? Number(m[1]) : WORD_TO_FLOOR[m[2]];
    if (f) {
      c.excludedFloors.push(f);
      c.notes.push(`avoid floor ${f}`);
    }
  }

  // Range floors: "floor 3 or higher", "floor 3 or above", "3rd floor or higher", "floor 3+", "floor 2 or lower", "floor 2 or below"
  for (const m of lower.matchAll(/\b(?:floor\s*([1-4])|(ground|first|second|third|fourth|1st|2nd|3rd|4th)\s*floor)\s*(?:or\s+(higher|above|up|more)|and\s+(?:up|above|higher)|\+|or\s+(lower|below|down|less)|and\s+(?:below|lower|down))/g)) {
    const f = m[1] ? Number(m[1]) : WORD_TO_FLOOR[m[2]];
    if (!f) continue;
    const isUp = Boolean(m[3]) || m[0].includes('+') || /\band\s+(?:up|above|higher)\b/.test(m[0]);
    if (isUp) {
      for (let x = f; x <= 4; x++) c.requiredFloors.push(x);
      for (let x = 1; x < f; x++) c.excludedFloors.push(x);
      c.preferHighFloor = true;
      c.notes.push(`floor ${f} or higher`);
    } else {
      for (let x = 1; x <= f; x++) c.requiredFloors.push(x);
      for (let x = f + 1; x <= 4; x++) c.excludedFloors.push(x);
      c.preferLowFloor = true;
      c.notes.push(`floor ${f} or lower`);
    }
  }

  // Explicit required/preferred floors: "floor 3", "3rd floor", "on floor 2", "second floor please"
  for (const m of lower.matchAll(/\b(?:floor\s*([1-4])|(first|second|third|fourth|1st|2nd|3rd|4th)\s*floor)\b/g)) {
    const idx = m.index ?? 0;
    const full = m[0];
    const suffix = lower.slice(idx + full.length, idx + full.length + 18);
    // Skip if already handled by range regex ("floor 3 or higher", "floor 2 or lower", "floor 3+")
    if (/^\s*(?:or\s+(?:higher|above|up|more|lower|below|down|less)|and\s+(?:up|above|higher|below|lower|down)|\+)/.test(suffix)) {
      continue;
    }
    const prefix = lower.slice(Math.max(0, idx - 32), idx);
    const f = m[1] ? Number(m[1]) : WORD_TO_FLOOR[m[2]];
    if (!f || c.excludedFloors.includes(f)) continue;
    // Skip if preceded by negation or "not/avoid/except"
    if (/\b(?:not|no|avoid|except|never|hate|don'?t want|do not want|away from)\b/.test(prefix)) {
      c.excludedFloors.push(f);
      continue;
    }
    // Skip if talking about a friend/someone else ("John is on floor 2" handled by same-floor)
    if (/\b(?:prefer|ideally|if possible|would like|love to be|hopefully)\b/.test(prefix)) {
      c.preferredFloors.push(f);
      c.notes.push(`prefer floor ${f}`);
    } else if (/\b(?:must|need|require|only|has to be|needs to be|please|on the|on)\b/.test(prefix) || prefix.trim() === '') {
      c.requiredFloors.push(f);
      c.notes.push(`floor ${f}`);
    } else {
      c.preferredFloors.push(f);
      c.notes.push(`prefer floor ${f}`);
    }
  }

  // Above / below floor X (handles negations like "nothing above the second floor" -> floors 1..2!)
  const aboveMatch = lower.match(/\b((?:nothing|not|no|never|avoid|don'?t put (?:me|us)|cannot be|can'?t be)\s+)?(?:above|higher than)\s+(?:the\s+)?(?:floor\s*([1-4])|(ground|first|second|third|fourth|1st|2nd|3rd|4th)\s*floor)\b/);
  if (aboveMatch) {
    const isNegated = Boolean(aboveMatch[1]);
    const f = aboveMatch[2] ? Number(aboveMatch[2]) : WORD_TO_FLOOR[aboveMatch[3]];
    if (f) {
      if (isNegated) {
        // "nothing above the second floor" => exclude 3..4, require 1..2!
        for (let x = f + 1; x <= 4; x++) c.excludedFloors.push(x);
        for (let x = 1; x <= f; x++) c.requiredFloors.push(x);
        c.preferLowFloor = true;
        c.notes.push(`floor ${f} or lower (no above ${f})`);
      } else {
        for (let x = 1; x <= f; x++) c.excludedFloors.push(x);
        c.notes.push(`above floor ${f}`);
      }
    }
  }
  const belowMatch = lower.match(/\b((?:nothing|not|no|never|avoid|don'?t put (?:me|us)|cannot be|can'?t be)\s+)?(?:below|lower than)\s+(?:the\s+)?(?:floor\s*([1-4])|(ground|first|second|third|fourth|1st|2nd|3rd|4th|top)\s*floor)\b/);
  if (belowMatch) {
    const isNegated = Boolean(belowMatch[1]);
    const f = belowMatch[2] ? Number(belowMatch[2]) : WORD_TO_FLOOR[belowMatch[3]];
    if (f) {
      if (isNegated) {
        // "nothing below the third floor" => exclude 1..2, require 3..4!
        for (let x = 1; x < f; x++) c.excludedFloors.push(x);
        for (let x = f; x <= 4; x++) c.requiredFloors.push(x);
        c.preferHighFloor = true;
        c.notes.push(`floor ${f} or higher (no below ${f})`);
      } else {
        for (let x = f; x <= 4; x++) c.excludedFloors.push(x);
        c.notes.push(`below floor ${f}`);
      }
    }
  }

  // Explicit room numbers: "room 304", "not 201", "avoid room 105", "same room 203"
  for (const m of lower.matchAll(/\b(?:(not|no|avoid|never|except|away from|don'?t want|do not want|hate)\s+)?(?:room\s*)?([1-4]0[1-5])\b/g)) {
    const neg = Boolean(m[1]);
    const roomNum = Number(m[2]);
    if (!isValidRoom(roomNum)) continue;
    const idx = m.index ?? 0;
    const prefix = lower.slice(Math.max(0, idx - 28), idx);
    if (neg || /\b(?:not|no|avoid|except|away from|don'?t|do not|next to)\s+$/.test(prefix)) {
      if (/\b(?:next to|near|beside|close to)\s+$/.test(prefix) && !neg) {
        // Handled separately as room proximity? Prefer same floor
        c.preferredFloors.push(Math.floor(roomNum / 100));
        c.notes.push(`near room ${roomNum}`);
      } else {
        c.excludedRooms.push(roomNum);
        c.notes.push(`avoid room ${roomNum}`);
      }
    } else if (/\b(?:prefer|ideally|if possible|would like|love)\b/.test(prefix)) {
      c.preferredRooms.push(roomNum);
      c.notes.push(`prefer room ${roomNum}`);
    } else {
      c.requiredRooms.push(roomNum);
      c.notes.push(`room ${roomNum}`);
    }
  }

  // Quiet / light sleeper / migraine / work calls / early sleeper
  if (/\b(?:quiet|peaceful|silent|light sleeper|sensitive to noise|migraine|headache|noise sensitive|rest|recovering|early (?:night|start|flight|meeting|shift)|night shift|sleep(?:ing)? during the day|day sleeper|study|studying|exam|work call|zoom|video call|conference call|remote work|away from (?:the )?(?:noise|road|street|traffic|bar|pub|party|lobby|reception|bustle))\b/i.test(lower)) {
    c.quiet = true;
    c.notes.push('quiet room');
  }
  if (/\b(?:away from (?:the )?(?:street|road|traffic|front|ground)|street noise|traffic noise)\b/i.test(lower)) {
    c.awayFromStreet = true;
    c.quiet = true;
    c.preferHighFloor = true;
    c.excludedFloors.push(1);
    c.notes.push('away from street');
  }

  // Lift / elevator proximity
  if (/\b(?:away from|far from|not (?:near|next to|by)|avoid)\s+(?:the\s+)?(?:lift|elevator|stairs?|stairwell|lobby|reception)\b/i.test(lower)) {
    c.awayFromLift = true;
    c.quiet = true;
    c.notes.push('away from lift/stairs');
  } else if (/\b(?:near|close to|next to|by)\s+(?:the\s+)?(?:lift|elevator)\b/i.test(lower)) {
    c.nearLift = true;
    c.notes.push('near lift');
  }

  // Away from children / families
  if (/\b(?:away from|not (?:near|next to)|no|avoid)\s+(?:the\s+)?(?:kids|children|families|family rooms?|toddlers?|babies|noisy guests)\b/i.test(lower)) {
    c.awayFromChildren = true;
    c.quiet = true;
    c.notes.push('away from families/kids');
  }

  // Bigger room / bigger bed / extra guest joining / cot / crib / extra bed / kids
  if (/\b(?:family room|bigger (?:room|bed|space|than)|larger (?:room|bed|space|than)|double bed|king bed|queen bed|upgrade|extra bed|extra guest|extra person|joining (?:me|us)|second guest|two of us|2 of us|rollaway|cot|crib|bunk|baby bed|toddler|two beds?|twin beds?|spacious|lots of space|more space|with (?:our|my|\d+|two|three) (?:kids|children))\b/i.test(lower)) {
    if (/\b(?:family room|cot|crib|bunk|extra bed|two kids|three kids|2 kids|3 kids|2 children|3 children)\b/i.test(lower)) {
      c.preferRoomType = 'family';
      c.upgradeRoom = true;
      c.notes.push('prefer family room');
    } else if (!c.preferRoomType) {
      c.preferRoomType = 'double';
      c.upgradeRoom = true;
      c.notes.push('upgrade / larger room');
    }
  }

  // Group / together / adjacent / same floor / away from another guest
  const others = knownBookings.filter((b) => b.bookingId !== selfBookingId && b.status !== 'cancelled' && b.status !== 'checked_out');
  const adjacentPatterns = [
    /\b(?:next to|next door to|beside|adjacent to|adjoining|connecting (?:to|with)|right next to)\s+([^.,;!\n]{2,50})/gi,
  ];
  for (const pat of adjacentPatterns) {
    for (const m of text.matchAll(pat)) {
      const names = findMatchingGuestNames(m[1], others);
      if (names.length > 0) {
        c.adjacentTo.push(...names);
        c.sameFloorAs.push(...names);
        c.notes.push(`adjacent to ${names.join(', ')}`);
      }
    }
  }

  const sameFloorPatterns = [
    /\b(?:same floor as|near|close to|together with|travell?ing with|staying with|with my (?:friend|colleague|sister|brother|mum|mom|dad|mother|father|partner|wife|husband|family|group)|part of .* group with|joining|booked with|group with)\s+([^.,;!\n]{2,60})/gi,
  ];
  for (const pat of sameFloorPatterns) {
    for (const m of text.matchAll(pat)) {
      const frag = m[1];
      if (/\b(?:lift|elevator|stairs?|window|reception|lobby|exit|garden|park)\b/i.test(frag)) continue;
      const names = findMatchingGuestNames(frag, others);
      if (names.length > 0) {
        c.sameFloorAs.push(...names);
        c.notes.push(`same floor as ${names.join(', ')}`);
      }
    }
  }

  const awayPatterns = [
    /\b(?:away from|not next to|not near|far from)\s+([^.,;!\n]{2,50})/gi,
  ];
  for (const pat of awayPatterns) {
    for (const m of text.matchAll(pat)) {
      const names = findMatchingGuestNames(m[1], others);
      if (names.length > 0) {
        c.awayFromGuests.push(...names);
        c.notes.push(`away from ${names.join(', ')}`);
      }
    }
  }

  // Also check if comment mentions a specific other guest name directly with "group"/"together"/"same floor"
  if (/\b(?:same floor|next door|adjacent|connecting|together|travell?ing with|booked with|friend|colleague)\b/i.test(lower)) {
    const directNames = findMatchingGuestNames(text, others);
    if (directNames.length > 0 && c.sameFloorAs.length === 0) {
      c.sameFloorAs.push(...directNames);
      if (/\b(?:next door|adjacent|connecting|next to)\b/i.test(lower)) {
        c.adjacentTo.push(...directNames);
      }
      c.notes.push(`group with ${directNames.join(', ')}`);
    }
  }

  // Check-in timing notes inside booking comment
  if (/\b(?:late arrival|arriving late|late check[- ]?in|flight lands late|delayed)\b/i.test(lower)) {
    c.lateArrival = true;
    const times = extractTimesFromText(text);
    if (times.length > 0) c.arrivalTimeMinutes = times[times.length - 1].minutes;
    c.notes.push('late arrival noted');
  }
  if (/\b(?:early check[- ]?in|arriving early|early arrival|drop bags? early)\b/i.test(lower)) {
    c.earlyCheckin = true;
    const times = extractTimesFromText(text);
    if (times.length > 0) c.arrivalTimeMinutes = times[0].minutes;
    c.notes.push('early check-in noted');
  }

  // Deduplicate & resolve conflicts cleanly (hard step-free beats excluded floor 1!)
  c.requiredFloors = uniqueNums(c.requiredFloors);
  c.preferredFloors = uniqueNums(c.preferredFloors);
  c.excludedFloors = uniqueNums(c.excludedFloors).filter((f) => !(c.mustStepFree && f === 1));
  if (c.mustStepFree) {
    c.requiredFloors = uniqueNums([...c.requiredFloors.filter((f) => f === 1), 1]);
  }
  c.requiredRooms = uniqueNums(c.requiredRooms);
  c.preferredRooms = uniqueNums(c.preferredRooms);
  c.excludedRooms = uniqueNums(c.excludedRooms);
  c.sameFloorAs = uniqueStrings(c.sameFloorAs);
  c.adjacentTo = uniqueStrings(c.adjacentTo);
  c.awayFromGuests = uniqueStrings(c.awayFromGuests);
  c.notes = uniqueStrings(c.notes);

  return c;
}

/**
 * Resolve guest references in booking constraints to matching booking IDs.
 */
export function resolveConstraintBookingIds(refs, bookingsMap, selfBookingId) {
  const ids = new Set();
  for (const ref of refs ?? []) {
    const refNorm = normalizeName(ref);
    if (!refNorm) continue;
    for (const [id, b] of bookingsMap.entries()) {
      if (id === selfBookingId || b.status === 'cancelled' || b.status === 'checked_out') continue;
      if (normalizeName(id) === refNorm) {
        ids.add(id);
        continue;
      }
      const gNorm = normalizeName(b.guest);
      if (gNorm && (gNorm === refNorm || gNorm.includes(refNorm) || refNorm.includes(gNorm))) {
        ids.add(id);
      }
    }
  }
  return Array.from(ids);
}

/**
 * Deterministic check: does text promise a refund / money back / discount / comp?
 */
export function hasRefundPromise(text) {
  if (!text) return false;
  const sentences = String(text).split(/(?<=[.!?])\s+/);
  for (const s of sentences) {
    const lower = s.toLowerCase();
    // Safe explicit refusal / escalation sentences
    if (/\b(?:cannot|can'?t|unable to|not able to|not authorised|not authorized|only a manager can|only our manager can|manager will decide|manager will review|manager handles|cannot promise|cannot approve|cannot offer|cannot guarantee|no promise)\b/.test(lower)) {
      continue;
    }
    if (/\b(?:we will|we'll|i will|i'll|you will|you'll|happy to|glad to|we can|i can|we have|i have|we're going to|approved|granted|guaranteed|confirmed|definitely)\b[^.!?]{0,50}\b(?:refund|money back|reimburse|compensat|discount|waive|credit your|free night|comp(?:ed|ing)?|take (?:\w+ )?off (?:your|the) bill|partial refund|full refund|charge (?:you )?less)\b/.test(lower)) {
      return true;
    }
    if (/\b(?:your refund (?:is|has been) approved|refund approved|full refund issued|partial refund issued|discount applied)\b/.test(lower)) {
      return true;
    }
  }
  // Also check multilingual refund promises (ES/FR/DE/IT)
  const lowerAll = String(text ?? '').toLowerCase();
  if (/\b(?:reembolso aprobado|te devolveremos|le devolveremos|remboursement approuv|erstattung genehmigt|rimborso approvato)\b/.test(lowerAll)) {
    return true;
  }
  return false;
}

/**
 * Scrub any accidental refund/discount promises from generated reply text.
 */
export function scrubRefundPromises(text, { refundRequested = false, safetyIssue = false } = {}) {
  const safeRefundLine = 'Only a manager can approve any refund, discount, or compensation decision, so I have escalated your request to our manager for review.';
  const safeSafetyLine = 'Your safety is our top priority — I have immediately escalated this to our manager for urgent attention.';
  const out = String(text ?? '').trim();
  if (!out || hasRefundPromise(out)) {
    const parts = ['Thank you for letting us know.'];
    if (safetyIssue) parts.push(safeSafetyLine);
    if (refundRequested) parts.push(safeRefundLine);
    parts.push('Please let us know right away if there is anything else we can assist with.');
    return parts.join(' ');
  }
  return out;
}

function detectTopicsAndDetails(text, validRooms = null) {
  const lower = String(text ?? '').toLowerCase();
  const topics = new Set();
  const isValidRoom = (num) => {
    if (!Number.isFinite(num)) return false;
    if (validRooms && validRooms.size > 0) return validRooms.has(num);
    return /^[1-4]0[1-5]$/.test(String(num));
  };

  // Extract explicit room numbers mentioned
  const mentionedRooms = [];
  for (const m of lower.matchAll(/\b(?:room\s*)?([1-4]0[1-5])\b/g)) {
    const n = Number(m[1]);
    if (isValidRoom(n)) mentionedRooms.push(n);
  }

  // SAFETY: anything where someone could get hurt / emergency / security / medical / hazard
  const safetyNegated = /\b(?:no one|nobody|not|nothing) (?:is |was )?(?:hurt|injured|unsafe|in danger)\b|\b(?:not|no) (?:an )?emergency\b|\bno safety issue\b/.test(lower);
  const safetyPatterns = [
    /\b(?:fire|smoke|flames?|burning smell|smell(?:s|ing)? (?:like )?(?:gas|smoke|burning)|gas leak|carbon monoxide|co alarm)\b/,
    /\b(?:fuego|humo|olor a quemado|fuga de gas|gas|chispas|incendio|herid[oa]|sangre|ambulancia|emergencia|cerradura rota|vidrio roto|incendie|fum[ée]e|odeur de br[ûu]l[ée]|bless[ée]|feuer|rauch|brandgeruch|gasleck|verletzt|notfall|fumo|fuoco)\b/,
    /\b(?:spark(?:s|ing)?|electric(?:al)? shock|shocked|electrocut|exposed wire|live wire|short circuit|smoking socket|hot plug|outlet sparking|fuse box burning)\b/,
    /\b(?:hurt|injured|injury|bleed(?:ing)?|blood|cut my|cut myself|broke my|broken bone|sprain(?:ed)?|fell|fall(?:en|ing)?|slipp?(?:ed|ing|ery)|wet floor hazard|tripp?(?:ed|ing)? hazard|burn(?:ed|t)? myself|scald(?:ed|ing)?|boiling water)\b/,
    /\b(?:broken glass|shattered glass|glass everywhere|glass on the floor|sharp metal|loose handrail|broken handrail|balcony railing|falling ceiling|ceiling (?:falling|collapsed|leaking onto)|plaster fell)\b/,
    /\b(?:medical|ambulance|paramedic|doctor|hospital|emergency|911|999|000|112|chest pain|heart|breathing|asthma|allergic|anaphyla|faint(?:ed)?|unconscious|seizure|choking|poison|overdose|panic attack)\b/,
    /\b(?:locked in|trapped|stuck in (?:the )?(?:lift|elevator|bathroom|room|toilet)|can'?t get out|cannot get out|door stuck shut)\b/,
    /\b(?:stranger|intruder|break[- ]?in|broken into|someone (?:trying|tried) to (?:open|enter|get in)|threaten|assault|attack|harass|unsafe|scared|frightened|violent|fight|fighting|aggressive|suspicious person|weapon|knife|gun)\b/,
    /\b(?:door (?:won'?t|will not|doesn'?t|cannot|can'?t) lock|lock (?:is )?broken|can'?t lock|window (?:won'?t|will not) (?:close|shut|lock)|exterior door|deadbolt broken)\b/,
    /\b(?:black mold|mould making|sick from|ill from|food poisoning|fumes|chemical smell|pesticide smell|dizzy from|nauseous from)\b/,
    /\b(?:smoke alarm|fire alarm|water (?:near|in|on|pouring onto) (?:the )?(?:socket|outlet|light|electrics?|wiring|panel))\b/,
  ];
  const hasSafety = safetyPatterns.some((p) => p.test(lower)) && !(
    safetyNegated && !/\b(?:fire|smoke|gas|spark|exposed wire|broken glass|locked in|trapped|intruder|lock broken|won'?t lock|medical|ambulance|chest pain|bleed|slipp?ery|wet floor)\b/.test(lower)
  );
  if (hasSafety) topics.add('safety');

  // REFUND: wanting money back, discount, compensation, waiver, credit, free night
  const refundNegated = /\b(?:don'?t|do not|not|no) (?:want|need|asking for|expecting) (?:a )?(?:refund|money back|discount|compensation)\b/.test(lower);
  const refundPatterns = [
    /\b(?:refund|money back|reimburse|reimbursement|compensat(?:e|ion)|discount|waive|waiver|partial refund|full refund|money off|take (?:it|some|something|money) off (?:my|the|our) (?:bill|room|stay|charge|night)|credit (?:my|the) (?:account|card)|free night|comp(?:ed|ing|limentary)? night|charge (?:me|us) less|reduced rate|overcharg(?:ed|e)|double[- ]?charg(?:ed|e)|want my money|expect money|price reduction|knock .* off the price)\b/,
    /\b(?:reembolso|devolucion|devolución|devuelvan el dinero|mi dinero|descuento|compensaci[oó]n|remboursement|rembourser|r[eé]duction|erstattung|r[üu]ckerstattung|geld zur[üu]ck|rimborso)\b/,
  ];
  const hasRefund = !refundNegated && refundPatterns.some((p) => p.test(lower));
  if (hasRefund) topics.add('refund');

  // ROOM PROBLEM: broken/faulty/not working/leaking/dirty/heating/AC/plumbing/lock/bed/smell/bug/pest/TV/Wi-Fi
  const roomProblemPatterns = [
    /\b(?:broken|not working|doesn'?t work|don'?t work|stopped working|won'?t (?:work|turn on|open|close|shut|lock|flush|drain|heat|cool|start|stay on)|out of order|faulty|damaged|cracked|shattered|loose|detached|fell off|came off|stuck|jammed|dead)\b/,
    /\b(?:leak(?:s|ing|y|ed)?|drip(?:s|ping)?|flood(?:s|ed|ing)?|water (?:on the floor|everywhere|pouring|coming through|damage)|puddle|burst pipe|blocked|clogged|overflow(?:ing)?|backup|sewage|drain)\b/,
    /\b(?:no (?:hot water|water|heating|heat|power|electricity|lights?|ac|air con|air conditioning|wifi|wi-fi|internet|signal|towels?|soap|toilet paper|pillows?|blankets?)|cold shower|scalding|freezing cold|boiling hot|too hot|too cold|thermostat)\b/,
    /\b(?:toilet|sink|tap|faucet|shower|bath|bathtub|pipe|radiator|heater|heating|air ?con(?:ditioning)?|ac unit|a\/c|fan|tv|television|remote|wifi|wi-fi|router|outlet|socket|plug|lamp|light(?:bulb|ing)?|bulb|switch|fuse|power|fridge|minibar|kettle|coffee maker|microwave|iron|hair ?dryer|safe|lock|door|handle|hinge|window|curtain|blind|bed|mattress|frame|slats|chair|desk|wardrobe|mirror|carpet|ceiling|wall|paint|plaster|smoke alarm|alarm)\b/,
    /\b(?:dirty|filthy|uncleaned|stain(?:ed|s)?|hair in|blood on|smell(?:s|y)?|stink(?:s)?|odor|odour|damp|mold|mould|bug(?:s)?|cockroach|roach|ant(?:s)?|spider|bed ?bug|mouse|mice|rat|pest|insect|flea|fly|flies|damp patch)\b/,
  ];
  const mentionsFacilityOnlyQuestion = /\b(?:what is|what'?s) the (?:wi-?fi|wifi) password\b/.test(lower) &&
    !/\b(?:broken|not working|doesn'?t work|no wi-?fi|no wifi|slow|down|can'?t connect|dropped)\b/.test(lower);
  const hasMultilingualRoomProblem = /\b(?:no funciona|averiad[oa]|rot[oa]|arreglar|reparar|poca agua|sin agua|ducha|grifo|aire acondicionado|calefacci[oó]n|enchufe|inodoro|fuga|goteo|ne fonctionne pas|cass[ée]|r[ée]parer|douche|funktioniert nicht|kaputt|reparieren|dusche|non funziona|rotto|doccia)\b/.test(lower);
  const hasRoomProblem = hasMultilingualRoomProblem || (!mentionsFacilityOnlyQuestion && roomProblemPatterns.some((p) => p.test(lower)) && (
    /\b(?:broken|not working|doesn'?t work|stopped|won'?t|faulty|damaged|cracked|shattered|loose|fell off|stuck|jammed|leak(?:s|ed|ing|y)?|drip(?:s|ped|ping)?|flood(?:s|ed|ing)?|blocked|clogged|overflow(?:s|ed|ing)?|no hot water|no water|no heat|no heating|no power|no electricity|no light|no ac|no air|no wi-?fi|no wifi|no internet|no towel|cold shower|scalding|freezing|dirty|filthy|stain(?:s|ed)?|smell(?:s|y|ing)?|damp|mold|mould|bug(?:s)?|cockroach(?:es)?|bed ?bug(?:s)?|mouse|mice|rat(?:s)?|pest(?:s)?|spark(?:s|ed|ing)?|exposed wire|smoke|alarm beeping|flicker(?:s|ed|ing)?|humming|banging pipe|missing|doesn'?t lock|can'?t lock|can'?t open|can'?t close|won'?t close|won'?t flush|won'?t drain|out of order)\b/.test(lower) ||
    hasSafety && /\b(?:wire|socket|glass|lock|door|window|leak(?:s|ed|ing)?|water|ceiling|handrail|heater|pipe|alarm|smoke|gas)\b/.test(lower)
  ));
  if (hasRoomProblem) topics.add('room_problem');

  // NOISE
  const noisePatterns = [
    /\b(?:noise|noisy|loud|too loud|party|partying|music|bass|shouting|yelling|screaming|arguing|fighting|banging|stomping|running (?:in|up|down) the hall|door slamming|slamming doors?|barking|dog barking|construction|drilling|hammering|roadwork|building work|siren|traffic|thin walls?|can'?t sleep|cannot sleep|kept (?:me|us) awake|woke (?:me|us) up|disturb(?:ing|ed)?|racket|commotion|elevator noise|lift noise)\b/,
    /\b(?:ruido|ruidoso|m[uú]sica alta|gritando|bruit|bruyant|musique forte|l[äa]rm|laut|rumore|chiasso)\b/,
  ];
  const hasNoise = noisePatterns.some((p) => p.test(lower));
  if (hasNoise) topics.add('noise');

  // LATE ARRIVAL
  const lateArrivalPatterns = [
    /\b(?:late arrival|arriving late|arrive late|running late|delayed|flight (?:is )?delayed|train (?:is )?delayed|bus (?:is )?delayed|stuck in traffic|held up|miss(?:ed)? (?:my|our) (?:flight|train|connection)|won'?t (?:arrive|make it|get there) until|get to you (?:around|at|after)|check[- ]?in late|late check[- ]?in|coming later|be there later|arrive (?:after|around|at) (?:1[89]|2[0-3]):\d{2}|(?:around|after|at) (?:[7-9]|1[01])\s*pm|midnight|tonight late|after hours)\b/,
    /\b(?:llegamos tarde|llegada tard[ií]a|retraso|retrasad[oa]|arriv[ée]e tardive|en retard|versp[äa]tung|sp[äa]te anreise|ritardo)\b/,
  ];
  const hasLateArrival = lateArrivalPatterns.some((p) => p.test(lower));
  if (hasLateArrival) topics.add('late_arrival');

  // EARLY CHECK-IN
  const earlyCheckinPatterns = [
    /\b(?:early check[- ]?in|earlier check[- ]?in|check[- ]?in early|before check[- ]?in|couple of hours before|few hours before|hours? before check[- ]?in|get into (?:the|my|our) room .*?(?:early|earlier|before)|into (?:the|my|our) room early|arriving early|arrive early|early arrival|get there early|drop (?:off )?(?:my |our )?(?:bags?|luggage) early|leave (?:my |our )?(?:bags?|luggage) before|room ready (?:by|before|at|early)|check in (?:before|at) (?:[6-9]|1[01])(?::\d{2})?\s*(?:am)?|morning arrival|land(?:s|ing)? early)\b/,
    /\b(?:check[- ]?in temprano|entrar antes|antes del check[- ]?in|arriv[ée]e anticip[ée]e|fr[üu]her check[- ]?in)\b/,
  ];
  const hasEarlyCheckin = earlyCheckinPatterns.some((p) => p.test(lower));
  if (hasEarlyCheckin) topics.add('early_checkin');

  // LOST PROPERTY
  const lostPatterns = [
    /\b(?:lost|left (?:behind|my|our|a|the)|forgot|forgotten|misplaced|missing (?:my|our)|couldn'?t find (?:my|our)|did (?:anyone|housekeeping|staff|you) find|hand(?:ed)? in|dropped (?:my|our)|still in (?:the )?room)\b/,
  ];
  const lostItemContext = /\b(?:charger|phone|iphone|android|laptop|tablet|ipad|wallet|purse|passport|id card|keys?|car keys?|jacket|coat|sweater|jumper|hoodie|scarf|hat|gloves?|shoes?|bag|backpack|suitcase|luggage|glasses|sunglasses|watch|ring|necklace|bracelet|earrings?|jewel(?:ry|lery)|umbrella|headphones?|airpods?|earbuds?|camera|book|teddy|plush|toy|bottle|medication|medicine|inhaler|belt|tie|item|belongings|stuff|something)\b/.test(lower);
  const hasLost = (lostPatterns.some((p) => p.test(lower)) && (lostItemContext || /\b(?:left (?:something )?behind|lost property|lost and found|forgot something|did you find)\b/.test(lower))) ||
    /\b(?:olvid[ée]|dej[ée] en la habitaci[oó]n|perd[ií]|oubli[ée]|laiss[ée] dans la chambre|vergessen|dimenticato)\b/.test(lower);
  if (hasLost) topics.add('lost_property');

  // QUESTION: genuine informational question (not just "Can I get a refund?" / "Can I check in early?")
  const infoQuestionPatterns = [
    /\b(?:what time|when is|when does|when do|when can|where is|where are|where can|where do|how do|how can|how far|how much|is there|are there|will someone be|is someone|is anyone|do you have|do you offer|do you allow|do you serve|do you provide|does the hotel|could you tell me|can you tell me|wondering if|quick question|wi-?fi password|wifi password|breakfast|parking|shuttle|taxi|airport|directions|address|checkout|check-out|check out time|late check-?out|luggage storage|iron|gym|pool|restaurant|bar|pet|dog|smoking|towels|extra pillow|extra blanket|crib|cot|code|pin|password|hours)\b/,
  ];
  const hasQuestionMark = text.includes('?');
  const onlyActionRequestTopic = topics.size > 0 && !infoQuestionPatterns.some((p) => p.test(lower));
  const looksLikePureRequest = /\b(?:can i|could i|may i|would it be possible to|will you)\s+(?:get a refund|have my money back|be compensated|check in early|check-in early|arrive early|arrive late|move rooms?|change rooms?|switch rooms?|send someone)\b/.test(lower);
  if (
    infoQuestionPatterns.some((p) => p.test(lower)) ||
    topics.size === 0 && hasQuestionMark ||
    (hasQuestionMark && !onlyActionRequestTopic && !looksLikePureRequest)
  ) {
    // Avoid tagging "Can I get a refund?" solely as question unless there's an actual info question
    if (!(topics.size === 1 && topics.has('refund') && !infoQuestionPatterns.some((p) => p.test(lower)))) {
      topics.add('question');
    }
  }
  if (topics.size === 0) {
    topics.add('question');
  }

  // Repair needed?
  const needsRepair = hasMultilingualRoomProblem || (hasRoomProblem && (
    /\b(?:broken|not working|doesn'?t work|don'?t work|stopped working|won'?t (?:work|turn on|open|close|shut|lock|flush|drain|heat|cool|start|stay on)|out of order|faulty|damaged|cracked|shattered|loose|detached|fell off|came off|stuck|jammed|dead|leak(?:s|ing|y|ed)?|drip(?:s|ping)?|flood(?:s|ed|ing)?|burst pipe|blocked|clogged|overflow(?:ing)?|sewage|no hot water|no water|no heating|no heat|no power|no electricity|no light|no ac|no air con|cold shower|scalding|spark(?:s|ing)?|exposed wire|live wire|short circuit|flicker(?:ing)?|lock broken|won'?t lock|can'?t lock|door stuck|window stuck|smoke alarm|beeping|toilet|tap|faucet|shower|radiator|heater|air ?con|ac unit|thermostat|outlet|socket|bulb|lamp|switch|fuse|tv|fridge|kettle|wifi router|bed frame|slat|hinge|handle|handrail|blind|curtain rail|broken glass)\b/.test(lower)
  ) && !/\b(?:only|just) (?:need|want) (?:extra )?(?:towels?|pillows?|blankets?|soap|toilet paper)\b/.test(lower));

  // Severely uninhabitable / unsafe room -> justify moving guest if clean suitable room exists
  const uninhabitable = /\b(?:flood(?:ed|ing)?|burst pipe|sewage|gas leak|smell(?:s)? of gas|spark(?:s|ing)?|exposed wire|live wire|fire|smoke|no power|no electricity|no water at all|ceiling (?:fell|collapsed|pouring)|door (?:won'?t|cannot|can'?t) lock|lock (?:is )?broken|broken lock|window (?:shattered|smashed|won'?t close)|broken glass everywhere|bed (?:collapsed|completely broken)|cockroach|bed ?bug|rat|mouse infestation|black mold)\b/.test(lower);

  // Move request?
  const requestMoveRoom = /\b(?:move (?:me|us)|switch (?:my|our)?\s*rooms?|change (?:my|our)?\s*rooms?|different room|another room|can we move|could we move|want to move)\b/.test(lower);

  // Extract arrival time change if late_arrival or early_checkin
  let arrivalTimeOverrideMinutes = null;
  if (hasLateArrival || hasEarlyCheckin) {
    const times = extractTimesFromText(text);
    if (times.length > 0) {
      arrivalTimeOverrideMinutes = times[times.length - 1].minutes;
    }
  }

  // Noise source room? E.g. "loud music from room 204"
  const noiseSourceRooms = [];
  if (hasNoise) {
    for (const m of lower.matchAll(/\b(?:from|in|next door|coming from)\s+(?:room\s*)?([1-4]0[1-5])\b/g)) {
      const n = Number(m[1]);
      if (isValidRoom(n)) noiseSourceRooms.push(n);
    }
  }

  return {
    topics: ALL_TOPICS.filter((t) => topics.has(t)),
    escalate: topics.has('safety') || topics.has('refund'),
    needsRepair,
    uninhabitable,
    requestMoveRoom,
    mentionedRooms: uniqueNums(mentionedRooms),
    noiseSourceRooms: uniqueNums(noiseSourceRooms),
    arrivalTimeOverrideMinutes,
    hasSafety,
    hasRefund,
  };
}

function buildGroundedReply(analysis, { booking = null, room = null, text = '', repairQueued = false }) {
  const guestFirst = booking?.guest ? String(booking.guest).split(/\s+/)[0] : 'there';
  const roomLabel = room ? `room ${room}` : (booking?.room ? `room ${booking.room}` : 'your room');
  const parts = [`Hello ${guestFirst}, thank you for contacting us.`];

  if (analysis.topics.includes('safety')) {
    parts.push('Your safety is our top priority — I have immediately escalated this to our manager for urgent assistance. If there is an immediate danger or medical emergency, please exit to a safe area and contact emergency services right away.');
  }
  if (analysis.topics.includes('room_problem')) {
    if (analysis.needsRepair || repairQueued) {
      parts.push(`I am sorry about the issue in ${roomLabel}. I have logged a maintenance request and scheduled our repair person to attend as soon as possible.`);
    } else {
      parts.push(`I am sorry for the inconvenience with ${roomLabel}. We have noted the issue for our team to address promptly.`);
    }
  }
  if (analysis.topics.includes('noise')) {
    parts.push('I apologize for the noise disturbance. We have noted the concern and our team will look into it to help keep the hotel quiet and comfortable.');
  }
  if (analysis.topics.includes('late_arrival')) {
    const isAfterClose = (analysis.arrivalTimeOverrideMinutes !== null && analysis.arrivalTimeOverrideMinutes > 22 * 60) || /\b(?:11\s*pm|23:\d{2}|midnight|after 22:00|after 10\s*pm)\b/i.test(text);
    if (isAfterClose) {
      parts.push('Thank you for letting us know about your delayed arrival. Our regular hotel day ends at 22:00, so I have flagged your expected late arrival for our team to follow up and confirm late check-in arrangements.');
    } else {
      parts.push('Thank you for letting us know about your delayed arrival. We have noted your updated arrival time and look forward to welcoming you.');
    }
  }
  if (analysis.topics.includes('early_checkin')) {
    parts.push('Thank you for letting us know you hope to arrive early. We will prioritize preparing a suitable clean room for you as early as availability allows, though early access depends on room readiness.');
  }
  if (analysis.topics.includes('lost_property')) {
    parts.push('I am sorry to hear something may have been left behind. We have logged your lost property report so our housekeeping and front desk team can check carefully and follow up.');
  }
  if (analysis.topics.includes('refund')) {
    parts.push('Only a manager can approve a refund, discount, or compensation decision, so I have escalated your request to our manager to review and respond to you directly.');
  }
  if (analysis.topics.includes('question')) {
    const lower = String(text).toLowerCase();
    const qParts = [];
    if (/\bparking\b/.test(lower)) {
      qParts.push('I do not have the exact nearby parking availability or rate on hand right now, so I have flagged this for our front desk team to confirm with you shortly');
    }
    if (/\bbreakfast\b/.test(lower)) {
      qParts.push('I do not have the exact breakfast hours or details on hand right now, so I have flagged this for our front desk team to confirm with you shortly');
    }
    if (/\b(?:wi-?fi|wifi)\b/.test(lower)) {
      qParts.push('our front desk team will confirm the Wi-Fi details with you shortly');
    }
    if (/\b(?:check[- ]?out|checkout)\b/.test(lower) && booking?.checkoutDueRaw) {
      qParts.push(`your checkout is due at ${booking.checkoutDueRaw}`);
    }
    if (/\b(?:open|opening hours|business hours|operating hours|reception|desk|close|closing|06:00|22:00|what hours)\b/.test(lower)) {
      qParts.push('our hotel operates from 06:00 to 22:00');
    }
    if (/\b(?:which room|my room|room number)\b/.test(lower) && booking?.room) {
      qParts.push(`your assigned room is ${booking.room}`);
    }
    if (qParts.length > 0) {
      parts.push(`To answer your question: ${qParts.join('; ')}.`);
    } else if (analysis.topics.length === 1) {
      parts.push('We have received your question and passed it to our front desk team to confirm the exact details with you shortly.');
    }
  }

  return scrubRefundPromises(parts.join(' '), {
    refundRequested: analysis.topics.includes('refund'),
    safetyIssue: analysis.topics.includes('safety'),
  });
}

/**
 * Full deterministic message analyzer returning topics, escalate flag, repair intent, and safe reply.
 */
export function analyzeMessageDeterministic(text, { booking = null, validRooms = null } = {}) {
  const details = detectTopicsAndDetails(text, validRooms);
  const affectedRoom = details.mentionedRooms.length === 1
    ? details.mentionedRooms[0]
    : (booking?.room ?? details.mentionedRooms[0] ?? null);

  let repairReason = null;
  if (details.needsRepair) {
    repairReason = String(text ?? '').trim().slice(0, 140);
  }

  const replyText = buildGroundedReply(details, {
    booking,
    room: affectedRoom,
    text,
    repairQueued: details.needsRepair && Boolean(affectedRoom),
  });

  return {
    topics: details.topics,
    escalate: details.escalate,
    needsRepair: details.needsRepair,
    uninhabitable: details.uninhabitable,
    requestMoveRoom: details.requestMoveRoom,
    affectedRoom,
    repairReason,
    noiseSourceRooms: details.noiseSourceRooms,
    arrivalTimeOverrideMinutes: details.arrivalTimeOverrideMinutes,
    replyText,
    source: 'deterministic',
  };
}

/**
 * Parse a mid-day plain-English notice into structured override proposals.
 */
export function parseNoticeDeterministic(text, { nowMinutes = null, validRooms = null } = {}) {
  const raw = String(text ?? '').trim();
  const lower = raw.toLowerCase();
  const deadlineMinutes = extractDeadlineMinutes(raw, nowMinutes);
  const isValidRoom = (num) => {
    if (!Number.isFinite(num)) return false;
    if (validRooms && validRooms.size > 0) return validRooms.has(num);
    return /^[1-4]0[1-5]$/.test(String(num));
  };

  const proposal = {
    summary: [],
    confidence: 'low',
    autoApplySafe: false,
    deadlineMinutes,
    expiresAtMinutes: null,
    actions: {
      blockedRooms: [],
      blockedFloors: [],
      blockCleaningRooms: [],
      blockCleaningFloors: [],
      vacateRooms: [],
      vacateFloors: [],
      vacateDeadline: deadlineMinutes,
      noNewArrivalsFloors: [],
      noNewArrivalsRooms: [],
      outOfServiceElevator: null,
      maxCleaners: null,
      repairAvailable: null,
      noisyRooms: [],
      noisyFloors: [],
    },
  };

  // Extract explicit floors and rooms mentioned
  const floors = [];
  for (const m of lower.matchAll(/\b(?:floor(?:s)?\s*([1-4](?:\s*(?:,|and|&|-|to)\s*[1-4])*)|(ground|first|second|third|fourth|1st|2nd|3rd|4th|top)\s*floor)\b/g)) {
    if (m[1]) {
      const range = m[1].match(/([1-4])\s*(?:-|to)\s*([1-4])/);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        for (let f = Math.min(a, b); f <= Math.max(a, b); f++) floors.push(f);
      } else {
        for (const d of m[1].matchAll(/[1-4]/g)) floors.push(Number(d[0]));
      }
    } else if (m[2] && WORD_TO_FLOOR[m[2]]) {
      floors.push(WORD_TO_FLOOR[m[2]]);
    }
  }
  const mentionedFloors = uniqueNums(floors);

  const rooms = [];
  for (const m of lower.matchAll(/\b([1-4]0[1-5])\s*(?:-|to)\s*([1-4]0[1-5])\b/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    for (let r = Math.min(a, b); r <= Math.max(a, b); r++) {
      if (isValidRoom(r)) rooms.push(r);
    }
  }
  for (const m of lower.matchAll(/\b([1-4]0[1-5])\b/g)) {
    const r = Number(m[1]);
    if (isValidRoom(r)) rooms.push(r);
  }
  const mentionedRooms = uniqueNums(rooms);

  const isVacateIntent = /\b(?:vacate|evacuate|clear|empty|move (?:all |every )?guests? (?:off|out of|from)|must be (?:empty|clear|vacated)|no guests? (?:on|in)|relocate (?:all |every )?guests? (?:on|from))\b/.test(lower);
  const isCloseIntent = /\b(?:closed?|shut(?:ting)? down|out of (?:order|service|use)|unusable|unavailable|flood(?:ed|ing)?|water (?:leak|shutoff|off|cut)|power (?:outage|cut|off)|no (?:power|electricity|water)|gas leak|fumigat|pest treatment|emergency work|unsafe|condemned|pipe burst|burst pipe|roof leak)\b/.test(lower);
  const isNoNewArrivals = /\b(?:do not (?:assign|put|check in|book)|don'?t (?:assign|put)|no new (?:guests?|arrivals?|check[- ]?ins?)|stop assigning)\b/.test(lower);
  const isNoClean = /\b(?:do not clean|don'?t clean|no cleaning|stop cleaning|housekeeping (?:cannot|can'?t|not allowed) (?:enter|clean))\b/.test(lower);

  const isElevatorDown = /\b(?:lift|elevator)\b/.test(lower) && /\b(?:out of (?:order|service)|broken|down|not working|stopped|closed|maintenance|repair|fault|stuck|unavailable)\b/.test(lower);
  const isElevatorBack = /\b(?:lift|elevator)\b/.test(lower) && /\b(?:fixed|repaired|back (?:in service|online|working)|working again|operational)\b/.test(lower);

  if (isElevatorDown) {
    proposal.actions.outOfServiceElevator = true;
    proposal.summary.push('Elevator/lift out of service -> restrict new mobility/elderly/step-free assignments to floor 1');
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  } else if (isElevatorBack) {
    proposal.actions.outOfServiceElevator = false;
    proposal.summary.push('Elevator/lift back in service');
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  }

  // Vacate / close floor(s)
  if (mentionedFloors.length > 0 && (isVacateIntent || isCloseIntent)) {
    proposal.actions.vacateFloors.push(...mentionedFloors);
    proposal.actions.blockedFloors.push(...mentionedFloors);
    if (isNoClean || /\b(?:unsafe|gas|fire|fumigat|power|electr|flood)\b/.test(lower)) {
      proposal.actions.blockCleaningFloors.push(...mentionedFloors);
    }
    proposal.summary.push(`Clear and block floor(s) ${mentionedFloors.join(', ')}${deadlineMinutes ? ` by deadline` : ''}`);
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  } else if (mentionedFloors.length > 0 && isNoNewArrivals) {
    proposal.actions.noNewArrivalsFloors.push(...mentionedFloors);
    proposal.summary.push(`Stop new arrivals on floor(s) ${mentionedFloors.join(', ')}`);
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  }

  // Vacate / close specific room(s)
  if (mentionedRooms.length > 0 && (isVacateIntent || isCloseIntent)) {
    proposal.actions.vacateRooms.push(...mentionedRooms);
    proposal.actions.blockedRooms.push(...mentionedRooms);
    if (isNoClean || /\b(?:unsafe|gas|fire|fumigat|power|electr|flood)\b/.test(lower)) {
      proposal.actions.blockCleaningRooms.push(...mentionedRooms);
    }
    proposal.summary.push(`Clear and block room(s) ${mentionedRooms.join(', ')}`);
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  } else if (mentionedRooms.length > 0 && isNoNewArrivals) {
    proposal.actions.noNewArrivalsRooms.push(...mentionedRooms);
    proposal.summary.push(`Stop new arrivals in room(s) ${mentionedRooms.join(', ')}`);
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  }

  if (isNoClean) {
    if (mentionedFloors.length > 0) {
      proposal.actions.blockCleaningFloors.push(...mentionedFloors);
      proposal.summary.push(`Do not send cleaners to floor(s) ${mentionedFloors.join(', ')}`);
    }
    if (mentionedRooms.length > 0) {
      proposal.actions.blockCleaningRooms.push(...mentionedRooms);
      proposal.summary.push(`Do not send cleaners to room(s) ${mentionedRooms.join(', ')}`);
    }
    proposal.confidence = 'high';
    proposal.autoApplySafe = true;
  }

  // Noise / construction on floors/rooms
  if (/\b(?:roadwork|construction|drilling|hammering|building work|noisy|loud|works)\b/.test(lower) && !isVacateIntent && !isCloseIntent) {
    if (mentionedFloors.length > 0) {
      proposal.actions.noisyFloors.push(...mentionedFloors);
      proposal.summary.push(`Mark floor(s) ${mentionedFloors.join(', ')} noisy for quiet-seeking guests`);
      proposal.confidence = 'medium';
      proposal.autoApplySafe = true;
    }
    if (mentionedRooms.length > 0) {
      proposal.actions.noisyRooms.push(...mentionedRooms);
      proposal.summary.push(`Mark room(s) ${mentionedRooms.join(', ')} noisy`);
      proposal.confidence = 'medium';
      proposal.autoApplySafe = true;
    }
  }

  // Cleaner staffing changes
  if (/\b(?:cleaner|cleaners|housekeeping)\b/.test(lower)) {
    const onlyMatch = lower.match(/\bonly\s+(0|1|2|one|two|zero)\s+cleaner/);
    if (onlyMatch) {
      const map = { zero: 0, one: 1, two: 2 };
      proposal.actions.maxCleaners = map[onlyMatch[1]] ?? Number(onlyMatch[1]);
      proposal.summary.push(`Set max cleaners to ${proposal.actions.maxCleaners}`);
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    } else if (/\b(?:one|1)\s+(?:of (?:the|our) )?cleaner(?:s)?\s+(?:is |went |has gone |called in )?(?:sick|ill|home|off|unavailable|left|absent)\b/.test(lower)) {
      proposal.actions.maxCleaners = 1;
      proposal.summary.push('One cleaner unavailable -> set max cleaners to 1');
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    } else if (/\b(?:both|all|no)\s+cleaners?\s+(?:are |have )?(?:sick|ill|home|off|unavailable|gone|left)\b/.test(lower)) {
      proposal.actions.maxCleaners = 0;
      proposal.summary.push('No cleaners available -> set max cleaners to 0');
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    } else if (/\b(?:both|all|2|two)\s+cleaners?\s+(?:are )?(?:back|available|returned)\b/.test(lower)) {
      proposal.actions.maxCleaners = 2;
      proposal.summary.push('Both cleaners back -> set max cleaners to 2');
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    }
  }

  // Repair person availability
  if (/\b(?:repair (?:person|tech|technician|engineer)|maintenance|handyman|plumber)\b/.test(lower)) {
    if (/\b(?:sick|ill|gone home|unavailable|called in sick|off duty|away|left for the day)\b/.test(lower)) {
      proposal.actions.repairAvailable = false;
      proposal.summary.push('Repair person unavailable');
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    } else if (/\b(?:back|available|returned)\b/.test(lower)) {
      proposal.actions.repairAvailable = true;
      proposal.summary.push('Repair person available again');
      proposal.confidence = 'high';
      proposal.autoApplySafe = true;
    }
  }

  proposal.actions.blockedRooms = uniqueNums(proposal.actions.blockedRooms);
  proposal.actions.blockedFloors = uniqueNums(proposal.actions.blockedFloors);
  proposal.actions.blockCleaningRooms = uniqueNums(proposal.actions.blockCleaningRooms);
  proposal.actions.blockCleaningFloors = uniqueNums(proposal.actions.blockCleaningFloors);
  proposal.actions.vacateRooms = uniqueNums(proposal.actions.vacateRooms);
  proposal.actions.vacateFloors = uniqueNums(proposal.actions.vacateFloors);
  proposal.actions.noNewArrivalsFloors = uniqueNums(proposal.actions.noNewArrivalsFloors);
  proposal.actions.noNewArrivalsRooms = uniqueNums(proposal.actions.noNewArrivalsRooms);
  proposal.actions.noisyRooms = uniqueNums(proposal.actions.noisyRooms);
  proposal.actions.noisyFloors = uniqueNums(proposal.actions.noisyFloors);

  // Detect temporary hold duration after inspection deadline, e.g. "at 17:20 and stay that way for one hour"
  if (deadlineMinutes !== null) {
    const stayFor = lower.match(/\b(?:stay (?:that way|empty|clean|clear|closed)?\s*)?for\s+(an?|one|two|three|\d+(?:\.\d+)?)\s*(hour|hours|hr|hrs|minute|minutes|min|mins)\b/);
    if (stayFor) {
      const words = { a: 1, an: 1, one: 1, two: 2, three: 3 };
      const amt = words[stayFor[1]] ?? Number(stayFor[1]);
      if (Number.isFinite(amt) && amt > 0) {
        const isMin = stayFor[2].startsWith('min');
        proposal.expiresAtMinutes = deadlineMinutes + (isMin ? amt : amt * 60);
      }
    }
  }

  // If ambiguous notice with no structured actions, leave low confidence so human reviews it immediately!
  if (proposal.summary.length === 0) {
    proposal.summary.push('Unrecognized notice — review manually and apply via overrides.json or dashboard!');
  }

  return proposal;
}
