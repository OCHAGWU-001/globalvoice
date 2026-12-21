'use strict';
// Optional server record store: Upstash Redis over its REST API
// (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN, or the Vercel
// Marketplace aliases KV_REST_API_URL + KV_REST_API_TOKEN; server env only).
//
// Graceful logs-only fallback: when the env vars are unset/invalid, or
// Upstash times out/errors, every operation reports configured/stored
// false and the app keeps working exactly as before (device-local
// records, refund/payout attempts still run, admin alerts still log).
// Nothing is ever claimed stored or cross-device unless Redis confirmed
// the write. Production (Mainnet) and Preview (Testnet) must use
// SEPARATE Upstash databases; the key namespace also carries the network
// as a second line of isolation. Uids may exist inside stored records
// (server-only) but are never logged here: fallback logs carry only the
// collection and a code, and index keys hash the indexed value.
const crypto = require('crypto');

const STORE_TIMEOUT_MS = 3000;
// Command-budget guards for the shared free Upstash database (monthly
// command cap shared across apps/environments): every list is 2 Redis
// commands regardless of size (ZREVRANGE + one MGET), records and index
// counts are capped, and list sizes are bounded. Financial records
// (queue/contributions/requests) intentionally have NO TTL: expiring a
// sent queue record would break payout idempotency.
const MAX_RECORD_BYTES = 16384;
const MAX_INDEXES = 8;
const MAX_LIST_LIMIT = 100;
const MAX_LIST_QUERIES = 25;
const fallbackLogged = new Set();

function networkOf(env) {
  const raw = String((env && env.PI_NETWORK) ||
    (env && env.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return raw === 'testnet' ? 'testnet' : 'mainnet';
}
function hashValue(v) {
  return crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 32);
}
function cleanId(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9:_-]{1,128}$/.test(s) ? s : null;
}
function cleanCollection(v) {
  const s = String(v || '').trim();
  return /^[a-z][a-z0-9_-]{0,31}$/.test(s) ? s : null;
}

// Env names: UPSTASH_REDIS_REST_URL/TOKEN, or the Vercel Marketplace
// aliases KV_REST_API_URL/KV_REST_API_TOKEN (injected by the Upstash
// integration). UPSTASH_* wins when both are set; a mixed pair also works.
function storeEnv(env) {
  const e = env || {};
  return {
    url: String(e.UPSTASH_REDIS_REST_URL || e.KV_REST_API_URL || '').trim(),
    token: String(e.UPSTASH_REDIS_REST_TOKEN || e.KV_REST_API_TOKEN || '').trim(),
  };
}
function storeConfigured(env) {
  const { url, token } = storeEnv(env);
  if (!url || !token) return false;
  try {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    return parsed.protocol === 'https:' || (local && parsed.protocol === 'http:');
  } catch (e) { return false; }
}

