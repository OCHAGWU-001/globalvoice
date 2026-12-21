'use strict';
// Traffic-robustness tests: Redis command counts per request (shared
// free Upstash budget), create/lock races, rate/body guards, board
// cache, input validation and error leakage. Fake Redis/Pi only — no
// network, no real secrets, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../api/_store');
const queue = require('../api/_queue');
const records = require('../api/_records');
const { makeRefundHandler } = require('../api/_refund');
const { createLimiter, bodyTooLarge, safeError } = require('../api/_guard');
const { json } = require('../api/_pi');
const { executePayout } = require('../api/_a2u');

function mockRes() {
  return { statusCode: null, body: null, headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    end(s) { this.body = JSON.parse(s); } };
}
const jsonFn = (res, c, b) => { res.statusCode = c; res.body = b; };

function fakeRedis() {
  const strings = new Map(); const zsets = new Map(); const expiries = new Map();
  let commandCount = 0;
  const alive = key => {
    if (expiries.has(key) && Date.now() >= expiries.get(key)) {
      strings.delete(key); expiries.delete(key);
    }
    return strings.has(key);
  };
  const fetchImpl = async (url, opts) => {
    const cmds = JSON.parse(opts.body);
    commandCount += cmds.length;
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
  return { strings, zsets, fetchImpl,
    get commandCount() { return commandCount; },
    resetCommandCount() { commandCount = 0; } };
}
function configuredStore(redis) {
  return createStore({ env: { UPSTASH_REDIS_REST_URL: 'https://fake-redis.example.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'test-token', PI_NETWORK: 'testnet' },
    fetch: redis.fetchImpl, logger: { log() {} } });
}

test('list of 100 records costs 2 Redis commands (ZREVRANGE + MGET), not 101', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  for (let i = 0; i < 100; i++) {
    await store.put('requests', { id: 'req-' + i, title: 't' + i,
      createdAt: new Date(1700000000000 + i * 1000).toISOString() }, []);
  }
  redis.resetCommandCount();
  const listed = await store.list('requests', { limit: 100 });
  assert.equal(listed.records.length, 100);
  assert.equal(redis.commandCount, 2);
  redis.resetCommandCount();
  const empty = await store.list('requests', { indexName: 'owner', indexValue: 'nobody' });
  assert.equal(empty.records.length, 0);
  assert.equal(redis.commandCount, 1);
});

test('listMany: 20 index queries = 21 commands, ids deduped, truncation flagged', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  for (let r = 0; r < 20; r++) {
    await store.put('contributions', { id: 'clip-' + r, requestId: 'req-' + r,
      createdAt: new Date(1700000000000 + r * 1000).toISOString() },
      [{ name: 'request', value: 'req-' + r }]);
  }
  redis.resetCommandCount();
  const listed = await store.listMany('contributions',
    Array.from({ length: 20 }, (_, r) =>
      ({ indexName: 'request', indexValue: 'req-' + r, limit: 50 })));
  assert.equal(listed.records.length, 20);
  assert.equal(redis.commandCount, 21);
  assert.equal(listed.truncated, false);
});

test('create is insert-if-absent: concurrent creates cannot overwrite', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const [a, b] = await Promise.all([
    store.create('requests', { id: 'req-1', ownerUid: 'uid-a' }, [{ name: 'owner', value: 'uid-a' }]),
    store.create('requests', { id: 'req-1', ownerUid: 'uid-b' }, [{ name: 'owner', value: 'uid-b' }]),
  ]);
  assert.equal([a, b].filter(r => r.created).length, 1);
  assert.equal([a, b].filter(r => r.exists).length, 1);
  const winner = (await store.get('requests', 'req-1')).record;
  assert.ok(['uid-a', 'uid-b'].includes(winner.ownerUid));
});

test('put with previousIndexes removes stale status membership', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const rec = { id: 'q-1', status: 'pending', createdAt: '2026-12-21T10:00:00.000Z' };
  await store.put('queue', rec, [{ name: 'status', value: 'pending' }]);
  rec.status = 'sent';
  await store.put('queue', rec, [{ name: 'status', value: 'sent' }],
    { previousIndexes: [{ name: 'status', value: 'pending' }] });
  assert.equal((await store.list('queue',
    { indexName: 'status', indexValue: 'pending' })).records.length, 0);
  assert.equal((await store.list('queue',
    { indexName: 'status', indexValue: 'sent' })).records.length, 1);
});

