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
