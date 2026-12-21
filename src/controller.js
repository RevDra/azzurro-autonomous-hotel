import { HotelApiClient, DayNotRunningError } from './apiClient.js';
import { StateStore, computeEventSignature } from './stateStore.js';
import { OverridesManager } from './overrides.js';
import { AiAdapter } from './aiAdapter.js';
import { parseBookingComment, analyzeMessageDeterministic, parseNoticeDeterministic } from './parsers.js';
import { solveAssignments } from './solver.js';
import { selectCleanJobs, selectRepairJob } from './scheduler.js';
import { formatMinutes, parseHotelTime } from './time.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractEventsPayload(res, prevAfter) {
  const events = Array.isArray(res)
    ? res
    : Array.isArray(res?.events)
      ? res.events
      : Array.isArray(res?.items)
        ? res.items
        : [];
  let next = res?.next;
  if (next === undefined || next === null) {
    if (events.length > 0) {
      const last = events[events.length - 1];
      next = last.event_id ?? last.id ?? prevAfter;
    } else {
      next = prevAfter;
    }
  }
  return { events, next };
}

function extractFinished(statusRes) {
  if (!statusRes || typeof statusRes !== 'object') return false;
  if (statusRes.finished === true || statusRes.done === true || statusRes.day_finished === true) return true;
  const st = String(statusRes.status ?? statusRes.state ?? '').toLowerCase();
  return ['finished', 'complete', 'completed', 'ended', 'closed'].includes(st);
}

export class HotelController {
  constructor(config, { logger = console, apiClient = null } = {}) {
    this.config = config;
    this.logger = logger;
    this.store = new StateStore(config.stateDir);
    this.store.load();
    this.overrides = new OverridesManager(config.overridesPath);
    this.ai = new AiAdapter(config);
    this.api = apiClient ?? new HotelApiClient({
      baseUrl: config.apiBase,
      apiKey: config.apiKey,
      maxRequestsPerSecond: config.maxRequestsPerSecond,
      timeoutMs: config.requestTimeoutMs,
      onHotelTime: (raw, min) => this.store.updateHotelTime(raw, min),
    });

    this.running = false;
    this.lastPlan = null;
    this.lastRoomsPollMs = 0;
    this.lastBookingsPollMs = 0;
    this.lastStatusPollMs = 0;
    this.lastSaveMs = 0;
    this.waitingLogged = false;
    this.finishedLogged = false;
    this.forceRoomsRefresh = false;
    this.forceBookingsRefresh = false;
    this.needsDayIdentityCheck = true;
    this._busy = false;
    this.dynamicNoisyRooms = new Set();
    this.pendingSeatVerifications = new Map(); // bookingId -> { room, assignedAtMs, attempts }
    this.lastError = null;
  }

  _log(level, msg) {
    const t = this.store.state.hotelTimeRaw ?? formatMinutes(this.store.state.hotelTimeMinutes);
    const line = `[hotel ${t}] [${level}] ${msg}`;
    if (level === 'ERROR') this.logger.error(line);
    else if (level === 'WARN') this.logger.warn(line);
    else this.logger.log(line);
  }

  async _syncConstraintsForBooking(booking, { useAi = true } = {}) {
    if (!booking) return;
    const comment = booking.comment ?? '';
    if (booking.constraints && booking.constraintsParsedFor === comment) return;

    const validRooms = new Set(this.store.state.rooms.keys());
    const knownBookings = Array.from(this.store.state.bookings.values());
    let parsed = parseBookingComment(comment, {
      knownBookings,
      validRooms,
      selfBookingId: booking.bookingId,
    });
    booking.constraints = parsed;
    booking.constraintsParsedFor = comment;
    booking.constraintsSource = 'deterministic';

    if (parsed.arrivalTimeMinutes !== null && booking.arrivalOverrideMinutes === null) {
      // Only treat comment arrival time as override if guest hasn't already changed via message
      booking.arrivalOverrideMinutes = parsed.arrivalTimeMinutes;
    }

    if (useAi && this.ai.isEnabled() && comment.trim().length > 0) {
      try {
        const knownGuests = knownBookings.map((b) => b.guest).filter(Boolean);
        const enhanced = await this.ai.enhanceBookingConstraints(comment, parsed, knownGuests);
        booking.constraints = enhanced;
        booking.constraintsSource = `hybrid:${this.ai.provider}`;
      } catch {
        // Keep deterministic parse
      }
    }
  }

