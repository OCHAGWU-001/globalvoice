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
// and status preserved), never reset by a retry.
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
    uid: input.uid ? String(input.uid) : null, // server-only, never exposed
    idempotencyKey: String(input.idempotencyKey || ''),
    createdAt: ts,
    updatedAt: ts,
    lastAttemptAt: null,
    sentAt: null,
  };
  const put = await store.put(COLLECTION, record, indexesFor(record));
  return { record, created: true, stored: put.stored, configured: put.configured, code: put.code || existing.code || null };
}

async function save(store, record, now) {
  record.updatedAt = nowIso(now);
  const put = await store.put(COLLECTION, record, indexesFor(record));
  return { stored: put.stored, configured: put.configured, code: put.code || null };
}

// Run one payout attempt through the queue. `execute` performs the real
// A2U payout (api/_a2u.js) and resolves {paymentId, txid, network} or
// throws with a blocker `code`. Never throws for a payout failure:
// returns {ok:false, error, record, stored, configured} so callers can
// answer "pending/blocked" honestly. A sent record short-circuits.
async function attemptQueued(store, input, execute, now) {
  const enq = await enqueue(store, input, now);
  const record = enq.record;
  if (record.status === 'sent') {
    return { ok: true, alreadySent: true, record, stored: enq.stored, configured: enq.configured,
      result: { paymentId: record.payoutPaymentId, txid: record.txid, network: record.network } };
  }
  record.attempts = (Number(record.attempts) || 0) + 1;
  record.lastAttemptAt = nowIso(now);
  record.status = 'pending';
  let saved = await save(store, record, now);
  try {
    const result = await execute();
    record.status = 'sent';
    record.code = input.sentCode || 'payout_sent';
    record.payoutPaymentId = result.paymentId || record.payoutPaymentId;
    record.txid = result.txid || record.txid;
    record.network = result.network || record.network;
    record.sentAt = nowIso(now);
    saved = await save(store, record, now);
    return { ok: true, alreadySent: false, record, result, stored: saved.stored, configured: saved.configured };
  } catch (e) {
    record.status = 'blocked';
    record.code = (e && e.code) || 'payout_failed';
    if (e && e.extra && e.extra.paymentId) record.payoutPaymentId = e.extra.paymentId;
    if (e && e.extra && e.extra.network) record.network = e.extra.network;
    saved = await save(store, record, now);
    return { ok: false, alreadySent: false, record, error: e, stored: saved.stored, configured: saved.configured };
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

async function queueCounts(store) {
  if (!store.configured) {
    return { configured: false, counts: null, pendingAmountPi: null, code: 'store_not_configured' };
  }
  const listed = await store.list(COLLECTION, { limit: 500 });
  if (listed.code) {
    return { configured: true, counts: null, pendingAmountPi: null, code: listed.code };
  }
  const counts = { total: 0, pending: 0, blocked: 0, sent: 0 };
  let pendingAmount = 0;
  for (const r of listed.records) {
    counts.total += 1;
    if (counts[r.status] !== undefined) counts[r.status] += 1;
    if (r.status === 'pending' || r.status === 'blocked') pendingAmount += Number(r.amount) || 0;
  }
  return { configured: true, counts,
    pendingAmountPi: Math.round(pendingAmount * 1e7) / 1e7, code: null };
}

module.exports = { enqueue, attemptQueued, publicQueueRecord, queueCounts, queueId, COLLECTION };
