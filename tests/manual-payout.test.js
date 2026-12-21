'use strict';
// Manual-paid marking + voluntary public payout address tests.
// Fake Redis/Pi only: no network, no real secrets, no payment is made,
// and every address below is generated in-test (no real wallet).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../api/_store');
const queue = require('../api/_queue');
const records = require('../api/_records');
const { makeRefundHandler } = require('../api/_refund');
const { makePayoutHandler } = require('../api/_a2u');
const { makeManualQueueHandler, makeManualPaidHandler } = require('../api/_manual');
const { isValidPublicPiAddress, parseOptionalPayoutAddress } = require('../api/_address');
const L = require('../logic');

function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader() { return this; },
    end(s) { this.body = JSON.parse(s); } };
}
const json = (res, c, b) => { res.statusCode = c; res.body = b; };
const auth = token => ({ authorization: 'Bearer ' + token });
const ADMIN = { 'x-admin-secret': 'adm' };
const TXID = 'a'.repeat(64);
const TXID2 = 'b'.repeat(64);

// Build a checksum-valid StrKey for a version byte + 32-byte payload.
function strKey(version, fill) {
  const payload = Buffer.concat([Buffer.from([version]), Buffer.alloc(32, fill)]);
  let crc = 0;
  for (const byte of payload) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  const raw = Buffer.concat([payload, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let acc = 0; let out = '';
  for (const byte of raw) {
    acc = (acc << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(acc >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(acc << (5 - bits)) & 31];
  return out;
}
const ADDRESS = strKey(0x30, 7);   // public account id (G...)
const ADDRESS2 = strKey(0x30, 9);
const SEED = strKey(0x90, 7);      // secret seed shape (S...), fake

function fakeRedis() {
  const strings = new Map(); const zsets = new Map(); const expiries = new Map();
  const alive = key => {
    if (expiries.has(key) && Date.now() >= expiries.get(key)) {
      strings.delete(key); expiries.delete(key);
    }
    return strings.has(key);
  };
  const fetchImpl = async (url, opts) => {
    const cmds = JSON.parse(opts.body);
    const out = cmds.map(cmd => {
      const [op, key, a, b] = cmd;
      if (op === 'SET') {
        if (cmd.includes('NX') && alive(key)) return { result: null };
        strings.set(key, a);
        const px = cmd.indexOf('PX');
        if (px >= 0) expiries.set(key, Date.now() + Number(cmd[px + 1]));
        else expiries.delete(key);
        return { result: 'OK' };
      }
      if (op === 'GET') return { result: alive(key) ? strings.get(key) : null };
      if (op === 'MGET') return { result: cmd.slice(1).map(k => alive(k) ? strings.get(k) : null) };
      if (op === 'DEL') { const had = alive(key); strings.delete(key); expiries.delete(key); return { result: had ? 1 : 0 }; }
      if (op === 'EVAL') {
        if (alive(cmd[3]) && strings.get(cmd[3]) === cmd[4]) {
          strings.delete(cmd[3]); expiries.delete(cmd[3]); return { result: 1 };
        }
        return { result: 0 };
      }
      if (op === 'ZADD') {
        if (!zsets.has(key)) zsets.set(key, new Map());
        zsets.get(key).set(b, Number(a)); return { result: 1 };
      }
      if (op === 'ZREM') { const z = zsets.get(key); return { result: z && z.delete(a) ? 1 : 0 }; }
      if (op === 'ZREVRANGE') {
        const members = [...(zsets.get(key) || new Map()).entries()]
          .sort((x, y) => y[1] - x[1]).map(([m]) => m);
        return { result: members.slice(Number(a), Number(b) + 1) };
      }
      return { error: 'unknown command' };
    });
    return { ok: true, status: 200, json: async () => out };
  };
  return { strings, zsets, fetchImpl };
}
function configuredStore() {
  return createStore({
    env: { UPSTASH_REDIS_REST_URL: 'https://fake-redis.example.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'test-token', PI_NETWORK: 'testnet' },
    fetch: fakeRedis().fetchImpl, logger: { log() {} },
  });
}

const USERS = { 'owner-token': { uid: 'uid-owner', username: 'requester' },
  'contrib-token': { uid: 'uid-contrib', username: 'speaker' },
  'other-token': { uid: 'uid-other', username: 'other' } };
const fundedPayment = { identifier: 'pay-1', user_uid: 'uid-owner', amount: 2.1,
  direction: 'user_to_app', network: 'testnet',
  metadata: { kind: 'dataset_funding', requestId: 'req-1' },
  status: { developer_approved: true, transaction_verified: true,
    developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-fund-1' } };
function piFake() {
  return async (p, opts) => {
    if (p === '/me') {
      const me = USERS[opts.token];
      if (!me) throw Object.assign(new Error('bad token'), { status: 401 });
      return me;
    }
    if (p.startsWith('/payments/')) return fundedPayment;
    throw new Error('unexpected pi path ' + p);
  };
}
function deps(store, extra) {
  return Object.assign({ piJson: { pi: piFake(), json }, store,
    env: { ADMIN_SECRET: 'adm' },
    alertDeps: { env: {}, logger: { log() {} } } }, extra || {});
}
const reqBody = { id: 'req-1', title: 'Nigerian Pidgin everyday speech',
  description: 'Natural Pidgin market and everyday speech for ASR training.',
  language: 'Nigerian Pidgin', type: 'Market & prices', tier: 'asr',
  clips: 10, payPerClip: 0.2, noIdentify: true, noCloning: true };
const consent = { age18: true, ownVoice: true, noCloningUnderstood: true,
  deletionUnderstood: true, tier: 'asr' };

test('address validation: checksum-valid G only, seed/malformed rejected, never echoed', () => {
  assert.equal(ADDRESS.length, 56);
  assert.match(ADDRESS, /^G[A-Z2-7]{55}$/);
  assert.match(SEED, /^S[A-Z2-7]{55}$/);
  for (const validate of [isValidPublicPiAddress, L.isValidPublicPiAddress]) {
    assert.equal(validate(ADDRESS), true);
    assert.equal(validate(ADDRESS2), true);
    assert.equal(validate(SEED), false);                    // secret seed
    assert.equal(validate(ADDRESS.toLowerCase()), false);   // strict case
    assert.equal(validate(ADDRESS.slice(0, 55)), false);    // truncated
    assert.equal(validate(ADDRESS + 'A'), false);           // padded
    assert.equal(validate('G' + 'A'.repeat(55)), false);    // bad checksum
    assert.equal(validate(ADDRESS.slice(0, 55) +
      (ADDRESS[55] === 'A' ? 'B' : 'A')), false);           // checksum flip
    assert.equal(validate(''), false);
    assert.equal(validate(null), false);
    assert.equal(validate(123), false);
  }
  assert.deepEqual(parseOptionalPayoutAddress(undefined), { address: null, present: false });
  assert.deepEqual(parseOptionalPayoutAddress('  '), { address: null, present: true });
  assert.equal(parseOptionalPayoutAddress(' ' + ADDRESS + ' ').address, ADDRESS);
  const bad = parseOptionalPayoutAddress(SEED);
  assert.ok(bad.error);
  assert.doesNotMatch(bad.error, new RegExp(SEED));
  assert.match(bad.error, /never a secret seed/i);
});

test('queue: manual mark transition, idempotent replay, conflict, auto retry never executes', async () => {
  const store = configuredStore();
  const input = { type: 'contribution_payout', kind: 'voice_clip_pay',
    itemId: 'clip-1', paymentId: 'pay-1', amount: 0.2, uid: 'uid-contrib',
    payoutAddress: ADDRESS, idempotencyKey: 'clip-pay-clip-1', network: 'testnet' };
  let executions = 0;
  const blocked = await queue.attemptQueued(store, input, async () => {
    executions += 1;
    throw Object.assign(new Error('outgoing blocked'), { code: 'outgoing_wallet_not_funded' });
  });
  assert.equal(blocked.record.status, 'blocked');
  assert.equal(blocked.record.payoutAddress, ADDRESS); // private server record
  const pub = queue.publicQueueRecord(blocked.record);
  assert.equal(pub.hasPayoutAddress, true);
  assert.doesNotMatch(JSON.stringify(pub), new RegExp(ADDRESS + '|uid-contrib|clip-pay-clip-1'));

  // Validation: txid shape + exact amount, nothing marked on failure.
  await assert.rejects(queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: 'xyz', amount: 0.2 }),
    e => e.status === 400 && e.code === 'invalid_txid');
  await assert.rejects(queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID, amount: 0.21 }),
    e => e.status === 409 && e.code === 'manual_amount_mismatch');
  await assert.rejects(queue.markManualSent(store,
    { idempotencyKey: 'clip-pay-missing', txid: TXID, amount: 0.2 }),
    e => e.status === 404);
  assert.equal((await store.get('queue', queue.queueId(input.idempotencyKey))).record.status, 'blocked');

  const marked = await queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID.toUpperCase(), amount: 0.2 });
  assert.equal(marked.alreadyMarked, false);
  assert.equal(marked.record.status, 'manual_sent');
  assert.equal(marked.record.txid, TXID);
  assert.ok(marked.record.manualSentAt && marked.record.sentAt);
  assert.equal(marked.record.code, 'manual_payout_sent');

  const replay = await queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID, amount: 0.2 });
  assert.equal(replay.alreadyMarked, true);
  await assert.rejects(queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID2, amount: 0.2 }),
    e => e.status === 409 && e.code === 'already_paid_conflict');

  // Automatic retry: terminal, execute never runs again.
  const retry = await queue.attemptQueued(store, input, async () => {
    executions += 1; throw new Error('must not execute');
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.manualSent, true);
  assert.equal(retry.alreadySent, true);
  assert.equal(retry.result.txid, TXID);
  assert.equal(executions, 1);
  // Manual txid hidden from non-recipient public view, shown to recipient.
  assert.equal(queue.publicQueueRecord(retry.record).txid, null);
  assert.equal(queue.publicQueueRecord(retry.record, { recipient: true }).txid, TXID);
  assert.equal(queue.publicQueueRecord(retry.record).paidManual, true);

  const counts = await queue.queueCounts(store);
  assert.deepEqual(counts.counts, { total: 1, pending: 0, blocked: 0, sent: 0, manual_sent: 1 });
  assert.equal(counts.pendingAmountPi, 0);
});