  async _handleNewNotice(notice) {
    const state = this.store.state;
    const validRooms = new Set(state.rooms.keys());
    let parsed = parseNoticeDeterministic(notice.text, {
      nowMinutes: state.hotelTimeMinutes,
      validRooms,
    });

    if (this.ai.isEnabled() && parsed.confidence !== 'high') {
      parsed = await this.ai.analyzeNotice(notice.text, parsed, {
        nowRaw: state.hotelTimeRaw,
        roomsSummary: Array.from(state.rooms.values()).map((r) => ({ room: r.room, floor: r.floor, type: r.type, occupied: Boolean(r.occupiedBy) })),
      });
    }

    notice.parsed = parsed;
    process.stdout.write('\x07'); // subtle terminal bell to draw attention
    this._log('WARN', `================================================================`);
    this._log('WARN', `MID-DAY NOTICE RECEIVED (#${notice.noticeId}): ${notice.text}`);
    this._log('WARN', `Parsed (${parsed.confidence}): ${parsed.summary.join(' | ')}`);
    if (parsed.deadlineMinutes !== null) {
      this._log('WARN', `Detected deadline: ${formatMinutes(parsed.deadlineMinutes)}`);
    }
    this._log('WARN', `================================================================`);

    this.store.logAction('notice', notice.text, {
      noticeId: notice.noticeId,
      confidence: parsed.confidence,
      summary: parsed.summary,
      deadlineMinutes: parsed.deadlineMinutes,
    });

    if (this.config.autoApplyNotices && parsed.autoApplySafe) {
      const autoEntry = {
        id: `auto-notice-${notice.noticeId}`,
        noticeId: notice.noticeId,
        summary: parsed.summary.join('; '),
        disabled: false,
        actions: parsed.actions,
        expiresAtMinutes: parsed.expiresAtMinutes ?? null,
        appliedAtHotel: state.hotelTimeRaw,
      };
      // Replace if somehow duplicated
      state.autoOverrides = state.autoOverrides.filter((e) => e.noticeId !== notice.noticeId);
      state.autoOverrides.push(autoEntry);
      notice.appliedActions = parsed.summary;
      this._log('INFO', `Auto-applied notice overrides (${parsed.confidence}): ${autoEntry.summary} (toggle/undo anytime in dashboard)`);
    } else {
      this._log('WARN', `Notice NOT auto-applied (review immediately in dashboard http://127.0.0.1:${this.config.dashboardPort} or edit overrides.json)`);
    }
  }

  async _processUnrepliedMessages(overrides) {
    if (overrides.pauseReply) return;
    const state = this.store.state;
    const validRooms = new Set(state.rooms.keys());

    // Sort pending messages: safety first, then earliest deadline!
    const pending = Array.from(state.messages.values())
      .filter((m) => !m.replied && !this.store.isOnCooldown(`reply:${m.messageId}`));

    // Analyze deterministically first so safety messages immediately jump to the front!
    for (const msg of pending) {
      if (!msg.analysis) {
        const booking = msg.bookingId ? state.bookings.get(msg.bookingId) : null;
        const det = analyzeMessageDeterministic(msg.text, { booking, validRooms });
        msg.analysis = det;
        if (det.topics.includes('safety')) {
          msg.safetyFlag = true;
          msg.slaMinutes = 30;
          msg.deadlineMin = msg.occurredAtMin !== null ? msg.occurredAtMin + 30 : null;
        }
      }
    }

    pending.sort((a, b) => {
      if (a.safetyFlag !== b.safetyFlag) return a.safetyFlag ? -1 : 1;
      return (a.deadlineMin ?? 9999) - (b.deadlineMin ?? 9999);
    });

    for (const msg of pending) {
      const booking = msg.bookingId ? state.bookings.get(msg.bookingId) : null;
      let analysis = msg.analysis;

      // Optionally enhance via AI (skip if safety SLA is already <12 hotel minutes left!)
      const slaLeft = msg.deadlineMin !== null && state.hotelTimeMinutes !== null
        ? msg.deadlineMin - state.hotelTimeMinutes
        : 999;
      if (this.ai.isEnabled() && slaLeft > 12 && analysis.source === 'deterministic') {
        try {
          analysis = await this.ai.enhanceMessageAnalysis(msg.text, analysis, {
            booking,
            hotelTime: state.hotelTimeRaw,
          });
          msg.analysis = analysis;
          if (analysis.topics.includes('safety')) {
            msg.safetyFlag = true;
            msg.slaMinutes = 30;
            msg.deadlineMin = msg.occurredAtMin !== null ? msg.occurredAtMin + 30 : null;
          }
        } catch {
          // Keep deterministic analysis
        }
      }

      // Trigger side effects right away BEFORE waiting on slow non-urgent things:
      if (analysis.arrivalTimeOverrideMinutes !== null && booking) {
        booking.arrivalOverrideMinutes = analysis.arrivalTimeOverrideMinutes;
      }

      if (analysis.noiseSourceRooms?.length > 0) {
        for (const nr of analysis.noiseSourceRooms) this.dynamicNoisyRooms.add(nr);
      }

      const targetRoom = analysis.affectedRoom ?? booking?.room ?? null;
      if (analysis.needsRepair && targetRoom && state.rooms.has(targetRoom) && !msg.repairDispatched) {
        const added = this.store.enqueueRepair({
          room: targetRoom,
          reason: analysis.repairReason || 'Guest reported broken item',
          messageId: msg.messageId,
          occurredAtMin: msg.occurredAtMin ?? state.hotelTimeMinutes,
          urgent: analysis.topics.includes('safety') || analysis.uninhabitable,
        });
        msg.repairDispatched = true;
        if (added) {
          this._log('INFO', `Queued repair for room ${targetRoom} (from message ${msg.messageId})`);
        }
      }

      if (analysis.uninhabitable && targetRoom && state.rooms.has(targetRoom)) {
        // Do NOT auto-move staying guests on a guest message — Azzurro penalizes moving guests unless a notice instructs it.
        // Urgent safety reply + urgent repair dispatch are already triggered above; alert the operator in case manual relocation is ever needed.
        this._log('WARN', `Room ${targetRoom} reported severe hazard (msg ${msg.messageId}); urgent repair queued and safety escalated — NOT auto-moving staying guest.`);
      }

      // Send reply (exact fields required by API!)
      const payload = {
        message_id: msg.messageId,
        text: analysis.replyText,
        topics: analysis.topics,
        escalate: Boolean(analysis.topics.includes('refund') || analysis.topics.includes('safety')),
      };

      try {
        const res = await this.api.reply(payload, 'high');
        msg.replied = true;
        msg.replyPayload = payload;
        msg.repliedAtHotel = state.hotelTimeRaw;
        msg.repliedAtMin = state.hotelTimeMinutes;
        msg.replyError = null;
        state.metrics.messagesReplied++;
        if (payload.topics.includes('safety')) state.metrics.safetyReplies++;
        if (payload.escalate) state.metrics.escalations++;
        this.store.clearCooldown(`reply:${msg.messageId}`);

        const tag = res?.already_replied ? ' (already replied)' : '';
        this._log(
          payload.escalate ? 'WARN' : 'INFO',
          `Replied to msg ${msg.messageId}${tag} topics=[${payload.topics.join(',')}] escalate=${payload.escalate}`
        );
        this.store.logAction('reply', `Replied to ${msg.messageId} [${payload.topics.join(', ')}]`, payload);
        this.store.save();
      } catch (err) {
        msg.replyError = err.message;
        state.metrics.apiErrors++;
        this.store.setActionCooldown(`reply:${msg.messageId}`, 5000, err.message);
        this._log('ERROR', `Failed to reply to msg ${msg.messageId}: ${err.message}`);
      }
    }
  }

