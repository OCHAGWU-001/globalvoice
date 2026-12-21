'use strict';
// Manual-paid marking + voluntary public payout address (21 Dec 2026).
//
// While Pi outgoing-wallet approval is blocked, Isaac pays queued
// contributor payouts/refunds manually from the receiving (WRP)
// wallet to the recipient's voluntarily-provided PUBLIC Pi address,
// then marks the queue record manual_sent here. That locks the record
// terminal so automatic A2U retries can never double-pay.
//
// - GET  /api/admin/manual-queue — ADMIN_SECRET only. The ONLY response
//   carrying full payout addresses (+ amount/kind/item/idempotencyKey)
//   Isaac needs to pay manually. Never a uid.
// - POST /api/admin/manual-paid  — ADMIN_SECRET only, body
//   {idempotencyKey, txid (64 hex), amount (exact queued amount)}.
//   pending/blocked -> manual_sent under the same distributed payout
//   lock as automatic execution; same-txid replay idempotent, a
//   different txid on a paid record is refused. Emits one allowlisted
//   PI_ADMIN_ALERT manual_payout_sent (app/amount/paymentId/code/
//   network/kind only — never address, uid, txid or key).
// No payment is made by this code, and no seed/secret is ever read.
const queue = require('./_queue');
const { adminOk, emitAdminAlert } = require('./_admin');
const { createLimiter, guard, safeError } = require('./_guard');
const { getSavedPayoutAddress, isValidPublicPiAddress } = require('./_address');
const { storeFromDeps } = require('./_store');

function depsOf(depsOverride) {
  const env = (depsOverride && depsOverride.env) || process.env;
  return {
    env,
    piJson: (depsOverride && depsOverride.piJson) || require('./_pi'),
    store: storeFromDeps(depsOverride, env),
    now: (depsOverride && depsOverride.now) || (() => Date.now()),
    alertDeps: (depsOverride && depsOverride.alertDeps) || { env },
  };
}
function fail(res, json, e) {
  const safe = safeError(e);
  return json(res, safe.status, { error: safe.error, code: safe.code });
}

// Address resolution for a queued record whose own private address is
// missing (e.g. queued before the recipient added one): contribution
// record, dataset request (refund), then the uid's saved address.
// Every candidate is ownership-checked against the queue uid.
async function resolveAddress(store, record) {
  if (isValidPublicPiAddress(record.payoutAddress)) return record.payoutAddress;
  if (record.itemId && record.type !== 'refund') {
    const c = (await store.get('contributions', record.itemId)).record;
    if (c && String(c.contributorUid) === String(record.uid) &&
        isValidPublicPiAddress(c.payoutAddress)) return c.payoutAddress;
  }
  if (record.itemId && record.type === 'refund') {
    const r = (await store.get('requests', record.itemId)).record;
    if (r && String(r.ownerUid) === String(record.uid) &&
        isValidPublicPiAddress(r.refundPayoutAddress)) return r.refundPayoutAddress;
  }
  return getSavedPayoutAddress(store, record.uid);
}

function makeManualQueueHandler(config, depsOverride) {
  const cfg = config || {};
  const ipLimiter = createLimiter({ limit: 30, windowMs: 60000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { json } = d.piJson;
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });
    if (!guard(req, res, json, { limiter: ipLimiter, maxBody: false, now: d.now() })) return;
    if (!adminOk(req, d.env)) {
      return json(res, 403, { error: 'Manual-pay queue requires the admin secret.' });
    }
    try {
      const listed = await queue.listManualQueue(d.store, 50);
      if (!listed.configured || listed.code) {
        return json(res, 503, { ok: false, configured: listed.configured,
          code: listed.code || 'store_unavailable', items: [],
          error: 'Record store is not configured/unavailable, so the manual-pay queue cannot be listed. Nothing here can be marked paid manually until the store is live.' });
      }
      const items = [];
      for (const record of listed.records) {
        items.push(queue.manualQueueRecord(record, await resolveAddress(d.store, record)));
      }
      return json(res, 200, { ok: true, app: cfg.app || 'GlobalVoice',
        configured: true, truncated: listed.truncated, items,
        note: 'Pay each item manually from the receiving (WRP) wallet to payoutAddress for exactly amount Pi, then POST /api/admin/manual-paid with its idempotencyKey, the 64-hex txid and the exact amount. Items without an address have not volunteered one yet — do not pay those manually.' });
    } catch (e) { return fail(res, json, e); }
  };
}