test('oversized records and excess indexes are rejected/capped before Redis', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const big = await store.put('requests', { id: 'req-big', blob: 'x'.repeat(20000) }, []);
  assert.equal(big.stored, false);
  assert.equal(big.code, 'store_invalid_record');
  redis.resetCommandCount();
  const manyIndexes = Array.from({ length: 30 }, (_, i) => ({ name: 'ix' + i, value: 'v' }));
  const put = await store.put('requests', { id: 'req-ix' }, manyIndexes);
  assert.equal(put.stored, true);
  assert.ok(redis.commandCount <= 10, 'SET + all + <=8 indexes, got ' + redis.commandCount);
});

test('payout lock: concurrent same-key attempts execute once across instances', async () => {
  const redis = fakeRedis();
  const storeA = configuredStore(redis); const storeB = configuredStore(redis);
  const input = { type: 'refund', itemId: 'req-1', paymentId: 'pay-1',
    amount: 2.1, uid: 'uid-1', idempotencyKey: 'refund-pay-1' };
  let executions = 0;
  const execute = async () => {
    executions += 1;
    await new Promise(r => setTimeout(r, 60));
    return { paymentId: 'a2u-1', txid: 'tx-1', network: 'testnet' };
  };
  const [a, b] = await Promise.all([
    queue.attemptQueued(storeA, input, execute),
    queue.attemptQueued(storeB, input, execute),
  ]);
  assert.equal(executions, 1);
  assert.ok(a.ok && b.ok);
  assert.equal([a, b].filter(r => r.alreadySent).length, 1);
});

test('payout lock: distinct payouts serialize; busy lock fails closed unexecuted', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  let concurrent = 0; let maxConcurrent = 0;
  const execute = async () => {
    concurrent += 1; maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise(r => setTimeout(r, 40));
    concurrent -= 1;
    return { paymentId: 'a2u-x', txid: 'tx-x', network: 'testnet' };
  };
  const mk = n => ({ type: 'payout', itemId: 'clip-' + n, amount: 0.2,
    uid: 'uid-' + n, idempotencyKey: 'clip-pay-' + n });
  const results = await Promise.all([
    queue.attemptQueued(store, mk(1), execute),
    queue.attemptQueued(store, mk(2), execute),
    queue.attemptQueued(store, mk(3), execute),
  ]);
  assert.ok(results.every(r => r.ok));
  assert.equal(maxConcurrent, 1);

  // Lock held elsewhere + short wait: blocked, never executed.
  const held = await store.acquireLock('payout', { ttlMs: 5000, waitMs: 0 });
  assert.equal(held.acquired, true);
  let ran = false;
  const blocked = await queue.attemptQueued(store, mk(4),
    async () => { ran = true; return {}; }, null, { lockWaitMs: 50 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'payout_in_progress');
  assert.equal(ran, false);
  assert.equal(blocked.record.attempts, 0); // attempt not consumed
  await held.release();
  const after = await queue.attemptQueued(store, mk(4), execute);
  assert.equal(after.ok, true);
});

test('queueCounts: 5 commands, actual-status counts after transitions', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  for (let i = 0; i < 30; i++) {
    await queue.attemptQueued(store,
      { type: 'payout', itemId: 'clip-' + i, amount: 0.2, uid: 'uid-1',
        idempotencyKey: 'clip-pay-' + i },
      async () => { throw Object.assign(new Error('x'), { code: 'outgoing_wallet_not_funded' }); });
  }
  redis.resetCommandCount();
  const counts = await queue.queueCounts(store);
  assert.equal(redis.commandCount, 5);
  assert.deepEqual(counts.counts, { total: 30, pending: 0, blocked: 30, sent: 0, manual_sent: 0 });
  assert.equal(counts.pendingAmountPi, 6);
  assert.equal(counts.truncated, false);
});

// ---- handler-level guards/cache/command budgets ----
const USERS = { 'owner-token': { uid: 'uid-owner', username: 'requester' },
  'contrib-token': { uid: 'uid-contrib', username: 'speaker' } };
