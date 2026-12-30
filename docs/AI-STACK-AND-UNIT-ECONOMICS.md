# AI Stack & Unit Economics (B2C)

**Date:** 30 December 2026 · **Audience:** owner/operators · **Companion to:** `docs/AUDIT-2026-12-30.md`

This document answers two questions:

1. **What does it cost us** to run Vriddhi Prep as a paid customer product, using low-cost AI tools added via API keys?
2. **What should we charge** so the business is profitable from the first paying customer?

Ground rules the code already enforces (do not break them):

- **Learners never call a model.** AI is used *once* per lesson at authoring time; every student gets the cached, human-reviewed result. Serving one more student costs ~₹0 of AI.
- **Keys live only in Firebase Secret Manager** (`firebase functions:secrets:set`). They never enter the browser bundle, the repo, or chat. All provider calls run inside Cloud Functions.
- **Every model output passes the seven-scene validator and human review** before it can reach `prepCatalog` (two-person, no-self-review gate).

---

## 1. Recommended stack (what to plug in now vs later)

| Role | Tool (primary) | List price (Dec 2026, USD) | Cost per lesson¹ | Verdict |
|---|---|---|---|---|
| Storyboard drafts (7 scenes) | **Gemini 2.5 Flash** | $0.30 / 1M in · $2.50 / 1M out | **≈ ₹0.86** | ✅ **Now** — already wired (`GEMINI_API_KEY`) |
| Storyboard drafts (budget) | Gemini 2.5 Flash-Lite | $0.10 / 1M in · $0.40 / 1M out | **≈ ₹0.17** | ✅ **Now** — set `AI_MODEL=gemini-2.5-flash-lite` |
| Storyboard drafts (cheapest) | **Groq `openai/gpt-oss-20b`** | $0.075 / 1M in · $0.30 / 1M out | **≈ ₹0.13** | ✅ Wired (`GROQ_API_KEY`) — verify live price first² |
| Storyboard drafts (fallback #3) | DeepSeek `deepseek-chat` | verify at api-docs.deepseek.com | ceiling ₹1.00–₹2.00 | ✅ Wired (`DEEPSEEK_API_KEY`) — third in the chain, preset is a conservative ceiling |
| Storyboard drafts (fallback #4) | OpenAI `gpt-4o-mini` | verify at platform.openai.com | ceiling ₹6.00–₹25.00 | ✅ Wired (`OPENAI_API_KEY`) — last in the chain, preset is a conservative ceiling |
| Stronger Groq draft | Groq `openai/gpt-oss-120b` | $0.15 / 1M in · $0.60 / 1M out | **≈ ₹0.26** | ⏸ Later — auto prompt caching helps at scale |
| MCQ generation / tagging | Gemini 2.5 Flash-Lite | (as above) | **≈ ₹0.03** | ✅ **Now** — trivial cost |
| Lesson narration TTS | **Google Cloud TTS Standard** | $4 / 1M chars · 4M chars/mo free | **≈ ₹0 (free tier) / ₹0.62 after** | ✅ **Now** — first ~2,280 lessons/month are free |
| TTS, nicer voices | Google Cloud TTS WaveNet/Neural2 | $16 / 1M chars | ≈ ₹2.47 | ✅ **Now** — affordable upgrade per subject shelf |
| TTS, India-native voices | Sarvam AI Bulbul V4 (Flash tier) | ~₹2 / 1K chars | ≈ ₹3.50 | ⏸ Fallback if Google voice quality disappoints for Indian accents |
| TTS, premium brand voices | ElevenLabs Flash v2.5 | $0.04 / 1K chars · 20K chars/mo free | ≈ ₹6.16 | ⏸ Skip initially — 10× Standard, revisit at >₹1L MRR |
| Voice input (student asks by voice) | Groq Whisper large-v3-turbo | $0.04 / hour audio | — | ⏸ Only if voice Q&A is built |
| STT alternative | Deepgram Nova-3 | ~$0.0045 / min | — | ⏸ Not needed |
| Payments | Razorpay | 2% + 18% GST = **2.36%** | ₹2.34 on ₹99 | ✅ Already coded (`RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET`) |

¹ Per published lesson, using conservative ceilings measured in `functions/providers/models.js` (7,500 input tokens + 3,000 output tokens; 1,750 narration characters). ₹1 = US$0.01136 (₹88/$). Round-trip generation is **one-time** per lesson — every learner reuses it.

² Two public sources disagree on Groq GPT-OSS rates ($0.15/$0.60 vs $0.33/$0.71 per 1M). Confirm on console.groq.com before relying on Groq at scale; either number still undercuts Gemini 2.5 Flash.

**Deliberately not added:** ElevenLabs v3/v4 premium tiers, Deepgram, any video/image-generation tool (the canvas renderer is free and on-brand), and any "agent" framework. Nothing here justifies its cost or risk before product-market fit.

---

## 2. Cost per published lesson (worked example)

A production lesson = AI draft + human review + narration, generated **once**:

| Item | Tool | Cost |
|---|---|---|
| Storyboard draft | Gemini 2.5 Flash-Lite | ₹0.17 |
| 8 practice MCQs + topic tags | Gemini 2.5 Flash-Lite | ₹0.03 |
| Narration (~1,750 chars) | Google TTS Standard (free tier) | ₹0.00 |
| Narration (if beyond free tier / WaveNet) | Google TTS WaveNet | ₹2.47 |
| **AI + audio total** | | **₹0.20 – ₹2.70** |
| Human review (author + reviewer) | 45–80 min combined (`docs/LESSONS.md`) | the real cost — your time |

Even the *premium* configuration (Flash storyboard + WaveNet TTS) is under **₹7 per lesson**. A Subject Pass (₹99) that unlocks ~15 lessons therefore carries a one-time AI COGS of roughly **₹3–₹40 for the whole shelf**, amortised to ~₹0 per additional student.

## 3. Monthly operating cost at three scales

Assumptions: 20 lesson opens per active learner per month (≈10 Firestore reads + 2 writes each — within the budgets `functions/firestore-cost.test.js` enforces), 40 published lessons, narration on the Google free tier.

| Scale | AI generation (new lessons/mo) | TTS | Firebase (Blaze, reads/writes/functions) | Razorpay fees | **Total** |
|---|---|---|---|---|---|
| 100 learners, 10 new lessons | ₹2–₹27 | ₹0 | < ₹50 (Spark free tier likely covers it) | ₹0 (no revenue yet) | **< ₹80** |
| 1,000 learners, 20 new lessons | ₹4–₹54 | ₹0 | ≈ ₹120 | ₹236 per ₹10,000 collected | **< ₹200 + fees** |
| 10,000 learners, 30 new lessons | ₹6–₹80 | ₹0–₹110 | ≈ ₹1,200 | 2.36% of revenue | **< ₹1,500 + fees** |

AI is not the cost driver — **content review time is** (₹0 marginal, but 45–80 human minutes per lesson) and **customer acquisition is** (see §5: do not buy ads until retention proves out).

## 4. Margin per plan (Razorpay 2.36%)

Server prices live in `functions/b2c-logic.js` `PLANS` and are mirrored in `prep.js` `PLAN_COPY`:

| Plan | Price | Validity | Razorpay fee | Net to you | AI COGS (typical use) | **Contribution** |
|---|---|---|---|---|---|---|
| Subject Pass | ₹99 | 90 days | ₹2.34 | ₹96.66 | ≤ ₹40 once, shared across all buyers | **≥ ₹96 per extra buyer** |
| Semester Pass | ₹199 | 150 days | ₹4.70 | ₹194.30 | same | **≥ ₹194** |
| Annual Pass | ₹499 | 365 days | ₹11.78 | ₹487.22 | same | **≥ ₹487** |

New-merchant note: Razorpay's 0% platform-fee offer (first 90 days, up to ₹5L collected; KYC fee ₹199+GST applies) lifts these margins further during launch quarter.

Break-even is effectively **one paying student**: launch-month infra runs on Firebase's free tier, and the first ₹99 sale (net ₹96.66) covers the AI cost of the entire launch shelf several times over.

## 5. Pricing recommendation

1. **Launch at ₹99 / ₹199 / ₹499.** They are already coded, tested, converted in `PLAN_COPY`, and honest about what is built.
2. **Do not discount the ₹99 Subject Pass** — it is the conversion anchor. If price-sensitivity shows up, discount the *Semester* Pass instead.
3. **Revisit only when one of these is true:** >100 published lessons, or paid acquisition starts, or >100 paying students. Candidate next prices: ₹149 Subject / ₹249 Semester / ₹599 Annual.
4. Free tier stays **3 distinct lessons/month + unlimited re-watches** — it is the cheapest CAC channel you have.

**Change checklist** (any price change must touch all of these or tests fail): `functions/b2c-logic.js` `PLANS` → `prep.js` `PLAN_COPY` → `functions/admin.js` price copy → `test_prep.js` price assertions → demo funnel checks → legal page "prices include GST" wording.

## 6. API keys to prepare (you supply; they go to Secret Manager, never the repo or chat)

```bash
# Required at launch
firebase functions:secrets:set GEMINI_API_KEY            # aistudio.google.com / AIza…
firebase functions:secrets:set RAZORPAY_KEY_ID           # live keys from dashboard
firebase functions:secrets:set RAZORPAY_KEY_SECRET
firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET

# Storyboard fallbacks (owner keys ready)
firebase functions:secrets:set GROQ_API_KEY              # console.groq.com
firebase functions:secrets:set DEEPSEEK_API_KEY          # platform.deepseek.com
firebase functions:secrets:set OPENAI_API_KEY            # platform.openai.com

# Optional, when narration moves server-side
#   Google Cloud TTS service-account JSON or API key  (console.cloud.google.com)
#   SARVAM_API_KEY            # India-native TTS fallback (dashboard.sarvam.ai)
#   ELEVENLABS_API_KEY        # premium voices — later
#   DEEPGRAM_API_KEY          # only for voice input — not now
```

Provider selection is deploy-time configuration on the callable:

```bash
# functions/.env — deployed with `firebase deploy` (v2 env-var style)
AI_PROVIDER=gemini            # or groq
AI_MODEL=gemini-2.5-flash     # or gemini-2.5-flash-lite / openai/gpt-oss-20b
AGENT_DAILY_BUDGET_USD=2      # hard daily cap for the internal agent
```

The storyboard provider is used by both the direct `generateAnimatedLesson` call and the queued internal AI agent; the agent additionally falls back Gemini → Groq on rate limits and retries with backoff (see §7).

## 7. Rate limits & abuse protection (in place / planned)

- ✅ **Internal AI agent queue** (`functions/agent.js`): dedupe keys, provider spacing, exponential backoff on 429s, Gemini→Groq fallback, cache by input hash, and a hard daily budget cap (`AGENT_DAILY_BUDGET_USD`, default $2). A busy provider now means "the draft takes a minute longer", never a visible error or a surprise bill.
- ✅ Provider failures map to safe categories (`resource-exhausted` / `unavailable`), never leaking stack traces.
- ✅ Only `allowedUsers` (author/reviewer/owner) can call the agent or `generateAnimatedLesson`; the agent's output is always a draft a human applies — it never writes to the public catalogue.
- ✅ The two-person review gate is now an owner setting (`internalSettings/publishGate`): **off for B2C** (owner publishes directly), switch **on** for the B2I pilot. The automated content checks always run either way.
- 🔲 **Before paid launch (audit P0-4):** Firebase App Check on callables + a per-UID `aiUsage` cap in Firestore. Generation is internal-only today, so this is hardening, not exposure.
- 🔲 Server-side TTS cached per narration-script hash, so re-renders never re-bill.

## 8. Verify before you trust the numbers

Prices were checked from public pricing pages on 25 Sep / 27 Oct / 15 Oct / Nov–Dec 2026 and are recorded in the audit. Before any pricing decision: re-read Gemini, Google TTS, Groq and Razorpay price pages (they change quarterly); treat provider consoles as authoritative over blog posts; and re-run `functions/providers/models.js` presets against what you see. All INR figures assume ₹88/US$1.

## 9. Becoming staff and generating lessons yourself (owner runbook)

The AI generation tools are the internal factory — students never see them. To use them on production:

1. **Create your staff login.** Open `https://vriddhi-studio.web.app/staff-login.html` → *Create an account* → sign up with your Gmail and a password (Firebase Email auth).
2. **Give that account the owner role.** Firebase console → Firestore Database → *Start collection* `allowedUsers` → document ID = **your UID** (Firebase console → Authentication → Users → copy the UID) → field `role` (string) = `owner`. Only a document here grants any internal access; `owner` unlocks everything below.
3. **Generate.** Sign in at `admin.html` (owner console) → the AI agent panel → enqueue a job for a curriculum topic (`storyboard` and/or `mcqs`). The agent drafts through the Gemini→Groq→DeepSeek→OpenAI chain, machine-checks the result, and shows it as *done* in the same panel — press **Apply** to turn the draft into an internal lesson draft.
4. **Review and publish.** Open the lesson in the Content Studio (`studio.html`), read it like a professor, fix what you want, then publish to the catalogue (the publish gate is off for B2C; the automated checks run regardless).
5. The 7-step builder (`staff-login.html` → lesson builder) remains the manual authoring path with its own *Animate with AI* button per draft.
