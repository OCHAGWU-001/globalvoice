# GlobalVoice for Pi 🎙️
**Your language. Your voice. Paid in Pi.**

Consented voice & language data marketplace for the Pi Next Hackathon (200,000 USDT, deadline 5 Jan 2027 23:59 PST). Codename PiVoice; public name follows Pi trademark guidance ("App_Name for Pi").

Built by **Isaac Ochagwu Ijachi** (@9JA360).

Repository: https://github.com/OCHAGWU-001/globalvoice

**Live app:** https://globalvoice-ten.vercel.app (deployed 20 Dec 2026, Vercel Hobby; demo mode labelled outside Pi Browser)

## Why
AI speech models barely hear Pidgin (~80M speakers, 12.5 validated open hours), Hausa, Yorùbá, Igbo and thousands of languages. Pi's 60M+ KYC-verified Pioneers in 200+ countries are the verified speaker network voice AI lacks. GlobalVoice lets AI builders fund consented datasets and pays Pioneers in Pi per approved clip.

## Consent-first, anti-deepfake by design
- Explicit per-sample consent, purpose tiers (ASR training / evaluation only / language research), no pre-ticked boxes
- **No voice cloning, no impersonation — ever** (blocked in validation, buyer contract terms)
- 18+, own voice only, deletion/withdrawal rights, hashed IDs in datasets, buyers barred from identifying speakers/voiceprints
- Never asks passphrase/password/OTP; DEMO data labelled

See [RESEARCH.md](RESEARCH.md) for sources and decisions.

## Features
- Language/task board (14 languages, 6 task types, search + filters), 8 DEMO seed tasks
- Record in browser (MediaRecorder) + upload fallback, playback, consent flow before mic
- Request-a-dataset form with buyer promises, cost = clips × pay + 5% fee
- Contributor reputation (New Pioneer → Trusted Voice)
- Pi SDK auth (`username`,`payments`), U2A dataset funding with server approve/complete, A2U clip payout (admin-guarded), labelled demo mode outside Pi Browser
- Cross-device dataset requests/contributions + idempotent refund/payout queue on optional Upstash Redis REST store (logs-only local/demo fallback until env is set; contributor uid captured server-side, audio metadata only — see below)

## Run / test
```bash
npm test          # node --test, logic + consent/safety rules
npm start         # static preview on :8000 (demo mode)
```
Deploy: Vercel Hobby (vercel.json + serverless `api/` ready), domain must not start with "pi" (globalvoice-ten.vercel.app). Env vars: `PI_API_KEY`, `ADMIN_SECRET`, optional `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` (the Vercel Marketplace aliases `KV_REST_API_URL` + `KV_REST_API_TOKEN` are also accepted) (separate Production/Preview databases) — hosting env only, never committed. See `.env.example`. Add Developer Portal `validation-key.txt`, set `sandbox:false` for production.

## Structure
`index.html` UI · `app.js` flows + Pi SDK · `logic.js` pure rules (tested) · `api/` Pi Platform serverless · `privacy.html`/`terms.html` · `SUBMISSION.md` pitch + demo script

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console for Production/Mainnet and for Staging/Testnet. The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URIs: Mainnet `https://globalvoice-ten.vercel.app/signin/callback.html`; Testnet `https://globalvoice-sandbox.vercel.app/signin/callback.html`. The Testnet client ID is selected only on the exact `globalvoice-sandbox.vercel.app` hostname; every other host keeps the Mainnet client ID. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Refunds on delete + wallet architecture

Deleting your own funded dataset request requests a refund of the funded amount (clips × pay + 5% fee; Pi network fees already paid cannot be returned). Pi payments cannot be reversed automatically, so the refund is **not instant**: the app verifies your original completed funding payment server-side (`POST /api/payments/refund-request`) and shows the request as **pending operator payout** until the operator pays it back as a separate App-to-User payout. Demo requests need no refund; requests created before payment records were stored show as unverified until the operator checks the original payment.

