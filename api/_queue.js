'use strict';
// Durable refund/payout queue on top of api/_store.js.
//
// Every refund and App-to-User payout attempt is recorded (when the
// store is configured) under a deterministic id derived from its
// idempotency key, so retries update the SAME queue record: status,
// attempts, amount, item, payment, network, blocker code and
// timestamps. A record already marked sent is never executed again.
// The recipient uid lives only inside the stored server record (needed
// to retry) — it is stripped from every client/admin view and never
// reaches logs or admin alerts. When the store is not configured the
// queue is logs-only: the payout still attempts exactly as before and
// stored=false is reported honestly.
const crypto = require('crypto');

const COLLECTION = 'queue';

function queueId(idempotencyKey) {
  const s = String(idempotencyKey || '').replace(/[^A-Za-z0-9:_-]/g, '-');
  if (s.length >= 8 && s.length <= 64) return s;
  return 'q-' + crypto.createHash('sha256').update(String(idempotencyKey || '')).digest('hex').slice(0, 48);
}
function nowIso(now) { return new Date(now ? now() : Date.now()).toISOString(); }
function indexesFor(record) {
  return [
    { name: 'uid', value: record.uid },
    { name: 'status', value: record.status },
    { name: 'type', value: record.type },
  ];
}

// Idempotent enqueue: an existing record is returned untouched (attempts
// and status preserved), never reset by a retry. Creation is
// insert-if-absent, so two instances racing the same idempotency key
// cannot overwrite each other's record (e.g. reset a sent record back
// to pending and pay twice).
async function enqueue(store, input, now) {
  const id = queueId(input.idempotencyKey);
  const existing = await store.get(COLLECTION, id);
  if (existing.record) {
    return { record: existing.record, created: false, stored: true, configured: existing.configured };
  }
  const ts = nowIso(now);
  const record = {
    id,
    type: input.type || 'payout',
    kind: input.kind || null,
    status: 'pending',
    attempts: 0,
    amount: Number(input.amount),
    itemId: input.itemId ? String(input.itemId).slice(0, 128) : null,
    paymentId: input.paymentId ? String(input.paymentId).slice(0, 128) : null,
    payoutPaymentId: null,
    txid: null,
    network: input.network || null,
    code: null,
    uid: input.uid ? String(input.uid).slice(0, 128) : null, // server-only, never exposed
    idempotencyKey: String(input.idempotencyKey || '').slice(0, 128),
    createdAt: ts,
    updatedAt: ts,
    lastAttemptAt: null,
    sentAt: null,
  };
  const created = store.create
    ? await store.create(COLLECTION, record, indexesFor(record))
    : await store.put(COLLECTION, record, indexesFor(record));
  if (created.exists) { // another instance won the create race
    const winner = await store.get(COLLECTION, id);
    if (winner.record) {
      return { record: winner.record, created: false, stored: true, configured: winner.configured };
    }
  }
  return { record, created: true, stored: created.stored, configured: created.configured,
    code: created.code || existing.code || null };
}

async function save(store, record, now, previousStatus) {
  record.updatedAt = nowIso(now);
  const put = await store.put(COLLECTION, record, indexesFor(record),
    previousStatus && previousStatus !== record.status
      ? { previousIndexes: [{ name: 'status', value: previousStatus }] } : undefined);
  return { stored: put.stored, configured: put.configured, code: put.code || null };
}
// One retry for the post-execution save: a sent payout whose record
// failed to persist is the one state that could double-pay on retry.
async function saveWithRetry(store, record, now, previousStatus) {
  let saved = await save(store, record, now, previousStatus);
  if (saved.configured && !saved.stored) {
    await new Promise(r => setTimeout(r, 250));
    saved = await save(store, record, now, previousStatus);
  }
  return saved;
}

