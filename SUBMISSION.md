# Pi Next Submission — GlobalVoice for Pi
Built by Isaac Ochagwu Ijachi (@9JA360). App 2 of max 3. Deadline 5 Jan 2027 23:59 PST.

- **Name:** GlobalVoice for Pi (codename PiVoice — trademark-safe, does not start with Pi)
- **Repository:** https://github.com/OCHAGWU-001/globalvoice
- **Category:** AI / productivity / utilities
- **One-liner:** AI can't hear most of humanity — Pioneers record consented voice samples in their language and get paid in Pi.
- **Description:** GlobalVoice is a consent-first voice & language data marketplace. AI builders fund datasets (Pidgin, Hausa, Yorùbá, Swahili, Tagalog…); KYC-verified Pioneers record short natural samples with explicit purpose-limited consent; approved clips are paid in Pi. Hard anti-deepfake rules: no cloning, no impersonation, no voiceprints, deletion rights, hashed IDs.
- **Why Pi wins:** turns 60M verified humans into the world's most diverse consented speech network; real Pi transactions both ways (U2A funding, A2U payouts); utility for the AI age that only Pi's distribution can supply.
- **Demo video script (≤3 min):** 0:00 hook — "Pidgin has 80M speakers and 12 hours of open speech data." 0:20 board — pick Pidgin market task. 0:40 consent flow — tick each box, purpose tier. 1:10 record 20s, playback, submit. 1:40 requester side — fund dataset with Pi payment. 2:10 approval → Pi payout + reputation. 2:40 safety — no cloning, delete anytime. Close: "Your language. Your voice. Paid in Pi."
- **Checklist:** ☑ GitHub repo public (https://github.com/OCHAGWU-001/globalvoice) ☑ Deploy live URL https://globalvoice-ten.vercel.app ☐ Developer Portal app + validation-key.txt ☐ PI_API_KEY in hosting env ☐ Sandbox payment test ☐ Real small U2A + A2U test ☐ Mainnet listing application ☐ Demo video ☐ Enter app on Hackathon page before deadline

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console for Production/Mainnet and for Staging/Testnet. The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URIs: Mainnet `https://globalvoice-ten.vercel.app/signin/callback.html`; Testnet `https://globalvoice-sandbox.vercel.app/signin/callback.html`. The Testnet client ID is selected only on the exact `globalvoice-sandbox.vercel.app` hostname; every other host keeps the Mainnet client ID. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Admin alerts + status (refund/payout monitoring)

Every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `globalvoice` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://globalvoice-ten.vercel.app/api/admin/status` (Mainnet) or `GET https://globalvoice-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.

## Cross-device records + refund/payout queue (Upstash store (configured, shared free DB))

Server records are implemented in `api/_store.js` (Upstash Redis REST, JSON records + time/owner/contributor/request/status indexes, 3s timeout), `api/_queue.js` (idempotent refund/payout queue: status, attempts, amount, item, payment, network, blocker code, timestamps) and `api/_records.js`:

- `GET/POST /api/dataset-requests` — cross-device dataset board; POST is Pi-authenticated, and a request is only marked **funded** after its original Pi payment is verified completed for that user/amount/request. Owner delete marks the server record deleted.
- `POST /api/contributions` — authenticated contribution record; the server verifies Pi `/me` and captures `contributorUid` server-side (never returned to any client/admin). Proof **metadata only** (duration, mime type, size, consent) — audio itself is never uploaded or stored, and payloads carrying audio data are rejected.
- `GET /api/contributions` — your contributions plus contributions to your dataset requests (uids stripped).
- `POST /api/contribution-approve` — only the verified dataset requester can approve; it pays the captured contributor uid the request's per-clip amount through the idempotent queue. Blocked outgoing wallet = `approved_payout_blocked` pending, never "paid"; approving again retries and can never double-pay.
- `GET /api/refunds` — your own refund queue records, merged into the client refund list.
- Refund and direct payout attempts also write queue records; a queue record already sent is never executed again. Uids live only inside stored server records — never in logs, admin alerts, client responses or admin status (counts only).

**Graceful fallback:** if the store is unreachable, it is logs-only (`PI_STORE_FALLBACK` in Vercel Logs): reads return `configured:false`, writes return `stored:false`, and the client merges server data over local/DEMO records without dropping anything local. Nothing is claimed cross-device or stored unless Redis confirmed the write.

### Upstash status

**Upstash (configured 21 Dec 2026):** one shared Free Upstash Redis database (`pi-apps-shared`, $0, no card) is connected via Vercel Marketplace to all three Pi app projects, Production + Preview; app+network-namespaced keys separate HumanMissions/GlobalVoice/FoundIt and Mainnet/Testnet. Env names are `KV_REST_API_URL` + `KV_REST_API_TOKEN` (aliases `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` also accepted). Free limits shared across all apps/environments: 500K commands/month, 250 MB, 10 GB bandwidth/month — rate limits, bounded listings and caching keep usage inside that; if the store is unreachable the app falls back gracefully and never claims records were stored.
Verify: `GET /api/admin/status` with `x-admin-secret` shows store configured + queue counts; without secret 403.

## Manual payment from the receiving (WRP) wallet + voluntary public payout address

While Pi outgoing-wallet approval is blocked, queued contributor payouts/refunds can be paid **manually by Isaac from the receiving (WRP) wallet**, then marked paid so automatic payout can never double-pay:

1. **Voluntary public address:** a contributor (at contribution submit), a dataset requester (refund address on the request form), or any signed-in user (profile “Save public payout address”, `POST /api/payout-address`) may voluntarily provide their **public Pi address only** (G + 55 characters, checksum-validated server-side against the Pi `/me` uid). **Never a secret seed (S…), passphrase or password** — seed-shaped/malformed values are rejected and never echoed. The address is private: stored only in server records, stripped from every public/client/admin-status response (owner sees masked only), and never in logs or admin alerts. Saving it also stamps the user's own pending/blocked queue items.
2. **Admin manual-pay queue:** `GET /api/admin/manual-queue` with header `x-admin-secret: <ADMIN_SECRET>` (403 without it) lists pending/blocked items oldest-first with `payoutAddress`, exact `amount`, `kind`, `itemId` and `idempotencyKey` — the only response carrying full addresses, and still never a uid. Items without an address have not volunteered one; do not pay those manually.
3. **Pay + mark:** Isaac pays exactly `amount` Pi from the receiving (WRP) wallet to `payoutAddress` in Pi Wallet, then `POST /api/admin/manual-paid` (same admin header) with `{"idempotencyKey": "...", "txid": "<64-hex transaction hash>", "amount": <exact queued amount>}`. Under the same distributed payout lock as automatic execution, the queue record moves `pending/blocked -> manual_sent` (txid/amount/time recorded); a linked contribution becomes paid with `payoutStatus: manual_sent`, and the recipient sees “Paid manually ✓” (own txid shown to the recipient only). Replaying the same txid+amount is idempotent; a different txid on an already-paid (`sent`/`manual_sent`) record, or a non-exact amount, is refused (409). Marking fails closed if the store/lock is unavailable, so an unpersisted mark never pretends to lock anything.
4. **Double-pay lockout:** `manual_sent` is terminal exactly like `sent` — contribution-approve, refund and direct-payout retries return paid-manual and **never execute** the automatic App-to-User payout again. One allowlisted `PI_ADMIN_ALERT` event `manual_payout_sent` is emitted at marking (app/amount/paymentId/code/network/kind only — no address, uid, txid or key).

No code path here makes a payment, reads a seed, or touches Pi Console; the manual transfer itself is Isaac's own Pi Wallet action. Admin status queue counts include `manual_sent`.