test('queue: sent record is immutable to manual marking; unconfigured store fails closed', async () => {
  const store = configuredStore();
  const input = { type: 'payout', kind: 'voice_clip_pay', itemId: 'clip-2',
    amount: 0.2, uid: 'uid-contrib', idempotencyKey: 'clip-pay-clip-2' };
  const sent = await queue.attemptQueued(store, input,
    async () => ({ paymentId: 'a2u-1', txid: TXID, network: 'testnet' }));
  assert.equal(sent.record.status, 'sent');
  const replay = await queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID, amount: 0.2 });
  assert.equal(replay.alreadyMarked, true);
  assert.equal(replay.record.status, 'sent'); // never rewritten
  await assert.rejects(queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID2, amount: 0.2 }),
    e => e.status === 409 && e.code === 'already_paid_conflict');
  const unconfigured = createStore({ env: {}, logger: { log() {} } });
  await assert.rejects(queue.markManualSent(unconfigured,
    { idempotencyKey: input.idempotencyKey, txid: TXID, amount: 0.2 }),
    e => e.status === 503 && e.code === 'store_not_configured');
});

test('contribution flow: address private, admin queue, mark paid-manual, approve retry locked out', async () => {
  const store = configuredStore();
  const alerts = [];
  const d = deps(store, { alertDeps: { env: {}, logger: { log: s => alerts.push(s) } } });
  let res = mockRes();
  await records.makeDatasetRequestsHandler(d)(
    { method: 'POST', headers: auth('owner-token'), body: { ...reqBody, paymentId: 'pay-1' } }, res);
  assert.equal(res.body.request.status, 'funded');

  const contributions = records.makeContributionsHandler(d);
  res = mockRes();
  await contributions({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-1', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent, payoutAddress: SEED } }, res);
  assert.equal(res.statusCode, 400); // seed rejected, never echoed
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(SEED));

  res = mockRes();
  await contributions({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-1', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent, payoutAddress: ADDRESS } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.contribution.hasPayoutAddress, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-contrib'));
  assert.equal((await store.get('contributions', 'clip-1')).record.payoutAddress, ADDRESS);

  let executions = 0;
  const approve = records.makeContributionApproveHandler(
    { app: 'GlobalVoice', itemField: 'sampleId', memoLabel: 'GlobalVoice clip pay' },
    deps(store, { executePayout: async () => {
      executions += 1;
      throw Object.assign(new Error('outgoing blocked'), { code: 'outgoing_wallet_not_funded' });
    }, payoutDeps: {}, alertDeps: d.alertDeps }));
  res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.status, 'approved_payout_blocked');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-contrib'));

  // Admin manual queue: auth required; with secret, address+key+amount,
  // still no uid. A Pi-authenticated user is not an admin.
  const manualQueue = makeManualQueueHandler({ app: 'GlobalVoice' }, d);
  res = mockRes();
  await manualQueue({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await manualQueue({ method: 'GET', headers: auth('contrib-token') }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await manualQueue({ method: 'GET', headers: ADMIN }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.items.length, 1);
  assert.equal(res.body.items[0].payoutAddress, ADDRESS);
  assert.equal(res.body.items[0].amount, 0.2);
  assert.equal(res.body.items[0].kind, 'voice_clip_pay');
  assert.equal(res.body.items[0].itemId, 'clip-1');
  assert.equal(res.body.items[0].idempotencyKey, 'clip-pay-clip-1');
  assert.doesNotMatch(JSON.stringify(res.body), /uid-contrib|uid-owner/);

  const manualPaid = makeManualPaidHandler({ app: 'GlobalVoice' }, d);
  res = mockRes();
  await manualPaid({ method: 'POST', headers: {},
    body: { idempotencyKey: 'clip-pay-clip-1', txid: TXID, amount: 0.2 } }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await manualPaid({ method: 'POST', headers: ADMIN,
    body: { idempotencyKey: 'clip-pay-clip-1', txid: TXID, amount: 0.3 } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'manual_amount_mismatch');
  res = mockRes();
  await manualPaid({ method: 'POST', headers: ADMIN,
    body: { idempotencyKey: 'clip-pay-clip-1', txid: TXID, amount: 0.2 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'manual_sent');
  assert.equal(res.body.paidManual, true);
  assert.equal(res.body.linkedRecordUpdated, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-contrib'));
  // Audit alert: allowlisted only.
  const manualAlerts = alerts.filter(s => s.includes('manual_payout_sent'));
  assert.equal(manualAlerts.length, 1);
  assert.doesNotMatch(manualAlerts[0], new RegExp(ADDRESS + '|uid-contrib|' + TXID + '|clip-pay-clip-1'));
  // Replay is idempotent and emits no second alert.
  res = mockRes();
  await manualPaid({ method: 'POST', headers: ADMIN,
    body: { idempotencyKey: 'clip-pay-clip-1', txid: TXID, amount: 0.2 } }, res);
  assert.equal(res.body.alreadyMarked, true);
  assert.equal(alerts.filter(s => s.includes('manual_payout_sent')).length, 1);
  res = mockRes();
  await manualPaid({ method: 'POST', headers: ADMIN,
    body: { idempotencyKey: 'clip-pay-clip-1', txid: TXID2, amount: 0.2 } }, res);
  assert.equal(res.statusCode, 409);

  // Contributor sees paid-manual + own txid; requester sees paid-manual
  // without txid/address. Approve retry never executes again.
  res = mockRes();
  await contributions({ method: 'GET', headers: auth('contrib-token') }, res);
  assert.equal(res.body.contributions[0].status, 'paid');
  assert.equal(res.body.contributions[0].payoutStatus, 'manual_sent');
  assert.equal(res.body.contributions[0].paidManual, true);
  assert.equal(res.body.contributions[0].txid, TXID);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS));
  res = mockRes();
  await contributions({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.contributions[0].paidManual, true);
  assert.equal(res.body.contributions[0].txid, null);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|' + TXID));
  res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.body.alreadyPaid, true);
  assert.equal(executions, 1);
  // Manual queue is now empty for this item.
  res = mockRes();
  await manualQueue({ method: 'GET', headers: ADMIN }, res);
  assert.equal(res.body.items.length, 0);
});

test('refund flow: voluntary address, manual mark, own status paid-manual, retry locked out', async () => {
  const store = configuredStore();
  let executions = 0;
  const handler = makeRefundHandler(
    { app: 'GlobalVoice', fundingKind: 'dataset_funding', metadataField: 'requestId',
      itemField: 'sampleId', payoutKind: 'voice_clip_pay', memoLabel: 'GlobalVoice refund' },
    deps(store, { payoutDeps: { env: {} },
      executePayout: async () => {
        executions += 1;
        throw Object.assign(new Error('outgoing blocked'), { code: 'outgoing_wallet_not_funded' });
      } }));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1, payoutAddress: SEED } }, res);
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(SEED));
  assert.equal(executions, 0);

  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1, payoutAddress: ADDRESS } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.queue.hasPayoutAddress, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-owner'));

  const manualQueue = makeManualQueueHandler({ app: 'GlobalVoice' }, deps(store));
  res = mockRes();
  await manualQueue({ method: 'GET', headers: ADMIN }, res);
  assert.equal(res.body.items[0].payoutAddress, ADDRESS);
  assert.equal(res.body.items[0].amount, 2.1);
  assert.equal(res.body.items[0].idempotencyKey, 'refund-pay-1');

  res = mockRes();
  await makeManualPaidHandler({ app: 'GlobalVoice' }, deps(store))(
    { method: 'POST', headers: ADMIN,
      body: { idempotencyKey: 'refund-pay-1', txid: TXID, amount: 2.1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'manual_sent');

  const own = records.makeOwnRefundsHandler(deps(store));
  res = mockRes();
  await own({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.refunds[0].refundStatus, 'refund_sent_manual');
  assert.equal(res.body.refunds[0].paidManual, true);
  assert.equal(res.body.refunds[0].txid, TXID); // recipient's own txid
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-owner'));
  res = mockRes();
  await own({ method: 'GET', headers: auth('other-token') }, res);
  assert.equal(res.body.refunds.length, 0);

  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundStatus, 'refund_sent_manual');
  assert.equal(res.body.manualSent, true);
  assert.equal(executions, 1); // automatic refund never re-executed
  // Client merge maps manual queue status too.
  const merged = L.mergeRefunds([], [{ id: 'refund-pay-1', itemId: 'req-1',
    paymentId: 'pay-1', amount: 2.1, status: 'manual_sent', txid: TXID }]);
  assert.equal(merged[0].status, 'refund_sent_manual');
});

test('payout-address endpoint: save stamps own pending queue, masked only, clear works', async () => {
  const store = configuredStore();
  await queue.attemptQueued(store, { type: 'refund', kind: 'voice_clip_pay_refund',
    itemId: 'req-1', paymentId: 'pay-1', amount: 2.1, uid: 'uid-owner',
    idempotencyKey: 'refund-pay-1' },
    async () => { throw Object.assign(new Error('x'), { code: 'outgoing_wallet_not_funded' }); });
  const handler = records.makePayoutAddressHandler(deps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: {}, body: { payoutAddress: ADDRESS } }, res);
  assert.equal(res.statusCode, 401);
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { payoutAddress: SEED } }, res);
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(SEED));
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { payoutAddress: ADDRESS } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.hasPayoutAddress, true);
  assert.equal(res.body.updatedQueueItems, 1);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-owner'));
  const queued = (await store.get('queue', queue.queueId('refund-pay-1'))).record;
  assert.equal(queued.payoutAddress, ADDRESS);
  res = mockRes();
  await handler({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.hasPayoutAddress, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS));
  res = mockRes();
  await handler({ method: 'GET', headers: auth('other-token') }, res);
  assert.equal(res.body.hasPayoutAddress, false);
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { payoutAddress: '' } }, res);
  assert.equal(res.body.hasPayoutAddress, false);
  assert.equal((await store.get('queue', queue.queueId('refund-pay-1'))).record.payoutAddress, null);
});