  _buildEffectiveOverrides() {
    const eff = this.overrides.getEffective(this.store.state.autoOverrides, this.store.state.hotelTimeMinutes);
    if (this.dynamicNoisyRooms.size > 0) {
      eff.noisyRooms = Array.from(new Set([...(eff.noisyRooms ?? []), ...this.dynamicNoisyRooms]));
    }
    return eff;
  }

  _resetForNewDay(reason) {
    this._log('INFO', `New hotel day detected (${reason}) — archiving old state and resetting overrides.`);
    this.store.archiveAndReset(reason);
    this.overrides.saveManual({});
    this.dynamicNoisyRooms.clear();
    this.pendingSeatVerifications.clear();
    this.finishedLogged = false;
    this.lastRoomsPollMs = 0;
    this.lastBookingsPollMs = 0;
    this.lastStatusPollMs = 0;
    this.lastPlan = null;
    this.forceRoomsRefresh = true;
    this.needsDayIdentityCheck = false;
  }

  _extractDayMarker(statusRes) {
    if (!statusRes || typeof statusRes !== 'object') return null;
    for (const k of ['day_id', 'dayId', 'run_id', 'runId', 'session_id', 'sessionId', 'started_at', 'startedAt']) {
      if (statusRes[k] !== undefined && statusRes[k] !== null && statusRes[k] !== '') {
        return `${k}:${String(statusRes[k])}`;
      }
    }
    return null;
  }

  async _checkAndResetForNewDay(statusRes, prevHotelTimeMinutes) {
    const state = this.store.state;
    const hasStoredDay =
      state.lastEventId !== 0 ||
      state.seenEventIds.size > 0 ||
      state.bookings.size > 0 ||
      state.finished ||
      state.firstEventSignature !== null;

    const liveMarker = this._extractDayMarker(statusRes);
    const liveMin = parseHotelTime(statusRes?.hotel_time);

    if (!hasStoredDay) {
      if (liveMarker) state.dayMarker = liveMarker;
      this.needsDayIdentityCheck = false;
      return false;
    }

    // Signal 1: Previous run was finished, now a non-finished run is active
    const statusFinished = extractFinished(statusRes);
    if (state.finished && !statusFinished) {
      this._resetForNewDay('previous_day_finished');
      if (liveMarker) this.store.state.dayMarker = liveMarker;
      return true;
    }

    // Signal 2: /status exposes a different day/run/session marker
    if (liveMarker && state.dayMarker && liveMarker !== state.dayMarker) {
      this._resetForNewDay('day_marker_changed');
      this.store.state.dayMarker = liveMarker;
      return true;
    }

    // Signal 3: Hotel clock moved backwards by >= 30 minutes (captured BEFORE onHotelTime overwrote state!)
    if (prevHotelTimeMinutes !== null && liveMin !== null && liveMin + 30 < prevHotelTimeMinutes) {
      this._resetForNewDay(`clock_reset_${formatMinutes(prevHotelTimeMinutes)}_to_${formatMinutes(liveMin)}`);
      if (liveMarker) this.store.state.dayMarker = liveMarker;
      return true;
    }

    // Signal 4: Verify first event signature via GET /events?after=0 on startup or after leaving 409 waiting state
    if (this.needsDayIdentityCheck && !statusFinished) {
      this.needsDayIdentityCheck = false;
      try {
        const firstPage = await this.api.getEvents(0, 'low');
        const { events } = extractEventsPayload(firstPage, 0);
        if (events.length === 0 && (state.seenEventIds.size > 0 || state.lastEventId !== 0)) {
          // Server has zero events right now, yet our local state already had events -> brand-new day!
          this._resetForNewDay('events_cleared');
          if (liveMarker) this.store.state.dayMarker = liveMarker;
          return true;
        }
        if (events.length > 0 && state.firstEventSignature !== null) {
          const liveSig = computeEventSignature(events[0]);
          if (liveSig && liveSig !== state.firstEventSignature) {
            this._resetForNewDay('first_event_changed');
            if (liveMarker) this.store.state.dayMarker = liveMarker;
            return true;
          }
        }
      } catch {
        // Ignore transient failure; Signal 5 (/bookings overlap) will still catch stale days
      }
    }

    if (liveMarker && !state.dayMarker) state.dayMarker = liveMarker;
    return false;
  }

