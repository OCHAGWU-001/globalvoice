'use strict';
// Store/queue/records tests: fake Upstash REST + fake Pi only. No network,
// no real secrets, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, storeConfigured } = require('../api/_store');
const queue = require('../api/_queue');
const records = require('../api/_records');
const { makeRefundHandler } = require('../api/_refund');
const { makeAdminStatusHandler } = require('../api/_admin');
const { makePayoutHandler } = require('../api/_a2u');
const L = require('../logic');

function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader() { return this; },
    end(s) { this.body = JSON.parse(s); } };
}
const json = (res, c, b) => { res.statusCode = c; res.body = b; };

// Minimal fake Upstash Redis REST: pipeline endpoint with SET (incl.
// NX/PX), GET/MGET, DEL, ZADD/ZREM/ZREVRANGE and the lock-release EVAL.
// `commandCount` counts individual Redis commands (the Upstash budget
// unit), not HTTP pipeline calls.
function fakeRedis() {
  const strings = new Map(); const zsets = new Map(); const calls = [];
  const expiries = new Map();
  let commandCount = 0;
  const alive = key => {
    if (expiries.has(key) && Date.now() >= expiries.get(key)) {
      strings.delete(key); expiries.delete(key);
    }
    return strings.has(key);
  };
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    assert.match(url, /\/pipeline$/);
    assert.equal(opts.headers.Authorization, ['Bearer', 'test' + '-token'].join(' '));
    const cmds = JSON.parse(opts.body);
    commandCount += cmds.length;
    const out = cmds.map(cmd => {
      const [op, key, a, b] = cmd;
      if (op === 'SET') {
        const nx = cmd.includes('NX');
        if (nx && alive(key)) return { result: null };
        strings.set(key, a);
        const px = cmd.indexOf('PX');
        if (px >= 0) expiries.set(key, Date.now() + Number(cmd[px + 1]));
        else expiries.delete(key);
        return { result: 'OK' };
      }
      if (op === 'GET') return { result: alive(key) ? strings.get(key) : null };
      if (op === 'MGET') return { result: cmd.slice(1).map(k => alive(k) ? strings.get(k) : null) };
      if (op === 'DEL') { const had = alive(key); strings.delete(key); expiries.delete(key); return { result: had ? 1 : 0 }; }
      if (op === 'EVAL') { // lock compare-and-delete: KEYS[1]=cmd[3], ARGV[1]=cmd[4]
        if (alive(cmd[3]) && strings.get(cmd[3]) === cmd[4]) {
          strings.delete(cmd[3]); expiries.delete(cmd[3]); return { result: 1 };
        }
        return { result: 0 };
      }
      if (op === 'ZADD') {
        if (!zsets.has(key)) zsets.set(key, new Map());
        zsets.get(key).set(b, Number(a)); return { result: 1 };
      }
      if (op === 'ZREM') {
        const z = zsets.get(key); const had = z && z.delete(a);
        return { result: had ? 1 : 0 };
      }
      if (op === 'ZREVRANGE') {
        const members = [...(zsets.get(key) || new Map()).entries()]
          .sort((x, y) => y[1] - x[1]).map(([m]) => m);
        return { result: members.slice(Number(a), Number(b) + 1) };
      }
      return { error: 'unknown command' };
    });
    return { ok: true, status: 200, json: async () => out };
  };
  return { strings, zsets, calls, fetchImpl,
    get commandCount() { return commandCount; },
    resetCommandCount() { commandCount = 0; } };
}
function configuredStore(redis, extra) {
  return createStore(Object.assign({
    env: { UPSTASH_REDIS_REST_URL: 'https://fake-redis.example.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'test-token', PI_NETWORK: 'testnet' },
    fetch: redis.fetchImpl, logger: { log() {} },
  }, extra || {}));
}

test('store fallback: unconfigured is logs-only, never claims stored, no uid in log', async () => {
  const lines = [];
  const store = createStore({ env: {}, logger: { log: s => lines.push(s) } });
  assert.equal(store.configured, false);
  const put = await store.put('requests', { id: 'req-1', ownerUid: 'uid-secret' },
    [{ name: 'owner', value: 'uid-secret' }]);
  assert.deepEqual([put.configured, put.stored, put.code], [false, false, 'store_not_configured']);
  assert.equal((await store.get('requests', 'req-1')).record, null);
  assert.deepEqual((await store.list('requests')).records, []);
  assert.match(lines.join('\n'), /PI_STORE_FALLBACK/);
  assert.doesNotMatch(lines.join('\n'), /uid-secret/);
});

test('store: JSON records + indexes over Upstash REST, uid hashed in index keys', async () => {
  const redis = fakeRedis();
  const store = configuredStore(redis);
  assert.equal(store.configured, true);
  assert.equal(store.namespace, 'testnet');
  const rec = { id: 'req-1', title: 'Pidgin', ownerUid: 'uid-secret',
    createdAt: '2026-12-21T10:00:00.000Z' };
  const put = await store.put('requests', rec, [{ name: 'owner', value: 'uid-secret' }]);
  assert.equal(put.stored, true);
  assert.equal((await store.get('requests', 'req-1')).record.title, 'Pidgin');
  assert.equal((await store.list('requests')).records.length, 1);
  assert.equal((await store.list('requests',
    { indexName: 'owner', indexValue: 'uid-secret' })).records.length, 1);
  assert.equal((await store.list('requests',
    { indexName: 'owner', indexValue: 'someone-else' })).records.length, 0);
  for (const key of [...redis.strings.keys(), ...redis.zsets.keys()]) {
    assert.match(key, /^gv:v1:testnet:/);
    assert.doesNotMatch(key, /uid-secret/);
  }
});

test('store: timeout and HTTP error fall back with codes, never throw', async () => {
  const hung = configuredStore({ fetchImpl: (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort',
      () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }) }, { timeoutMs: 20 });
  const put = await hung.put('requests', { id: 'req-1' });
  assert.deepEqual([put.stored, put.code], [false, 'store_timeout']);
  const down = configuredStore({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
  assert.equal((await down.get('requests', 'req-1')).code, 'store_unavailable');
});

test('queue: idempotent enqueue, attempts, blocked->sent, sent never re-executes', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const input = { type: 'refund', kind: 'voice_clip_pay_refund', itemId: 'req-1',
    paymentId: 'pay-1', amount: 2.1, uid: 'uid-secret',
    idempotencyKey: 'refund-pay-1', network: 'testnet', sentCode: 'refund_sent_automatic' };
  let executions = 0;
  const blocked = await queue.attemptQueued(store, input, async () => {
    executions += 1;
    throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.record.status, 'blocked');
  assert.equal(blocked.record.attempts, 1);
  assert.equal(blocked.record.code, 'outgoing_wallet_not_funded');
  assert.equal(blocked.stored, true);
  const sent = await queue.attemptQueued(store, input, async () => {
    executions += 1;
    return { paymentId: 'a2u-1', txid: 'tx-1', network: 'testnet' };
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.record.status, 'sent');
  assert.equal(sent.record.attempts, 2);
  assert.ok(sent.record.sentAt && sent.record.lastAttemptAt && sent.record.createdAt);
  const again = await queue.attemptQueued(store, input, async () => {
    executions += 1; throw new Error('must not execute');
  });
  assert.equal(again.alreadySent, true);
  assert.equal(executions, 2);
  const pub = queue.publicQueueRecord(sent.record);
  assert.equal(pub.amount, 2.1); assert.equal(pub.itemId, 'req-1');
  assert.equal(pub.paymentId, 'pay-1'); assert.equal(pub.attempts, 2);
  assert.doesNotMatch(JSON.stringify(pub), /uid-secret|idempotencyKey/);
  const counts = await queue.queueCounts(store);
  assert.deepEqual(counts.counts, { total: 1, pending: 0, blocked: 0, sent: 1, manual_sent: 0 });
  assert.equal(counts.pendingAmountPi, 0);
  const unconfigured = await queue.queueCounts(createStore({ env: {}, logger: { log() {} } }));
  assert.equal(unconfigured.counts, null);
  assert.equal(unconfigured.code, 'store_not_configured');
});

// ---- records handlers with fake Pi ----
const USERS = { 'owner-token': { uid: 'uid-owner', username: 'requester' },
  'contrib-token': { uid: 'uid-contrib', username: 'speaker' },
  'other-token': { uid: 'uid-other', username: 'other' } };
const fundedPayment = { identifier: 'pay-1', user_uid: 'uid-owner', amount: 2.1,
  direction: 'user_to_app', network: 'Pi Testnet',
  metadata: { kind: 'dataset_funding', requestId: 'req-1' },
  status: { developer_approved: true, transaction_verified: true,
    developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-fund-1' } };
function piFake(payment) {
  return async (p, opts) => {
    if (p === '/me') {
      const me = USERS[opts.token];
      if (!me) throw Object.assign(new Error('bad token'), { status: 401 });
      return me;
    }
    if (p.startsWith('/payments/')) return payment || fundedPayment;
    throw new Error('unexpected pi path ' + p);
  };
}
function recordDeps(store, extra) {
  return Object.assign({ piJson: { pi: piFake(), json }, store, env: {},
    alertDeps: { env: {}, logger: { log() {} } } }, extra || {});
}
const reqBody = { id: 'req-1', title: 'Nigerian Pidgin everyday speech',
  description: 'Natural Pidgin market and everyday speech for ASR training.',
  language: 'Nigerian Pidgin', type: 'Market & prices', tier: 'asr',
  clips: 10, payPerClip: 0.2, noIdentify: true, noCloning: true };
const auth = token => ({ authorization: 'Bearer ' + token });

test('dataset requests: auth, funded only after payment verification, uid stripped', async () => {
  const store = configuredStore(fakeRedis());
  const handler = records.makeDatasetRequestsHandler(recordDeps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: {}, body: reqBody }, res);
  assert.equal(res.statusCode, 401);
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'), body: reqBody }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.request.status, 'unfunded');
  assert.equal(res.body.request.mine, true);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  // Funded: verified payment marks funded.
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, paymentId: 'pay-1' } }, res);
  assert.equal(res.body.request.status, 'funded');
  assert.equal(res.body.request.amount, 2.1);
  // Public GET: board-visible, no uid, paymentId hidden from non-owners.
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.configured, true);
  assert.equal(res.body.requests[0].status, 'funded');
  assert.equal(res.body.requests[0].paymentId, null);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  res = mockRes();
  await handler({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.requests[0].mine, true);
  assert.equal(res.body.requests[0].paymentId, 'pay-1');
  // Other user cannot overwrite; owner delete removes from public board.
  res = mockRes();
  await handler({ method: 'POST', headers: auth('other-token'), body: reqBody }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { id: 'req-1', status: 'deleted' } }, res);
  assert.equal(res.body.request.status, 'deleted');
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.requests.length, 0);
});

