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

  // put(collection, record, indexes): record.id required; indexes is a list
  // of {name, value?} — a main time-ordered index is always maintained.
  async function put(collection, record, indexes) {
    const col = cleanCollection(collection);
    const id = record && cleanId(record.id);
    if (!col || !id) return { configured, stored: false, code: 'store_invalid_record' };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, stored: false, code: 'store_not_configured' }; }
    const score = Date.parse(record.createdAt || '') || Date.now();
    const cmds = [
      ['SET', recordKey(col, id), JSON.stringify(record)],
      ['ZADD', indexKey(col, 'all'), String(score), id],
    ];
    for (const ix of indexes || []) {
      if (ix && /^[a-z][a-z0-9_-]{0,31}$/.test(String(ix.name || '')) &&
          ix.value !== undefined && ix.value !== null && ix.value !== '') {
        cmds.push(['ZADD', indexKey(col, ix.name, ix.value), String(score), id]);
      }
    }
    try {
      await commands(cmds);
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

  // list(collection, {indexName, indexValue, limit}) newest first.
  async function list(collection, opts) {
    const o = opts || {};
    const col = cleanCollection(collection);
    if (!col) return { configured, records: [], code: 'store_invalid_record' };
    if (!configured) { logFallback(col, 'store_not_configured'); return { configured: false, records: [], code: 'store_not_configured' }; }
    const limit = Math.min(Math.max(Number(o.limit) || 100, 1), 500);
    const key = o.indexName ? indexKey(col, o.indexName, o.indexValue) : indexKey(col, 'all');
    try {
      const [ids] = await commands([['ZREVRANGE', key, '0', String(limit - 1)]]);
      const clean = (Array.isArray(ids) ? ids : []).map(cleanId).filter(Boolean);
      if (!clean.length) return { configured: true, records: [], code: null };
      const raws = await commands(clean.map(id => ['GET', recordKey(col, id)]));
      const records = [];
      for (const raw of raws) {
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { /* skip corrupt */ }
      }
      return { configured: true, records, code: null };
    } catch (e) {
      logFallback(col, e.code || 'store_unavailable');
      return { configured: true, records: [], code: e.code || 'store_unavailable' };
    }
  }

  return { configured, namespace, put, get, list, recordKey, indexKey };
}

// Resolve a store from handler deps: an injected store wins (tests), then
// injected storeDeps, then real env.
function storeFromDeps(depsOverride, env) {
  if (depsOverride && depsOverride.store) return depsOverride.store;
  if (depsOverride && depsOverride.storeDeps) return createStore(depsOverride.storeDeps);
  return createStore({ env: env || (depsOverride && depsOverride.env) || process.env });
}

module.exports = { createStore, storeFromDeps, storeConfigured, storeEnv, networkOf, hashValue, cleanId, STORE_TIMEOUT_MS };
