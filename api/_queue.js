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
// reaches logs or admin alerts. The recipient's voluntary PUBLIC Pi
// payout address (api/_address.js) is likewise private: it is returned
// in full only by the ADMIN_SECRET manual-pay queue, never to clients,
// admin status, logs or alerts. When the store is not configured the
// queue is logs-only: the payout still attempts exactly as before and
// stored=false is reported honestly.
//
// Manual-paid marking: while Pi outgoing approval is blocked Isaac may
// pay manually from the receiving (WRP) wallet, then mark the queue
// record manual_sent (markManualSent, ADMIN_SECRET endpoint) with the
// on-chain txid + exact amount. manual_sent is terminal exactly like
// sent: automatic retries never execute it again, so a manual payment
// can never be followed by an automatic double-pay.
const crypto = require('crypto');
const { isValidPublicPiAddress } = require('./_address');

const TERMINAL_STATUSES = ['sent', 'manual_sent'];
function isTerminal(record) {
  return Boolean(record && TERMINAL_STATUSES.includes(record.status));
}
function stroops(amount) {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 1e7) : null;
}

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
    // Private: only a checksum-valid public address is ever stored.
    payoutAddress: isValidPublicPiAddress(input.payoutAddress) ? input.payoutAddress.trim() : null,
    idempotencyKey: String(input.idempotencyKey || '').slice(0, 128),
    createdAt: ts,
    updatedAt: ts,
    lastAttemptAt: null,
    sentAt: null,
    manualSentAt: null,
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
  // sent AND manual_sent are terminal: never executed again, so a
  // manual WRP payment can never be followed by an automatic payout.
  if (isTerminal(record)) {
    return { ok: true, alreadySent: true, manualSent: record.status === 'manual_sent',
      record, stored: enq.stored, configured: enq.configured,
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
      if (isTerminal(current)) {
        return { ok: true, alreadySent: true, manualSent: current.status === 'manual_sent',
          record: current, stored: true, configured: enq.configured,
          result: { paymentId: current.payoutPaymentId, txid: current.txid, network: current.network } };
      }
    }
    // Idempotency conflict: the same key with a different recipient or
    // amount must never execute or rewrite the queued obligation (the
    // manual-pay amount is matched against this record exactly).
    if ((current.uid && input.uid && String(current.uid) !== String(input.uid)) ||
        (stroops(current.amount) !== null && stroops(input.amount) !== null &&
         stroops(current.amount) !== stroops(input.amount))) {
      return blocked('idempotency_key_conflict', 409,
        'Idempotency key already used for a different payout amount/recipient. Refusing to execute or rewrite it.');
    }
    const previousStatus = current.status;
    current.attempts = (Number(current.attempts) || 0) + 1;
    current.lastAttemptAt = nowIso(now);
    current.status = 'pending';
    current.amount = Number(input.amount);
    if (input.uid) current.uid = String(input.uid).slice(0, 128);
    // Recipient may add/update their voluntary public address on retry;
    // only a checksum-valid address replaces the stored private one.
    if (isValidPublicPiAddress(input.payoutAddress)) {
      current.payoutAddress = input.payoutAddress.trim();
    }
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

// Client/admin-status-safe view: no uid, no payoutAddress, no
// idempotency key. A manual payment's txid is shown only to the
// recipient (opts.recipient) or the admin (opts.admin); other viewers
// (e.g. the dataset requester) see status manual_sent / paidManual.
function publicQueueRecord(record, opts) {
  if (!record) return null;
  const o = opts || {};
  const manual = record.status === 'manual_sent';
  return {
    type: record.type, kind: record.kind || null,
    status: record.status, attempts: Number(record.attempts) || 0,
    amount: Number(record.amount), itemId: record.itemId || null,
    paymentId: record.paymentId || null,
    payoutPaymentId: record.payoutPaymentId || null,
    txid: manual && !o.recipient && !o.admin ? null : (record.txid || null),
    network: record.network || null,
    code: record.code || null,
    paidManual: manual,
    hasPayoutAddress: Boolean(record.payoutAddress),
    createdAt: record.createdAt || null, updatedAt: record.updatedAt || null,
    lastAttemptAt: record.lastAttemptAt || null, sentAt: record.sentAt || null,
    manualSentAt: record.manualSentAt || null,
  };
}

// ADMIN_SECRET manual-pay view: the ONLY view carrying the full public
// payout address + idempotency key Isaac needs to pay manually from
// the receiving (WRP) wallet and then mark it paid. Still no uid.
function manualQueueRecord(record, payoutAddress) {
  if (!record) return null;
  const address = isValidPublicPiAddress(payoutAddress) ? payoutAddress.trim()
    : (isValidPublicPiAddress(record.payoutAddress) ? record.payoutAddress : null);
  return {
    type: record.type, kind: record.kind || null,
    status: record.status, attempts: Number(record.attempts) || 0,
    amount: Number(record.amount), itemId: record.itemId || null,
    paymentId: record.paymentId || null,
    idempotencyKey: record.idempotencyKey || null,
    payoutAddress: address, hasPayoutAddress: Boolean(address),
    network: record.network || null, code: record.code || null,
    createdAt: record.createdAt || null, updatedAt: record.updatedAt || null,
    lastAttemptAt: record.lastAttemptAt || null,
  };
}

// Counts from the four status indexes in 5 Redis commands total
// (4 ZREVRANGE + 1 MGET), counted by each record's ACTUAL status so a
// stale index membership can never inflate a bucket. Capped at 100
// records per status; `truncated` says so honestly instead of the old
// silent 500-record truncation.
async function queueCounts(store) {
  if (!store.configured) {
    return { configured: false, counts: null, pendingAmountPi: null, code: 'store_not_configured', truncated: false };
  }
  const listed = store.listMany
    ? await store.listMany(COLLECTION, ['pending', 'blocked', 'sent', 'manual_sent'].map(status =>
        ({ indexName: 'status', indexValue: status, limit: 100 })))
    : await store.list(COLLECTION, { limit: 100 });
  if (listed.code) {
    return { configured: true, counts: null, pendingAmountPi: null, code: listed.code, truncated: false };
  }
  const counts = { total: 0, pending: 0, blocked: 0, sent: 0, manual_sent: 0 };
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

// Pending/blocked records awaiting payment (oldest first, capped) for
// the ADMIN_SECRET manual-pay queue. Raw records stay server-side; the
// handler maps them through manualQueueRecord before responding.
async function listManualQueue(store, limit) {
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 50);
  if (!store.configured) {
    return { configured: false, records: [], code: 'store_not_configured', truncated: false };
  }
  const listed = store.listMany
    ? await store.listMany(COLLECTION, ['pending', 'blocked'].map(status =>
        ({ indexName: 'status', indexValue: status, limit: cap })))
    : await store.list(COLLECTION, { limit: cap });
  if (listed.code) {
    return { configured: true, records: [], code: listed.code, truncated: false };
  }
  const records = listed.records
    .filter(r => r.status === 'pending' || r.status === 'blocked')
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return { configured: true, records: records.slice(0, cap), code: null,
    truncated: Boolean(listed.truncated || records.length > cap) };
}

function manualFail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}
// Mark a pending/blocked queue record manual_sent after Isaac paid it
// manually from the receiving (WRP) wallet. Same distributed payout
// lock as automatic execution + re-read under the lock, so marking and
// an automatic attempt can never interleave into a double-pay. Amount
// must match the queued obligation exactly (stroop-exact) and txid
// must be 64 hex. sent/manual_sent are immutable: replaying the same
// txid+amount is idempotent, a different txid is a 409 conflict.
// Fails closed (nothing marked) when the store/lock is unavailable —
// an unpersisted manual mark would not lock out automatic payment.
async function markManualSent(store, input, now, opts) {
  const o = opts || {};
  const idempotencyKey = String((input && input.idempotencyKey) || '');
  const txid = String((input && input.txid) || '').trim().toLowerCase();
  const amount = Number(input && input.amount);
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey)) {
    throw manualFail(400, 'invalid_idempotency_key', 'valid idempotencyKey required');
  }
  if (!/^[0-9a-f]{64}$/.test(txid)) {
    throw manualFail(400, 'invalid_txid', 'txid must be the 64-character hex transaction hash of the manual payment');
  }
  if (!Number.isFinite(amount) || amount <= 0 ||
      Math.abs(amount * 1e7 - Math.round(amount * 1e7)) > 1e-6) {
    throw manualFail(400, 'invalid_amount', 'amount must be a positive Pi amount (max 7 decimal places)');
  }
  if (!store.configured) {
    throw manualFail(503, 'store_not_configured',
      'Record store is not configured, so a manual payment cannot be marked/locked. Nothing was marked; do not rely on manual marking until the store is live.');
  }
  if (!store.acquireLock) {
    throw manualFail(503, 'payout_lock_unavailable',
      'Payout lock is unavailable, so the manual payment was not marked. Retry with the same txid.');
  }
  const lock = await store.acquireLock('payout', {
    ttlMs: o.lockTtlMs || 90000,
    waitMs: o.lockWaitMs === undefined ? 8000 : o.lockWaitMs,
  });
  if (!lock.acquired) {
    throw manualFail(lock.code === 'lock_busy' ? 409 : 503,
      lock.code === 'lock_busy' ? 'payout_in_progress' : 'payout_lock_unavailable',
      'Another payout is in progress or the payout lock is unavailable, so the manual payment was not marked. Retry shortly with the same txid; marking is idempotent.');
  }
  try {
    const got = await store.get(COLLECTION, queueId(idempotencyKey));
    if (got.code) {
      throw manualFail(503, got.code,
        'Record store is unavailable, so the manual payment was not marked. Retry with the same txid.');
    }
    const record = got.record;
    if (!record || String(record.idempotencyKey || '') !== idempotencyKey) {
      throw manualFail(404, 'queue_record_not_found',
        'No queued payout/refund exists for that idempotencyKey. Nothing was marked.');
    }
    if (stroops(record.amount) !== stroops(amount)) {
      throw manualFail(409, 'manual_amount_mismatch',
        'Manual amount does not exactly match the queued amount. Nothing was marked; check the amount paid against the manual-pay queue.');
    }
    if (isTerminal(record)) {
      if (String(record.txid || '').toLowerCase() === txid) {
        return { record, alreadyMarked: true, manualSent: record.status === 'manual_sent',
          stored: true, configured: true };
      }
      throw manualFail(409, 'already_paid_conflict',
        'This payout is already marked paid with a different txid. Refusing to overwrite it; investigate before paying anything again.');
    }
    if (record.status !== 'pending' && record.status !== 'blocked') {
      throw manualFail(409, 'queue_status_not_payable',
        'Only a pending/blocked queued payout can be marked manual_sent. Nothing was marked.');
    }
    const previousStatus = record.status;
    const ts = nowIso(now);
    record.status = 'manual_sent';
    record.code = 'manual_payout_sent';
    record.txid = txid;
    record.sentAt = ts;
    record.manualSentAt = ts;
    const saved = await saveWithRetry(store, record, now, previousStatus);
    if (!saved.stored) {
      throw manualFail(503, saved.code || 'store_unavailable',
        'The manual mark could not be persisted, so it is not locked in. Retry marking with the SAME txid and amount; if the first save actually landed, the retry is idempotent.');
    }
    return { record, alreadyMarked: false, manualSent: true,
      stored: true, configured: true };
  } finally {
    await lock.release().catch(() => {});
  }
}

module.exports = { enqueue, attemptQueued, publicQueueRecord, manualQueueRecord,
  queueCounts, listManualQueue, markManualSent, isTerminal, queueId, COLLECTION };
