# Company prep — two sections, one aptitude shelf

Status: shipped as a page (`companies.html`), a data pack
(`content/external/company-patterns-2026.json`) and a generated payload
(`company-prep-2026.js`). Checked on 2027-01-02. 15 companies, 26 audience cards.

## Why two sections and one shelf

The owner's observation, which the research confirms: most tech and non-tech
companies test **the same three things** — quantitative aptitude, logical
reasoning, verbal ability — plus soft skills. What changes between a commerce
graduate's paper and an engineer's paper is the **bar**, not the syllabus: an
engineer at TCS sits the same Foundation section plus an Advanced section and 90
minutes of coding; a B.Com graduate at KPMG sits 64 numerical and verbal questions
in 40 minutes and nothing else.

So the content is shared (the 310-lesson Placement Aptitude pack) and the
**difficulty is per round, per section**. Every company card carries a difficulty
chip, and every round inside it carries its own.

## The pack

| Company | Kind | UG & PG | B.E. / B.Tech | Pattern |
|---|---|---|---|---|
| TCS NQT | Mass recruiter · IT services | moderate · 3 rounds · 190 min | hard · 4 rounds · 190 min | official |
| Infosys | IT services · SE / DSE / SP | moderate · 2 rounds · 95 min | hard · 3 rounds · 100 min | reported |
| Wipro (Elite / NTH) | IT services · national talent hunt | easy · 2 rounds · 60 min | moderate · 4 rounds · 128 min | reported |
| Accenture | Consulting & technology · ASE / AASE | moderate · 3 rounds · 90 min | hard · 4 rounds · 165 min | reported |
| Cognizant GenC | IT services · GenC / GenC Next | moderate · 3 rounds · 125 min | moderate · 4 rounds · 195 min | reported |
| Capgemini | Consulting & technology · Analyst / Sr Analyst | — | hard · 6 rounds · 145 min | reported |
| Deloitte USI (NLA) | Consulting & audit · national level assessment | moderate · 2 rounds · 90 min | hard · 2 rounds · 90 min | reported |
| EY (incl. GDS) | Assurance, tax & consulting | moderate · 3 rounds · 60 min | moderate · 4 rounds · 65 min | reported |
| KPMG India | Audit, tax & advisory | moderate · 4 rounds · 40 min | moderate · 4 rounds · 40 min | reported |
| PwC India | Assurance, tax & consulting | moderate · 4 rounds · 165 min | hard · 4 rounds · 115 min | reported |
| IBM India | Technology & consulting · ASE | easy · 2 rounds · 30 min | moderate · 4 rounds · 85 min | reported |
| HCLTech (AMP) | IT services · Ascend / Momentum / Polaris | moderate · 3 rounds · 60 min | hard · 5 rounds · 185 min | official |
| LTIMindtree | IT services · Graduate Engineer Trainee | — | very hard · 3 rounds · 180 min | reported |
| Genpact | Business process & finance operations | easy · 4 rounds · 45 min | — | reported |
| TCS iON NQT (paid, any stream) | Open test · many recruiters | hard · 2 rounds · 190 min | — | official |

"Minutes of tests" counts timed assessments only and **never adds an alternative
route** (TCS UG/PG students sit 190 minutes *or* the shorter B.Sc/BCA paper, not
both).

Every company records:

- `eligibility` — degrees, marks, backlogs, gap, batch, age, plus the drive-specific
  gotcha (e.g. HCLTech's 70% academic bar, Deloitte's 6-month re-application rule);
- `apply` — the official portal and the actual steps, including the TCS NextStep
  "Apply For Drive" trap;
- `rounds` — name, format, minutes, and the aptitude modules each section tests
  (`quant:5`, `lr:8`, `verbal:13`);
- `sources` — every claim with a URL and the date it was read;
- `patternConfidence` — `official` (the company publishes it) or `reported`
  (candidate accounts agree); the page shows this as a badge, and `verifyNote`
  says what to double-check.

## Where the difficulty actually differs

- **UG/PG** — numerical ability, verbal and reasoning, then a communication round.
  Coding appears only in a few roles. The papers are short, so **pace** is the
  variable: KPMG gives 37 seconds a question; Genpact's bar is spoken English.
- **B.E./B.Tech** — an Advanced section (TCS), coding (Wipro, Accenture, Capgemini,
  LTIMindtree, Infosys), technical MCQs (Deloitte, IBM, LTIMindtree) and game-based
  cognitive tests (Capgemini, IBM) that arithmetic practice alone does not cover.

## The aptitude purchase (owner report)

Placement Aptitude was readable by every programme and impossible to buy from
where it was visible: the subject list existed only inside the purchase dialog.
The aptitude shelf now carries an offer bar with both honest options — the whole
shelf (Semester plan scoped to `Placement Aptitude`) or a single subject (Subject
Pass) — with prices read from the server, so a price change in the console shows
up there too and no new plan id was needed.

## Files

| File | Role |
|---|---|
| `content/external/company-patterns-2026.json` | **source of truth** — edit this |
| `tools/make-company-prep.py` | validates module references and regenerates the payload |
| `company-prep-2026.js` | generated; served (hosting ignores `content/**`) |
| `companies.html`, `companies.js` | the page: two sections, cards, detail view |
| `test_companies.js` | pack integrity, page rendering, shared-module and difficulty rules |

## Refreshing a pattern

1. Edit the company in `content/external/company-patterns-2026.json`, update
   `checkedOn` on the source you read.
2. `python3 tools/make-company-prep.py`
3. `node test_companies.js`

`deploy.sh` and CI both regenerate the payload and fail if the committed file
differs, so a stale pattern can never ship with a fresh "checked on" date. A
module reference that does not exist in the aptitude pack stops the generator.

## Deliberately not done

- **No invented cut-offs or question counts.** Where the company publishes only
  durations, the pack says so (`patternConfidence: reported`) and the note tells
  the student the official page wins.
- **No mock tests per company.** The rounds link into the existing practice flow;
  building a company-specific mock engine is a separate decision (cost: AI calls
  and review time).
- **No salary claims.** They change every cycle and are not what a student needs
  before the pattern.
- **Two sections only.** B2I (campus) hiring is a different product.

## Next, if this earns it

1. Semester-wise and branch-wise company lists ("which companies visit a CSE vs a
   B.Com campus") — needs a per-college dataset nobody has yet.
2. A one-click "start my prep" that turns a company's rounds into the revision
   queue for the next 30 days.
3. Track pattern staleness in the admin console: warn when a source is older than
   90 days.
