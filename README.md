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

## Run / test
```bash
npm test          # node --test, logic + consent/safety rules
npm start         # static preview on :8000 (demo mode)
```
Deploy: Vercel Hobby (vercel.json + serverless `api/` ready), domain must not start with "pi" (globalvoice-ten.vercel.app). Env vars: `PI_API_KEY`, `ADMIN_SECRET` — hosting env only, never committed. Add Developer Portal `validation-key.txt`, set `sandbox:false` for production.

## Structure
`index.html` UI · `app.js` flows + Pi SDK · `logic.js` pure rules (tested) · `api/` Pi Platform serverless · `privacy.html`/`terms.html` · `SUBMISSION.md` pitch + demo script

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console for Production/Mainnet and for Staging/Testnet. The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URIs: Mainnet `https://globalvoice-ten.vercel.app/signin/callback.html`; Testnet `https://globalvoice-sandbox.vercel.app/signin/callback.html`. The Testnet client ID is selected only on the exact `globalvoice-sandbox.vercel.app` hostname; every other host keeps the Mainnet client ID. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Refunds on delete + wallet architecture

Deleting your own funded dataset request requests a refund of the funded amount (clips × pay + 5% fee; Pi network fees already paid cannot be returned). Pi payments cannot be reversed automatically, so the refund is **not instant**: the app verifies your original completed funding payment server-side (`POST /api/payments/refund-request`) and shows the request as **pending operator payout** until the operator pays it back as a separate App-to-User payout. Demo requests need no refund; requests created before payment records were stored show as unverified until the operator checks the original payment.

Wallets: dataset funding (U2A) goes to the app's connected **incoming/receiving wallet**. Contributor payouts and refunds (A2U) are signed by the server with the separate **outgoing app wallet** seed, because a personal wallet can only be signed by its owner in Pi Wallet — the server cannot spend from it. The outgoing wallet must be approved by Pi and funded (it does not automatically receive the incoming funds), so payouts/refunds stay pending until that approval + funding are in place (A2U signing/submit/complete code is implemented).

Automatic A2U payout (`POST /api/payments/payout`, admin-guarded): preflight checks the outgoing wallet seed/account/balance before creating anything, then create -> sign locally with `PI_WALLET_SEED` -> submit to Pi Horizon -> complete, with a required `idempotencyKey` so retries resume instead of double-paying. It refuses to sign if Pi's sender is not the configured outgoing wallet. Blockers until live: outgoing wallet Pi approval/connection, funding float in that wallet, and `PI_WALLET_SEED` set per environment (Production=Mainnet, Preview=Testnet). No payout is reported sent unless the chain tx + Pi completion succeed.

Payment smoothness: funding forms lock while a payment is in flight (no concurrent Pi payments), server approve/complete calls retry transient failures and are idempotent for the Pi SDK's ~10s callback retries, an approval hiccup never discards a payment the user then completes in the Pi overlay, and if Pi has already moved on-chain but completion confirmation lags, the item is saved with `completionPending` and completion finishes via the incomplete-payment callback on next sign-in.