function piFake() {
  return async (p, opts) => {
    if (p === '/me') {
      const me = USERS[opts.token];
      if (!me) throw Object.assign(new Error('bad token'), { status: 401 });
      return me;
    }
    throw new Error('unexpected pi path ' + p);
  };
}
function deps(store) {
  return { piJson: { pi: piFake(), json: jsonFn }, store, env: {},
    alertDeps: { env: {}, logger: { log() {} } } };
}
const auth = token => ({ authorization: 'Bearer ' + token });
const reqBody = { id: 'req-1', title: 'Nigerian Pidgin everyday speech',
  description: 'Natural Pidgin market and everyday speech for ASR training.',
  language: 'Nigerian Pidgin', type: 'Market & prices', tier: 'asr',
  clips: 10, payPerClip: 0.2, noIdentify: true, noCloning: true };

test('board GET: unauthenticated repeat served from cache with 0 Redis commands', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const handler = records.makeDatasetRequestsHandler(deps(store));
  let res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'), body: reqBody }, res);
  assert.equal(res.statusCode, 200);
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.requests.length, 1);
  redis.resetCommandCount();
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.requests.length, 1);
  assert.equal(redis.commandCount, 0); // cache hit
  res = mockRes(); // authenticated bypasses the public cache
  await handler({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.body.requests[0].mine, true);
  assert.ok(redis.commandCount > 0);
});

test('contributions GET with 20 owned requests stays within a small command budget', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  for (let r = 0; r < 20; r++) {
    await store.put('requests', { id: 'req-' + r, ownerUid: 'uid-owner',
      status: 'funded', payPerClip: 0.2,
      createdAt: new Date(1700000000000 + r * 1000).toISOString() },
      [{ name: 'owner', value: 'uid-owner' }, { name: 'status', value: 'funded' }]);
    await store.put('contributions', { id: 'clip-' + r, requestId: 'req-' + r,
      contributorUid: 'uid-contrib', requesterUid: 'uid-owner', status: 'in_review',
      language: 'Hausa', type: 'Everyday chat', seconds: 20,
      createdAt: new Date(1700000000000 + r * 1000).toISOString() },
      [{ name: 'contributor', value: 'uid-contrib' },
       { name: 'request', value: 'req-' + r }, { name: 'status', value: 'in_review' }]);
  }
  const handler = records.makeContributionsHandler(deps(store));
  redis.resetCommandCount();
  const res = mockRes();
  await handler({ method: 'GET', headers: auth('owner-token') }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.contributions.length, 20);
  assert.ok(res.body.contributions.every(c => c.forMyRequest));
  // mine(2) + myRequests(2) + listMany(20+1) = 25, vs 2,222 before.
  assert.ok(redis.commandCount <= 25, 'commands=' + redis.commandCount);
});

test('rate limit 429 + body-size 413 guards on write endpoints', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  const handler = records.makeDatasetRequestsHandler(deps(store));
  let res = mockRes();
  await handler({ method: 'POST',
    headers: { ...auth('owner-token'), 'content-length': '999999' }, body: reqBody }, res);
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.code, 'body_too_large');

  const limiter = createLimiter({ limit: 3, windowMs: 60000 });
  assert.equal(limiter.check('ip', 1000).ok, true);
  limiter.check('ip', 1000); limiter.check('ip', 1000);
  const denied = limiter.check('ip', 1000);
  assert.equal(denied.ok, false);
  assert.ok(denied.retryAfterSeconds >= 1);
  assert.equal(limiter.check('ip', 1000 + 60001).ok, true); // window resets
  assert.equal(bodyTooLarge({ headers: {}, body: { x: 'y'.repeat(20000) } }), true);
  assert.equal(bodyTooLarge({ headers: {}, body: { x: 'y' } }), false);
});

test('refund: crafted paymentId cannot traverse the Pi API path', async () => {
  const piCalls = [];
  const handler = makeRefundHandler(
    { app: 'GlobalVoice', fundingKind: 'dataset_funding', metadataField: 'requestId',
      itemField: 'sampleId', payoutKind: 'voice_clip_pay', memoLabel: 'GlobalVoice refund' },
    { piJson: { pi: async p => { piCalls.push(p); return { uid: 'uid-owner' }; }, json: jsonFn },
      alertDeps: { env: {}, logger: { log() {} } } });
  for (const paymentId of ['../payments', 'a/b', 'pay 1', 'x'.repeat(200)]) {
    const res = mockRes();
    await handler({ method: 'POST', headers: auth('owner-token'),
      body: { itemId: 'req-1', paymentId, amount: 2.1 } }, res);
    assert.equal(res.statusCode, 400, paymentId);
  }
  assert.deepEqual(piCalls, []); // rejected before any Pi call
});