// Run one payout attempt through the queue. `execute` performs the real
// A2U payout (api/_a2u.js) and resolves {paymentId, txid, network} or
// throws with a blocker `code`. Never throws for a payout failure:
// returns {ok:false, error, record, stored, configured} so callers can
// answer "pending/blocked" honestly. A sent record short-circuits.
//
// Cross-instance safety: when the store is configured, execution holds
// a Redis lock (one payout at a time across ALL serverless instances —
// the Pi sequence-number constraint is per wallet, not per process)
// and the record is re-read under the lock, so a concurrent attempt
// that already sent is seen and never re-executed. If the lock cannot
// be acquired, or the configured store cannot persist the attempt, the
// payout fails closed as pending/blocked and is NOT executed unlocked.
// Only the logs-only fallback (store not configured at all) executes
// without the lock, relying on the per-instance serializer as before.
async function attemptQueued(store, input, execute, now, opts) {
  const o = opts || {};
  const enq = await enqueue(store, input, now);
  const record = enq.record;
  if (record.status === 'sent') {
    return { ok: true, alreadySent: true, record, stored: enq.stored, configured: enq.configured,
      result: { paymentId: record.payoutPaymentId, txid: record.txid, network: record.network } };
  }
  const blocked = (code, status, message) => ({
    ok: false, alreadySent: false, record,
    error: Object.assign(new Error(message), { code, status }),
    stored: enq.stored, configured: enq.configured,
  });
  if (enq.configured && !enq.stored) {
    return blocked(enq.code || 'store_unavailable', 503,
      'Record store is configured but unavailable, so the payout was not executed. It stays pending; retrying with the same idempotency key is safe.');
  }
  let lock = null;
  if (store.configured && store.acquireLock) {
    lock = await store.acquireLock('payout', {
      ttlMs: o.lockTtlMs || 90000,
      waitMs: o.lockWaitMs === undefined ? 8000 : o.lockWaitMs,
    });
    if (!lock.acquired) {
      return lock.code === 'lock_busy'
        ? blocked('payout_in_progress', 409,
          'Another payout is already in progress. This payout stays pending and was not executed; retry shortly with the same idempotency key.')
        : blocked('payout_lock_unavailable', 503,
          'Payout lock is unavailable, so the payout was not executed. It stays pending; retrying with the same idempotency key is safe.');
    }
  }
  try {
    // Re-read under the lock: a concurrent instance may have sent it.
    let current = record;
    if (lock) {
      const fresh = await store.get(COLLECTION, record.id);
      if (fresh.code) {
        return blocked(fresh.code, 503,
          'Record store is unavailable, so the payout was not executed. It stays pending; retrying with the same idempotency key is safe.');
      }
      if (fresh.record) current = fresh.record;
      if (current.status === 'sent') {
        return { ok: true, alreadySent: true, record: current, stored: true,
          configured: enq.configured,
          result: { paymentId: current.payoutPaymentId, txid: current.txid, network: current.network } };
      }
    }
    const previousStatus = current.status;
    current.attempts = (Number(current.attempts) || 0) + 1;
    current.lastAttemptAt = nowIso(now);
    current.status = 'pending';
    current.amount = Number(input.amount);
    if (input.uid) current.uid = String(input.uid).slice(0, 128);
    let saved = await save(store, current, now, previousStatus);
    if (saved.configured && !saved.stored) {
      return { ok: false, alreadySent: false, record: current,
        error: Object.assign(new Error(
          'Record store is configured but unavailable, so the payout was not executed. It stays pending; retrying with the same idempotency key is safe.'),
          { code: saved.code || 'store_unavailable', status: 503 }),
        stored: false, configured: saved.configured };
    }
    try {
      const result = await execute();
      current.status = 'sent';
      current.code = input.sentCode || 'payout_sent';
      current.payoutPaymentId = result.paymentId || current.payoutPaymentId;
      current.txid = result.txid || current.txid;
      current.network = result.network || current.network;
      current.sentAt = nowIso(now);
      saved = await saveWithRetry(store, current, now, 'pending');
      return { ok: true, alreadySent: false, record: current, result, stored: saved.stored, configured: saved.configured };
    } catch (e) {
      current.status = 'blocked';
      current.code = (e && e.code) || 'payout_failed';
      if (e && e.extra && e.extra.paymentId) current.payoutPaymentId = e.extra.paymentId;
      if (e && e.extra && e.extra.network) current.network = e.extra.network;
      saved = await saveWithRetry(store, current, now, 'pending');
      return { ok: false, alreadySent: false, record: current, error: e, stored: saved.stored, configured: saved.configured };
    }
  } finally {
    if (lock) await lock.release().catch(() => {});
  }
}

// Client/admin-safe view: no uid, no idempotency key.
function publicQueueRecord(record) {
  if (!record) return null;
  return {
    id: record.id, type: record.type, kind: record.kind || null,
    status: record.status, attempts: Number(record.attempts) || 0,
    amount: Number(record.amount), itemId: record.itemId || null,
    paymentId: record.paymentId || null,
    payoutPaymentId: record.payoutPaymentId || null,
    txid: record.txid || null, network: record.network || null,
    code: record.code || null,
    createdAt: record.createdAt || null, updatedAt: record.updatedAt || null,
    lastAttemptAt: record.lastAttemptAt || null, sentAt: record.sentAt || null,
  };
}

// Counts from the three status indexes in 4 Redis commands total
// (3 ZREVRANGE + 1 MGET), counted by each record's ACTUAL status so a
// stale index membership can never inflate a bucket. Capped at 100
// records per status; `truncated` says so honestly instead of the old
// silent 500-record truncation.
async function queueCounts(store) {
  if (!store.configured) {
    return { configured: false, counts: null, pendingAmountPi: null, code: 'store_not_configured', truncated: false };
  }
  const listed = store.listMany
    ? await store.listMany(COLLECTION, ['pending', 'blocked', 'sent'].map(status =>
        ({ indexName: 'status', indexValue: status, limit: 100 })))
    : await store.list(COLLECTION, { limit: 100 });
  if (listed.code) {
    return { configured: true, counts: null, pendingAmountPi: null, code: listed.code, truncated: false };
  }
  const counts = { total: 0, pending: 0, blocked: 0, sent: 0 };
  let pendingAmount = 0;
  for (const r of listed.records) {
    counts.total += 1;
    if (counts[r.status] !== undefined) counts[r.status] += 1;
    if (r.status === 'pending' || r.status === 'blocked') pendingAmount += Number(r.amount) || 0;
  }
  return { configured: true, counts,
    pendingAmountPi: Math.round(pendingAmount * 1e7) / 1e7, code: null,
    truncated: Boolean(listed.truncated) };
}

module.exports = { enqueue, attemptQueued, publicQueueRecord, queueCounts, queueId, COLLECTION };