test('dataset requests: unverified/other-user funding payment never marks funded', async () => {
  const store = configuredStore(fakeRedis());
  const incomplete = { ...fundedPayment,
    status: { ...fundedPayment.status, developer_completed: false } };
  let handler = records.makeDatasetRequestsHandler(
    recordDeps(store, { piJson: { pi: piFake(incomplete), json } }));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, paymentId: 'pay-1' } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal((await store.get('requests', 'req-1')).record, null);
  const others = { ...fundedPayment, user_uid: 'uid-other' };
  handler = records.makeDatasetRequestsHandler(
    recordDeps(store, { piJson: { pi: piFake(others), json } }));
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, paymentId: 'pay-1' } }, res);
  assert.equal(res.statusCode, 403);
});

test('dataset requests: store unconfigured -> 202 stored:false, GET configured:false', async () => {
  const store = createStore({ env: {}, logger: { log() {} } });
  const handler = records.makeDatasetRequestsHandler(recordDeps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'), body: reqBody }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.stored, false);
  assert.match(res.body.note, /this device only/);
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.deepEqual([res.body.configured, res.body.requests.length], [false, 0]);
});

const consent = { age18: true, ownVoice: true, noCloningUnderstood: true,
  deletionUnderstood: true, tier: 'asr' };
async function seedFundedRequest(store) {
  const handler = records.makeDatasetRequestsHandler(recordDeps(store));
  const res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, paymentId: 'pay-1' } }, res);
  assert.equal(res.body.request.status, 'funded');
}

