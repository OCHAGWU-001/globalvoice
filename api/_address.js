'use strict';
// Voluntary public Pi payout address (manual-paid fallback, 21 Dec 2026).
//
// While Pi outgoing-wallet approval is blocked, Isaac may pay a
// contributor/refund recipient manually from the receiving (WRP)
// wallet. That needs the recipient's PUBLIC Pi address, which the user
// may voluntarily provide. Rules that never bend:
// - Public address only: Stellar StrKey account id, "G" + 55 base32
//   chars, version byte + CRC16-XModem checksum verified (pure JS, no
//   extra dependency; @stellar/stellar-sdk is not needed for this).
// - Secret seeds ("S..."), passphrases and anything malformed are
//   rejected, and the rejected value is never echoed back or logged.
// - The address is tied server-side to the Pi uid from GET /me, stored
//   only in private server records, and returned in full ONLY by the
//   ADMIN_SECRET manual-pay queue. It never appears in public lists,
//   client responses, logs or admin alerts.
const crypto = require('crypto');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const COLLECTION = 'payout_addresses';

function base32Decode(s) {
  let bits = 0; let value = 0; const out = [];
  for (const ch of s) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function crc16(buf) { // CRC16-XModem, as used by Stellar StrKey
  let crc = 0;
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc;
}
// Strict: exactly 56 chars, G + 55 chars of A-Z2-7, account-id version
// byte (0x30) and a valid checksum. Lowercase, seeds (S...), muxed
// (M...) and truncated/padded values all fail.
function isValidPublicPiAddress(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!/^G[A-Z2-7]{55}$/.test(s)) return false;
  const raw = base32Decode(s);
  if (!raw || raw.length !== 35 || raw[0] !== 0x30) return false;
  const expected = crc16(raw.subarray(0, 33));
  return raw[33] === (expected & 0xff) && raw[34] === ((expected >> 8) & 0xff);
}
// Optional-field parser: undefined/null/empty -> {address:null} (the
// field is voluntary); a present-but-invalid value -> {error} with a
// message that never echoes the value (it might be a seed).
function parseOptionalPayoutAddress(value) {
  if (value === undefined || value === null) return { address: null, present: false };
  if (typeof value !== 'string') {
    return { address: null, present: true,
      error: 'Public Pi payout address must be text: your public address starting with G. Never enter a secret seed (S...), passphrase or password.' };
  }
  const s = value.trim();
  if (!s) return { address: null, present: true };
  if (!isValidPublicPiAddress(s)) {
    return { address: null, present: true,
      error: 'That is not a valid public Pi address (G + 55 characters, checksum checked). Enter only your PUBLIC address starting with G — never a secret seed (S...), passphrase or password.' };
  }
  return { address: s, present: true };
}
function maskPayoutAddress(address) {
  const s = String(address || '');
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : null;
}

// Saved voluntary address, one private record per uid. The record id is
// a hash of the uid so ids/index keys never carry the uid itself.
function savedAddressId(uid) {
  return 'pa-' + crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 32);
}
async function getSavedPayoutAddress(store, uid) {
  if (!store || !store.configured || !uid) return null;
  const got = await store.get(COLLECTION, savedAddressId(uid));
  const record = got && got.record;
  if (!record || String(record.uid) !== String(uid)) return null;
  return isValidPublicPiAddress(record.payoutAddress) ? record.payoutAddress : null;
}
async function savePayoutAddress(store, uid, address, now) {
  const ts = new Date(now ? now() : Date.now()).toISOString();
  const id = savedAddressId(uid);
  const existing = store.configured ? (await store.get(COLLECTION, id)).record : null;
  const record = {
    id,
    uid: String(uid), // server-only, never exposed
    payoutAddress: address || null, // private, admin manual-pay queue only
    createdAt: (existing && existing.createdAt) || ts,
    updatedAt: ts,
  };
  const put = await store.put(COLLECTION, record,
    [{ name: 'uid', value: record.uid }]);
  return { record, stored: put.stored, configured: put.configured, code: put.code || null };
}

module.exports = {
  isValidPublicPiAddress, parseOptionalPayoutAddress, maskPayoutAddress,
  getSavedPayoutAddress, savePayoutAddress, savedAddressId, COLLECTION,
};