test('dataset request refund address: stored private, public board stripped, owner masked', async () => {
  const store = configuredStore();
  const handler = records.makeDatasetRequestsHandler(deps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, paymentId: 'pay-1', refundPayoutAddress: ADDRESS } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.request.hasRefundPayoutAddress, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS));
  assert.equal((await store.get('requests', 'req-1')).record.refundPayoutAddress, ADDRESS);
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.requests[0].hasRefundPayoutAddress, false);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-owner'));
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, refundPayoutAddress: SEED } }, res);
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(SEED));
});

test('direct admin payout retry after manual mark never executes', async () => {
  const store = configuredStore();
  const input = { type: 'payout', kind: 'voice_clip_pay', itemId: 'clip-9',
    amount: 0.2, uid: 'uid-contrib', payoutAddress: ADDRESS,
    idempotencyKey: 'clip-pay-clip-9' };
  await queue.attemptQueued(store, input, async () => {
    throw Object.assign(new Error('x'), { code: 'outgoing_wallet_not_funded' });
  });
  await queue.markManualSent(store,
    { idempotencyKey: input.idempotencyKey, txid: TXID, amount: 0.2 });
  const handler = makePayoutHandler(
    { app: 'GlobalVoice', itemField: 'sampleId', kind: 'voice_clip_pay', memoLabel: 'GlobalVoice clip pay' },
    { pi: async () => { throw new Error('must not be called'); }, stellar: {},
      env: { ADMIN_SECRET: 'adm' }, store,
      alertDeps: { env: {}, logger: { log() {} } } });
  const res = mockRes();
  await handler({ method: 'POST', headers: ADMIN,
    body: { itemId: 'clip-9', amount: 0.2, uid: 'uid-contrib',
      idempotencyKey: 'clip-pay-clip-9' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.manualSent, true);
  assert.equal(res.body.status, 'manual_sent');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDRESS + '|uid-contrib'));
});

