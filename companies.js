// companies.js — Company-specific placement prep.
//
// Two sections (UG & PG, B.E. / B.Tech) over ONE shared aptitude shelf: the same
// lessons, labelled with the difficulty each company's round actually tests. The
// data comes from company-prep-2026.js, generated from
// content/external/company-patterns-2026.json by tools/make-company-prep.py, so a
// pattern is edited in one place and this page cannot drift from the pack.
//
// This file is deliberately dependency-free: no framework, no animation library,
// nothing to keep in sync with the storefront bundle. It reads window.VRIDDHI_COMPANIES
// and writes plain HTML.

(function () {
  'use strict';

  const DATA = window.VRIDDHI_COMPANIES || null;
  const state = {
    section: '',
    company: '',
    // A company card can appear in both sections, but the round it tests does
    // not: the section decides which version of the pattern is shown.
  };

  const DIFFICULTY_LABEL = {
    easy: 'easy',
    moderate: 'moderate',
    hard: 'hard',
    'very hard': 'very hard',
    veryhard: 'very hard',
  };

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function $(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function sections() {
    return (DATA && Array.isArray(DATA.sections)) ? DATA.sections : [];
  }

  function companiesFor(sectionId) {
    if (!DATA || !Array.isArray(DATA.companies)) return [];
    return DATA.companies.filter((company) => company.audiences && company.audiences[sectionId]);
  }

  function moduleFor(topic, number) {
    const topicBucket = DATA && DATA.modules ? DATA.modules[topic] : null;
    const module = topicBucket ? topicBucket[String(number)] : null;
    return module || null;
  }

  /**
   * Every minute the pattern puts on a clock, summed. Interviews have no duration
   * and must not be counted as zero-minute rounds in the card total.
   */
  function timedMinutes(audience) {
    return (audience.rounds || [])
      .filter((round) => !round.optional)
      .reduce((total, round) => total + (Number(round.minutes) || 0), 0);
  }

  function difficultyChip(difficulty) {
    const key = String(difficulty || 'moderate').toLowerCase();
    const label = DIFFICULTY_LABEL[key] || key;
    return `<span class="chip diff-${esc(key)}">${esc(label)}</span>`;
  }

  function confidenceChip(confidence) {
    return String(confidence) === 'official'
      ? '<span class="chip">official pattern</span>'
      : '<span class="chip">reported pattern</span>';
  }

  /**
   * The practice link for one module: the shelf is scoped to Placement Aptitude
   * and searched for the module's own name, so the student lands on that module's
   * lessons instead of the whole 310-lesson shelf.
   */
  function practiceHref(topic, number) {
    const module = moduleFor(topic, number);
    if (!module) return '';
    const subject = module.subject || '';
    const query = module.sampleTopic || module.title || '';
    return `prep.html?shelf=${encodeURIComponent('Placement Aptitude')}`
      + `&q=${encodeURIComponent(query)}&subject=${encodeURIComponent(subject)}`;
  }

  function renderTabs() {
    const el = $('sectionTabs');
    if (!el) return;
    el.innerHTML = sections().map((section) => `
      <button class="section-tab" type="button" role="button" data-section="${esc(section.id)}"
        aria-pressed="${section.id === state.section}">
        <b>${esc(section.label)}</b>
        <span class="tab-sub">${esc(section.audiences || '')}</span>
      </button>`).join('');
  }

  function renderIntro() {
    const el = $('sectionIntro');
    if (!el) return;
    const section = sections().find((entry) => entry.id === state.section);
    if (!section) { el.innerHTML = ''; return; }
    el.innerHTML = `
      <h2>${esc(section.headline || section.label)}</h2>
      <p>${esc(section.blurb || '')}</p>
      <p class="shared">${esc(section.sharedNote || '')}</p>`;
  }

  function renderGrid() {
    const el = $('companyGrid');
    if (!el) return;
    const companies = companiesFor(state.section);
    if (!companies.length) {
      el.innerHTML = '<p class="empty">No companies in this section yet.</p>';
      return;
    }
    el.innerHTML = companies.map((company) => {
      const audience = company.audiences[state.section];
      const minutes = timedMinutes(audience);
      const roundCount = (audience.rounds || []).length;
      return `
        <button class="company" type="button" data-company="${esc(company.id)}">
          <h3>${esc(company.name)}</h3>
          <span class="kind">${esc(company.kind || '')}</span>
          <span class="roles">${esc((audience.roles || []).slice(0, 3).join(' · '))}</span>
          <span class="meta">
            ${difficultyChip(audience.difficulty)}
            <span class="chip">${roundCount} round${roundCount === 1 ? '' : 's'}</span>
            ${minutes ? `<span class="chip">${minutes} min of tests</span>` : ''}
            ${confidenceChip(company.patternConfidence)}
          </span>
        </button>`;
    }).join('');
  }

  function eligibilityRows(eligibility) {
    const labels = {
      degrees: 'Eligible degrees',
      marks: 'Marks / CGPA',
      backlogs: 'Backlogs',
      gap: 'Education gap',
      batch: 'Batch / pass-out',
      age: 'Age',
      extra: 'Also note',
    };
    return Object.keys(labels)
      .filter((key) => eligibility && eligibility[key])
      .map((key) => `<tr><th scope="row">${esc(labels[key])}</th><td>${esc(eligibility[key])}</td></tr>`)
      .join('');
  }

  function renderSections(round) {
    const parts = [];
    for (const section of round.sections || []) {
      const refs = Array.isArray(section.refs) ? section.refs : [];
      if (!refs.length) {
        if (section.note) {
          parts.push(`<p class="note-line">${esc(section.note)} · ${difficultyChip(section.difficulty)}</p>`);
        }
        continue;
      }
      const chips = refs.map(([topic, number]) => {
        const module = moduleFor(topic, number);
        if (!module) return '';
        return `<a class="topic" href="${esc(practiceHref(topic, number))}">
            <span>${esc(module.title)}</span>
            <span class="n">${esc(String(module.lessons))} lessons</span>
          </a>`;
      }).join('');
      parts.push(`
        <div class="topics">${chips}${difficultyChip(section.difficulty)}</div>
        ${section.note ? `<p class="note-line">${esc(section.note)}</p>` : ''}`);
    }
    return parts.join('');
  }

  function renderDetail() {
    const el = $('detail');
    if (!el) return;
    if (!state.company) { el.innerHTML = ''; return; }
    const company = (DATA.companies || []).find((entry) => entry.id === state.company);
    const audience = company && company.audiences ? company.audiences[state.section] : null;
    if (!company || !audience) { el.innerHTML = ''; return; }

    const section = sections().find((entry) => entry.id === state.section);
    const rounds = (audience.rounds || []).map((round) => `
      <div class="round">
        <div class="round-head">
          <b>${esc(round.name)}</b>
          ${round.format ? `<span class="fmt">${esc(round.format)}</span>` : ''}
          ${round.minutes ? `<span class="fmt">· ${esc(String(round.minutes))} min</span>` : ''}
          ${round.optional ? '<span class="chip">alternative route</span>' : ''}
        </div>
        ${renderSections(round)}
        ${round.note ? `<p class="note-line">${esc(round.note)}</p>` : ''}
      </div>`).join('');

    const steps = ((company.apply && company.apply.steps) || [])
      .map((step) => `<li>${esc(step)}</li>`).join('');
    const sources = (company.sources || [])
      .map((source) => `<li><a href="${esc(source.url)}" rel="noopener nofollow" target="_blank">${esc(source.title)}</a> — checked ${esc(source.checkedOn || '')}</li>`)
      .join('');

    el.innerHTML = `
      <div class="detail-head">
        <div>
          <h2>${esc(company.name)}</h2>
          <p class="checked">${esc(company.kind || '')} · ${esc(section ? section.label : '')}</p>
        </div>
        <div class="meta">
          ${difficultyChip(audience.difficulty)}
          ${confidenceChip(company.patternConfidence)}
          <a class="btn ghost" href="#top" data-close="1">Back to companies</a>
        </div>
      </div>

      <div class="card">
        <h3>How the selection runs</h3>
        <p class="note-line">${esc(audience.focus || '')}</p>
        ${rounds}
      </div>

      <div class="card">
        <h3>Eligibility</h3>
        <table><tbody>${eligibilityRows(audience.eligibility)}</tbody></table>
        ${audience.shelfNote ? `<h4>Which lessons this maps to</h4><p class="note-line">${esc(audience.shelfNote)}</p>` : ''}
      </div>

      <div class="card">
        <h3>How to apply</h3>
        <ol class="steps">${steps}</ol>
        ${company.apply && company.apply.note ? `<p class="note-line">${esc(company.apply.note)}</p>` : ''}
        ${company.apply && company.apply.feeFree === false
          ? '<p class="note-line">This test carries a fee.</p>'
          : '<p class="note-line">Free to apply — no company charges a fee for hiring.</p>'}
        ${company.apply && company.apply.portal
          ? `<p style="margin-top:12px"><a class="btn" href="${esc(company.apply.portal)}" rel="noopener nofollow" target="_blank">Official application page ↗</a></p>`
          : ''}
      </div>

      <div class="card">
        <h3>How to prepare</h3>
        <p class="note-line">${esc(audience.practicePlan || '')}</p>
        ${company.verifyNote ? `<p class="flag" style="margin-top:10px">${esc(company.verifyNote)}</p>` : ''}
        <ul class="sources">${sources}</ul>
      </div>`;
  }

  function render() {
    renderTabs();
    renderIntro();
    renderGrid();
    renderDetail();
    const checked = $('checkedOn');
    if (checked && DATA) {
      checked.textContent = DATA.checkedOn
        ? `Patterns checked on ${DATA.checkedOn}. Every card names its source and the date it was read.`
        : '';
    }
  }

  function openCompany(id) {
    state.company = id;
    render();
    const el = $('detail');
    if (el && el.scrollIntoView) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { el.scrollIntoView(); }
    }
    syncHash();
  }

  function closeCompany() {
    state.company = '';
    render();
    syncHash();
  }

  /**
   * The URL carries the view (#accenture/bebtech), so a pattern can be sent to a
   * class WhatsApp group and open on the right company and section.
   */
  function syncHash() {
    const historyApi = (typeof window !== 'undefined' && window.history) ? window.history : null;
    if (!historyApi || !historyApi.replaceState) return;
    const hash = state.company ? `#${state.company}/${state.section}` : (state.section ? `#${state.section}` : '#');
    try { historyApi.replaceState(null, '', hash); } catch (_) { /* file:// or a blocked history API */ }
  }

  function readHash() {
    const here = (typeof window !== 'undefined' && window.location) ? window.location : null;
    const raw = String((here && here.hash) || '').replace(/^#/, '');
    if (!raw) return;
    const [first, second] = raw.split('/');
    if (sections().some((section) => section.id === first)) {
      state.section = first;
      if (second && companiesFor(first).some((company) => company.id === second)) state.company = second;
      return;
    }
    const company = (DATA && DATA.companies || []).find((entry) => entry.id === first);
    if (company) {
      const audience = second && company.audiences[second] ? second : Object.keys(company.audiences || {})[0];
      if (audience) {
        state.section = audience;
        state.company = company.id;
      }
    }
  }

  function attach() {
    const tabs = $('sectionTabs');
    if (tabs) {
      tabs.addEventListener('click', (event) => {
        const button = event.target && event.target.closest ? event.target.closest('[data-section]') : null;
        if (!button) return;
        state.section = button.getAttribute('data-section');
        // A company that does not appear in the new section cannot stay open.
        if (state.company && !companiesFor(state.section).some((company) => company.id === state.company)) {
          state.company = '';
        }
        render();
        syncHash();
      });
    }
    const grid = $('companyGrid');
    if (grid) {
      grid.addEventListener('click', (event) => {
        const button = event.target && event.target.closest ? event.target.closest('[data-company]') : null;
        if (button) openCompany(button.getAttribute('data-company'));
      });
    }
    const detail = $('detail');
    if (detail) {
      detail.addEventListener('click', (event) => {
        const closer = event.target && event.target.closest ? event.target.closest('[data-close]') : null;
        if (closer) {
          event.preventDefault();
          closeCompany();
        }
      });
    }
  }

  function boot() {
    if (!DATA) {
      const grid = $('companyGrid');
      if (grid) grid.innerHTML = '<p class="empty">The company pack did not load. Refresh the page.</p>';
      return;
    }
    readHash();
    if (!state.section) state.section = sections()[0] ? sections()[0].id : '';
    attach();
    render();
  }

  if (typeof window !== 'undefined') {
    window.VriddhiCompanies = {
      state,
      boot,
      render,
      openCompany,
      closeCompany,
      readHash,
      syncHash,
      practiceHref,
      companiesFor,
      moduleFor,
      timedMinutes,
      eligibilityRows,
      renderSections,
      data: DATA,
    };
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