// After marking, mirror the paid-manual status onto the linked
// contribution so the contributor/requester views agree. Idempotent:
// replaying the mark re-runs this sync. A sync failure never unmarks
// the queue (terminal there is what locks out double-pay); it is
// reported so Isaac can replay the same mark to heal it.
async function syncContribution(store, record, now) {
  if (!record.itemId || record.type === 'refund') return { linked: false, updated: false };
  const got = await store.get('contributions', record.itemId);
  const c = got.record;
  if (!c || String(c.contributorUid) !== String(record.uid)) {
    return { linked: false, updated: false };
  }
  if (c.status === 'paid' && c.payoutStatus === 'manual_sent' &&
      String(c.txid || '').toLowerCase() === String(record.txid || '').toLowerCase()) {
    return { linked: true, updated: true };
  }
  const previousStatus = c.status;
  c.status = 'paid';
  c.payoutStatus = 'manual_sent';
  c.payoutCode = 'manual_payout_sent';
  c.txid = record.txid;
  c.manualSentAt = record.manualSentAt || record.sentAt || null;
  c.updatedAt = new Date(now()).toISOString();
  const put = await store.put('contributions', c, [
    { name: 'contributor', value: c.contributorUid },
    { name: 'request', value: c.requestId },
    { name: 'status', value: c.status },
  ], { previousIndexes: [{ name: 'status', value: previousStatus }] });
  return { linked: true, updated: Boolean(put.stored) };
}

function makeManualPaidHandler(config, depsOverride) {
  const cfg = config || {};
  const ipLimiter = createLimiter({ limit: 30, windowMs: 60000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { json } = d.piJson;
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (!guard(req, res, json, { limiter: ipLimiter, now: d.now() })) return;
    if (!adminOk(req, d.env)) {
      return json(res, 403, { error: 'Manual-paid marking requires the admin secret.' });
    }
    try {
      const body = req.body || {};
      const outcome = await queue.markManualSent(d.store, {
        idempotencyKey: body.idempotencyKey, txid: body.txid, amount: body.amount,
      }, d.now, depsOverride && depsOverride.lockOpts);
      const record = outcome.record;
      let linked = { linked: false, updated: false };
      if (record.status === 'manual_sent') {
        linked = await syncContribution(d.store, record, d.now)
          .catch(() => ({ linked: true, updated: false }));
      }
      if (!outcome.alreadyMarked) {
        // Allowlisted audit alert only: no address, uid, txid or key.
        await emitAdminAlert('manual_payout_sent', {
          app: cfg.app || 'GlobalVoice', amount: Number(record.amount),
          paymentId: record.paymentId || null, code: 'manual_payout_sent',
          network: record.network || null, kind: record.kind || null,
        }, d.alertDeps).catch(() => {});
      }
      return json(res, 200, { ok: true, stored: outcome.stored,
        alreadyMarked: outcome.alreadyMarked,
        manualSent: record.status === 'manual_sent',
        status: record.status, paidManual: record.status === 'manual_sent',
        amount: Number(record.amount), txid: record.txid || null,
        itemId: record.itemId || null, kind: record.kind || null,
        type: record.type, manualSentAt: record.manualSentAt || null,
        linkedRecordUpdated: linked.linked ? linked.updated : null,
        queue: queue.publicQueueRecord(record, { admin: true }),
        note: outcome.alreadyMarked
          ? 'Already marked paid with this txid — idempotent replay, nothing changed and automatic payout stays locked out.'
          : 'Marked paid manually. Automatic payout/refund retries for this item are now locked out and will never execute.' });
    } catch (e) { return fail(res, json, e); }
  };
}

module.exports = { makeManualQueueHandler, makeManualPaidHandler, resolveAddress };
