import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'dashboard.html');

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 512 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function startDashboardServer(controller, port = 4100) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/state') {
        sendJson(res, 200, controller.getSnapshot());
        return;
      }

      if (method === 'POST' && url.pathname === '/api/overrides') {
        const body = await readJsonBody(req);
        const saved = body.replace ? controller.overrides.saveManual(body.overrides ?? body) : controller.overrides.patchManual(body);
        controller.store.logAction('override', 'Updated manual overrides via dashboard', body);
        controller.store.save();
        sendJson(res, 200, { ok: true, manualOverrides: saved, effectiveOverrides: controller._buildEffectiveOverrides() });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/auto-overrides/toggle') {
        const body = await readJsonBody(req);
        const entry = controller.store.state.autoOverrides.find((e) => e.id === body.id || e.noticeId === body.noticeId);
        if (!entry) {
          sendJson(res, 404, { error: 'Auto-override not found' });
          return;
        }
        entry.disabled = body.disabled !== undefined ? Boolean(body.disabled) : !entry.disabled;
        controller.store.logAction('override', `${entry.disabled ? 'Disabled' : 'Re-enabled'} auto-override ${entry.id}`, entry);
        controller.store.save();
        sendJson(res, 200, { ok: true, entry });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/notices/ack') {
        const body = await readJsonBody(req);
        const notice = controller.store.state.notices.find((n) => n.noticeId === body.noticeId);
        if (notice) {
          notice.acknowledged = true;
          controller.store.save();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/assign') {
        const { booking_id, room } = await readJsonBody(req);
        const result = await controller.api.assign(String(booking_id), Number(room), 'high');
        const b = controller.store.state.bookings.get(String(booking_id));
        if (b) {
          if (b.room !== null && b.room !== Number(room)) {
            const oldR = controller.store.state.rooms.get(b.room);
            if (oldR && oldR.occupiedBy === b.bookingId) oldR.occupiedBy = null;
          }
          b.room = Number(room);
          if (b.status === 'waiting') b.status = 'checked_in';
        }
        controller.forceRoomsRefresh = true;
        controller.store.logAction('manual_assign', `Manual assign ${booking_id} -> ${room}`, { booking_id, room });
        controller.store.save();
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/clean') {
        const { room } = await readJsonBody(req);
        const result = await controller.api.clean(Number(room), 'high');
        const nowMin = controller.store.state.hotelTimeMinutes;
        controller.store.state.activeCleanings.set(Number(room), {
          room: Number(room),
          startedAt: nowMin,
          expectedFinishAt: nowMin !== null ? nowMin + 30 : null,
        });
        const rm = controller.store.state.rooms.get(Number(room));
        if (rm) rm.cleanerInside = true;
        controller.store.logAction('manual_clean', `Manual clean room ${room}`, { room });
        controller.store.save();
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/repair') {
        const { room } = await readJsonBody(req);
        const result = await controller.api.repair(Number(room), 'high');
        const nowMin = controller.store.state.hotelTimeMinutes;
        controller.store.state.activeRepair = {
          room: Number(room),
          startedAt: nowMin,
          expectedFinishAt: nowMin !== null ? nowMin + 45 : null,
          reason: 'Manual dispatch',
          messageId: null,
        };
        controller.store.logAction('manual_repair', `Manual repair room ${room}`, { room });
        controller.store.save();
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/actions/reply') {
        const { message_id, text, topics, escalate } = await readJsonBody(req);
        const payload = {
          message_id: String(message_id),
          text: String(text),
          topics: Array.isArray(topics) ? topics : [],
          escalate: Boolean(escalate),
        };
        const result = await controller.api.reply(payload, 'high');
        const msg = controller.store.state.messages.get(String(message_id));
        if (msg) {
          msg.replied = true;
          msg.replyPayload = payload;
          msg.repliedAtHotel = controller.store.state.hotelTimeRaw;
        }
        controller.store.logAction('manual_reply', `Manual reply to ${message_id}`, payload);
        controller.store.save();
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}
