'use strict';
// Traffic guards shared by the API handlers: per-instance fixed-window
// rate limiting and request body-size caps.
//
// The limiter is deliberately in-memory, NOT Redis-backed: the shared
// free Upstash database has a monthly command budget, and spending a
// Redis command to decide whether to spend Redis commands would defeat
// the purpose. Per-instance limits still blunt floods (each warm
// serverless instance enforces its own window) at zero command cost.
// Limits are generous because many Pi users share mobile-NAT IPs;
// authenticated write paths additionally limit per uid.

const MAX_BODY_BYTES = 16384; // records are small (description <= 2000 chars)

function createLimiter(opts) {
  const o = opts || {};
  const limit = Math.max(1, Number(o.limit) || 60);
  const windowMs = Math.max(1000, Number(o.windowMs) || 60000);
  const maxKeys = Math.max(100, Number(o.maxKeys) || 10000);
  const buckets = new Map(); // key -> {count, resetAt}
  function check(key, nowMs) {
    const now = Number(nowMs) || Date.now();
    const k = String(key || 'unknown').slice(0, 128);
    let b = buckets.get(k);
    if (!b || now >= b.resetAt) {
      if (!b && buckets.size >= maxKeys) {
        // Bound memory: drop expired buckets, then oldest if still full.
        for (const [bk, bv] of buckets) if (now >= bv.resetAt) buckets.delete(bk);
        while (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
      }
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(k, b);
    }
    b.count += 1;
    if (b.count > limit) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
    }
    return { ok: true, retryAfterSeconds: 0 };
  }
  return { check, size: () => buckets.size, limit, windowMs };
}

function clientIp(req) {
  const headers = (req && req.headers) || {};
  const fwd = String(headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || String(headers['x-real-ip'] || '').trim();
  return /^[A-Za-z0-9.:_-]{1,64}$/.test(ip) ? ip : 'unknown';
}

// Body size is checked from Content-Length when present (Vercel has
// already parsed the body by handler time, so this bounds what we
// process/store, not the platform's own ~4.5MB parse limit).
function bodyTooLarge(req, maxBytes) {
  const max = Number(maxBytes) || MAX_BODY_BYTES;
  const headers = (req && req.headers) || {};
  const declared = Number(headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return true;
  const body = req && req.body;
  if (body === undefined || body === null) return false;
  if (typeof body === 'string') return body.length > max;
  try { return JSON.stringify(body).length > max; } catch (e) { return true; }
}

// Returns true when the request may proceed; otherwise responds
// 413/429 and returns false.
function guard(req, res, json, opts) {
  const o = opts || {};
  if (o.maxBody !== false && bodyTooLarge(req, o.maxBody)) {
    json(res, 413, { error: 'Request body too large.', code: 'body_too_large' });
    return false;
  }
  if (o.limiter) {
    const verdict = o.limiter.check(o.key || clientIp(req), o.now);
    if (!verdict.ok) {
      try { res.setHeader('Retry-After', String(verdict.retryAfterSeconds)); } catch (e) { /* mock res */ }
      json(res, 429, { error: 'Too many requests — please retry shortly.',
        code: 'rate_limited', retryAfterSeconds: verdict.retryAfterSeconds });
      return false;
    }
  }
  return true;
}

// Error responses never leak upstream/internal detail: known client
// errors (4xx with our own message) pass through capped; anything else
// becomes a generic 5xx. The machine-readable code is preserved.
function safeError(e) {
  const status = Number(e && e.status) || 500;
  if (status >= 400 && status < 500) {
    return { status, error: String((e && e.message) || 'Request rejected').slice(0, 300),
      code: (e && e.code) || null };
  }
  return { status: status >= 500 && status < 600 ? status : 500,
    error: 'Server error — please retry shortly.', code: (e && e.code) || null };
}

module.exports = { createLimiter, clientIp, bodyTooLarge, guard, safeError, MAX_BODY_BYTES };