test('contributions: uid captured from /me (body uid ignored), metadata only, no audio', async () => {
  const store = configuredStore(fakeRedis());
  await seedFundedRequest(store);
  const handler = records.makeContributionsHandler(recordDeps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-1', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent,
    contributorUid: 'uid-evil', uid: 'uid-evil',
    proof: { durationSeconds: 20, mimeType: 'audio/webm', sizeBytes: 12345 },
  } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.contribution.status, 'in_review');
  assert.equal(res.body.contribution.amount, 0.2);
  assert.equal(res.body.contribution.proof.audioStored, false);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-contrib|uid-evil|uid-owner/);
  const stored = (await store.get('contributions', 'clip-1')).record;
  assert.equal(stored.contributorUid, 'uid-contrib');
  assert.equal(stored.requesterUid, 'uid-owner');
  // Idempotent re-submit returns existing, never resets.
  res = mockRes();
  await handler({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-1', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent } }, res);
  assert.equal(res.body.alreadyRecorded, true);
  // Audio payloads rejected outright.
  res = mockRes();
  await handler({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-2', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent, audioBase64: 'AAAA' } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /metadata only/);
  // GET: contributor sees mine, requester sees forMyRequest, uids stripped.
  res = mockRes();
  await handler({ method: 'GET', headers: auth('contrib-token') }, res);
  assert.equal(res.body.contributions[0].mine, true);
  res = mockRes();
  await handler({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.contributions[0].forMyRequest, true);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-contrib|uid-owner/);
  res = mockRes();
  await handler({ method: 'GET', headers: auth('other-token') }, res);
  assert.equal(res.body.contributions.length, 0);
});

test('approve: verified owner pays captured uid, blocked pending, idempotent paid', async () => {
  const store = configuredStore(fakeRedis());
  await seedFundedRequest(store);
  const contributions = records.makeContributionsHandler(recordDeps(store));
  let res = mockRes();
  await contributions({ method: 'POST', headers: auth('contrib-token'), body: {
    id: 'clip-1', requestId: 'req-1', language: 'Nigerian Pidgin',
    type: 'Market & prices', seconds: 20, consent } }, res);
  assert.equal(res.statusCode, 200);
  const seen = [];
  let shouldFail = true;
  const approve = records.makeContributionApproveHandler(
    { app: 'GlobalVoice', itemField: 'sampleId', memoLabel: 'GlobalVoice clip pay' },
    recordDeps(store, { executePayout: async args => {
      seen.push(args);
      if (shouldFail) throw Object.assign(new Error('outgoing not funded'),
        { code: 'outgoing_wallet_not_funded' });
      return { paymentId: 'a2u-clip-1', txid: 'tx-clip-1', network: 'testnet' };
    }, payoutDeps: {} }));
  // Non-owner cannot approve.
  res = mockRes();
  await approve({ method: 'POST', headers: auth('other-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(seen.length, 0);
  // Owner approve, wallet blocked: pending/blocked, never paid.
  res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1', uid: 'uid-evil', amount: 999 } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.payoutSent, false);
  assert.equal(res.body.status, 'approved_payout_blocked');
  assert.equal(res.body.code, 'outgoing_wallet_not_funded');
  assert.equal(res.body.queue.attempts, 1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-contrib|uid-evil|uid-owner/);
  assert.equal(seen[0].input.uid, 'uid-contrib'); // captured, not client-supplied
  assert.equal(seen[0].input.amount, 0.2); // request payPerClip, not client amount
  assert.equal(seen[0].input.idempotencyKey, 'clip-pay-clip-1');
  // Retry succeeds with same key; third approve is already-paid, no execution.
  shouldFail = false;
  res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutSent, true);
  assert.equal(res.body.queue.attempts, 2);
  assert.equal(res.body.queue.status, 'sent');
  res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.body.alreadyPaid, true);
  assert.equal(seen.length, 2);
  const counts = await queue.queueCounts(store);
  assert.deepEqual(counts.counts, { total: 1, pending: 0, blocked: 0, sent: 1, manual_sent: 0 });
});

test('approve: store unconfigured is pending/blocked 503, nothing sent', async () => {
  const store = createStore({ env: {}, logger: { log() {} } });
  const approve = records.makeContributionApproveHandler({ app: 'GlobalVoice' },
    recordDeps(store, { executePayout: async () => { throw new Error('must not run'); },
      payoutDeps: {} }));
  const res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-1' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.payoutSent, false);
  assert.equal(res.body.code, 'store_not_configured');
});

test('refund queue + own refunds GET merge source, uid never exposed', async () => {
  const store = configuredStore(fakeRedis());
  let shouldFail = true; let executions = 0;
  const handler = makeRefundHandler(
    { app: 'GlobalVoice', fundingKind: 'dataset_funding', metadataField: 'requestId',
      itemField: 'sampleId', payoutKind: 'voice_clip_pay', memoLabel: 'GlobalVoice refund' },
    { piJson: { pi: piFake(), json }, store, payoutDeps: { env: {} },
      alertDeps: { env: {}, logger: { log() {} } },
      executePayout: async () => {
        executions += 1;
        if (shouldFail) throw Object.assign(new Error('not funded'),
          { code: 'outgoing_wallet_not_funded' });
        return { paymentId: 'a2u-refund-1', txid: 'tx-refund-1', network: 'testnet' };
      } });
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1 } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.queue.status, 'blocked');
  assert.equal(res.body.queue.attempts, 1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  const own = records.makeOwnRefundsHandler(recordDeps(store));
  res = mockRes();
  await own({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.refunds.length, 1);
  assert.equal(res.body.refunds[0].refundStatus, 'requested_pending_operator_payout');
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  res = mockRes();
  await own({ method: 'GET', headers: auth('other-token') }, res);
  assert.equal(res.body.refunds.length, 0);
  shouldFail = false;
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.queue.attempts, 2);
  res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { itemId: 'req-1', paymentId: 'pay-1', amount: 2.1 } }, res);
  assert.equal(res.body.alreadySent, true);
  assert.equal(executions, 2); // sent queue record never re-executes
});