  _hasZeroBookingOverlap(bookingsRes) {
    const state = this.store.state;
    const list = Array.isArray(bookingsRes)
      ? bookingsRes
      : Array.isArray(bookingsRes?.bookings)
        ? bookingsRes.bookings
        : [];
    if (state.bookings.size < 2 || list.length < 2) return false;
    let overlap = 0;
    for (const raw of list) {
      const id = String(raw.booking_id ?? raw.id ?? '');
      if (id && state.bookings.has(id)) {
        overlap++;
        break;
      }
    }
    if (overlap > 0) return false;
    // Also double-check physical room occupancy doesn't match stored bookings
    for (const r of state.rooms.values()) {
      if (r.occupiedBy && state.bookings.has(r.occupiedBy)) {
        // If room reports an occupant from our stored bookings, wait to be safe (could be transient)
        return false;
      }
    }
    return true;
  }

  async _drainEvents() {
    const state = this.store.state;
    let totalNew = 0;
    const dirtyBookingsForConstraints = new Set();
    const newNotices = [];

    for (let page = 0; page < 20; page++) {
      const after = state.lastEventId ?? 0;
      const res = await this.api.getEvents(after, 'normal');
      const { events, next } = extractEventsPayload(res, after);
      if (!events || events.length === 0) break;

      let progressed = false;
      for (const evt of events) {
        const outcome = this.store.applyEvent(evt);
        if (outcome.applied) {
          totalNew++;
          progressed = true;
          if (outcome.needsConstraintParse && outcome.bookingId) {
            dirtyBookingsForConstraints.add(outcome.bookingId);
          }
          if (outcome.type === 'notice' && outcome.noticeId) {
            const notice = state.notices.find((n) => n.noticeId === outcome.noticeId);
            if (notice) newNotices.push(notice);
          }
          if (outcome.type === 'guest.checked_out' || outcome.type === 'cleaning.finished' || outcome.type === 'repair.finished') {
            this.forceRoomsRefresh = true;
          }
          if (outcome.type === 'guest.arrived') {
            const b = state.bookings.get(outcome.bookingId);
            if (!b || b.hasAuthoritativeDetails === false) {
              this.forceBookingsRefresh = true;
              this._log('WARN', `Guest arrived without full booking details (${outcome.bookingId}) — forcing /bookings refresh and reserving larger/step-free room if needed.`);
            }
            this._log('INFO', `Guest arrived: ${b?.guest ?? outcome.bookingId} (${outcome.bookingId}, type=${b?.roomType}, step_free=${b?.stepFree}, room=${b?.room ?? 'none'})`);
          }
          if (outcome.type === 'booking.cancelled') {
            this._log('INFO', `Booking cancelled: ${outcome.bookingId}`);
          }
          if (outcome.type === 'guest.checked_out') {
            this._log('INFO', `Guest checked out: ${outcome.bookingId} from room ${outcome.room}`);
          }
          if (outcome.type === 'cleaning.finished') {
            this._log('INFO', `Cleaning finished: room ${outcome.room}`);
          }
          if (outcome.type === 'repair.finished') {
            this._log('INFO', `Repair finished: room ${outcome.room}`);
          }
        }
      }

      if (next !== undefined && next !== null && String(next) !== String(after)) {
        state.lastEventId = next;
        progressed = true;
      }

      if (events.length < 50 || !progressed) break;
    }

    // Parse constraints for newly created / updated bookings
    if (dirtyBookingsForConstraints.size > 0) {
      // Also refresh deterministic group-name links on existing bookings when new guests arrive!
      for (const b of state.bookings.values()) {
        if (dirtyBookingsForConstraints.has(b.bookingId)) continue;
        if (b.comment && /\b(?:same floor|next to|next door|beside|adjacent|adjoining|connecting|together|travell?ing with|staying with|with my|booked with|group with|joining|away from|not next to|not near|friend|colleague)\b/i.test(b.comment)) {
          b.constraintsParsedFor = null;
          dirtyBookingsForConstraints.add(b.bookingId);
        }
      }
    }
    for (const id of dirtyBookingsForConstraints) {
      const b = state.bookings.get(id);
      if (b) await this._syncConstraintsForBooking(b, { useAi: true });
    }

    // Handle any newly received notices
    for (const notice of newNotices) {
      await this._handleNewNotice(notice);
    }

    return totalNew;
  }

