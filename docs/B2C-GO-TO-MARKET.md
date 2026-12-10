# Vriddhi Studio — B2C Go-To-Market

**Date:** 2026-12-10 · Companion to `docs/AUDIT-2026-12-10.md`

---

## 1. The uncomfortable first question

Right now Vriddhi Studio is a **tool for people who already have great notes.** The authoring flow assumes an expert writes the topic brief, explanation, formula, worked examples, memory cue, and how-to-solve steps — and then a *second* expert reviews it.

That is a content *production line*, not a B2C product. If you sell it as-is to students, you are selling them a lesson-authoring app. They will not buy it. Students do not want to be taught how to teach themselves; they want the lesson already made.

So the honest strategic framing is:

> **Vriddhi Studio is the factory. The B2C product is the shop in front of the factory.**

Every recommendation below follows from that. You are not "adding a customer module" — you are starting a **consumer business on top of an internal editorial pipeline**, and the pipeline is your moat, not your product.

There is a second, sharper strategic choice hiding here. The programme list (B.Com, B.Sc, BBA, BA, B.E./B.Tech) and the academic-review workflow point at **Indian undergraduate exam preparation** — the market where students pay for semester and entrance-exam clarity. That is the market to price against. It is also crowded, so §6 is where the real thinking is.

---

## 2. What the B2C product actually is

Strip it back and you have one genuinely differentiated asset: **a seven-scene explanatory structure** (core idea → steps → formula → worked example → memory cue → recap) rendered as calm, low-cognitive-load animation with narration.

That is not a "course platform". It is a **concept explainer**. So position it as that:

> *"The one concept you're stuck on, explained in 4 minutes."*

Not "a better Udemy". Not "AI tutor". Something narrower, defensible, and instantly understandable:

**A library of 4-minute animated concept explainers for Indian undergraduate syllabi, each one human-reviewed before it ships.**

Three pillars to build:

### 2.1 A public catalogue (the shop)
- Anonymous, no-signup browsing. Browse by **university → programme → semester → subject → topic**. Taxonomy matters more than AI here (§ audit 3.13).
- Each lesson card: 90-second free preview (the intro + idea scenes), duration, subject, exam relevance tags ("Semester 3 · Unit 2 · Appears in university papers").
- URL scheme that is shareable and indexable: `/bcom/sem3/financial-management/price-elasticity`. This is your entire organic-growth engine; do not bury content behind auth.

### 2.2 A learner workspace (the habit)
- Resume where you left off, across devices.
- A "stuck on this" button → saves the timestamp → resurfaces in a revision queue.
- Progress by subject, not by course.
- Practice attached to each explainer: 3–5 questions *derived from the same source notes as the lesson* (this is a huge, cheap win — the reviewer already verified the content; generate MCQs from the reviewed script, not fresh from the model).

### 2.3 A repeat-visit trigger
Exams are seasonal. Off-season retention is the hardest part of this business. The two things that work:
- **Spaced revision**: a daily 5-minute "revise 3 concepts you got wrong" queue.
- **Syllabus checklist**: "you've covered 14 of 38 topics in Semester 3 Financial Management" — a progress bar that is genuinely motivating and gives you the data to upsell the missing half.

---

## 3. Packaging and pricing (INR, India B2C)

Be aggressive on free. The catalogue is your SEO asset and your trust-builder; gating it kills both.

| Plan | Price | Includes | Purpose |
|---|---|---|---|
| **Free** | ₹0 | Full browse; 3 complete lessons/month; 90-sec previews unlimited; progress tracking | Acquisition + SEO + habit |
| **Semester** | ₹199 / semester (~4 months) | Unlimited lessons in **one programme + semester**; practice + spaced revision | The natural student unit of purchase |
| **Subject Pass** | ₹99 / 90 days | Unlimited in one subject; practice | Impulse buy before an exam |
| **Annual** | ₹499 / year | Everything, all programmes | Best value anchor, cash upfront |
| **Creator/Teacher** | ₹999 / year | Publish your own explainers, private class library, share links | Second revenue line, and it feeds the catalogue |

