import { parseHotelTime } from './time.js';

export class ApiError extends Error {
  constructor(message, { status = 0, body = null, path = '', method = 'GET', retryable = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.path = path;
    this.method = method;
    this.retryable = retryable;
  }
}

export class DayNotRunningError extends ApiError {
  constructor(message, details) {
    super(message, { ...details, status: 409, retryable: true });
    this.name = 'DayNotRunningError';
  }
}

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNoDayRunningBody(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return /no hotel day is running|day has not started|start one on your interview page|no active day/i.test(text);
}

function isAlreadyRepliedBody(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return /already (?:replied|answered|has a reply)|has already been replied|duplicate reply/i.test(text);
}

export class HotelApiClient {
  constructor({ baseUrl, apiKey, maxRequestsPerSecond = 3, timeoutMs = 10000, onHotelTime = null, onRequest = null }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.maxRps = Math.min(4.5, Math.max(0.5, maxRequestsPerSecond));
    this.minSpacingMs = Math.ceil(1000 / this.maxRps);
    this.timeoutMs = timeoutMs;
    this.onHotelTime = onHotelTime;
    this.onRequest = onRequest;

    this._queue = [];
    this._draining = false;
    this._recentTimestamps = [];
    this._lastSentAt = 0;
    this._seq = 0;
    this.stats = {
      total: 0,
      ok: 0,
      errors: 0,
      retries: 0,
      rateLimited: 0,
    };
  }