  async _executeAssignments(plan, overrides) {
    if (overrides.pauseAssign) return;
    const state = this.store.state;
    const nowMin = state.hotelTimeMinutes;
    const actions = [];

    for (const [bookingId, targetRoomNum] of plan.assignments.entries()) {
      const booking = state.bookings.get(bookingId);
      if (!booking || booking.status === 'cancelled' || booking.status === 'checked_out') continue;
      if (booking.room === targetRoomNum && booking.status === 'checked_in') continue;

      const targetRoom = state.rooms.get(targetRoomNum);
      if (!targetRoom) continue;

      // Never assign a room occupied by SOMEONE ELSE
      if (targetRoom.occupiedBy && targetRoom.occupiedBy !== bookingId) continue;

      const isForcedMove = booking.status === 'checked_in' && booking.room !== null && booking.room !== targetRoomNum;
      const isWaiting = booking.status === 'waiting';
      const isManualForce = Number(overrides.forceAssign?.[bookingId]) === targetRoomNum;
      const arrivalMin = booking.arrivalOverrideMinutes ?? booking.arrivalMinutes;
      const withinLead = arrivalMin === null || nowMin === null || (arrivalMin - nowMin <= this.config.preAssignLeadMinutes);

      // Don't blindly pre-assign placeholder bookings before we know their real room_type / step_free / comment!
      if (booking.status === 'expected' && booking.hasAuthoritativeDetails === false && !isManualForce) {
        continue;
      }

      // For waiting guests or forced moves, require CLEAN room right now (unless no clean option exists and we need to wait for cleaner!)
      if (isWaiting || isForcedMove) {
        if (!targetRoom.clean && !isManualForce) {
          // Wait for cleaner (scheduler prioritizes this room #1!)
          continue;
        }
        actions.push({
          priority: isWaiting ? 0 : 1,
          booking,
          targetRoom,
          isForcedMove,
          reason: isForcedMove
            ? (plan.forcedMoveReasons.get(bookingId) ?? 'Forced move')
            : (isWaiting ? 'Waiting guest arrival' : 'Manual force'),
        });
      } else if (booking.status === 'expected' && booking.room !== targetRoomNum) {
        // Pre-assign within lead window when clean (or manual force!)
        if ((withinLead && targetRoom.clean) || isManualForce) {
          actions.push({
            priority: 2,
            booking,
            targetRoom,
            isForcedMove: false,
            reason: isManualForce ? 'Manual force' : `Pre-assign (${arrivalMin !== null && nowMin !== null ? Math.round(arrivalMin - nowMin) + 'm before arrival' : 'expected'})`,
          });
        }
      }
    }

    actions.sort((a, b) => a.priority - b.priority);

    for (const act of actions) {
      const { booking, targetRoom, isForcedMove, reason } = act;
      const cdKey = `assign:${booking.bookingId}:${targetRoom.room}`;
      if (this.store.isOnCooldown(cdKey)) continue;

      const prevRoom = booking.room;
      try {
        await this.api.assign(booking.bookingId, targetRoom.room, act.priority <= 1 ? 'high' : 'normal');
        booking.room = targetRoom.room;
        if (isForcedMove && prevRoom !== null && prevRoom !== targetRoom.room) {
          const oldRoom = state.rooms.get(prevRoom);
          if (oldRoom && oldRoom.occupiedBy === booking.bookingId) {
            oldRoom.occupiedBy = null;
          }
          // Prevent domino effect: if an expected booking was pre-assigned to targetRoom on the server,
          // immediately clear it and re-assign it to a different free clean room so the server never sends them into an occupied room!
          for (const other of state.bookings.values()) {
            if (other.bookingId !== booking.bookingId && other.status === 'expected' && other.room === targetRoom.room) {
              other.room = null;
              this._log('WARN', `Displaced pre-assigned expected guest ${other.guest} (${other.bookingId}) from room ${targetRoom.room} — will reassign immediately.`);
              this.store.logAction('preassign_displaced', `Displaced ${other.bookingId} from ${targetRoom.room} due to forced move of ${booking.bookingId}`, {
                displacedBookingId: other.bookingId,
                movedBookingId: booking.bookingId,
                room: targetRoom.room,
              });
            }
          }
          state.metrics.moves++;
          this._log('WARN', `MOVED staying guest ${booking.guest} (${booking.bookingId}): ${prevRoom} -> ${targetRoom.room} (${reason})`);
        } else {
          this._log('INFO', `Assigned ${booking.guest} (${booking.bookingId}, ${booking.roomType}${booking.stepFree ? ', step_free' : ''}) -> room ${targetRoom.room} (${reason})`);
        }
        if (booking.status === 'waiting') {
          booking.status = 'checked_in';
          targetRoom.occupiedBy = booking.bookingId;
          // Track so we verify via GET /rooms that the server actually accepted the assignment (POST /assign returns 200 even on too-small rooms!)
          this.pendingSeatVerifications.set(booking.bookingId, {
            room: targetRoom.room,
            assignedAtMs: Date.now(),
            roomType: targetRoom.type,
            floor: targetRoom.floor,
          });
        }
        state.metrics.assigned++;
        this.store.clearCooldown(cdKey);
        this.forceRoomsRefresh = true;
        this.store.logAction(isForcedMove ? 'move' : 'assign', `${booking.guest} (${booking.bookingId}) -> ${targetRoom.room} (${reason})`, {
          bookingId: booking.bookingId,
          fromRoom: prevRoom,
          toRoom: targetRoom.room,
          reason,
        });
      } catch (err) {
        state.metrics.apiErrors++;
        const isMissingBooking = err.status === 404 && /no such booking|unknown booking|booking not found/i.test(err.message);
        if (isMissingBooking) {
          // Stop retrying forever! Remove stale booking, release any reserved room, and re-verify bookings/day on next tick.
          state.cancelledBookingIds.add(booking.bookingId);
          state.bookings.delete(booking.bookingId);
          for (const rm of state.rooms.values()) {
            if (rm.occupiedBy === booking.bookingId) rm.occupiedBy = null;
          }
          this.store.clearCooldown(cdKey);
          this.forceRoomsRefresh = true;
          this.lastBookingsPollMs = 0;
          this.needsDayIdentityCheck = true;
          this._log('WARN', `Removed missing booking ${booking.bookingId} (${err.message}); triggering fresh bookings & day check.`);
          this.store.logAction('booking_removed', `Removed missing booking ${booking.bookingId} after 404`, { bookingId: booking.bookingId, error: err.message });
          this.store.save();
          continue;
        }
        this.store.setActionCooldown(cdKey, 5000, err.message);
        this._log('ERROR', `Failed to assign ${booking.bookingId} -> ${targetRoom.room}: ${err.message}`);
      }
    }
  }

