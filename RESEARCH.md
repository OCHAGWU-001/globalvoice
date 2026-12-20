# Research — GlobalVoice for Pi (codename PiVoice)
Date: 20 Dec 2026. Built by Isaac Ochagwu Ijachi for Pi Next Hackathon (2nd of max 3 apps; deadline 5 Jan 2027 23:59 PST).

## The problem: AI cannot hear most of humanity
- Nigerian languages (Pidgin ~80M, Hausa ~63M, Yorùbá ~46M, Igbo ~33M speakers) remain low-resource for speech recognition: acute data scarcity, tonal diacritics, code-switching, accents; ASR word-error rates often >30% vs English/French. https://arxiv.org/html/2605.17710
- Open data is a long tail: Mozilla Common Voice validated hours (Scripted Speech 27.0, Sep 2026 cut-off) — Nigerian Pidgin 12.5h, Yorùbá 5.96h, Hausa 4.35h, Igbo 2.85h, vs Kinyarwanda 2,001.7h, Swahili 392.2h. http://zipfdata.com/journal/african-language-datasets-guide
- Existing sets are mostly scripted read speech; real conversational/code-switched speech is missing, so models fail in real life. https://arxiv.org/html/2605.17710
- Opportunity: Pi's 60M+ engaged, KYC-verified Pioneers in 200+ countries are exactly the distributed, verified speaker network voice AI lacks — and they can be paid in Pi for genuine utility.

## Consent & ethics (the product's core, not fine print)
- Valid consent = freely given, specific, informed, unambiguous, recorded; each purpose needs its own agreement; explain in a language the participant is comfortable with; state who collects, who receives, what data, why, withdrawal rights. http://zipfdata.com/journal/consent-for-ai-training-data
- Common Voice is the consent-first yardstick: contributors read the CC0 waiver in-browser per clip, demographics opt-in only, downloaders must not identify speakers. But contributors are unpaid — GlobalVoice adds Pi payment + narrower, purpose-limited licences instead of CC0. https://www.fullduplex.ai/blog/v10-mozilla-common-voice ; https://datapacts.com/datasets/common-voice/
- Procurement buyers ask: who was recorded, what did they agree to, who owns it, what does the licence allow? Commissioned data needs a signed contributor agreement + withdrawal route. https://plety.net/about/for-buyers/buying-speech-training-data
- Voice is biometric/personal data: GDPR special-category when used to identify; Illinois BIPA names "voiceprint", requires written notice of purpose + retention + written release; Tennessee ELVIS Act protects voice incl. simulations; EU AI Act Art. 50 requires synthetic-audio marking/deepfake disclosure; California restricts digital-replica contracts. https://aixblock.io/blogs/voice-cloning-consent ; https://www.ennovaq.com/blog/voice-cloning-consent-rules
- Industry floor: no cloning a living person's voice without explicit informed consent; spoken verification; disclose AI where it could mislead; revocation must disable use promptly. https://app.skillstechtalk.com/lessons/mmai-tts-05/read

## Anti-deepfake safeguards derived (hard rules in app)
1. **No impersonation, ever:** tasks requesting a celebrity/other person's voice, voice cloning, or synthetic replicas are blocked in validation; cloning is NOT offered in v1 and would need separate, explicit, revocable consent + identity verification.
2. **Purpose-limited consent tiers:** contributor chooses per sample — (A) speech-recognition training, (B) model evaluation only, (C) language research. No tier includes cloning, advertising, or resale of identity.
3. **Age gate 18+**, own-voice attestation, spoken consent phrase recorded with the sample.
4. **Deletion/withdrawal rights:** withdraw any sample; removed from future dataset releases; buyers contractually barred from identifying speakers or building voiceprints.
5. **Provenance:** every clip carries consent record (who/when/purpose/language version), hashed contributor ID, no raw Pi username in datasets.
6. **Anti-scam:** never ask passphrase/OTP/password; demo data labelled DEMO; no fake stats.

## Pi community fit (from HumanMissions research, ~/workspace/hackathons/pihuman/RESEARCH.md)
- Pi values: inclusive, utility-driven, mobile-first, KYC-verified humans, local commerce, AI-age authenticity. https://minepi.com/blog/pi2day2025/ ; https://minepi.com/blog/pi-day-2026/
- Past winners: one clear job (Polls for Pi), escrow/trust (Coinskro), multilingual clean UI (Piketplace), KYC trust + everyday Pi spend (2025 winners). Judges: utility, UX, Pi integration, Pioneer growth, real Pi transactions.
- Trademark: name must not start with "Pi"; form "App_Name for Pi" → **GlobalVoice for Pi** (PiVoice = codename), original logo, domain must not start with pi. https://minepi.com/blog/pi-trademark-usage/
- Payments: Pi SDK auth ['username','payments'], U2A dataset funding with server approve/complete, A2U contributor payout, server key env-only. https://developers.minepi.com/docs/accept-payment/Payments

## Product/design decisions
1. One core job: record a short consented sample in your language, get paid in Pi.
2. Language-first board (Pidgin, Hausa, Yorùbá, Igbo, Swahili, Tagalog, Bengali, Urdu…), prompt types: read sentence, describe photo, code-switch chat, numbers/dates, market prices.
3. Consent flow before mic opens — plain language, checkboxes per purpose, no pre-ticked boxes.
4. Low-end Android: vanilla JS, MediaRecorder with upload fallback, small payloads, large tap targets.
5. Pi in core loop twice: requester funds dataset (U2A), contributor paid on approval (A2U), 5% platform fee.
6. Soundwave identity, warm plum/amber, original branding (not Pi logo/palette).
