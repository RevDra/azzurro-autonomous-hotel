export const HOTEL_OPEN_MINUTES = 6 * 60; // 06:00
export const HOTEL_CLOSE_MINUTES = 22 * 60; // 22:00

/**
 * Parse a hotel time value into minutes since midnight (0..1439+).
 * Supports "HH:MM", "H:MM", "HH:MM:SS", ISO timestamps, and numeric minutes.
 */
export function parseHotelTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const str = String(value).trim();
  if (!str) return null;

  // Match plain time like "08:30", "8:30", "14:15:00"
  const timeMatch = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (timeMatch) {
    const h = Number(timeMatch[1]);
    const m = Number(timeMatch[2]);
    const s = timeMatch[3] ? Number(timeMatch[3]) : 0;
    if (h >= 0 && h <= 47 && m >= 0 && m <= 59) {
      return h * 60 + m + s / 60;
    }
  }

  // Match 12-hour clock like "2:30pm" or "9 am"
  const ampmMatch = str.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (ampmMatch) {
    let h = Number(ampmMatch[1]);
    const m = ampmMatch[2] ? Number(ampmMatch[2]) : 0;
    const period = ampmMatch[3].toLowerCase();
    if (h === 12) h = period === 'am' ? 0 : 12;
    else if (period === 'pm') h += 12;
    return h * 60 + m;
  }

  // Match ISO timestamp or "YYYY-MM-DD HH:MM"
  const isoTime = str.match(/[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (isoTime) {
    const h = Number(isoTime[1]);
    const m = Number(isoTime[2]);
    const s = isoTime[3] ? Number(isoTime[3]) : 0;
    return h * 60 + m + s / 60;
  }

  // Plain numeric string
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    return Number(str);
  }

  return null;
}

export function formatMinutes(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '--:--';
  const clamped = Math.max(0, Math.round(minutes));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Extract clock times mentioned in plain English text (e.g. "by 14:00", "at 2:30 pm", "before 18:00").
 */
export function extractTimesFromText(text) {
  if (!text) return [];
  const results = [];
  const lower = String(text).toLowerCase();

  // 24h times e.g. 14:00, 09:30
  for (const m of lower.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(?:am|pm))/g)) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    results.push({ minutes: h * 60 + min, raw: m[0], index: m.index ?? 0 });
  }

  // 12h times e.g. 2pm, 2:30 pm, 11 am, noon, midnight
  for (const m of lower.matchAll(/\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\b/g)) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const period = m[3];
    if (h >= 1 && h <= 12) {
      if (h === 12) h = period === 'am' ? 0 : 12;
      else if (period === 'pm') h += 12;
      results.push({ minutes: h * 60 + min, raw: m[0], index: m.index ?? 0 });
    }
  }

  if (/\bnoon\b|\bmidday\b/.test(lower)) {
    const idx = lower.search(/\bnoon\b|\bmidday\b/);
    results.push({ minutes: 12 * 60, raw: 'noon', index: idx });
  }

  return results.sort((a, b) => a.index - b.index);
}

/**
 * Extract a deadline from text relative to `nowMinutes` (e.g. "by 14:00", "within 1 hour", "in 45 minutes").
 */
export function extractDeadlineMinutes(text, nowMinutes = null) {
  if (!text) return null;
  const lower = String(text).toLowerCase();

  // Explicit deadline markers before clock times
  const markerMatch = lower.match(/\b(?:by|before|until|no later than|deadline[:\s]+)\s*(?:the\s+)?(?:(\d{1,2}):([0-5]\d)|(\d{1,2})(?::([0-5]\d))?\s*(am|pm)|noon|midday)\b/);
  if (markerMatch) {
    const times = extractTimesFromText(markerMatch[0]);
    if (times.length > 0) return times[0].minutes;
  }

  // Relative duration: "within 2 hours", "in 45 minutes", "within an hour"
  if (nowMinutes !== null && Number.isFinite(nowMinutes)) {
    const relMin = lower.match(/\b(?:within|in)\s+(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\b/);
    if (relMin) return nowMinutes + Number(relMin[1]);
    const relHr = lower.match(/\b(?:within|in)\s+(\d+(?:\.\d+)?|an?|one|two|three)\s*(?:hr|hrs|hour|hours)\b/);
    if (relHr) {
      const wordMap = { a: 1, an: 1, one: 1, two: 2, three: 3 };
      const hrs = wordMap[relHr[1]] ?? Number(relHr[1]);
      if (Number.isFinite(hrs)) return nowMinutes + hrs * 60;
    }
  }

  const allTimes = extractTimesFromText(text);
  return allTimes.length > 0 ? allTimes[0].minutes : null;
}

export function elapsedMinutes(startMinutes, currentMinutes) {
  if (startMinutes === null || currentMinutes === null) return null;
  return currentMinutes - startMinutes;
}

export function minutesUntil(targetMinutes, currentMinutes) {
  if (targetMinutes === null || currentMinutes === null) return null;
  return targetMinutes - currentMinutes;
}