  async _executeRepairs(overrides) {
    const job = selectRepairJob(this.store.state, overrides, {
      isOnCooldown: (k) => this.store.isOnCooldown(k),
    });
    if (!job) return;
    try {
      await this.api.repair(job.room, 'high');
      const nowMin = this.store.state.hotelTimeMinutes;
      this.store.state.activeRepair = {
        room: job.room,
        startedAt: nowMin,
        expectedFinishAt: nowMin !== null ? nowMin + 45 : null,
        reason: job.reason,
        messageId: job.messageId,
      };
      this.store.state.repairQueue = this.store.state.repairQueue.filter((j) => j.room !== job.room);
      const rm = this.store.state.rooms.get(job.room);
      if (rm) rm.repairActive = true;
      this.store.state.metrics.repairsStarted++;
      this._log('INFO', `Dispatched repair person -> room ${job.room} (${job.reason.slice(0, 60)})`);
      this.store.logAction('repair', `Started repair on room ${job.room}`, job);
    } catch (err) {
      this.store.state.metrics.apiErrors++;
      // If repair person is busy on server, back off briefly
      this.store.setActionCooldown(`repair:${job.room}`, 8000, err.message);
      this._log('WARN', `Repair dispatch deferred for room ${job.room}: ${err.message}`);
    }
  }

  async _executeCleanings(plan, overrides) {
    const jobs = selectCleanJobs(this.store.state, overrides, plan, {
      isOnCooldown: (k) => this.store.isOnCooldown(k),
    });
    for (const job of jobs) {
      try {
        await this.api.clean(job.room, 'normal');
        const nowMin = this.store.state.hotelTimeMinutes;
        this.store.state.activeCleanings.set(job.room, {
          room: job.room,
          startedAt: nowMin,
          expectedFinishAt: nowMin !== null ? nowMin + 30 : null,
        });
        const rm = this.store.state.rooms.get(job.room);
        if (rm) rm.cleanerInside = true;
        this.store.state.metrics.cleaningsStarted++;
        this._log('INFO', `Dispatched cleaner -> room ${job.room} (${job.reason})`);
        this.store.logAction('clean', `Started cleaning room ${job.room} (${job.reason})`, job);
      } catch (err) {
        this.store.state.metrics.apiErrors++;
        this.store.setActionCooldown(`clean:${job.room}`, 6000, err.message);
        this._log('WARN', `Cleaning dispatch deferred for room ${job.room}: ${err.message}`);
        // If no cleaner available, stop attempting more right now
        if (/cleaner|busy|no free|available|occupied/i.test(err.message)) {
          this.forceRoomsRefresh = true;
          if (/cleaner|busy|no free|available/i.test(err.message)) break;
        }
      }
    }
  }