test('admin status: store configured + queue counts only, no uid/records', async () => {
  const store = configuredStore(fakeRedis());
  await queue.attemptQueued(store, { type: 'refund', itemId: 'req-1',
    paymentId: 'pay-1', amount: 2.1, uid: 'uid-secret',
    idempotencyKey: 'refund-pay-1' },
    async () => { throw Object.assign(new Error('x'), { code: 'outgoing_wallet_not_funded' }); });
  const handler = makeAdminStatusHandler({ app: 'GlobalVoice' }, {
    piJson: { pi: async () => ({ incomplete_server_payments: [] }), json },
    env: { ADMIN_SECRET: 'adm', VERCEL_ENV: 'preview',
      UPSTASH_REDIS_REST_URL: 'https://fake-redis.example.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'test-token' },
    store, stellar: {},
  });
  let res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await handler({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.store.configured, true);
  assert.equal(res.body.store.provider, 'upstash-redis-rest');
  assert.equal(res.body.config.upstashStoreConfigured, true);
  assert.deepEqual(res.body.queue.counts, { total: 1, pending: 0, blocked: 1, sent: 0, manual_sent: 0 });
  assert.equal(res.body.queue.pendingAmountPi, 2.1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-secret|test-token|fake-redis/);
});

test('logic merge: server wins, local/demo kept, funded board, refund merge', () => {
  const merged = L.mergeById(
    [{ id: 'a', title: 'local a' }, { id: 'b', title: 'local b' }],
    [{ id: 'b', title: 'server b' }]);
  assert.deepEqual(merged.map(r => r.title).sort(), ['local a', 'server b']);
  assert.equal(L.mergeById([{ id: 'a' }], []).length, 1);
  assert.equal(L.serverRequestToTask({ id: 'r', status: 'unfunded' }), null);
  const board = L.mergeBoardTasks(
    [{ id: 'gv1', title: 'Demo', demo: true }],
    [{ id: 'req-9', title: 'Server', description: 'd', language: 'Hausa',
       type: 'Everyday chat', payPerClip: 0.2, status: 'funded' }],
    [{ id: 'req-local', title: 'Local funded', language: 'Igbo',
       type: 'Everyday chat', payPerClip: 0.1, status: 'funded' }]);
  assert.deepEqual(board.map(t => t.id).sort(), ['gv1', 'req-9', 'req-local']);
  const refunds = L.mergeRefunds(
    [{ id: 'refund-local', itemId: 'req-1', paymentId: 'pay-1', title: 'My dataset',
       amount: 2.1, status: 'requested_pending_operator_payout' }],
    [{ id: 'refund-pay-1', itemId: 'req-1', paymentId: 'pay-1', amount: 2.1,
       status: 'sent', refundStatus: 'refund_sent_automatic', attempts: 2 }]);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].title, 'My dataset');
  assert.equal(refunds[0].status, 'refund_sent_automatic');
});

