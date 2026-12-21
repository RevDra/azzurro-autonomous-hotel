import { loadConfig } from './config.js';
import { HotelApiClient } from './apiClient.js';
import { OverridesManager } from './overrides.js';

const config = loadConfig();
const api = new HotelApiClient({
  baseUrl: config.apiBase,
  apiKey: config.apiKey,
  maxRequestsPerSecond: config.maxRequestsPerSecond,
  timeoutMs: config.requestTimeoutMs,
});
const overrides = new OverridesManager(config.overridesPath);

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  return { cmd, rest };
}

async function main() {
  const { cmd, rest } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case 'status': {
      console.log(JSON.stringify(await api.getStatus('high'), null, 2));
      break;
    }
    case 'rooms': {
      console.log(JSON.stringify(await api.getRooms('high'), null, 2));
      break;
    }
    case 'bookings': {
      console.log(JSON.stringify(await api.getBookings('high'), null, 2));
      break;
    }
    case 'events': {
      const after = rest[0] ?? 0;
      console.log(JSON.stringify(await api.getEvents(after, 'high'), null, 2));
      break;
    }
    case 'assign': {
      const [bookingId, room] = rest;
      if (!bookingId || !room) throw new Error('Usage: npm run cli -- assign <booking_id> <room>');
      console.log(JSON.stringify(await api.assign(bookingId, Number(room), 'high'), null, 2));
      break;
    }
    case 'clean': {
      const [room] = rest;
      if (!room) throw new Error('Usage: npm run cli -- clean <room>');
      console.log(JSON.stringify(await api.clean(Number(room), 'high'), null, 2));
      break;
    }
    case 'repair': {
      const [room] = rest;
      if (!room) throw new Error('Usage: npm run cli -- repair <room>');
      console.log(JSON.stringify(await api.repair(Number(room), 'high'), null, 2));
      break;
    }
    case 'reply': {
      const [messageId, text, topicsCsv, escalateStr] = rest;
      if (!messageId || !text) throw new Error('Usage: npm run cli -- reply <message_id> "<text>" <topic1,topic2> <true|false>');
      const topics = (topicsCsv ?? 'question').split(',').map((t) => t.trim()).filter(Boolean);
      const escalate = String(escalateStr ?? 'false').toLowerCase() === 'true';
      console.log(JSON.stringify(await api.reply({ message_id: messageId, text, topics, escalate }, 'high'), null, 2));
      break;
    }
    case 'vacate-floor': {
      const floor = Number(rest[0]);
      if (!Number.isFinite(floor) || floor < 1 || floor > 4) throw new Error('Usage: npm run cli -- vacate-floor <1-4>');
      const cur = overrides.loadIfChanged();
      const saved = overrides.patchManual({
        blockedFloors: Array.from(new Set([...cur.blockedFloors, floor])),
        vacateFloors: Array.from(new Set([...cur.vacateFloors, floor])),
      });
      console.log(`Floor ${floor} marked vacate+blocked in overrides.json:`, saved);
      break;
    }
    case 'block-room': {
      const room = Number(rest[0]);
      if (!Number.isFinite(room)) throw new Error('Usage: npm run cli -- block-room <room>');
      const cur = overrides.loadIfChanged();
      const saved = overrides.patchManual({
        blockedRooms: Array.from(new Set([...cur.blockedRooms, room])),
        vacateRooms: Array.from(new Set([...cur.vacateRooms, room])),
      });
      console.log(`Room ${room} marked vacate+blocked in overrides.json:`, saved);
      break;
    }
    case 'elevator-down': {
      const saved = overrides.patchManual({ outOfServiceElevator: true });
      console.log('Elevator marked out of service:', saved);
      break;
    }
    case 'max-cleaners': {
      const n = Number(rest[0]);
      if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error('Usage: npm run cli -- max-cleaners <0|1|2>');
      const saved = overrides.patchManual({ maxCleaners: n });
      console.log(`maxCleaners set to ${n}:`, saved);
      break;
    }
    case 'clear-overrides': {
      const saved = overrides.saveManual({});
      console.log('Cleared manual overrides:', saved);
      break;
    }
    default: {
      console.log(`Azzurro Hotel CLI commands:
  npm run cli -- status
  npm run cli -- rooms
  npm run cli -- bookings
  npm run cli -- events [after]
  npm run cli -- assign <booking_id> <room>
  npm run cli -- clean <room>
  npm run cli -- repair <room>
  npm run cli -- reply <message_id> "<text>" <topics_csv> <true|false>
  npm run cli -- vacate-floor <1-4>
  npm run cli -- block-room <room>
  npm run cli -- elevator-down
  npm run cli -- max-cleaners <0|1|2>
  npm run cli -- clear-overrides`);
    }
  }
}

main().catch((err) => {
  console.error('CLI error:', err.message);
  process.exit(1);
});