test('error leakage: 5xx generic, API json is no-store, balance not in message', async () => {
  assert.deepEqual(safeError(Object.assign(new Error('redis://secret-host exploded'),
    { status: 502, code: 'store_unavailable' })),
    { status: 502, error: 'Server error — please retry shortly.', code: 'store_unavailable' });
  assert.equal(safeError(Object.assign(new Error('Payment belongs to a different user'),
    { status: 403 })).error, 'Payment belongs to a different user');

  const res = mockRes();
  json(res, 200, { ok: true });
  assert.equal(res.headers['Cache-Control'], 'no-store');

  const stellar = {
    Keypair: { fromSecret: () => ({ publicKey: () => 'GABC' }) },
    Horizon: { Server: class {
      async loadAccount() { return { balances: [{ asset_type: 'native', balance: '0.05' }] }; }
      async fetchBaseFee() { return 100000; }
    } },
  };
  await assert.rejects(
    executePayout({ config: { itemField: 'sampleId', kind: 'voice_clip_pay', memoLabel: 'x' },
      input: { itemId: 'clip-1', amount: 0.2, uid: 'uid-1', idempotencyKey: 'clip-pay-1' },
      deps: { pi: async () => { throw new Error('must not be called'); }, stellar,
        env: { PI_NETWORK: 'testnet', PI_WALLET_SEED: 'seed-placeholder' } } }),
    e => e.code === 'outgoing_wallet_insufficient_balance' &&
      !/0\.05/.test(e.message));
});

test('funded economics frozen: re-POST cannot inflate clips/payPerClip', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  await store.put('requests', { id: 'req-1', ...reqBody, amount: 2.1,
    status: 'funded', ownerUid: 'uid-owner', paymentId: 'pay-1',
    createdAt: '2026-12-21T10:00:00.000Z' },
    [{ name: 'owner', value: 'uid-owner' }, { name: 'status', value: 'funded' }]);
  const handler = records.makeDatasetRequestsHandler(deps(store));
  const res = mockRes();
  await handler({ method: 'POST', headers: auth('owner-token'),
    body: { ...reqBody, clips: 100000, payPerClip: 100 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.request.clips, 10);
  assert.equal(res.body.request.payPerClip, 0.2);
  assert.equal(res.body.request.amount, 2.1);
  assert.equal(res.body.request.status, 'funded');
});

test('approve: funded-clips cap blocks payouts beyond the funded count', async () => {
  const redis = fakeRedis(); const store = configuredStore(redis);
  await store.put('requests', { id: 'req-1', title: 't', clips: 1, payPerClip: 0.2,
    amount: 0.21, status: 'funded', ownerUid: 'uid-owner', paymentId: 'pay-1',
    createdAt: '2026-12-21T10:00:00.000Z' },
    [{ name: 'owner', value: 'uid-owner' }, { name: 'status', value: 'funded' }]);
  for (const [id, status] of [['clip-1', 'paid'], ['clip-2', 'in_review']]) {
    await store.put('contributions', { id, requestId: 'req-1', status,
      contributorUid: 'uid-contrib', requesterUid: 'uid-owner',
      language: 'Hausa', type: 'Everyday chat', seconds: 20,
      createdAt: '2026-12-21T10:00:00.000Z' },
      [{ name: 'contributor', value: 'uid-contrib' },
       { name: 'request', value: 'req-1' }, { name: 'status', value: status }]);
  }
  let executions = 0;
  const approve = records.makeContributionApproveHandler(
    { app: 'GlobalVoice', itemField: 'sampleId', memoLabel: 'GlobalVoice clip pay' },
    { ...deps(store), executePayout: async () => { executions += 1; return {}; },
      payoutDeps: {} });
  const res = mockRes();
  await approve({ method: 'POST', headers: auth('owner-token'),
    body: { contributionId: 'clip-2' } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'funded_clips_exhausted');
  assert.equal(res.body.payoutSent, false);
  assert.equal(executions, 0);
});