Wallets: dataset funding (U2A) goes to the app's connected **incoming/receiving wallet**. Contributor payouts and refunds (A2U) are signed by the server with the separate **outgoing app wallet** seed, because a personal wallet can only be signed by its owner in Pi Wallet — the server cannot spend from it. The outgoing wallet must be approved by Pi and funded (it does not automatically receive the incoming funds), so payouts/refunds stay pending until that approval + funding are in place (A2U signing/submit/complete code is implemented).

Automatic A2U payout (`POST /api/payments/payout`, admin-guarded): preflight checks the outgoing wallet seed/account/balance before creating anything, then create -> sign locally with `PI_WALLET_SEED` -> submit to Pi Horizon -> complete, with a required `idempotencyKey` so retries resume instead of double-paying. It refuses to sign if Pi's sender is not the configured outgoing wallet. Blockers until live: outgoing wallet Pi approval/connection, funding float in that wallet, and `PI_WALLET_SEED` set per environment (Production=Mainnet, Preview=Testnet). No payout is reported sent unless the chain tx + Pi completion succeed.

Payment smoothness: funding forms lock while a payment is in flight (no concurrent Pi payments), server approve/complete calls retry transient failures and are idempotent for the Pi SDK's ~10s callback retries, an approval hiccup never discards a payment the user then completes in the Pi overlay, and if Pi has already moved on-chain but completion confirmation lags, the item is saved with `completionPending` and completion finishes via the incomplete-payment callback on next sign-in.

## Admin alerts + status (refund/payout monitoring)

Every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `globalvoice` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://globalvoice-ten.vercel.app/api/admin/status` (Mainnet) or `GET https://globalvoice-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.

## Cross-device records + refund/payout queue (optional Upstash store)

Server records are implemented in `api/_store.js` (Upstash Redis REST, JSON records + time/owner/contributor/request/status indexes, 3s timeout), `api/_queue.js` (idempotent refund/payout queue: status, attempts, amount, item, payment, network, blocker code, timestamps) and `api/_records.js`:

- `GET/POST /api/dataset-requests` — cross-device dataset board; POST is Pi-authenticated, and a request is only marked **funded** after its original Pi payment is verified completed for that user/amount/request. Owner delete marks the server record deleted.
- `POST /api/contributions` — authenticated contribution record; the server verifies Pi `/me` and captures `contributorUid` server-side (never returned to any client/admin). Proof **metadata only** (duration, mime type, size, consent) — audio itself is never uploaded or stored, and payloads carrying audio data are rejected.
- `GET /api/contributions` — your contributions plus contributions to your dataset requests (uids stripped).
- `POST /api/contribution-approve` — only the verified dataset requester can approve; it pays the captured contributor uid the request's per-clip amount through the idempotent queue. Blocked outgoing wallet = `approved_payout_blocked` pending, never "paid"; approving again retries and can never double-pay.
- `GET /api/refunds` — your own refund queue records, merged into the client refund list.
- Refund and direct payout attempts also write queue records; a queue record already sent is never executed again. Uids live only inside stored server records — never in logs, admin alerts, client responses or admin status (counts only).

**Graceful fallback:** until the env vars below are set, the store is logs-only (`PI_STORE_FALLBACK` in Vercel Logs): reads return `configured:false`, writes return `stored:false`, and the client merges server data over local/DEMO records without dropping anything local. Nothing is claimed cross-device or stored unless Redis confirmed the write.

### Exact Upstash setup (Isaac, later — no values in chat/repo)

1. In Upstash, create **two separate Redis databases**: e.g. `globalvoice-mainnet` and `globalvoice-testnet`. Never share one database between networks.
2. For each database, open its **REST API** section and copy its REST URL and REST token.
3. In Vercel project `globalvoice` → Settings → Environment Variables, add for **Production** only: `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` from `globalvoice-mainnet`; add for **Preview** only: the same two names from `globalvoice-testnet`. (The sandbox/Testnet deployment is a Preview deployment.)
4. Redeploy Production (main branch) and Preview (staging branch) so both pick up the new env.
5. Verify: `GET /api/admin/status` with the `x-admin-secret` header shows `store.configured:true`, `config.upstashStoreConfigured:true` and `queue.counts` on each deployment (Mainnet vs Testnet counts are independent); without the secret it still returns 403. Then fund a request on one device and confirm it appears on another.