Notes on the structure:
- **The semester plan is the core SKU.** Students think in semesters; a monthly subscription expires in the dead month between exams and churns hard.
- **Price against a photocopied guide, not against Coursera.** ₹199 for a semester of semester-specific clarity is an easy yes; ₹1,999/month is a no.
- **Give every plan anonymous previews.** Conversion in this category comes from seeing, not from a sales page.
- **Instagram/YouTube creators as affiliates** — 20–30% first-purchase commission is the standard rate and it is the cheapest channel in Indian ed-tech.

### Unit economics check
From the audit (§3.10): a fully narrated lesson costs **₹4–7** to generate once. At ₹199/semester with a generous cap of ~120 lessons viewed, content cost is irrelevant — the constraint is **authoring throughput**, not GPU spend. Which means:

> Your cost of goods is reviewer time. Price and plan around how many lessons a reviewer can approve per week, not around tokens.

---

## 4. The funnel, with the numbers that matter

```
Organic / Instagram / YouTube / college WhatsApp
        ↓  (land on a public lesson page, no signup)
  90-sec preview played
        ↓  (signup prompt at the *second* lesson, not the first)
  Google sign-in  ← must exist; email/password will lose half of them
        ↓
  3 free lessons consumed
        ↓  (paywall arrives at the moment of a *specific* stuck topic)
  Subject Pass ₹99  →  Semester ₹199  →  Annual ₹499
        ↓
  Daily spaced revision (the retention loop)
```

Instrument exactly these, and nothing else, for the first 60 days:
1. Preview reach (unique visitors per lesson page)
2. Preview completion rate
3. Signup conversion from lesson page
4. Signup → first 3 lessons completed
5. Free → paid conversion, by plan
6. **Week-4 retention** (this is the only number that decides whether the business works)

If week-4 retention is under 20%, adding features will not save it. Fix the revision loop instead.

---

## 5. What to build, in order

The audit's P0 list (§2) is the prerequisite. Assuming those land, the B2C build sequence is:

**Phase A — the shop (3–4 weeks)**
1. `publicLessons` snapshot collection + `publishInternalLesson` callable (audit §2.1 — immutable copy, not a status flag).
2. Anonymous public viewer: a *separate, tiny* bundle. Do not ship the 54 KB-CSS authoring studio to anonymous visitors.
3. Catalogue browsing + server-side rendered lesson pages for SEO. Consider hosting the public pages on a static generator so crawlers never touch Firebase.
4. 90-second preview gating (client-side only for preview; real entitlement checks on the full lesson).
5. Google sign-in + password reset + email verification (audit §3.2).

**Phase B — the habit (3–4 weeks)**
6. `users/{uid}/progress` + resume.
7. Spaced revision queue (a simple SM-2-style scheduler is enough; 200 lines).
8. Practice questions generated from the *reviewed* script, reviewed in batch (cheap because the human check already happened).
9. Offline audio download (server-side TTS, audit §3.9) — this is the single most-requested feature in low-bandwidth markets and a strong paid-tier differentiator.

**Phase C — the money (2 weeks)**
10. Razorpay subscriptions (UPI first; cards second). Server-side entitlement check in a callable or a Firestore rule that reads `entitlements/{uid}`.
11. Coupons for college ambassadors.
12. Referral: give a friend a free month, get one.

**Deliberately NOT in the first 9 months:** live classes, doubt-solving chat, AI tutor conversation, mobile app. Each is a different business with a different cost structure. The animation pipeline is your moat — protect the focus.

---

## 6. Distribution: where the first 1,000 paying students come from

Ranked by realistic cost-per-acquisition for an Indian undergrad product with no brand:

