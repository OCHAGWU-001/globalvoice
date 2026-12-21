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
3. In Vercel project `globalvoice` → Settings → Environment Variables, add for **Production** only: `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (the Vercel Marketplace aliases `KV_REST_API_URL` + `KV_REST_API_TOKEN` are also accepted) from `globalvoice-mainnet`; add for **Preview** only: the same two names from `globalvoice-testnet`. (The sandbox/Testnet deployment is a Preview deployment.)
4. Redeploy Production (main branch) and Preview (staging branch) so both pick up the new env.
5. Verify: `GET /api/admin/status` with the `x-admin-secret` header shows `store.configured:true`, `config.upstashStoreConfigured:true` and `queue.counts` on each deployment (Mainnet vs Testnet counts are independent); without the secret it still returns 403. Then fund a request on one device and confirm it appears on another.
