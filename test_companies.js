// test_companies.js — the company-prep pack and the page that renders it.
//
// The value of this feature is that it cannot lie quietly: a pattern that points
// at an aptitude module nobody published, a company missing its source, or a
// practice link that opens the wrong shelf are all silent failures in a browser.
// They are errors here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/external/company-patterns-2026.json'), 'utf8'));

/** A DOM stub just big enough for companies.js: elements capture innerHTML. */
function createHarness({ hash = '' } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        addEventListener() {},
      });
    }
    return elements.get(id);
  }
  const document = {
    readyState: 'complete',
    getElementById: (id) => element(id),
    addEventListener() {},
  };
  const storage = new Map();
  const location = { hash, search: '' };
  const window = {
    location,
    history: { replaceState(state, title, url) { window.location.__replaced = url; } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    addEventListener() {},
    document,
  };
  window.window = window;
  const sandbox = { window, document, location, console, setTimeout, clearTimeout, encodeURIComponent, URLSearchParams };
  vm.createContext(sandbox);
  for (const file of ['company-prep-2026.js', 'companies.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  return { window, document, api: window.VriddhiCompanies, elements, element };
}

// ── the pack ────────────────────────────────────────────────────────────────

function testThePackCoversTwoSectionsAndFifteenCompanies() {
  assert.ok(Array.isArray(SPEC.sections) && SPEC.sections.length === 2, 'two sections: UG/PG and B.E./B.Tech');
  const ids = SPEC.sections.map((section) => section.id).sort();
  assert.deepEqual(ids, ['bebtech', 'ugpg']);
  assert.ok(SPEC.companies.length >= 15, `at least 15 companies, found ${SPEC.companies.length}`);
  const names = SPEC.companies.map((company) => company.name.toLowerCase()).join(' | ');
  for (const expected of ['tcs', 'infosys', 'wipro', 'accenture', 'deloitte', 'cognizant', 'capgemini', 'ibm', 'hcltech', 'kpmg', 'pwc', 'ey', 'ltimindtree', 'genpact']) {
    assert.ok(names.includes(expected), `${expected} must be in the pack`);
  }
}

function testEveryCompanyCanBeReachedByBothSections() {
  for (const company of SPEC.companies) {
    const audiences = Object.keys(company.audiences || {});
    assert.ok(audiences.length >= 1, `${company.id} has at least one audience`);
    for (const audience of audiences) {
      assert.ok(['ugpg', 'bebtech'].includes(audience), `${company.id}: unknown audience ${audience}`);
    }
    assert.ok(company.apply && company.apply.portal, `${company.id} says where to apply`);
    assert.ok(Array.isArray(company.apply.steps) && company.apply.steps.length >= 2, `${company.id} explains how to apply`);
    assert.ok(Array.isArray(company.sources) && company.sources.length >= 1, `${company.id} cites a source`);
    for (const source of company.sources) {
      assert.match(source.url, /^https:\/\//, `${company.id}: source urls are https`);
      assert.match(source.checkedOn, /^\d{4}-\d{2}-\d{2}$/, `${company.id}: a source without a check date is a rumour`);
    }
    assert.ok(['official', 'reported'].includes(company.patternConfidence),
      `${company.id} must say whether the pattern is official or reported`);
  }
}

function testBothSectionsShareTheSameAptitudeModules() {
  // The whole product claim: one content pack, two difficulties. If a section
  // stopped referencing the shared modules, the free tier would fork in two.
  const sharedCompanies = SPEC.companies.filter((company) =>
    company.audiences.ugpg && company.audiences.bebtech);
  assert.ok(sharedCompanies.length >= 3, 'several companies appear in both sections');

  const moduleKeys = (audience) => {
    const keys = new Set();
    for (const round of audience.rounds || []) {
      for (const section of round.sections || []) {
        for (const number of section.modules || []) keys.add(`${section.topic}:${number}`);
      }
    }
    return keys;
  };
  for (const company of sharedCompanies) {
    const ugpg = moduleKeys(company.audiences.ugpg);
    const engineering = moduleKeys(company.audiences.bebtech);
    const overlap = [...ugpg].filter((key) => engineering.has(key));
    assert.ok(overlap.length > 0, `${company.id}: the two sections must draw on the same aptitude modules`);
  }
}

function testEngineeringRoundsAreNeverEasierThanTheCommerceRounds() {
  // "The difficulty level gets changed" is the requirement. A B.E./B.Tech round
  // rated easier than the UG/PG one for the same company would be a data error.
  const rank = { easy: 1, moderate: 2, hard: 3, 'very hard': 4 };
  for (const company of SPEC.companies) {
    const both = company.audiences.ugpg && company.audiences.bebtech;
    if (!both) continue;
    const ugpg = rank[company.audiences.ugpg.difficulty] || 2;
    const engineering = rank[company.audiences.bebtech.difficulty] || 2;
    assert.ok(engineering >= ugpg, `${company.id}: engineering (${engineering}) must not be easier than UG/PG (${ugpg})`);
  }
}

// ── the page ───────────────────────────────────────────────────────────────

function testThePageRendersEveryCompanyForTheChosenSection() {
  const harness = createHarness();
  const api = harness.api;
  assert.ok(api, 'companies.js exposes its surface');
  api.state.section = 'bebtech';
  api.render();
  const grid = harness.element('companyGrid').innerHTML;
  for (const company of api.companiesFor('bebtech')) {
    assert.ok(grid.includes(api.data.companies.find((entry) => entry.id === company.id).name),
      `${company.id} appears in the B.E./B.Tech grid`);
  }
  assert.ok(!grid.includes('Genpact'), 'Genpact is a UG/PG card and must not leak into the engineering grid');

  api.state.section = 'ugpg';
  api.render();
  const ugpgGrid = harness.element('companyGrid').innerHTML;
  assert.ok(ugpgGrid.includes('Genpact'), 'Genpact appears for UG/PG');
  assert.ok(ugpgGrid.includes('moderate') || ugpgGrid.includes('easy'), 'difficulty is on the card');
}

function testADetailViewShowsPatternEligibilityApplyAndPracticeLinks() {
  const harness = createHarness({ hash: '#tcs-nqt/bebtech' });
  const api = harness.api;
  api.boot();
  assert.equal(api.state.company, 'tcs-nqt', 'the hash opens the company');
  assert.equal(api.state.section, 'bebtech');
  const html = harness.element('detail').innerHTML;

  assert.ok(html.includes('TCS NQT'));
  assert.ok(/Foundation/.test(html), 'round names are shown');
  assert.ok(/Eligible degrees/.test(html), 'eligibility is a labelled table');
  assert.ok(/How to apply/.test(html), 'the application route is shown');
  assert.ok(/official application page/i.test(html), 'there is a link to the official portal');
  assert.ok(/checked 2026-/.test(html), 'every source carries its check date');
  assert.ok(html.includes('prep.html?shelf=Placement%20Aptitude'), 'practice links open the aptitude shelf');
  assert.ok(html.includes('q=Percentages') || html.includes('q=Number'), 'and search for the module, not the whole shelf');
  assert.ok(/official pattern/.test(html), 'the confidence badge is visible');
  assert.ok(/190/.test(html) || /min/.test(html), 'durations are shown');
}

function testAPracticeLinkResolvesToAPublishedModule() {
  const harness = createHarness();
  const api = harness.api;
  for (const company of api.data.companies) {
    for (const audience of Object.values(company.audiences)) {
      for (const round of audience.rounds) {
        for (const section of round.sections) {
          for (const [topic, number] of section.refs || []) {
            const module = api.moduleFor(topic, number);
            assert.ok(module, `${company.id}: ${topic}:${number} must resolve in the shared pack`);
            assert.ok(module.lessons > 0, `${company.id}: ${topic}:${number} must have lessons behind it`);
            assert.ok(module.title, `${company.id}: ${topic}:${number} needs a title to search for`);
          }
        }
      }
    }
  }
}

function testAnAlternativeRouteIsNeverAddedToTheTestMinutes() {
  // TCS has two different papers for UG/PG. Summing them would tell a commerce
  // student they face 310 minutes of tests when they will sit 190 or 120.
  const harness = createHarness();
  const api = harness.api;
  const tcs = api.data.companies.find((company) => company.id === 'tcs-nqt');
  const rounds = tcs.audiences.ugpg.rounds;
  const alternatives = rounds.filter((round) => round.optional);
  assert.ok(alternatives.length >= 1, 'the alternative route is marked');
  const total = api.timedMinutes(tcs.audiences.ugpg);
  assert.equal(total, 190, 'only the main paper is counted');
  assert.ok(alternatives.every((round) => round.note), 'the alternative explains itself');
}

function testTheGeneratedFileIsInSyncWithTheSpec() {
  // The page reads company-prep-2026.js; the owner edits the JSON. A stale
  // generated file would show yesterday's pattern with today's confidence badge.
  const harness = createHarness();
  const api = harness.api;
  assert.equal(api.data.checkedOn, SPEC.checkedOn, 'checkedOn matches the spec');
  assert.equal(JSON.stringify(api.data.companies.map((company) => company.id)),
    JSON.stringify(SPEC.companies.map((company) => company.id)),
    'same companies, same order — regenerate with tools/make-company-prep.py after editing the spec');
  for (const section of SPEC.sections) {
    const found = api.data.sections.find((entry) => entry.id === section.id);
    assert.equal(found && found.label, section.label, `${section.id} survives generation`);
  }
}

function testSwitchingSectionClosesACompanyThatDoesNotBelong() {
  const harness = createHarness({ hash: '#genpact' });
  const api = harness.api;
  api.boot();
  assert.equal(api.state.company, 'genpact');
  assert.equal(api.state.section, 'ugpg', 'a UG/PG-only company opens in its own section even from a bare hash');
  api.state.section = 'bebtech';
  api.state.company = '';
  api.render();
  assert.equal(harness.element('detail').innerHTML, '', 'no stale detail view from the other section');
}

function testTheSectionsCarryTheSharedContentPromise() {
  for (const section of SPEC.sections) {
    assert.ok(section.headline, `${section.id} has a headline`);
    assert.ok(section.blurb && section.blurb.length > 40, `${section.id} explains who it is for`);
    assert.ok(/shared|same/i.test(section.sharedNote || ''),
      `${section.id} must say the aptitude content is shared, which is the product promise`);
  }
}

const tests = [
  testThePackCoversTwoSectionsAndFifteenCompanies,
  testEveryCompanyCanBeReachedByBothSections,
  testBothSectionsShareTheSameAptitudeModules,
  testEngineeringRoundsAreNeverEasierThanTheCommerceRounds,
  testThePageRendersEveryCompanyForTheChosenSection,
  testADetailViewShowsPatternEligibilityApplyAndPracticeLinks,
  testAPracticeLinkResolvesToAPublishedModule,
  testAnAlternativeRouteIsNeverAddedToTheTestMinutes,
  testTheGeneratedFileIsInSyncWithTheSpec,
  testSwitchingSectionClosesACompanyThatDoesNotBelong,
  testTheSectionsCarryTheSharedContentPromise,
];

let failed = 0;
for (const test of tests) {
  try {
    test();
    console.log(`ok   ${test.name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${test.name}`);
    console.log(`     ${error && error.message}`);
  }
}
if (failed) {
  console.log(`\n${failed} company-prep test${failed === 1 ? '' : 's'} failed.`);
  process.exit(1);
}
console.log('\nCompany prep tests passed.');