  async tick() {
    if (this._busy) return;
    this._busy = true;
    try {
      const now = Date.now();
      const state = this.store.state;

      // 1) Status check (every 5s or on startup)
      let statusRes = null;
      if (state.dayStatus !== 'running' || now - this.lastStatusPollMs >= 5000) {
        const prevHotelTimeMinutes = state.hotelTimeMinutes;
        try {
          statusRes = await this.api.getStatus('low');
          this.lastStatusPollMs = now;
          this.lastError = null;
        } catch (err) {
          if (err instanceof DayNotRunningError) {
            state.dayStatus = 'waiting';
            this.needsDayIdentityCheck = true;
            if (!this.waitingLogged) {
              this._log('INFO', 'No hotel day is running yet. Waiting for you to start a day on the interview page...');
              this.waitingLogged = true;
            }
            return;
          }
          throw err;
        }

        if (this.waitingLogged) {
          this._log('INFO', 'Hotel day is live! Checking day identity and starting autonomous operations.');
          this.waitingLogged = false;
          this.needsDayIdentityCheck = true;
        }

        await this._checkAndResetForNewDay(statusRes, prevHotelTimeMinutes);
        const curState = this.store.state;
        if (extractFinished(statusRes)) {
          curState.dayStatus = 'finished';
          curState.finished = true;
          curState.scoreSummary = statusRes;
          if (!this.finishedLogged) {
            this._log('INFO', `Hotel day finished! Summary: ${JSON.stringify(statusRes)}`);
            this.finishedLogged = true;
            this.store.save();
          }
          return;
        }
        curState.dayStatus = 'running';
        curState.finished = false;
      }

      const activeState = this.store.state;

      // 2) Initial / periodic room sync
      if (activeState.rooms.size === 0 || this.forceRoomsRefresh || now - this.lastRoomsPollMs >= this.config.pollRoomsMs) {
        const roomsRes = await this.api.getRooms('low');
        this.store.syncRooms(roomsRes);
        this.lastRoomsPollMs = now;
        this.forceRoomsRefresh = false;

        // Verify recent waiting-guest assignments against authoritative GET /rooms!
        for (const [bId, info] of this.pendingSeatVerifications.entries()) {
          if (Date.now() - info.assignedAtMs < 1500) continue;
          const b = this.store.state.bookings.get(bId);
          const rm = this.store.state.rooms.get(info.room);
          if (!b || b.status === 'cancelled' || b.status === 'checked_out') {
            this.pendingSeatVerifications.delete(bId);
            continue;
          }
          if (rm && rm.occupiedBy === bId) {
            // Confirmed seated!
            this.pendingSeatVerifications.delete(bId);
            continue;
          }
          // Server did NOT seat the guest into this room — likely silently rejected (too small or wrong floor)!
          this.pendingSeatVerifications.delete(bId);
          b.rejectedRooms = Array.from(new Set([...(b.rejectedRooms ?? []), info.room]));
          b.status = 'waiting';
          b.room = null;
          this.forceBookingsRefresh = true;
          this._log('WARN', `Server did not seat ${b.guest} (${bId}) in room ${info.room} (${info.roomType}, F${info.floor}) — marking room rejected and re-solving!`);
          this.store.logAction('assign_rejected', `Detected silent rejection: ${bId} not in room ${info.room}`, { bookingId: bId, room: info.room });
        }
      }

      // 3) Initial / periodic booking report sync (ALL pages! Azzurro paginates ~8 bookings per page)
      const fetchAllBookings = async () => {
        if (typeof this.api.getAllBookings === 'function') return this.api.getAllBookings('low');
        return this.api.getBookings('low');
      };
      if (activeState.bookings.size === 0 || this.forceBookingsRefresh || now - this.lastBookingsPollMs >= this.config.pollBookingsMs) {
        const bookingsRes = await fetchAllBookings();
        this.forceBookingsRefresh = false;
        if (this._hasZeroBookingOverlap(bookingsRes)) {
          this._resetForNewDay('bookings_replaced');
          const freshRooms = await this.api.getRooms('low');
          this.store.syncRooms(freshRooms);
          this.store.state.dayStatus = 'running';
          this.lastRoomsPollMs = now;
        }
        const toParse = this.store.syncBookings(bookingsRes);
        this.lastBookingsPollMs = now;
        for (const b of toParse) {
          await this._syncConstraintsForBooking(b, { useAi: true });
        }
      }

      // 4) Drain live events (authoritative!)
      await this._drainEvents();

      // If an arriving guest was missing full details, refresh ALL pages of /bookings RIGHT NOW before assigning them a room!
      if (this.forceBookingsRefresh) {
        const freshBookings = await fetchAllBookings();
        this.forceBookingsRefresh = false;
        const hydrated = this.store.syncBookings(freshBookings);
        this.lastBookingsPollMs = Date.now();
        for (const b of hydrated) {
          await this._syncConstraintsForBooking(b, { useAi: true });
        }
      }

      // Ensure any booking with an unparsed comment gets parsed
      for (const b of this.store.state.bookings.values()) {
        if (!b.constraints || b.constraintsParsedFor !== (b.comment ?? '')) {
          await this._syncConstraintsForBooking(b, { useAi: true });
        }
      }

      const overrides = this._buildEffectiveOverrides();

      // 5) Answer guest messages immediately (safety replies < 30 hotel min!) & enqueue repairs
      await this._processUnrepliedMessages(overrides);

      // 6) Compute optimal room assignments globally
      const plan = solveAssignments(this.store.state, overrides);
      this.lastPlan = plan;

      // 7) Assign rooms (waiting guests, forced moves, pre-assignments)
      await this._executeAssignments(plan, overrides);

      // 8) Dispatch repair person
      await this._executeRepairs(overrides);

      // 9) Dispatch cleaners (prioritizing waiting guests, upcoming arrivals, scarce rooms, 4h SLA)
      await this._executeCleanings(plan, overrides);

      // 10) Persist state periodically
      if (now - this.lastSaveMs >= 3000) {
        this.store.save();
        this.lastSaveMs = now;
      }
    } catch (err) {
      if (err instanceof DayNotRunningError) {
        this.store.state.dayStatus = 'waiting';
        return;
      }
      this.lastError = err.message;
      this.store.state.metrics.apiErrors++;
      this._log('ERROR', `Tick error: ${err.message}`);
    } finally {
      this._busy = false;
    }
  }