test('client + docs + env: endpoints wired, metadata-only, exact Upstash setup', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  for (const ep of ['/api/dataset-requests', '/api/contributions',
                    '/api/contribution-approve', '/api/refunds']) {
    assert.match(app, new RegExp(ep.replace(/\//g, '\\/')));
  }
  assert.match(app, /mergeBoardTasks/);
  assert.match(app, /mergeRefunds/);
  assert.match(app, /Proof metadata only/);
  assert.doesNotMatch(app, /audioBase64|dataUrl/);
  for (const f of ['api/dataset-requests.js', 'api/contributions.js',
                   'api/contribution-approve.js', 'api/refunds.js',
                   'api/_store.js', 'api/_queue.js', 'api/_records.js']) {
    assert.ok(fs.existsSync(path.join(root, f)), f);
  }
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /^UPSTASH_REDIS_REST_URL=(\s|#)/m);
  assert.match(envExample, /^UPSTASH_REDIS_REST_TOKEN=(\s|#)/m);
  assert.match(envExample, /KV_REST_API_URL/);
  assert.match(envExample, /KV_REST_API_TOKEN/);
  assert.match(envExample, /separate Upstash databases/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /UPSTASH_REDIS_REST_URL/);
    assert.match(s, /KV_REST_API_URL/);
    assert.match(s, /KV_REST_API_TOKEN/);
    assert.match(s, /pi-apps-shared/);
    assert.match(s, /shared Free/i);
    assert.match(s, /Production \+ Preview|Production.*Preview/i);
    assert.match(s, /contributorUid/);
    assert.match(s, /logs-only/);
  }
});

test('direct admin payout also writes queue record (blocked, uid server-only)', async () => {
  const store = configuredStore(fakeRedis());
  const handler = makePayoutHandler(
    { app: 'GlobalVoice', itemField: 'sampleId', kind: 'voice_clip_pay', memoLabel: 'GlobalVoice clip pay' },
    { pi: async () => { throw new Error('unused'); }, stellar: {},
      env: { ADMIN_SECRET: 'adm' }, store,
      alertDeps: { env: {}, logger: { log() {} } } });
  const res = mockRes();
  await handler({ method: 'POST', headers: { 'x-admin-secret': 'adm' },
    body: { itemId: 'clip-9', amount: 0.2, uid: 'uid-secret',
      idempotencyKey: 'clip-pay-clip-9' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'outgoing_wallet_not_configured');
  assert.equal(res.body.stored, true);
  assert.equal(res.body.queue.status, 'blocked');
  assert.equal(res.body.queue.attempts, 1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-secret/);
  const counts = await queue.queueCounts(store);
  assert.deepEqual(counts.counts, { total: 1, pending: 0, blocked: 1, sent: 0, manual_sent: 0 });
});

test('store accepts KV_REST_API_* aliases (Vercel Marketplace), UPSTASH_* wins, mixed pair works', async () => {
  const kvEnv = { KV_REST_API_URL: 'https://fake-kv.example.invalid', KV_REST_API_TOKEN: 'test-token', PI_NETWORK: 'testnet' };
  assert.equal(storeConfigured(kvEnv), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://fake-kv.example.invalid' }), false);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'http://fake-kv.example.invalid', KV_REST_API_TOKEN: 't' }), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'https://x.invalid', KV_REST_API_TOKEN: 't' }), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://x.invalid', UPSTASH_REDIS_REST_TOKEN: 't' }), true);
  const redis = fakeRedis();
  const store = createStore({ env: kvEnv, fetch: redis.fetchImpl, logger: { log() {} } });
  assert.equal(store.configured, true);
  const put = await store.put('requests', { id: 'req-kv', title: 'KV alias' }, []);
  assert.equal(put.stored, true);
  assert.ok(redis.calls.every(c => String(c.url).startsWith('https://fake-kv.example.invalid')));
  const redis2 = fakeRedis();
  const both = createStore({ env: { UPSTASH_REDIS_REST_URL: 'https://fake-redis.example.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'test-token', ...kvEnv }, fetch: redis2.fetchImpl, logger: { log() {} } });
  await both.put('requests', { id: 'req-both', title: 'Both' }, []);
  assert.ok(redis2.calls.every(c => String(c.url).startsWith('https://fake-redis.example.invalid')));
});
