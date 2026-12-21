import fs from 'node:fs';
import path from 'node:path';

function parseDotEnv(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(filePath)) return;
  const parsed = parseDotEnv(fs.readFileSync(filePath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function toBool(val, fallback) {
  if (val === undefined || val === '') return fallback;
  const lower = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  return fallback;
}

function toNum(val, fallback, min = -Infinity, max = Infinity) {
  if (val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function loadConfig(overrides = {}) {
  loadDotEnv();
  const rootDir = overrides.rootDir ?? process.cwd();
  const stateDir = path.resolve(rootDir, process.env.STATE_DIR || 'state');
  const overridesPath = path.resolve(rootDir, process.env.OVERRIDES_PATH || 'overrides.json');
  const apiBase = (overrides.apiBase ?? process.env.HOTEL_API_BASE ?? 'https://ai-interview.azzurrohotels.com/api/hotel/v1').replace(/\/+$/, '');
  const apiKey = overrides.apiKey ?? process.env.HOTEL_API_KEY ?? '';

  return {
    rootDir,
    stateDir,
    overridesPath,
    apiBase,
    apiKey,
    maxRequestsPerSecond: toNum(overrides.maxRequestsPerSecond ?? process.env.MAX_REQUESTS_PER_SECOND, 3, 0.5, 4.5),
    requestTimeoutMs: toNum(overrides.requestTimeoutMs ?? process.env.REQUEST_TIMEOUT_MS, 10000, 1000, 30000),
    pollEventsMs: toNum(overrides.pollEventsMs ?? process.env.POLL_EVENTS_MS, 1000, 250, 10000),
    pollRoomsMs: toNum(overrides.pollRoomsMs ?? process.env.POLL_ROOMS_MS, 3000, 1000, 30000),
    pollBookingsMs: toNum(overrides.pollBookingsMs ?? process.env.POLL_BOOKINGS_MS, 20000, 5000, 120000),
    preAssignLeadMinutes: toNum(overrides.preAssignLeadMinutes ?? process.env.PRE_ASSIGN_LEAD_MINUTES, 60, 0, 960),
    dashboardPort: toNum(overrides.dashboardPort ?? process.env.DASHBOARD_PORT, 4100, 0, 65535),
    dashboardEnabled: toBool(overrides.dashboardEnabled ?? process.env.DASHBOARD_ENABLED, true),
    autoApplyNotices: toBool(overrides.autoApplyNotices ?? process.env.AUTO_APPLY_NOTICES, true),
    aiProvider: (overrides.aiProvider ?? process.env.AI_PROVIDER ?? 'auto').trim().toLowerCase(),
    geminiApiKey: process.env.GEMINI_API_KEY ?? '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    openaiApiKey: process.env.OPENAI_API_KEY ?? '',
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
    anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest',
    aiTimeoutMs: toNum(overrides.aiTimeoutMs ?? process.env.AI_TIMEOUT_MS, 6000, 1000, 15000),
  };
}