function createStore(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const logger = d.logger || console;
  const timeoutMs = d.timeoutMs || STORE_TIMEOUT_MS;
  const fetchImpl = d.fetch || global.fetch;
  const namespace = d.namespace || networkOf(env);
  const resolved = storeEnv(env);
  const url = resolved.url.replace(/\/+$/, '');
  const token = resolved.token;
  let parsed = null;
  try { parsed = url ? new URL(url) : null; } catch (e) { parsed = null; }
  const local = parsed && ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  const configured = Boolean(parsed && token &&
    (parsed.protocol === 'https:' || (local && parsed.protocol === 'http:')) &&
    typeof fetchImpl === 'function');

  const prefix = `gv:v1:${namespace}`;
  const recordKey = (collection, id) => `${prefix}:${collection}:${id}`;
  const indexKey = (collection, name, value) =>
    value === undefined || value === null || value === ''
      ? `${prefix}:idx:${collection}:${name}`
      : `${prefix}:idx:${collection}:${name}:${hashValue(value)}`;

  function logFallback(collection, code) {
    const key = `${namespace}:${code}`;
    if (fallbackLogged.has(key)) return;
    fallbackLogged.add(key);
    try {
      logger.log(`PI_STORE_FALLBACK ${JSON.stringify({
        type: 'pi_store_fallback', collection: collection || null,
        code, network: namespace, timestamp: new Date().toISOString(),
      })}`);
    } catch (e) { /* logging must never break payments */ }
  }

  // One REST round-trip for one or more Redis commands (Upstash pipeline).
  async function commands(list) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let r;
    try {
      r = await fetchImpl(`${url}/pipeline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(list),
        signal: ctrl ? ctrl.signal : undefined,
      });
    } catch (e) {
      throw Object.assign(new Error('Record store unavailable'),
        { code: e && e.name === 'AbortError' ? 'store_timeout' : 'store_unavailable' });
    } finally { if (timer) clearTimeout(timer); }
    if (!r || !r.ok) {
      throw Object.assign(new Error('Record store unavailable'), { code: 'store_unavailable' });
    }
    const data = await r.json().catch(() => null);
    if (!Array.isArray(data) || data.length !== list.length ||
        data.some(x => !x || x.error)) {
      throw Object.assign(new Error('Record store unavailable'), { code: 'store_unavailable' });
    }
    return data.map(x => x.result);
  }

  function validIndexes(indexes) {
    const out = [];
    for (const ix of indexes || []) {
      if (out.length >= MAX_INDEXES) break;
      if (ix && /^[a-z][a-z0-9_-]{0,31}$/.test(String(ix.name || '')) &&
          ix.value !== undefined && ix.value !== null && ix.value !== '') {
        out.push({ name: String(ix.name), value: ix.value });
      }
    }
    return out;
  }
  function serialize(record) {
    let raw;
    try { raw = JSON.stringify(record); } catch (e) { return null; }
    return raw && raw.length <= MAX_RECORD_BYTES ? raw : null;
  }
  function indexCmds(col, id, score, indexes, previousIndexes) {
    const cmds = [['ZADD', indexKey(col, 'all'), String(score), id]];
    const current = validIndexes(indexes);
    for (const ix of current) {
      cmds.push(['ZADD', indexKey(col, ix.name, ix.value), String(score), id]);
    }
    // Remove stale index memberships (e.g. status pending -> sent) so
    // status/owner indexes neither grow forever nor return stale rows.
    for (const prev of validIndexes(previousIndexes)) {
      const stillCurrent = current.some(ix => ix.name === prev.name &&
        String(ix.value) === String(prev.value));
      if (!stillCurrent) cmds.push(['ZREM', indexKey(col, prev.name, prev.value), id]);
    }
    return cmds;
  }

  // put(collection, record, indexes, opts): record.id required; indexes
  // is a list of {name, value?} — a main time-ordered index is always
  // maintained. opts.previousIndexes removes stale memberships.
  // Commands: 1 SET + 1 ZADD per index (+1 ZREM per stale index).
  async function put(collection, record, indexes, opts) {
    const col = cleanCollection(collection);
    const id = record && cleanId(record.id);
    const raw = id ? serialize(record) : null;
    if (!col || !id || !raw) return { configured, stored: false, code: 'store_invalid_record' };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, stored: false, code: 'store_not_configured' }; }
    const score = Date.parse(record.createdAt || '') || Date.now();
    const cmds = [['SET', recordKey(col, id), raw],
      ...indexCmds(col, id, score, indexes, opts && opts.previousIndexes)];
    try {
      await commands(cmds);
      return { configured: true, stored: true, code: null };
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, stored: false, code: e.code || 'store_unavailable' };
    }
  }

  // create(): insert only if absent (SET NX), so concurrent creates of
  // the same id cannot overwrite each other (ownership/idempotency
  // races). Returns exists:true when another writer won; the caller
  // re-reads and applies its own ownership rules. If indexing fails
  // after the SET, the record is deleted again so a retry can redo it
  // cleanly instead of leaving an unindexed orphan.
  async function create(collection, record, indexes) {
    const col = cleanCollection(collection);
    const id = record && cleanId(record.id);
    const raw = id ? serialize(record) : null;
    if (!col || !id || !raw) return { configured, created: false, exists: false, stored: false, code: 'store_invalid_record' };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, created: false, exists: false, stored: false, code: 'store_not_configured' }; }
    const score = Date.parse(record.createdAt || '') || Date.now();
    try {
      const [setResult] = await commands([['SET', recordKey(col, id), raw, 'NX']]);
      if (setResult !== 'OK') {
        return { configured: true, created: false, exists: true, stored: true, code: null };
      }
      try {
        await commands(indexCmds(col, id, score, indexes));
      } catch (e) {
        await commands([['DEL', recordKey(col, id)]]).catch(() => {});
        throw e;
      }
      return { configured: true, created: true, exists: false, stored: true, code: null };
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, created: false, exists: false, stored: false, code: e.code || 'store_unavailable' };
    }
  }

  // indexRecord(): (re)add index memberships without touching the
  // record itself — self-heals a record whose indexing was interrupted,
  // with no risk of reverting a newer record version.
  async function indexRecord(collection, record, indexes) {
    const col = cleanCollection(collection);
    const id = record && cleanId(record.id);
    if (!col || !id) return { configured, stored: false, code: 'store_invalid_record' };
    if (!configured) return { configured: false, stored: false, code: 'store_not_configured' };
    const score = Date.parse(record.createdAt || '') || Date.now();
    try {
      await commands(indexCmds(col, id, score, indexes));
      return { configured: true, stored: true, code: null };
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, stored: false, code: e.code || 'store_unavailable' };
    }
  }

  async function get(collection, id) {
    const col = cleanCollection(collection);
    const rid = cleanId(id);
    if (!col || !rid) return { configured, record: null, code: 'store_invalid_record' };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, record: null, code: 'store_not_configured' }; }
    try {
      const [raw] = await commands([['GET', recordKey(col, rid)]]);
      if (!raw) return { configured: true, record: null, code: null };
      try { return { configured: true, record: JSON.parse(raw), code: null }; }
      catch (e) { return { configured: true, record: null, code: 'store_record_corrupt' }; }
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, record: null, code: e.code || 'store_unavailable' };
    }
  }

  // listMany(collection, queries): newest-first records for several
  // indexes in ONE pipeline of ZREVRANGEs plus ONE MGET — k+1 Redis
  // commands total, never one GET per record. Ids are deduped across
  // queries. `truncated` is true when any query hit its limit.
  async function listMany(collection, queries) {
    const col = cleanCollection(collection);
    if (!col) return { configured, records: [], code: 'store_invalid_record', truncated: false };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, records: [], code: 'store_not_configured', truncated: false }; }
    const qs = (Array.isArray(queries) ? queries : []).slice(0, MAX_LIST_QUERIES).map(q => {
      const o = q || {};
      const name = o.indexName ? String(o.indexName) : 'all';
      return {
        key: /^[a-z][a-z0-9_-]{0,31}$/.test(name)
          ? indexKey(col, name, o.indexName ? o.indexValue : undefined) : null,
        limit: Math.min(Math.max(Number(o.limit) || MAX_LIST_LIMIT, 1), MAX_LIST_LIMIT),
      };
    }).filter(q => q.key);
    if (!qs.length) return { configured: true, records: [], code: null, truncated: false };
    try {
      const idLists = await commands(
        qs.map(q => ['ZREVRANGE', q.key, '0', String(q.limit - 1)]));
      let truncated = false;
      const seen = new Set(); const ids = [];
      idLists.forEach((list, i) => {
        const clean = (Array.isArray(list) ? list : []).map(cleanId).filter(Boolean);
        if (clean.length >= qs[i].limit) truncated = true;
        for (const id of clean) if (!seen.has(id)) { seen.add(id); ids.push(id); }
      });
      if (!ids.length) return { configured: true, records: [], code: null, truncated };
      const [raws] = await commands([['MGET', ...ids.map(id => recordKey(col, id))]]);
      const records = [];
      for (const raw of (Array.isArray(raws) ? raws : [])) {
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { /* skip corrupt */ }
      }
      return { configured: true, records, code: null, truncated };
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, records: [], code: e.code || 'store_unavailable', truncated: false };
    }
  }

  // list(collection, {indexName, indexValue, limit}) newest first.
  // Exactly 2 Redis commands (1 when the index is empty).
  async function list(collection, opts) {
    const o = opts || {};
    return listMany(collection,
      [{ indexName: o.indexName, indexValue: o.indexValue, limit: o.limit }]);
  }

  // Distributed lock (SET NX PX + compare-and-delete release) so payout
  // execution is serialized across serverless instances, not just
  // within one process. Waiting polls with backoff and is bounded;
  // callers fail closed (payout pending, never executed unlocked) when
  // the lock cannot be acquired while the store is configured.
  async function acquireLock(name, opts) {
    const o = opts || {};
    const lockName = /^[a-z][a-z0-9_-]{0,31}$/.test(String(name || '')) ? String(name) : null;
    if (!lockName) return { acquired: false, code: 'lock_invalid', release: async () => {} };
    if (!configured) return { acquired: false, code: 'store_not_configured', release: async () => {} };
    const ttlMs = Math.min(Math.max(Number(o.ttlMs) || 90000, 1000), 300000);
    const waitMs = Math.min(Math.max(Number(o.waitMs) || 0, 0), 30000);
    const token = crypto.randomBytes(16).toString('hex');
    const key = `${prefix}:lock:${lockName}`;
    const deadline = Date.now() + waitMs;
    let delay = 100;
    for (;;) {
      let result;
      try {
        [result] = await commands([['SET', key, token, 'NX', 'PX', String(ttlMs)]]);
      } catch (e) {
        logFallback('lock', e.code || 'store_unavailable');
        return { acquired: false, code: e.code || 'store_unavailable', release: async () => {} };
      }
      if (result === 'OK') {
        let released = false;
        return { acquired: true, code: null, release: async () => {
          if (released) return; released = true;
          try {
            await commands([['EVAL',
              "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",
              '1', key, token]]);
          } catch (e) {
            // Fallback compare-and-delete; TTL expiry is the backstop.
            try {
              const [current] = await commands([['GET', key]]);
              if (current === token) await commands([['DEL', key]]);
            } catch (e2) { /* TTL expiry */ }
          }
        } };
      }
      if (Date.now() >= deadline) {
        return { acquired: false, code: 'lock_busy', release: async () => {} };
      }
      await new Promise(r => setTimeout(r, Math.min(delay, Math.max(0, deadline - Date.now()))));
      delay = Math.min(delay * 2, 1000);
    }
  }

  return { configured, namespace, put, create, indexRecord, get, list, listMany, acquireLock, recordKey, indexKey };
}

// Resolve a store from handler deps: an injected store wins (tests), then
// injected storeDeps, then real env.
function storeFromDeps(depsOverride, env) {
  if (depsOverride && depsOverride.store) return depsOverride.store;
  if (depsOverride && depsOverride.storeDeps) return createStore(depsOverride.storeDeps);
  return createStore({ env: env || (depsOverride && depsOverride.env) || process.env });
}

module.exports = { createStore, storeFromDeps, storeConfigured, storeEnv, networkOf, hashValue, cleanId, STORE_TIMEOUT_MS, MAX_RECORD_BYTES, MAX_LIST_LIMIT };
