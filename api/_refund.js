'use strict';
// Automatic refund-on-delete (Isaac, 21 Dec 2026): deleting a funded,
// unclaimed item approves its own refund. After verifying the signed-in
// user really made the original completed User-to-App payment for this
// item, the server immediately pays it back as an App-to-User payout from
// the outgoing app wallet — no manual operator approval, no Pi dashboard
// step. Idempotency key is derived from the original paymentId, so the
// delete-time attempt and any "Approve automatic refund" retry can never
// double-pay. If the outgoing wallet is not yet approved/funded/configured,
// nothing is created and the refund stays pending with the exact blocker;
// the approval button retries the same automatic payout once it is ready.
// Each attempt is recorded in the durable refund/payout queue
// (api/_queue.js) when the store is configured; logs-only otherwise.
function makeRefundHandler(config, depsOverride) {
  const { emitAdminAlert } = require('./_admin');
  const { parseOptionalPayoutAddress, getSavedPayoutAddress } = require('./_address');
  const { createLimiter, guard, safeError } = require('./_guard');
  const postIpLimiter = createLimiter({ limit: 30, windowMs: 60000 });
  const postUidLimiter = createLimiter({ limit: 30, windowMs: 3600000 });
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (!guard(req, res, json, { limiter: postIpLimiter })) return;
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token || token.length > 4096) return json(res, 401, { error: 'Missing Pi access token' });
    const { itemId, paymentId, amount } = req.body || {};
    // Voluntary public address for manual refund payment (private/
    // admin-only). Invalid/seed values are rejected before any Pi call
    // and never echoed.
    const payoutAddress = parseOptionalPayoutAddress((req.body || {}).payoutAddress);
    if (payoutAddress.error) return json(res, 400, { error: payoutAddress.error });
    // Strict id shape + URL-encoding: a crafted paymentId must never
    // traverse to a different Pi Platform API path with the server key.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(paymentId || '')))
      return json(res, 400, { error: 'valid paymentId required' });
    if (itemId !== undefined && itemId !== null &&
        !/^[A-Za-z0-9:_-]{1,128}$/.test(String(itemId)))
      return json(res, 400, { error: 'valid itemId required' });
    try {
      const me = await pi('/me', { method: 'GET', token });
      if (!guard(req, res, json, { limiter: postUidLimiter, key: 'uid:' + me.uid, maxBody: false })) return;
      const payment = await pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
      if (payment.direction !== 'user_to_app') return json(res, 400, { error: 'Not a user-to-app payment' });
      if (payment.user_uid !== me.uid) return json(res, 403, { error: 'Payment belongs to a different user' });
      if (!payment.metadata || payment.metadata.kind !== config.fundingKind)
        return json(res, 400, { error: `Payment is not a ${config.fundingKind} payment for this app` });
      if (itemId && payment.metadata[config.metadataField] && String(payment.metadata[config.metadataField]) !== String(itemId))
        return json(res, 400, { error: 'Payment does not match this item' });
      if (payment.status && (payment.status.cancelled || payment.status.user_cancelled))
        return json(res, 400, { error: 'Original payment was cancelled' });
      if (!(payment.status && payment.status.developer_completed && payment.status.transaction_verified && payment.transaction && payment.transaction.txid))
        return json(res, 400, { error: 'Original payment is not completed/verified yet' });
      if (amount !== undefined && Math.abs(Number(amount) - Number(payment.amount)) > 0.0001)
        return json(res, 400, { error: 'Refund amount must equal the original funded amount' });
      const refundAmount = Number(payment.amount);
      const alertDeps = (depsOverride && depsOverride.alertDeps) || {
        env: (depsOverride && depsOverride.env) ||
          (depsOverride && depsOverride.payoutDeps && depsOverride.payoutDeps.env) || process.env,
      };
      const alert = (event, extra) => emitAdminAlert(event, Object.assign({
        app: config.app, amount: refundAmount, paymentId,
        network: payment.network || null, kind: config.payoutKind,
      }, extra || {}), alertDeps).catch(() => {});
      await alert('refund_requested', { code: 'verified_original_payment' });
      const idempotencyKey = ('refund-' + String(paymentId)).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
      const execute = (depsOverride && depsOverride.executePayout) ||
        require('./_a2u').executePayoutSerialized;
      let stellar = null;
      try { stellar = require('@stellar/stellar-sdk'); } catch (e) { /* blocked payout below */ }
      const deps = (depsOverride && depsOverride.payoutDeps) || { pi, stellar, env: process.env };
      const env = (depsOverride && depsOverride.env) || deps.env || process.env;
      const store = require('./_store').storeFromDeps(depsOverride, env);
      const queue = require('./_queue');
      // Address given now wins; else the recipient's saved voluntary
      // address; else the one volunteered on the dataset request.
      let queueAddress = payoutAddress.address;
      if (!queueAddress && !payoutAddress.present && store.configured) {
        queueAddress = await getSavedPayoutAddress(store, me.uid).catch(() => null);
        if (!queueAddress && itemId) {
          const request = (await store.get('requests', String(itemId))).record;
          if (request && String(request.ownerUid) === String(me.uid)) {
            queueAddress = parseOptionalPayoutAddress(request.refundPayoutAddress).address;
          }
        }
      }
      const outcome = await queue.attemptQueued(store, {
        type: 'refund', kind: `${config.payoutKind}_refund`,
        itemId: String(itemId || paymentId), paymentId: String(paymentId),
        amount: refundAmount, uid: String(me.uid), idempotencyKey,
        payoutAddress: queueAddress || null, // private, admin manual-pay only
        network: payment.network || null, sentCode: 'refund_sent_automatic',
      }, () => execute({
        config: { itemField: config.itemField, kind: config.payoutKind, memoLabel: config.memoLabel },
        deps,
        input: { itemId: String(itemId || paymentId), amount: refundAmount, uid: String(me.uid), idempotencyKey, kind: `${config.payoutKind}_refund` },
      }), depsOverride && depsOverride.now);
      if (outcome.ok) {
        const result = outcome.result;
        const manualSent = Boolean(outcome.manualSent ||
          (outcome.record && outcome.record.status === 'manual_sent'));
        if (!manualSent) {
          await alert('refund_sent', { refundPaymentId: result.paymentId,
            network: result.network || payment.network || null, code: 'refund_sent_automatic' });
        }
        return json(res, 200, { ok: true, verifiedPayment: true, stored: outcome.stored,
          storeConfigured: outcome.configured, refundSent: true, alreadySent: outcome.alreadySent,
          manualSent, paidManual: manualSent,
          refundStatus: manualSent ? 'refund_sent_manual' : 'refund_sent_automatic',
          paymentId, refundPaymentId: result.paymentId,
          txid: result.txid, amount: refundAmount, network: result.network || payment.network || null,
          queue: queue.publicQueueRecord(outcome.record, { recipient: true }),
          note: manualSent
            ? 'Refund already paid manually — automatic payout is locked out and was not executed again.'
            : 'Refund approved and sent automatically as an App-to-User payout.' });
      }
      const e = outcome.error;
      await alert('refund_pending', { code: e.code || 'automatic_refund_blocked' });
      return json(res, 202, { ok: true, verifiedPayment: true, stored: outcome.stored,
        storeConfigured: outcome.configured, refundSent: false,
        refundStatus: 'requested_pending_operator_payout', paymentId, amount: refundAmount,
        network: payment.network || null, code: e.code || 'automatic_refund_blocked',
        queue: queue.publicQueueRecord(outcome.record, { recipient: true }),
        note: `Automatic refund approved but not sent yet: ${e.message} Tap "Approve automatic refund" to retry once the outgoing wallet is ready; retrying can never double-pay.` });
    } catch (e) { const safe = safeError(e);
      return json(res, safe.status, { error: safe.error, code: safe.code }); }
  };
}
module.exports = { makeRefundHandler };
