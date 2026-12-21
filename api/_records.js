'use strict';
// Cross-device server records: dataset requests, contributions (with
// contributor uid capture) and own-refund listing, on api/_store.js.
//
// Rules that never bend:
// - Identity comes only from the server verifying the Pi access token
//   against GET /me. A uid/username in the request body is ignored.
// - Contributor/requester uids are stored server-side only (needed to
//   pay/verify ownership) and stripped from every response.
// - Contribution records hold proof METADATA only (duration, mime type,
//   size, consent). Audio itself is never uploaded or stored here;
//   payloads carrying audio data are rejected.
// - A dataset request is only marked funded after the original Pi
//   payment is verified completed for this user/amount/request.
// - Approving a contribution pays the captured contributorUid, never a
//   client-supplied uid, through the idempotent queue; a blocked
//   outgoing wallet leaves it pending/blocked, never "paid".
// - Store not configured: reads return configured:false + empty lists
//   and writes return 202 stored:false, so the client falls back to
//   its local/demo records and nothing pretends to be cross-device.
const L = require('../logic');
const { storeFromDeps } = require('./_store');
const queue = require('./_queue');
const { createLimiter, guard, safeError } = require('./_guard');
const { parseOptionalPayoutAddress, maskPayoutAddress,
  getSavedPayoutAddress, savePayoutAddress } = require('./_address');

// Traffic shape (shared free Upstash command budget): the public board
// is 2 Redis commands uncached and 0 for unauthenticated repeats
// inside the cache window; contributions/refunds lists are a handful
// of commands via listMany, never one GET per record or per request.
// Rate limits are per-instance in-memory (zero Redis commands) and
// generous for shared mobile-NAT IPs; writes also limit per uid.
const BOARD_LIMIT = 50;
const BOARD_CACHE_MS = 30000;
const CONTRIBUTIONS_TOTAL_CAP = 200;

const REQUESTS = 'requests';
const CONTRIBUTIONS = 'contributions';
const DEMO_TASK_IDS = ['gv1', 'gv2', 'gv3', 'gv4', 'gv5', 'gv6', 'gv7', 'gv8'];

function cleanStr(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().slice(0, max || 200);
  return s || null;
}
function cleanId(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9:_-]{3,96}$/.test(s) ? s : null;
}
function tokenOf(req) {
  const token = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
  return token.length <= 4096 ? token : '';
}
async function requireMe(req, pi) {
  const token = tokenOf(req);
  if (!token) throw Object.assign(new Error('Missing Pi access token'), { status: 401 });
  const me = await pi('/me', { method: 'GET', token });
  if (!me || !me.uid) throw Object.assign(new Error('Pi sign-in could not be verified'), { status: 401 });
  return me;
}
function depsOf(depsOverride) {
  const env = (depsOverride && depsOverride.env) || process.env;
  return {
    env,
    piJson: (depsOverride && depsOverride.piJson) || require('./_pi'),
    store: storeFromDeps(depsOverride, env),
    now: (depsOverride && depsOverride.now) || (() => Date.now()),
    executePayout: depsOverride && depsOverride.executePayout,
    payoutDeps: depsOverride && depsOverride.payoutDeps,
    alertDeps: (depsOverride && depsOverride.alertDeps) || { env },
  };
}
function fail(res, json, e) {
  const safe = safeError(e);
  return json(res, safe.status, { error: safe.error, code: safe.code });
}

// ---- public views (uids + payout addresses stripped, always) ----
function publicRequest(r, meUid) {
  if (!r) return null;
  const mine = Boolean(meUid && r.ownerUid && String(r.ownerUid) === String(meUid));
  return {
    id: r.id, title: r.title, description: r.description,
    language: r.language, type: r.type, tier: r.tier,
    clips: r.clips, payPerClip: r.payPerClip, amount: r.amount,
    status: r.status, funded: r.status === 'funded',
    paymentId: mine ? (r.paymentId || null) : null,
    txid: mine ? (r.txid || null) : null,
    network: r.network || null,
    ownerUsername: mine ? (r.ownerUsername || null) : null,
    // Voluntary refund address itself is private/admin-only; even the
    // owner only ever sees that one is on file, masked.
    hasRefundPayoutAddress: mine ? Boolean(r.refundPayoutAddress) : false,
    refundPayoutAddressMasked: mine ? maskPayoutAddress(r.refundPayoutAddress) : null,
    mine, server: true,
    createdAt: r.createdAt || null, updatedAt: r.updatedAt || null,
  };
}
function publicContribution(c, meUid) {
  if (!c) return null;
  const mine = Boolean(meUid && c.contributorUid && String(c.contributorUid) === String(meUid));
  const manual = c.payoutStatus === 'manual_sent';
  return {
    id: c.id, requestId: c.requestId || null, taskId: c.taskId || null,
    language: c.language, type: c.type, seconds: c.seconds,
    consentTier: c.consent && c.consent.tier,
    proof: c.proof || null,
    status: c.status, amount: c.amount,
    contributorUsername: c.contributorUsername || null,
    mine,
    forMyRequest: Boolean(meUid && c.requesterUid && String(c.requesterUid) === String(meUid)),
    payoutStatus: c.payoutStatus || null, payoutCode: c.payoutCode || null,
    paidManual: manual,
    hasPayoutAddress: mine ? Boolean(c.payoutAddress) : false,
    payoutAddressMasked: mine ? maskPayoutAddress(c.payoutAddress) : null,
    payoutPaymentId: c.payoutPaymentId || null,
    // Manual txid is the recipient's own detail; the requester sees
    // paid-manual status without it.
    txid: manual && !mine ? null : (c.txid || null),
    server: true,
    createdAt: c.createdAt || null, updatedAt: c.updatedAt || null,
    approvedAt: c.approvedAt || null, manualSentAt: c.manualSentAt || null,
  };
}