test('client + docs + routes: voluntary public-only fields, manual flow documented', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['payoutAddress', 'profilePayoutAddress', 'savePayoutAddress']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
  assert.match(html, /name="refundPayoutAddress"/);
  assert.match(html, /never<\/strong> your secret seed/i);
  assert.match(app, /\/api\/payout-address/);
  assert.match(app, /isValidPublicPiAddress/);
  assert.match(app, /delete localPayload\.payoutAddress/); // never localStorage
  assert.match(app, /refund_sent_manual/);
  assert.match(app, /Paid manually/);
  for (const f of ['api/_address.js', 'api/_manual.js', 'api/admin/manual-payouts.js']) {
    assert.ok(fs.existsSync(path.join(root, f)), f);
  }
  // Vercel Hobby 12-function cap: manual queue/paid + payout-address share
  // functions via rewrites, public URLs unchanged.
  const fnCount = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(d, e.name));
    else if (e.name.endsWith('.js') && !e.name.startsWith('_')) fnCount.push(e.name);
  } })(path.join(root, 'api'));
  assert.ok(fnCount.length <= 12, 'functions: ' + fnCount.length);
  const vercel = fs.readFileSync(path.join(root, 'vercel.json'), 'utf8');
  assert.match(vercel, /manual-queue/);
  assert.match(vercel, /manual-paid/);
  assert.match(vercel, /payout-address/);
  assert.match(fs.readFileSync(path.join(root, 'api/admin/manual-payouts.js'), 'utf8'),
    /makeManualQueueHandler/);
  assert.match(fs.readFileSync(path.join(root, 'api/admin/manual-payouts.js'), 'utf8'),
    /makeManualPaidHandler/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /manual-queue/);
    assert.match(s, /manual-paid/);
    assert.match(s, /manual_sent/);
    assert.match(s, /receiving \(WRP\) wallet/);
    assert.match(s, /voluntary/i);
    assert.match(s, /never.*secret seed/i);
  }
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /ADMIN_SECRET/);
  assert.match(envExample, /manual/i);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /manual-payout\.test\.js/);
});