  async run() {
    this.running = true;
    const aiInfo = this.ai.getInfo();
    this._log('INFO', `Starting Azzurro Autonomous Hotel Controller`);
    this._log('INFO', `API: ${this.config.apiBase} | maxRPS: ${this.config.maxRequestsPerSecond} | AI: ${aiInfo.enabled ? `${aiInfo.provider} (${aiInfo.model})` : 'deterministic-only (set GEMINI_API_KEY/OPENAI_API_KEY/ANTHROPIC_API_KEY to enable)'}`);
    this._log('INFO', `Auto-apply high-confidence notices: ${this.config.autoApplyNotices} | State dir: ${this.config.stateDir}`);

    while (this.running) {
      await this.tick();
      const delay = this.store.state.dayStatus === 'waiting'
        ? 4000
        : this.store.state.dayStatus === 'finished'
          ? 10000
          : this.config.pollEventsMs;
      await sleep(delay);
    }
  }

  stop() {
    this.running = false;
    this.store.save();
  }

  /**
   * Snapshot for dashboard / CLI inspection.
   */
  getSnapshot() {
    const state = this.store.state;
    const effOverrides = this._buildEffectiveOverrides();
    const plan = this.lastPlan ?? solveAssignments(state, effOverrides);
    const rooms = Array.from(state.rooms.values())
      .sort((a, b) => a.room - b.room)
      .map((r) => {
        const plannedBookingId = Array.from(plan.assignments.entries()).find(([, rn]) => rn === r.room)?.[0] ?? null;
        const occupant = r.occupiedBy ? state.bookings.get(r.occupiedBy) : null;
        const planned = plannedBookingId ? state.bookings.get(plannedBookingId) : null;
        return {
          ...r,
          occupantName: occupant?.guest ?? null,
          plannedBookingId,
          plannedGuestName: planned?.guest ?? null,
          plannedStatus: planned?.status ?? null,
          cleaningJob: state.activeCleanings.get(r.room) ?? null,
          isBlocked: effOverrides.blockedRooms.includes(r.room) || effOverrides.blockedFloors.includes(r.floor),
          isVacate: effOverrides.vacateRooms.includes(r.room) || effOverrides.vacateFloors.includes(r.floor),
          isNoisy: effOverrides.noisyRooms.includes(r.room) || effOverrides.noisyFloors.includes(r.floor),
        };
      });

    const bookings = Array.from(state.bookings.values())
      .sort((a, b) => (a.arrivalOverrideMinutes ?? a.arrivalMinutes ?? 9999) - (b.arrivalOverrideMinutes ?? b.arrivalMinutes ?? 9999))
      .map((b) => ({
        ...b,
        plannedRoom: plan.assignments.get(b.bookingId) ?? null,
      }));

    const messages = Array.from(state.messages.values())
      .sort((a, b) => (b.occurredAtMin ?? 0) - (a.occurredAtMin ?? 0));

    return {
      hotelTimeRaw: state.hotelTimeRaw ?? formatMinutes(state.hotelTimeMinutes),
      hotelTimeMinutes: state.hotelTimeMinutes,
      dayStatus: state.dayStatus,
      finished: state.finished,
      scoreSummary: state.scoreSummary,
      ai: this.ai.getInfo(),
      apiStats: this.api.stats,
      metrics: state.metrics,
      lastError: this.lastError,
      rooms,
      bookings,
      messages,
      notices: [...state.notices].reverse(),
      autoOverrides: state.autoOverrides,
      manualOverrides: this.overrides.manual,
      effectiveOverrides: effOverrides,
      activeCleanings: Array.from(state.activeCleanings.values()),
      activeRepair: state.activeRepair,
      repairQueue: state.repairQueue,
      forcedMoves: plan.forcedMoves,
      unassigned: plan.unassigned,
      recentActions: [...state.actionLog].reverse().slice(0, 40),
      recentEvents: [...state.recentEvents].reverse().slice(0, 40),
    };
  }
}