async function verifyFundingPayment(pi, me, requestId, paymentId, expectedAmount) {
  const payment = await pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
  const bad = msg => { throw Object.assign(new Error(msg), { status: 400 }); };
  if (!payment || payment.direction !== 'user_to_app') bad('Not a user-to-app payment');
  if (String(payment.user_uid) !== String(me.uid)) {
    throw Object.assign(new Error('Payment belongs to a different user'), { status: 403 });
  }
  if (!payment.metadata || payment.metadata.kind !== 'dataset_funding') {
    bad('Payment is not a dataset_funding payment for this app');
  }
  if (payment.metadata.requestId && String(payment.metadata.requestId) !== String(requestId)) {
    bad('Payment does not match this dataset request');
  }
  if (payment.status && (payment.status.cancelled || payment.status.user_cancelled)) {
    bad('Original payment was cancelled');
  }
  if (!(payment.status && payment.status.developer_completed &&
        payment.status.transaction_verified &&
        payment.transaction && payment.transaction.txid)) {
    throw Object.assign(new Error('Funding payment is not completed/verified yet'),
      { status: 409, code: 'funding_not_completed' });
  }
  if (Math.abs(Number(payment.amount) - Number(expectedAmount)) > 0.0001) {
    bad('Funded amount does not match clips x pay + 5% fee');
  }
  return payment;
}