1. **YouTube Shorts / Instagram Reels of the explainers themselves.** You are already producing animated 4-minute videos. Cut the best 20 seconds of each. This is a content-marketing engine you own, and the product *is* the marketing asset. Start with 3 posts/week; the winners are obvious within a month.
2. **SEO on the exact strings students type.** "price elasticity of demand bcom 3rd sem", "data structures module 2 vtu", "financial management formulas semester 3". Auto-generate a lesson page per topic with a proper `<title>`, meta description, and structured data — the audit found **no meta description, no OG tags, no manifesto, no robots.txt, no sitemap.xml** (audit §3.11/nearby). That is free traffic you are currently refusing.
3. **College ambassador programme.** 10–20 students across 5–8 Bengaluru/Mysuru colleges. Free annual plan + referral commission. Cheapest trust in this market.
4. **Professor-led seeding.** Your internal review workflow is *already* a credibility story: "every lesson is checked by an academic before it ships." A professor recommending it to a class of 60 beats any ad.
5. **WhatsApp study groups.** Shareable lesson links that unfurl with a proper OG card. This is how this market actually spreads.

Paid ads: not before week-4 retention is proven profitable. Indian ed-tech CAC will eat a ₹199 semester plan alive if you start there.

---

## 7. Trust, compliance, and the thing that kills ed-tech startups

This is not boilerplate — for a product aimed at undergraduates, much of it minors, in India:

- **DPDP Act 2023**: verifiable parental consent for under-18s, purpose limitation, data-deletion on request, a named grievance officer, breach notification. Publish the policy *before* the first paying customer.
- **Record the AI consent server-side.** Today the checkbox is UI-only (audit §2.6). Store `consentGivenAt`, `consentVersion`, `provider`, and the lesson version it applied to. If a student or parent ever asks what was sent where, you need the answer.
- **Academic honesty positioning.** Explicitly *do not* brand this as answer-generation. Brand it as explanation and revision. The moment it looks like a cheating tool, colleges ban it and parents pull the card.
- **Attribution.** The pipeline ingests college course notes. Be clear on rights: whose notes, what licence, what happens when a professor objects. Build a takedown path on day one.
- **Accuracy is the product.** Keep the "human-reviewed before publishing" badge visible on every lesson page. It is both a trust signal and a genuine differentiator against pure-AI competitors.

---

## 8. A 90-day plan

| Weeks | Focus | Deliverable |
|---|---|---|
| 1–2 | Close audit P0s | App Check, quotas, security headers, hosting hygiene, Google sign-in |
| 3–4 | Public shop | `publicLessons` + anonymous viewer + catalogue + SEO meta/sitemap |
| 5–6 | Content sprint | 50–80 reviewed lessons across 2 programmes (the real bottleneck — staff for it now) |
| 7–8 | Habit loop | Progress, resume, spaced revision, practice questions |
| 9–10 | Payments | Razorpay + entitlements + 3 free lessons gate; start charging a beta cohort |
| 11 | Audio | Server-side TTS; offline audio **only if it ships** — do not put it on the price card before then |
| 12 | Instrument + measure | GA4 funnel, week-4 retention readout, decide the next bet |

**The one number to watch at day 90:** of students who sign up in week 1, what fraction come back in week 4? Everything else — pricing, packaging, features — is negotiable against that.

---

## 9. Five decisions I would make today

1. **Split the product in two.** A tiny anonymous viewer and the heavy authoring studio. They will never share a bundle healthily.
2. **Publish snapshots, not statuses.** Immutable `publicLessons`. It protects the review guarantee and makes rollback trivial.
3. **Stop selling video, sell *stuck-ness resolved*.** The 4-minute explainer is the unit. Not a course, not a subscription to "content".
4. **Charge ₹199 per semester.** Cheap enough to be an impulse, real enough to fund reviewers.
5. **Build the revision loop before the payment page.** Retention first, monetisation second — in this market the reverse order is how ed-tech startups die with good content and no second visit.

---

## 10. The risk I would name out loud

Pure-AI competitors will ship something that looks like this in a weekend, for free. What they cannot copy quickly is the **reviewed** library — the human check, the academic credibility, the syllabus-specific coverage. Every strategic choice above biases toward that moat. The moment Vriddhi Studio competes on "we also have AI", it loses. The moment it competes on **"this is correct, and a teacher checked it, for your exact syllabus"**, it has a business.