  _enqueue(fn, priority = 'normal') {
    const rank = PRIORITY_RANK[priority] ?? 1;
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, rank, seq: ++this._seq, resolve, reject });
      this._queue.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
      if (!this._draining) this._drain();
    });
  }

  async _waitForRateLimitSlot() {
    while (true) {
      const now = Date.now();
      this._recentTimestamps = this._recentTimestamps.filter((t) => now - t < 1000);
      const waitSpacing = Math.max(0, this._lastSentAt + this.minSpacingMs - now);
      const maxInWindow = Math.max(1, Math.floor(this.maxRps));
      const waitWindow = this._recentTimestamps.length >= maxInWindow
        ? Math.max(0, 1000 - (now - this._recentTimestamps[0]) + 10)
        : 0;
      const waitMs = Math.max(waitSpacing, waitWindow);
      if (waitMs <= 0) {
        this._lastSentAt = now;
        this._recentTimestamps.push(now);
        return;
      }
      await sleep(waitMs);
    }
  }

  async _drain() {
    this._draining = true;
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      try {
        await this._waitForRateLimitSlot();
        const result = await item.fn();
        item.resolve(result);
      } catch (err) {
        item.reject(err);
      }
    }
    this._draining = false;
  }

  async _request(method, endpoint, { body = undefined, priority = 'normal', maxRetries = null } = {}) {
    const url = `${this.baseUrl}${endpoint}`;
    const isIdempotent = method === 'GET';
    const allowedRetries = maxRetries ?? (isIdempotent ? 3 : 2);

    let lastError = null;
    for (let attempt = 0; attempt <= allowedRetries; attempt++) {
      try {
        const result = await this._enqueue(async () => {
          this.stats.total++;
          const headers = {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: 'application/json',
          };
          const init = {
            method,
            headers,
            signal: AbortSignal.timeout(this.timeoutMs),
          };
          if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(body);
          }

          const started = Date.now();
          let response;
          try {
            response = await fetch(url, init);
          } catch (networkErr) {
            throw new ApiError(`Network error on ${method} ${endpoint}: ${networkErr.message}`, {
              path: endpoint,
              method,
              retryable: true,
            });
          }

          const rawText = await response.text();
          let data = null;
          if (rawText) {
            try {
              data = JSON.parse(rawText);
            } catch {
              data = rawText;
            }
          }

          const durationMs = Date.now() - started;
          if (this.onRequest) {
            this.onRequest({ method, endpoint, status: response.status, durationMs });
          }

          if (data && typeof data === 'object' && data.hotel_time !== undefined && this.onHotelTime) {
            this.onHotelTime(data.hotel_time, parseHotelTime(data.hotel_time));
          }

          if (!response.ok) {
            const msg = typeof data === 'object' && data?.error
              ? data.error
              : `HTTP ${response.status} on ${method} ${endpoint}`;

            if (response.status === 409 && isNoDayRunningBody(data)) {
              throw new DayNotRunningError(msg, { body: data, path: endpoint, method });
            }
            if (response.status === 429) {
              this.stats.rateLimited++;
              const retryAfterSec = Number(response.headers.get('retry-after'));
              const err = new ApiError(msg, { status: 429, body: data, path: endpoint, method, retryable: true });
              err.retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? retryAfterSec * 1000
                : 1200 * (attempt + 1);
              throw err;
            }
            const retryable = response.status >= 500 || response.status === 408;
            throw new ApiError(msg, { status: response.status, body: data, path: endpoint, method, retryable });
          }

          this.stats.ok++;
          return data;
        }, priority);

        return result;
      } catch (err) {
        lastError = err;
        this.stats.errors++;
        if (err instanceof DayNotRunningError) throw err;

        // If a POST /reply fails with already-replied, return synthetic marker so caller stops retrying
        if (method === 'POST' && endpoint === '/reply' && isAlreadyRepliedBody(err.body)) {
          return { already_replied: true, error: err.message };
        }

        // For non-idempotent POSTs, only retry on 429 or explicit server overload 502/503/504
        const safeToRetry = err.retryable && (
          isIdempotent ||
          err.status === 429 ||
          err.status === 502 ||
          err.status === 503 ||
          err.status === 504
        );

        if (!safeToRetry || attempt >= allowedRetries) {
          throw err;
        }

        this.stats.retries++;
        const delayMs = err.retryAfterMs ?? Math.min(5000, 500 * Math.pow(2, attempt) + Math.random() * 200);
        await sleep(delayMs);
      }
    }

    throw lastError;
  }

  getStatus(priority = 'low') {
    return this._request('GET', '/status', { priority });
  }

  getRooms(priority = 'low') {
    return this._request('GET', '/rooms', { priority });
  }

  getBookings(priority = 'low', page = 1) {
    const query = page > 1 ? `?page=${encodeURIComponent(String(page))}` : '';
    return this._request('GET', `/bookings${query}`, { priority });
  }

  /**
   * Fetch EVERY page of GET /bookings (Azzurro paginates ~8 bookings per page with { page, pages, report_time, bookings }).
   */
  async getAllBookings(priority = 'low', maxPages = 25) {
    const first = await this.getBookings(priority, 1);
    if (Array.isArray(first)) {
      return { bookings: first, pages: 1, report_time: null };
    }
    const all = Array.isArray(first?.bookings) ? [...first.bookings] : [];
    const totalPages = Number(first?.pages ?? first?.total_pages ?? 1);
    if (Number.isFinite(totalPages) && totalPages > 1) {
      const limit = Math.min(totalPages, maxPages);
      for (let p = 2; p <= limit; p++) {
        const nextPage = await this.getBookings(priority, p);
        if (Array.isArray(nextPage?.bookings)) {
          all.push(...nextPage.bookings);
        } else if (Array.isArray(nextPage)) {
          all.push(...nextPage);
        }
      }
    }
    return {
      ...first,
      bookings: all,
      page: 1,
      pages: Number.isFinite(totalPages) ? totalPages : 1,
    };
  }

  getEvents(after = 0, priority = 'normal') {
    return this._request('GET', `/events?after=${encodeURIComponent(String(after))}`, { priority });
  }

  assign(bookingId, room, priority = 'high') {
    return this._request('POST', '/assign', {
      body: { booking_id: bookingId, room: Number(room) },
      priority,
    });
  }

  clean(room, priority = 'normal') {
    return this._request('POST', '/clean', {
      body: { room: Number(room) },
      priority,
    });
  }

  repair(room, priority = 'high') {
    return this._request('POST', '/repair', {
      body: { room: Number(room) },
      priority,
    });
  }

  reply({ message_id, text, topics, escalate }, priority = 'high') {
    return this._request('POST', '/reply', {
      body: {
        message_id,
        text,
        topics: Array.from(new Set(topics)),
        escalate: Boolean(escalate),
      },
      priority,
    });
  }
}