// ---- dataset requests: GET (public board + mine) / POST (auth) ----
function makeDatasetRequestsHandler(depsOverride) {
  const getLimiter = createLimiter({ limit: 180, windowMs: 60000 });
  const postIpLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const postUidLimiter = createLimiter({ limit: 60, windowMs: 3600000 });
  let boardCache = null; // unauthenticated board only, per instance
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { pi, json } = d.piJson;
    try {
      if (req.method === 'GET') {
        if (!guard(req, res, json, { limiter: getLimiter, maxBody: false, now: d.now() })) return;
        let me = null;
        if (tokenOf(req)) me = await requireMe(req, pi);
        if (!me && boardCache && d.now() - boardCache.at < BOARD_CACHE_MS) {
          return json(res, 200, boardCache.payload);
        }
        const listed = await d.store.list(REQUESTS, { limit: BOARD_LIMIT });
        const requests = listed.records
          .filter(r => r.status !== 'deleted' || (me && String(r.ownerUid) === String(me.uid)))
          .map(r => publicRequest(r, me && me.uid));
        const payload = { ok: true, configured: listed.configured,
          code: listed.code || null, requests };
        if (!me && listed.configured && !listed.code) {
          boardCache = { at: d.now(), payload };
        }
        return json(res, 200, payload);
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });
      if (!guard(req, res, json, { limiter: postIpLimiter, now: d.now() })) return;
      const me = await requireMe(req, pi);
      if (!guard(req, res, json, { limiter: postUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
      const body = req.body || {};
      const id = cleanId(body.id || body.requestId);
      if (!id) return json(res, 400, { error: 'valid request id required' });
      const existing = (await d.store.get(REQUESTS, id)).record;
      if (existing && String(existing.ownerUid) !== String(me.uid)) {
        return json(res, 403, { error: 'Dataset request belongs to a different user' });
      }
      // Owner delete: mark the server record deleted so it leaves every
      // board. Refund itself runs through /api/payments/refund-request.
      if (body.status === 'deleted') {
        if (!existing) {
          return json(res, 202, { ok: true, configured: d.store.configured, stored: false,
            code: d.store.configured ? 'request_not_on_server' : 'store_not_configured',
            note: 'No server record to delete; local delete only.' });
        }
        const previousStatus = existing.status;
        existing.status = 'deleted';
        existing.updatedAt = new Date(d.now()).toISOString();
        const put = await d.store.put(REQUESTS, existing,
          [{ name: 'owner', value: existing.ownerUid }, { name: 'status', value: 'deleted' }],
          { previousIndexes: [{ name: 'status', value: previousStatus }] });
        if (put.stored) boardCache = null;
        return json(res, put.stored ? 200 : 202, { ok: true, configured: put.configured,
          stored: put.stored, code: put.code || null, request: publicRequest(existing, me.uid) });
      }
      // Voluntary public address for a possible manual refund payment:
      // private/admin-only, tied to the verified owner uid. Omitted =
      // keep existing; explicit empty = clear; invalid/seed = reject.
      const refundAddress = parseOptionalPayoutAddress(
        body.refundPayoutAddress !== undefined ? body.refundPayoutAddress : body.payoutAddress);
      if (refundAddress.error) return json(res, 400, { error: refundAddress.error });
      const fields = {
        title: cleanStr(body.title, 160), description: cleanStr(body.description, 2000),
        language: cleanStr(body.language, 64), type: cleanStr(body.type, 64),
        tier: cleanStr(body.tier, 32), clips: Number(body.clips),
        payPerClip: Number(body.payPerClip),
        noIdentify: Boolean(body.noIdentify), noCloning: Boolean(body.noCloning),
      };
      // Funded economics are frozen: after funding, clips/payPerClip
      // (and therefore clip payouts) cannot be inflated by re-POSTing
      // the request; the verified payment fixed them.
      if (existing && existing.status === 'funded') {
        fields.clips = Number(existing.clips);
        fields.payPerClip = Number(existing.payPerClip);
      }
      const v = L.validateRequest(fields);
      if (!v.ok) return json(res, 400, { error: v.errors.join(' ') });
      const amount = L.datasetCost(fields.clips, fields.payPerClip);
      const paymentId = cleanId(body.paymentId);
      let payment = null;
      if (paymentId) payment = await verifyFundingPayment(pi, me, id, paymentId, amount);
      if (existing && existing.paymentId && paymentId &&
          String(existing.paymentId) !== String(paymentId)) {
        return json(res, 409, { error: 'Request already funded by a different payment' });
      }
      const ts = new Date(d.now()).toISOString();
      const funded = Boolean(payment || (existing && existing.status === 'funded'));
      const record = {
        id, ...fields, amount,
        status: funded ? 'funded' : 'unfunded',
        ownerUid: String(me.uid), // server-only
        refundPayoutAddress: refundAddress.present
          ? refundAddress.address
          : ((existing && existing.refundPayoutAddress) || null), // private, admin manual-pay only
        ownerUsername: cleanStr(me.username, 64),
        paymentId: paymentId || (existing && existing.paymentId) || null,
        txid: (payment && payment.transaction.txid) || (existing && existing.txid) || null,
        network: (payment && payment.network) || (existing && existing.network) || null,
        createdAt: (existing && existing.createdAt) || ts,
        updatedAt: ts,
      };
      const indexes = [{ name: 'owner', value: record.ownerUid },
        { name: 'status', value: record.status }];
      let put;
      if (!existing && d.store.create) {
        // Insert-if-absent: a concurrent create of the same id by
        // someone else must not be overwritten (ownership race).
        put = await d.store.create(REQUESTS, record, indexes);
        if (put.exists) {
          const winner = (await d.store.get(REQUESTS, id)).record;
          if (winner && String(winner.ownerUid) !== String(me.uid)) {
            return json(res, 403, { error: 'Dataset request belongs to a different user' });
          }
          put = await d.store.put(REQUESTS, record, indexes,
            { previousIndexes: [{ name: 'status', value: winner && winner.status }] });
        }
      } else {
        put = await d.store.put(REQUESTS, record, indexes,
          { previousIndexes: [{ name: 'status', value: existing && existing.status },
            { name: 'owner', value: existing && existing.ownerUid }] });
      }
      if (put.stored) boardCache = null;
      return json(res, put.stored ? 200 : 202, {
        ok: true, configured: put.configured, stored: put.stored, code: put.code || null,
        request: publicRequest(record, me.uid),
        note: put.stored
          ? 'Dataset request stored on the server and visible cross-device.'
          : 'Server store not configured/unavailable: request kept on this device only (logs-only fallback).',
      });
    } catch (e) { return fail(res, json, e); }
  };
}

// ---- contributions: POST capture contributor uid / GET mine+for-me ----
function sanitizeProof(body, seconds) {
  const p = (body && body.proof) || {};
  const mimeType = cleanStr(p.mimeType || body.mimeType, 64);
  const sizeBytes = Number(p.sizeBytes ?? body.sizeBytes);
  return {
    durationSeconds: seconds,
    mimeType: mimeType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : null,
    sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 && sizeBytes <= 100 * 1024 * 1024
      ? Math.round(sizeBytes) : null,
    // fileName intentionally not stored (data minimisation).
    recordedAt: cleanStr(p.recordedAt || body.recordedAt, 40),
    audioStored: false, // metadata only, by design
  };
}
function makeContributionsHandler(depsOverride) {
  const getUidLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const getIpLimiter = createLimiter({ limit: 180, windowMs: 60000 });
  const postIpLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const postUidLimiter = createLimiter({ limit: 120, windowMs: 3600000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { pi, json } = d.piJson;
    try {
      if (req.method === 'GET' &&
          !guard(req, res, json, { limiter: getIpLimiter, maxBody: false, now: d.now() })) return;
      if (req.method === 'POST' &&
          !guard(req, res, json, { limiter: postIpLimiter, now: d.now() })) return;
      const me = await requireMe(req, pi);
      if (req.method === 'GET') {
        if (!guard(req, res, json, { limiter: getUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
        // Bounded fan-out: mine + my requests in 2 lists, then ONE
        // listMany for contributions to my requests (<=20 ZREVRANGE +
        // 1 MGET) instead of a full list call per request.
        const mine = await d.store.list(CONTRIBUTIONS,
          { indexName: 'contributor', indexValue: String(me.uid), limit: 50 });
        const myRequests = await d.store.list(REQUESTS,
          { indexName: 'owner', indexValue: String(me.uid), limit: 20 });
        const byId = new Map();
        for (const c of mine.records) byId.set(c.id, c);
        let truncated = Boolean(mine.truncated || myRequests.truncated);
        const requestIds = myRequests.records.map(r => r.id).filter(Boolean);
        if (requestIds.length && d.store.listMany) {
          const forRequests = await d.store.listMany(CONTRIBUTIONS,
            requestIds.map(id => ({ indexName: 'request', indexValue: id, limit: 50 })));
          truncated = truncated || Boolean(forRequests.truncated);
          for (const c of forRequests.records) byId.set(c.id, c);
        }
        const sorted = [...byId.values()]
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        if (sorted.length > CONTRIBUTIONS_TOTAL_CAP) truncated = true;
        const contributions = sorted.slice(0, CONTRIBUTIONS_TOTAL_CAP)
          .map(c => publicContribution(c, me.uid));
        return json(res, 200, { ok: true, configured: mine.configured,
          code: mine.code || null, truncated, contributions });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });
      if (!guard(req, res, json, { limiter: postUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
      const body = req.body || {};
      if (body.audio || body.audioBase64 || body.dataUrl ||
          (body.proof && (body.proof.audio || body.proof.dataUrl || body.proof.base64))) {
        return json(res, 400, { error: 'Audio upload storage is not supported: send proof metadata only, never audio data.' });
      }
      const id = cleanId(body.id || body.contributionId);
      if (!id) return json(res, 400, { error: 'valid contribution id required' });
      const requestId = cleanId(body.requestId);
      const taskId = cleanId(body.taskId);
      if (!requestId && !taskId) return json(res, 400, { error: 'requestId or taskId required' });
      const consent = body.consent || {};
      const seconds = Number(body.seconds ?? (body.proof && body.proof.durationSeconds));
      const language = cleanStr(body.language, 64);
      const type = cleanStr(body.type, 64);
      const v = L.validateSample({ language, type, seconds, consent });
      if (!v.ok) return json(res, 400, { error: v.errors.join(' ') });
      // Voluntary public address for manual clip payment: private/
      // admin-only, tied to the verified contributor uid.
      const payoutAddress = parseOptionalPayoutAddress(body.payoutAddress);
      if (payoutAddress.error) return json(res, 400, { error: payoutAddress.error });

      let request = null;
      if (requestId && d.store.configured) {
        request = (await d.store.get(REQUESTS, requestId)).record;
        if (!request) return json(res, 404, { error: 'Dataset request not found on the server' });
        if (request.status === 'deleted') return json(res, 409, { error: 'Dataset request was deleted' });
      }
      const existing = (await d.store.get(CONTRIBUTIONS, id)).record;
      if (existing) {
        if (String(existing.contributorUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Contribution belongs to a different contributor' });
        }
        // Contributor may add/update/clear their voluntary address on
        // re-submit while unpaid; a paid record's address is frozen.
        // Under the payout lock + re-read so a concurrent approve /
        // manual-mark sync can never be overwritten back to unpaid.
        if (payoutAddress.present && existing.status !== 'paid' &&
            (existing.payoutAddress || null) !== payoutAddress.address &&
            d.store.acquireLock) {
          const lock = await d.store.acquireLock('payout',
            { ttlMs: 30000, waitMs: 3000 }).catch(() => ({ acquired: false }));
          if (lock.acquired) {
            try {
              const fresh = (await d.store.get(CONTRIBUTIONS, id)).record;
              if (fresh && String(fresh.contributorUid) === String(me.uid) &&
                  fresh.status !== 'paid') {
                fresh.payoutAddress = payoutAddress.address;
                fresh.updatedAt = new Date(d.now()).toISOString();
                const put = await d.store.put(CONTRIBUTIONS, fresh, [
                  { name: 'contributor', value: fresh.contributorUid },
                  { name: 'request', value: fresh.requestId },
                  { name: 'status', value: fresh.status },
                ]).catch(() => ({ stored: false }));
                if (put.stored) existing.payoutAddress = payoutAddress.address;
              }
            } finally { await lock.release().catch(() => {}); }
          }
        }
        // Self-heal indexes if the original create was interrupted.
        if (d.store.indexRecord) {
          await d.store.indexRecord(CONTRIBUTIONS, existing, [
            { name: 'contributor', value: existing.contributorUid },
            { name: 'request', value: existing.requestId },
            { name: 'status', value: existing.status },
          ]).catch(() => {});
        }
        return json(res, 200, { ok: true, configured: true, stored: true, alreadyRecorded: true,
          contribution: publicContribution(existing, me.uid) });
      }
      const demo = !request || DEMO_TASK_IDS.includes(taskId || requestId);
      const pay = request ? Number(request.payPerClip)
        : Number(body.payPerClip ?? body.pay);
      // Snapshot the address given now, else the contributor's saved
      // voluntary address (one extra read, only when none was given).
      const addressSnapshot = payoutAddress.address ||
        (payoutAddress.present ? null
          : await getSavedPayoutAddress(d.store, me.uid).catch(() => null));
      const ts = new Date(d.now()).toISOString();
      const record = {
        id,
        requestId: requestId || null,
        taskId: taskId || requestId || null,
        language, type, seconds,
        consent: { age18: true, ownVoice: true, noCloningUnderstood: true,
          deletionUnderstood: true, tier: consent.tier },
        proof: sanitizeProof(body, seconds),
        status: 'in_review',
        demo,
        amount: Number.isFinite(pay) && pay > 0 && pay <= 100 ? L.contributorPayout(pay) : null,
        contributorUid: String(me.uid), // server-only: the payout target
        payoutAddress: addressSnapshot || null, // private, admin manual-pay only
        contributorUsername: cleanStr(me.username, 64),
        requesterUid: request ? String(request.ownerUid) : null, // server-only
        payoutStatus: null, payoutCode: null, payoutPaymentId: null, txid: null,
        createdAt: ts, updatedAt: ts, approvedAt: null,
      };
      const contributionIndexes = [
        { name: 'contributor', value: record.contributorUid },
        { name: 'request', value: record.requestId },
        { name: 'status', value: record.status },
      ];
      const put = d.store.create
        ? await d.store.create(CONTRIBUTIONS, record, contributionIndexes)
        : await d.store.put(CONTRIBUTIONS, record, contributionIndexes);
      if (put.exists) { // concurrent submit of the same id won
        const winner = (await d.store.get(CONTRIBUTIONS, id)).record;
        if (winner && String(winner.contributorUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Contribution belongs to a different contributor' });
        }
        if (winner) {
          return json(res, 200, { ok: true, configured: true, stored: true,
            alreadyRecorded: true, contribution: publicContribution(winner, me.uid) });
        }
      }
      return json(res, put.stored ? 200 : 202, {
        ok: true, configured: put.configured, stored: put.stored, code: put.code || null,
        contribution: publicContribution(record, me.uid),
        note: put.stored
          ? 'Contribution metadata recorded on the server for requester review. Audio itself is not stored.'
          : 'Server store not configured/unavailable: contribution kept on this device only (logs-only fallback). Audio itself is not stored.',
      });
    } catch (e) { return fail(res, json, e); }
  };
}

// ---- requester approve: verified owner -> payout captured uid ----
function makeContributionApproveHandler(config, depsOverride) {
  const cfg = config || {};
  const postIpLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const postUidLimiter = createLimiter({ limit: 120, windowMs: 3600000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { pi, json } = d.piJson;
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (!guard(req, res, json, { limiter: postIpLimiter, now: d.now() })) return;
    try {
      const me = await requireMe(req, pi);
      if (!guard(req, res, json, { limiter: postUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
      const contributionId = cleanId((req.body || {}).contributionId || (req.body || {}).id);
      if (!contributionId) return json(res, 400, { error: 'contributionId required' });
      if (!d.store.configured) {
        return json(res, 503, { ok: false, configured: false, stored: false,
          payoutSent: false, status: 'payout_blocked', code: 'store_not_configured',
          error: 'Server store is not configured yet, so the contributor record cannot be loaded. Payout pending/blocked, not sent.' });
      }
      const contribution = (await d.store.get(CONTRIBUTIONS, contributionId)).record;
      if (!contribution) return json(res, 404, { error: 'Contribution not found on the server' });
      if (!contribution.requestId) {
        return json(res, 409, { ok: false, payoutSent: false, status: 'payout_blocked',
          code: 'demo_task_no_requester',
          error: 'Demo task contribution has no funded dataset requester to approve/pay it.' });
      }
      const request = (await d.store.get(REQUESTS, contribution.requestId)).record;
      if (!request) return json(res, 404, { error: 'Dataset request not found on the server' });
      if (String(request.ownerUid) !== String(me.uid)) {
        return json(res, 403, { error: 'Only the dataset requester can approve this contribution' });
      }
      if (String(contribution.contributorUid) === String(me.uid)) {
        return json(res, 400, { error: 'You cannot approve and pay your own contribution' });
      }
      if (request.status !== 'funded') {
        return json(res, 409, { ok: false, payoutSent: false, status: 'payout_blocked',
          code: 'request_not_funded',
          error: 'Dataset request is not funded, so no clip payout can be sent.' });
      }
      if (contribution.status === 'paid') {
        const manual = contribution.payoutStatus === 'manual_sent';
        return json(res, 200, { ok: true, alreadyPaid: true, payoutSent: true,
          manualSent: manual, paidManual: manual,
          status: 'paid', contribution: publicContribution(contribution, me.uid) });
      }
      // Funded-clips cap: approvals (paid + approved-blocked, excluding
      // this one) may not exceed the funded clip count, so clip
      // payouts cannot outrun the funding. Exact for clips <= 100
      // (list cap); larger requests are counted up to the cap.
      if (contribution.status !== 'approved_payout_blocked' &&
          Number(request.clips) > 0) {
        const siblings = await d.store.list(CONTRIBUTIONS,
          { indexName: 'request', indexValue: request.id, limit: 100 });
        const committed = siblings.records.filter(c =>
          c.id !== contribution.id &&
          (c.status === 'paid' || c.status === 'approved_payout_blocked')).length;
        if (committed >= Number(request.clips)) {
          return json(res, 409, { ok: false, payoutSent: false,
            status: 'payout_blocked', code: 'funded_clips_exhausted',
            error: 'All funded clips for this dataset request are already approved/paid, so no further clip payout can be sent.' });
        }
      }
      const amount = L.contributorPayout(request.payPerClip);
      const idempotencyKey = ('clip-pay-' + contributionId)
        .replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
      // Private manual-pay address: the contribution snapshot, else the
      // contributor's saved voluntary address. Never client-supplied here.
      const queueAddress = parseOptionalPayoutAddress(contribution.payoutAddress).address ||
        await getSavedPayoutAddress(d.store, contribution.contributorUid).catch(() => null);
      const execute = d.executePayout || require('./_a2u').executePayoutSerialized;
      let stellar = null;
      try { stellar = require('@stellar/stellar-sdk'); } catch (e) { /* blocked payout below */ }
      const payoutDeps = d.payoutDeps || { pi, stellar, env: d.env };
      const outcome = await queue.attemptQueued(d.store, {
        type: 'contribution_payout', kind: 'voice_clip_pay',
        itemId: contributionId, paymentId: request.paymentId || null,
        amount, uid: String(contribution.contributorUid), // captured, never client-supplied
        payoutAddress: queueAddress || null, // private, admin manual-pay only
        idempotencyKey, network: request.network || null, sentCode: 'payout_sent',
      }, () => execute({
        config: { itemField: cfg.itemField || 'sampleId', kind: 'voice_clip_pay',
          memoLabel: cfg.memoLabel || 'GlobalVoice clip pay' },
        deps: payoutDeps,
        input: { itemId: contributionId, amount,
          uid: String(contribution.contributorUid), idempotencyKey, kind: 'voice_clip_pay' },
      }), d.now);
      // A manual mark may have landed just after a blocked automatic
      // attempt: re-check the queue before writing contribution status
      // so it can never flip a paid-manual clip back to blocked.
      if (!outcome.ok && d.store.configured) {
        const freshQueue = (await d.store.get(queue.COLLECTION,
          queue.queueId(idempotencyKey)).catch(() => ({}))).record;
        if (freshQueue && freshQueue.status === 'manual_sent') {
          outcome.ok = true;
          outcome.manualSent = true;
          outcome.alreadySent = true;
          outcome.record = freshQueue;
          outcome.result = { paymentId: freshQueue.payoutPaymentId,
            txid: freshQueue.txid, network: freshQueue.network };
        }
      }
      const { emitAdminAlert } = require('./_admin');
      const previousContributionStatus = contribution.status;
      contribution.approvedAt = contribution.approvedAt || new Date(d.now()).toISOString();
      contribution.updatedAt = new Date(d.now()).toISOString();
      contribution.amount = amount;
      const manualSent = Boolean(outcome.manualSent ||
        (outcome.record && outcome.record.status === 'manual_sent'));
      if (outcome.ok && manualSent) {
        // Already paid manually from the receiving wallet; the queue
        // locked this terminal, so execute() never ran. No second
        // payout_sent alert — manual_payout_sent was emitted at marking.
        contribution.status = 'paid';
        contribution.payoutStatus = 'manual_sent';
        contribution.payoutCode = 'manual_payout_sent';
        contribution.txid = outcome.result.txid || contribution.txid || null;
        contribution.manualSentAt = (outcome.record && outcome.record.manualSentAt) || null;
      } else if (outcome.ok) {
        contribution.status = 'paid';
        contribution.payoutStatus = 'sent';
        contribution.payoutCode = 'payout_sent';
        contribution.payoutPaymentId = outcome.result.paymentId || null;
        contribution.txid = outcome.result.txid || null;
        await emitAdminAlert('payout_sent', { app: cfg.app || 'GlobalVoice', amount,
          paymentId: outcome.result.paymentId, code: 'payout_sent',
          network: outcome.result.network || request.network || null, kind: 'voice_clip_pay' },
          d.alertDeps).catch(() => {});
      } else {
        contribution.status = 'approved_payout_blocked';
        contribution.payoutStatus = 'blocked';
        contribution.payoutCode = (outcome.error && outcome.error.code) || 'payout_failed';
        await emitAdminAlert('payout_pending', { app: cfg.app || 'GlobalVoice', amount,
          paymentId: request.paymentId || null, code: contribution.payoutCode,
          network: request.network || null, kind: 'voice_clip_pay' },
          d.alertDeps).catch(() => {});
      }
      const put = await d.store.put(CONTRIBUTIONS, contribution, [
        { name: 'contributor', value: contribution.contributorUid },
        { name: 'request', value: contribution.requestId },
        { name: 'status', value: contribution.status },
      ], { previousIndexes: [{ name: 'status', value: previousContributionStatus }] });
      if (outcome.ok) {
        return json(res, 200, { ok: true, payoutSent: true, alreadySent: outcome.alreadySent,
          manualSent, paidManual: manualSent,
          status: 'paid', stored: put.stored, queue: queue.publicQueueRecord(outcome.record),
          contribution: publicContribution(contribution, me.uid),
          note: manualSent
            ? 'Contribution already paid manually — automatic payout is locked out and was not executed again.'
            : 'Contribution approved and clip payout sent automatically.' });
      }
      return json(res, 202, { ok: true, payoutSent: false, status: 'approved_payout_blocked',
        code: contribution.payoutCode, stored: put.stored,
        queue: queue.publicQueueRecord(outcome.record),
        contribution: publicContribution(contribution, me.uid),
        note: `Contribution approved but payout pending/blocked: ${outcome.error.message} Approving again retries the same idempotent payout and can never double-pay.` });
    } catch (e) { return fail(res, json, e); }
  };
}

// ---- own refunds: GET merge source for the client ----
function makeOwnRefundsHandler(depsOverride) {
  const getUidLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const getIpLimiter = createLimiter({ limit: 180, windowMs: 60000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { pi, json } = d.piJson;
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });
    if (!guard(req, res, json, { limiter: getIpLimiter, maxBody: false, now: d.now() })) return;
    try {
      const me = await requireMe(req, pi);
      if (!guard(req, res, json, { limiter: getUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
      const listed = await d.store.list(queue.COLLECTION,
        { indexName: 'uid', indexValue: String(me.uid), limit: 50 });
      const refunds = listed.records
        .filter(r => r.type === 'refund')
        .map(r => ({
          // Recipient's own view: manual txid included, address never.
          ...queue.publicQueueRecord(r, { recipient: true }),
          refundStatus: r.status === 'manual_sent' ? 'refund_sent_manual'
            : r.status === 'sent' ? 'refund_sent_automatic'
            : 'requested_pending_operator_payout',
        }));
      return json(res, 200, { ok: true, configured: listed.configured,
        code: listed.code || null, refunds });
    } catch (e) { return fail(res, json, e); }
  };
}

// ---- voluntary public payout address: GET own (masked) / POST save ----
// For recipients with an already-queued payout/refund: saving also
// stamps the address onto their own pending/blocked queue records so
// the admin manual-pay queue can use it immediately. Terminal records
// are never touched. Response never echoes the full address.
function makePayoutAddressHandler(depsOverride) {
  const getIpLimiter = createLimiter({ limit: 60, windowMs: 60000 });
  const postIpLimiter = createLimiter({ limit: 30, windowMs: 60000 });
  const postUidLimiter = createLimiter({ limit: 30, windowMs: 3600000 });
  return async (req, res) => {
    const d = depsOf(depsOverride);
    const { pi, json } = d.piJson;
    try {
      if (req.method === 'GET') {
        if (!guard(req, res, json, { limiter: getIpLimiter, maxBody: false, now: d.now() })) return;
        const me = await requireMe(req, pi);
        const address = await getSavedPayoutAddress(d.store, me.uid).catch(() => null);
        return json(res, 200, { ok: true, configured: d.store.configured,
          hasPayoutAddress: Boolean(address),
          payoutAddressMasked: maskPayoutAddress(address) });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });
      if (!guard(req, res, json, { limiter: postIpLimiter, now: d.now() })) return;
      const me = await requireMe(req, pi);
      if (!guard(req, res, json, { limiter: postUidLimiter, key: 'uid:' + me.uid, maxBody: false, now: d.now() })) return;
      const parsed = parseOptionalPayoutAddress((req.body || {}).payoutAddress);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      if (!parsed.present) {
        return json(res, 400, { error: 'payoutAddress required (your public Pi address starting with G, or empty to clear). Never a secret seed.' });
      }
      const saved = await savePayoutAddress(d.store, me.uid, parsed.address, d.now);
      let updatedQueueItems = 0;
      if (saved.stored && d.store.acquireLock) {
        // Stamp under the same distributed payout lock + re-read, so
        // this can never resurrect a record just marked manual_sent /
        // sent by a concurrent mark or automatic attempt. If the lock
        // is busy, skip stamping: the admin queue resolves the saved
        // address as a fallback anyway.
        const lock = await d.store.acquireLock('payout',
          { ttlMs: 30000, waitMs: 3000 }).catch(() => ({ acquired: false }));
        if (lock.acquired) {
          try {
            const listed = await d.store.list(queue.COLLECTION,
              { indexName: 'uid', indexValue: String(me.uid), limit: 50 });
            for (const listedRecord of listed.records) {
              if (listedRecord.status !== 'pending' && listedRecord.status !== 'blocked') continue;
              const record = (await d.store.get(queue.COLLECTION, listedRecord.id)).record;
              if (!record || String(record.uid) !== String(me.uid)) continue;
              if (record.status !== 'pending' && record.status !== 'blocked') continue;
              if ((record.payoutAddress || null) === parsed.address) continue;
              record.payoutAddress = parsed.address;
              record.updatedAt = new Date(d.now()).toISOString();
              const put = await d.store.put(queue.COLLECTION, record, [
                { name: 'uid', value: record.uid },
                { name: 'status', value: record.status },
                { name: 'type', value: record.type },
              ]);
              if (put.stored) updatedQueueItems += 1;
            }
          } finally { await lock.release().catch(() => {}); }
        }
      }
      return json(res, saved.stored ? 200 : 202, { ok: true,
        configured: saved.configured, stored: saved.stored, code: saved.code,
        hasPayoutAddress: Boolean(parsed.address),
        payoutAddressMasked: maskPayoutAddress(parsed.address),
        updatedQueueItems,
        note: saved.stored
          ? (parsed.address
            ? 'Public payout address saved privately for manual payment. It is visible only to the operator admin queue — never publicly, in logs or in alerts.'
            : 'Saved public payout address cleared.')
          : 'Server store not configured/unavailable: address was NOT saved. Add it with your contribution/refund instead once the store is live.' });
    } catch (e) { return fail(res, json, e); }
  };
}

module.exports = {
  makeDatasetRequestsHandler, makeContributionsHandler,
  makeContributionApproveHandler, makeOwnRefundsHandler,
  makePayoutAddressHandler,
  publicRequest, publicContribution, verifyFundingPayment,
  REQUESTS, CONTRIBUTIONS, DEMO_TASK_IDS,
};
