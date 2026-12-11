/* Content Studio client.
 *
 * Plain browser JavaScript, like the storefront: no bundler, no framework. The
 * server decides everything that matters — this file renders what it is given,
 * escapes every string it interpolates, and refuses to pretend a save or a
 * publish happened when the callable failed.
 *
 * Two modes:
 *   live    — Firebase auth + callables. The only mode that can write.
 *   preview — the repository seed from content/, rendered read-only on a local
 *             or sandbox host. It exists so the curriculum can be reviewed
 *             before any Firebase deployment, and it says so on screen.
 */
(function () {
  'use strict';

  const SEED_PATH = 'content/btech-cse-model-2024-sem1.json';

  const state = {
    mode: 'live',
    user: null,
    auth: null,
    functions: null,
    role: '',
    email: '',
    curricula: [],
    taxonomy: null,
    publishedTaxonomy: null,
    current: null,
    coverage: null,
    validation: { errors: [], warnings: [] },
    revision: 0,
    dirty: false,
    selectedId: '',
    busy: false,
    taxonomyDirty: false,
  };

  // ── DOM helpers ────────────────────────────────────────────────────────────

  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[character]));
  }

  let toastTimer = null;
  function toast(message) {
    const element = $('toast');
    if (!element) return;
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => element.classList.remove('show'), 3200);
  }

  function setBanner(title, detail, tone) {
    const banner = $('modeBanner');
    if (!banner) return;
    banner.hidden = false;
    banner.dataset.tone = tone || 'warn';
    $('modeTitle').textContent = title;
    $('modeDetail').textContent = detail || '';
  }

  function hideBanner() {
    const banner = $('modeBanner');
    if (banner) banner.hidden = true;
  }

  function showAuth(message) {
    const gate = $('authGate');
    const main = $('main');
    if (gate) gate.hidden = false;
    if (main) main.hidden = true;
    if (message) {
      const error = $('authError');
      if (error) error.textContent = message;
    }
  }

  function showStudio() {
    const gate = $('authGate');
    const main = $('main');
    if (gate) gate.hidden = true;
    if (main) main.hidden = false;
  }

  function isLocalPreview() {
    const host = String((window.location && window.location.hostname) || '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
    return /(^|\.)e2b\.app$/.test(host) || /\.local$/.test(host);
  }

  function friendlyError(error) {
    const code = error && error.code ? String(error.code) : '';
    if (code.includes('unauthenticated')) return 'Sign in with an internal account.';
    if (code.includes('permission-denied')) return 'This account does not have a content role. Ask an owner to add you to the workspace allow-list.';
    if (code.includes('failed-precondition')) return (error && error.message) || 'That action is not allowed right now.';
    if (code.includes('not-found')) return 'That record no longer exists. Refresh the Studio.';
    if (code.includes('resource-exhausted')) return 'Too many requests just now. Try again in a minute.';
    if (code.includes('unavailable') || code.includes('internal')) return 'The Studio service is briefly unavailable. Try again.';
    return (error && error.message) || 'Something went wrong. Try again.';
  }

  function call(name, data) {
    if (state.mode !== 'live' || !state.functions) {
      return Promise.reject(Object.assign(new Error('The Studio backend is not available in preview mode.'), {
        code: 'functions/failed-precondition',
      }));
    }
    return state.functions.httpsCallable(name)(data || {}).then((response) => response.data);
  }

  // ── local coverage (display only) ──────────────────────────────────────────

  /**
   * Mirrors functions/curriculum-logic.js courseCoverage for the read-only
   * preview. It is deliberately tiny: the server recomputes and stores the real
   * claim on save, and CI validates the seed with the canonical logic.
   */
  function coverageOf(course) {
    const modules = Array.isArray(course && course.modules) ? course.modules : [];
    const syllabus = (course && course.syllabus) || {};
    const verified = syllabus.verified === true && Boolean(syllabus.verifiedBy) && Boolean(syllabus.verifiedAt) && Boolean(syllabus.sourceRef);
    const topics = modules.reduce((total, module) => total + (Array.isArray(module.topics) ? module.topics.length : 0), 0);
    const subtopics = modules.reduce((total, module) => total + (module.topics || []).reduce(
      (count, topic) => count + (Array.isArray(topic.subtopics) ? topic.subtopics.length : 0), 0
    ), 0);
    return {
      state: modules.length ? (verified ? 'verified' : 'partial') : 'none',
      modules: modules.length,
      topics,
      subtopics,
      label: modules.length ? (verified ? 'Syllabus checked' : 'Not checked') : 'No modules',
    };
  }

  function coverageSummary(current) {
    const courses = (current && current.courses) || [];
    const rows = courses.map((course) => ({ course, ...coverageOf(course) }));
    const verified = rows.filter((row) => row.state === 'verified').length;
    const totals = rows.reduce((sum, row) => ({
      modules: sum.modules + row.modules,
      topics: sum.topics + row.topics,
      subtopics: sum.subtopics + row.subtopics,
    }), { modules: 0, topics: 0, subtopics: 0 });
    return {
      courses: rows.length,
      verified,
      partial: rows.filter((row) => row.state === 'partial').length,
      none: rows.filter((row) => row.state === 'none').length,
      totals,
      claim: rows.length && verified === rows.length
        ? `All ${rows.length} courses checked against a syllabus source.`
        : `Modelled but not fully checked: ${verified} of ${rows.length} courses verified.`,
      rows,
    };
  }

  // ── rendering ──────────────────────────────────────────────────────────────

  function renderRole() {
    const chip = $('roleChip');
    const signOut = $('signOutButton');
    if (chip) {
      chip.hidden = false;
      chip.textContent = state.mode === 'preview'
        ? 'Preview · read only'
        : `${state.role || 'member'}${state.email ? ` · ${state.email}` : ''}`;
    }
    if (signOut) signOut.hidden = state.mode !== 'live' || !state.user;
  }

  function renderOverview() {
    const coverage = state.coverage || coverageSummary(state.current);
    if ($('statCurricula')) $('statCurricula').textContent = String(state.curricula.length);
    if ($('statCourses')) $('statCourses').textContent = String(coverage.courses || 0);
    if ($('statTopics')) $('statTopics').textContent = String((coverage.totals?.topics || 0) + (coverage.totals?.subtopics || 0));
    if ($('statCoverage')) $('statCoverage').textContent = coverage.courses ? `${coverage.verified} / ${coverage.courses}` : '—';
  }

  function programLabel(programId) {
    const program = (state.taxonomy?.programs || []).find((entry) => entry.id === programId);
    return program ? program.name : programId || 'Programme';
  }

  function renderList() {
    const list = $('curriculumList');
    const empty = $('curriculumEmpty');
    if (!list) return;
    if (!state.curricula.length) {
      list.innerHTML = '';
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    list.innerHTML = state.curricula.map((entry) => {
      const selected = entry.id === state.selectedId;
      return `
        <button class="curriculum-item" type="button" data-curriculum="${esc(entry.id)}" aria-current="${selected}">
          <span class="badge" data-state="${esc(entry.status || 'draft')}">${entry.status === 'published' ? 'Published' : 'Draft'}</span>
          <b>${esc(programLabel(entry.programId))}${entry.specializationId ? ` · ${esc(entry.specializationId.split('-').pop().toUpperCase())}` : ''}</b>
          <span>${esc(entry.versionLabel || entry.id)} · ${esc(String(entry.courseCount || 0))} courses · ${esc(String(entry.termCount || 0))} terms</span>
          <span>${esc(entry.coverage || 'No coverage claim yet')}</span>
        </button>`;
    }).join('');
  }

  function badgeFor(stateName) {
    const labels = { verified: 'Syllabus checked', partial: 'Not checked', none: 'No modules' };
    return `<span class="badge" data-state="${esc(stateName)}">${esc(labels[stateName] || stateName)}</span>`;
  }

  function termCourses(current, termId) {
    return (current.courses || []).filter((course) => course.termId === termId);
  }

  function renderCourse(course) {
    const coverage = coverageOf(course);
    const modules = Array.isArray(course.modules) ? course.modules : [];
    return `
      <article class="course" data-course="${esc(course.id)}">
        <div class="course-head">
          <b>${esc(course.code || 'No code')}</b>
          ${badgeFor(coverage.state)}
          <span class="small muted">${esc(String(coverage.modules))} modules · ${esc(String(coverage.topics))} topics · ${esc(String(coverage.subtopics))} subtopics</span>
          <span style="flex:1"></span>
          <button class="icon-button" type="button" title="Remove this course" aria-label="Remove course ${esc(course.name)}" data-action="remove-course" data-course="${esc(course.id)}">×</button>
        </div>
        <div class="course-grid">
          <div class="field"><label for="code-${esc(course.id)}">Code</label>
            <input id="code-${esc(course.id)}" value="${esc(course.code || '')}" data-path="course:${esc(course.id)}:code"></div>
          <div class="field"><label for="name-${esc(course.id)}">Course name</label>
            <input id="name-${esc(course.id)}" value="${esc(course.name || '')}" data-path="course:${esc(course.id)}:name"></div>
          <div class="field"><label for="credits-${esc(course.id)}">Credits</label>
            <input id="credits-${esc(course.id)}" type="number" min="0" max="20" value="${esc(course.credits ?? 0)}" data-path="course:${esc(course.id)}:credits"></div>
          <div class="field"><label for="kind-${esc(course.id)}">Kind</label>
            <select id="kind-${esc(course.id)}" data-path="course:${esc(course.id)}:kind">
              ${['core', 'elective', 'lab', 'ability', 'project'].map(( kind ) => `<option value="${kind}"${course.kind === kind ? ' selected' : ''}>${kind}</option>`).join('')}
            </select></div>
          <div class="field"><label for="term-${esc(course.id)}">Term</label>
            <select id="term-${esc(course.id)}" data-path="course:${esc(course.id)}:termId">
              ${(state.current?.terms || []).map((term) => `<option value="${esc(term.id)}"${course.termId === term.id ? ' selected' : ''}>${esc(term.label)}</option>`).join('')}
            </select></div>
        </div>

        <div class="modules">
          ${modules.map((module) => `
            <section class="module" data-module="${esc(module.id)}">
              <div class="module-head">
                <h4>Module ${esc(String(module.ordinal || ''))}</h4>
                ${badgeFor(coverageOf({ modules: [module], syllabus: course.syllabus }).state)}
                <button class="icon-button" type="button" title="Remove this module" aria-label="Remove module ${esc(module.name)}" data-action="remove-module" data-course="${esc(course.id)}" data-module="${esc(module.id)}">×</button>
              </div>
              <div class="module-fields">
                <input name="module-name" aria-label="Module name" value="${esc(module.name || '')}" data-path="module:${esc(course.id)}:${esc(module.id)}:name" placeholder="Module name">
                <input name="module-hours" type="number" min="0" max="200" aria-label="Teaching hours" value="${esc(module.hours ?? 0)}" data-path="module:${esc(course.id)}:${esc(module.id)}:hours">
              </div>
              <div class="topics">
                ${(module.topics || []).map((topic) => `
                  <div class="topic" data-topic="${esc(topic.id)}">
                    <div class="topic-head">
                      <input aria-label="Topic name" value="${esc(topic.name || '')}" data-path="topic:${esc(course.id)}:${esc(module.id)}:${esc(topic.id)}:name" placeholder="Topic name">
                      <button class="icon-button" type="button" title="Remove this topic" aria-label="Remove topic ${esc(topic.name)}" data-action="remove-topic" data-course="${esc(course.id)}" data-module="${esc(module.id)}" data-topic="${esc(topic.id)}">×</button>
                    </div>
                    ${(topic.subtopics || []).map((subtopic, index) => `
                      <div class="subtopic-row">
                        <input aria-label="Subtopic" value="${esc(subtopic)}" data-path="subtopic:${esc(course.id)}:${esc(module.id)}:${esc(topic.id)}:${index}">
                        <button class="icon-button" type="button" title="Remove this subtopic" aria-label="Remove subtopic" data-action="remove-subtopic" data-course="${esc(course.id)}" data-module="${esc(module.id)}" data-topic="${esc(topic.id)}" data-index="${index}">×</button>
                      </div>`).join('')}
                    <div class="add-row">
                      <button class="ghost" type="button" data-action="add-subtopic" data-course="${esc(course.id)}" data-module="${esc(module.id)}" data-topic="${esc(topic.id)}">+ Subtopic</button>
                      <button class="ghost" type="button" data-action="remove-topic" data-course="${esc(course.id)}" data-module="${esc(module.id)}" data-topic="${esc(topic.id)}">Remove topic</button>
                    </div>
                  </div>`).join('')}
              </div>
              <div class="add-row">
                <button class="ghost" type="button" data-action="add-topic" data-course="${esc(course.id)}" data-module="${esc(module.id)}">+ Topic</button>
                <button class="ghost" type="button" data-action="remove-module" data-course="${esc(course.id)}" data-module="${esc(module.id)}">Remove module</button>
              </div>
            </section>`).join('')}
        </div>
        <div class="add-row">
          <button class="ghost" type="button" data-action="add-module" data-course="${esc(course.id)}">+ Module</button>
          <button class="ghost" type="button" data-action="remove-course" data-course="${esc(course.id)}">Remove course</button>
        </div>
      </article>`;
  }

  function renderStructure() {
    const container = $('structure');
    if (!container) return;
    const current = state.current;
    if (!current) {
      container.innerHTML = '<p class="empty-state">Choose a curriculum to see its terms, courses, modules, topics and subtopics.</p>';
      if ($('curriculumStatus')) $('curriculumStatus').hidden = true;
      updateButtons();
      return;
    }

    const curriculum = current.curriculum || {};
    const syllabus = curriculum.syllabus || {};
    const terms = [...(current.terms || [])].sort((left, right) => Number(left.ordinal) - Number(right.ordinal));

    container.innerHTML = `
      <div class="field-row">
        <div class="field"><label for="versionLabel">Version label</label>
          <input id="versionLabel" value="${esc(curriculum.versionLabel || '')}" data-path="curriculum:versionLabel" placeholder="R2024"></div>
        <div class="field"><label for="schemeYear">Scheme year</label>
          <input id="schemeYear" type="number" min="1900" max="2100" value="${esc(curriculum.schemeYear ?? '')}" data-path="curriculum:schemeYear"></div>
      </div>
      <div class="field-row">
        <div class="field"><label for="effectiveFrom">Effective from</label>
          <input id="effectiveFrom" type="date" value="${esc(curriculum.effectiveFrom || '')}" data-path="curriculum:effectiveFrom"></div>
        <div class="field"><label for="visibility">Visibility once published</label>
          <select id="visibility" data-path="curriculum:visibility">
            <option value="internal"${curriculum.visibility !== 'public' ? ' selected' : ''}>Internal only</option>
            <option value="public"${curriculum.visibility === 'public' ? ' selected' : ''}>Public outline</option>
          </select>
          <span class="hint">Public means the compiled outline becomes readable by anyone. Drafts never are.</span></div>
      </div>
      <p class="small muted mono">${esc(curriculum.id || '')}</p>

      <fieldset class="syllabus-box">
        <legend>Syllabus check</legend>
        <p class="small muted" style="margin:0">Coverage may only be claimed when a reviewer, a date and a source are recorded. Leaving this unchecked is honest; checking it without evidence is rejected.</p>
        <label class="small"><input type="checkbox" data-path="syllabus:verified"${syllabus.verified ? ' checked' : ''}> I checked this outline against the source below</label>
        <div class="field-row">
          <div class="field"><label for="verifiedBy">Checked by (UID or name)</label>
            <input id="verifiedBy" value="${esc(syllabus.verifiedBy || '')}" data-path="syllabus:verifiedBy"></div>
          <div class="field"><label for="verifiedAt">Date checked</label>
            <input id="verifiedAt" type="date" value="${esc(syllabus.verifiedAt || '')}" data-path="syllabus:verifiedAt"></div>
        </div>
        <div class="field"><label for="sourceRef">Syllabus source</label>
          <input id="sourceRef" value="${esc(syllabus.sourceRef || '')}" data-path="syllabus:sourceRef" placeholder="Scheme copy, university order number or file name"></div>
        <div class="field"><label for="syllabusNotes">Notes</label>
          <textarea id="syllabusNotes" rows="2" data-path="syllabus:notes">${esc(syllabus.notes || '')}</textarea></div>
      </fieldset>

      <div class="toolbar" style="margin:16px 0 4px">
        <h3 style="margin:0;font-size:15px">Terms</h3>
        <span class="spacer"></span>
        <button class="ghost" type="button" data-action="add-term">+ Term</button>
      </div>

      ${terms.map((term) => {
        const courses = termCourses(current, term.id);
        return `
          <section class="term" data-term="${esc(term.id)}">
            <div class="term-head">
              <input aria-label="Term label" value="${esc(term.label || '')}" data-path="term:${esc(term.id)}:label" style="border:1px solid var(--line-strong);border-radius:8px;padding:5px 8px;font-weight:600">
              <span class="term-count">${esc(String(courses.length))} courses</span>
              <span style="flex:1"></span>
              <button class="ghost" type="button" data-action="add-course" data-term="${esc(term.id)}">+ Course</button>
              <button class="icon-button" type="button" title="Remove this term" aria-label="Remove term ${esc(term.label)}" data-action="remove-term" data-term="${esc(term.id)}">×</button>
            </div>
            ${courses.length ? courses.map(renderCourse).join('') : '<p class="term-empty">No courses in this term yet.</p>'}
          </section>`;
      }).join('')}
    `;

    lockTree();
    if ($('curriculumStatus')) {
      $('curriculumStatus').hidden = false;
      $('curriculumStatus').dataset.state = curriculum.status === 'published' ? 'published' : 'draft';
      $('curriculumStatus').textContent = curriculum.status === 'published' ? 'Published' : 'Draft';
    }
    updateButtons();
  }

  /**
   * A tree that cannot be saved must not look editable. Preview mode cannot
   * write at all, and a published version is immutable by design, so both are
   * shown with disabled controls and an explanation in the banner/status line.
   */
  function lockTree() {
    const container = $('structure');
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const locked = state.mode !== 'live' || state.current?.curriculum?.status === 'published';
    let controls = [];
    try {
      controls = Array.from(container.querySelectorAll('input, select, button'));
    } catch (_) {
      controls = [];
    }
    for (const control of controls) control.disabled = locked;
    if (locked && state.current?.curriculum?.status === 'published') {
      const status = $('saveStatus');
      if (status) status.textContent = 'Published version — immutable. Create a new version id to edit.';
    }
  }

  function renderCoverage() {
    const coverage = state.coverage || coverageSummary(state.current);
    if ($('coverageClaim')) $('coverageClaim').textContent = state.current ? coverage.claim : '';
    const body = $('coverageBody');
    if (!body) return;
    if (!state.current) {
      body.innerHTML = '<p class="empty-state">Coverage appears once a curriculum is loaded.</p>';
      return;
    }
    body.innerHTML = `
      <p class="small" style="margin-top:0">${esc(coverage.claim)}</p>
      <table class="coverage-table">
        <thead><tr><th scope="col">Course</th><th scope="col">State</th><th scope="col">Modules</th><th scope="col">Topics</th><th scope="col">Subtopics</th></tr></thead>
        <tbody>
          ${coverage.rows.map((row) => `
            <tr>
              <td>${esc(row.course.code || '')} ${esc(row.course.name || row.course.id)}</td>
              <td>${badgeFor(row.state)}</td>
              <td>${esc(String(row.modules))}</td>
              <td>${esc(String(row.topics))}</td>
              <td>${esc(String(row.subtopics))}</td>
            </tr>`).join('')}
        </tbody>
      </table>
      <p class="small muted">Totals: ${esc(String(coverage.totals.modules))} modules, ${esc(String(coverage.totals.topics))} topics, ${esc(String(coverage.totals.subtopics))} subtopics.</p>`;
  }

  function renderValidation() {
    const body = $('validationBody');
    if (!body) return;
    const errors = state.validation.errors || [];
    const warnings = state.validation.warnings || [];
    const saved = state.current && state.current.curriculum && state.current.curriculum.status === 'published';
    body.innerHTML = `
      ${errors.length ? `<p class="small"><strong style="color:var(--red)">Errors — save is blocked</strong></p>
        <ul class="issues" data-tone="error">${errors.map((error) => `<li>${esc(error)}</li>`).join('')}</ul>` : ''}
      ${warnings.length ? `<p class="small"><strong style="color:#7a5a12">Warnings</strong></p>
        <ul class="issues" data-tone="warning">${warnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul>` : ''}
      ${!errors.length && !warnings.length ? '<p class="small muted">No validation issues in the saved version.</p>' : ''}
      ${state.dirty ? '<p class="small muted">Unsaved edits are validated when you save.</p>' : ''}
      ${saved ? '<p class="small muted">This version is published and immutable. Edit a new version id to change it.</p>' : ''}`;
  }

  function updateButtons() {
    const save = $('saveButton');
    const publish = $('publishButton');
    const importButton = $('importButton');
    const readOnly = state.mode !== 'live';
    if (save) save.disabled = readOnly || !state.current || !state.dirty || state.busy;
    if (publish) {
      publish.disabled = readOnly || !state.current || state.dirty || state.busy ||
        state.current.curriculum?.status === 'published';
    }
    if (importButton) importButton.disabled = readOnly || state.busy;
  }

  function markDirty() {
    state.dirty = true;
    const status = $('saveStatus');
    if (status) status.textContent = 'Unsaved changes.';
    updateButtons();
  }

  // ── editing ────────────────────────────────────────────────────────────────

  function findCourse(id) {
    return (state.current?.courses || []).find((course) => course.id === id) || null;
  }

  function findModule(course, id) {
    return (course?.modules || []).find((module) => module.id === id) || null;
  }

  function findTopic(module, id) {
    return (module?.topics || []).find((topic) => topic.id === id) || null;
  }

  function nextId(prefix, existing) {
    let index = existing.length + 1;
    let candidate = `${prefix}-${index}`;
    while (existing.some((item) => item.id === candidate)) {
      index += 1;
      candidate = `${prefix}-${index}`;
    }
    return candidate;
  }

  /**
   * One input listener for the whole tree. Paths look like
   *   curriculum:versionLabel
   *   syllabus:verified
   *   term:sem-1:label
   *   course:cse101:name
   *   module:cse101:m1:hours
   *   topic:cse101:m1:m1-t1:name
   *   subtopic:cse101:m1:m1-t1:2
   */
  function setPath(path, rawValue) {
    const parts = String(path || '').split(':');
    const kind = parts[0];
    if (!state.current) return;
    const current = state.current;

    if (kind === 'curriculum') {
      current.curriculum[parts[1]] = parts[1] === 'schemeYear' ? Number(rawValue) || 0 : rawValue;
    } else if (kind === 'syllabus') {
      const field = parts[1];
      current.curriculum.syllabus = current.curriculum.syllabus || {};
      current.curriculum.syllabus[field] = field === 'verified' ? rawValue === true : rawValue;
    } else if (kind === 'term') {
      const term = (current.terms || []).find((item) => item.id === parts[1]);
      if (term) term[parts[2]] = rawValue;
    } else if (kind === 'course') {
      const course = findCourse(parts[1]);
      if (course) course[parts[2]] = parts[2] === 'credits' ? Number(rawValue) || 0 : rawValue;
    } else if (kind === 'module') {
      const module = findModule(findCourse(parts[1]), parts[2]);
      if (module) module[parts[3]] = parts[3] === 'hours' ? Number(rawValue) || 0 : rawValue;
    } else if (kind === 'topic') {
      const topic = findTopic(findModule(findCourse(parts[1]), parts[2]), parts[3]);
      if (topic) topic.name = rawValue;
    } else if (kind === 'subtopic') {
      const topic = findTopic(findModule(findCourse(parts[1]), parts[2]), parts[3]);
      if (topic) {
        topic.subtopics = Array.isArray(topic.subtopics) ? topic.subtopics : [];
        topic.subtopics[Number(parts[4])] = rawValue;
      }
    } else {
      return;
    }
    markDirty();
  }

  function addTerm() {
    if (!state.current) return;
    const terms = state.current.terms || (state.current.terms = []);
    const ordinal = terms.reduce((max, term) => Math.max(max, Number(term.ordinal) || 0), 0) + 1;
    terms.push({ id: nextId('term', terms), ordinal, label: `Term ${ordinal}`, name: '' });
    state.current.curriculum.termCount = terms.length;
    markDirty();
    renderStructure();
  }

  function removeTerm(id) {
    if (!state.current) return;
    const attached = termCourses(state.current, id);
    if (attached.length && !window.confirm(`Remove this term and its ${attached.length} course(s)?`)) return;
    state.current.terms = (state.current.terms || []).filter((term) => term.id !== id);
    state.current.courses = (state.current.courses || []).filter((course) => course.termId !== id);
    state.current.curriculum.termCount = state.current.terms.length;
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function addCourse(termId) {
    if (!state.current) return;
    const id = nextId('course', state.current.courses || []);
    state.current.courses.push({
      id,
      code: '',
      name: 'New course',
      termId,
      credits: 3,
      kind: 'core',
      subjectGroup: 'New course',
      courseOutcomes: [],
      modules: [],
      syllabus: { verified: false, verifiedBy: '', verifiedAt: '', sourceRef: '', notes: '' },
    });
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function removeCourse(id) {
    if (!state.current) return;
    if (!window.confirm('Remove this course and all of its modules?')) return;
    state.current.courses = (state.current.courses || []).filter((course) => course.id !== id);
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function addModule(courseId) {
    const course = findCourse(courseId);
    if (!course) return;
    course.modules = Array.isArray(course.modules) ? course.modules : [];
    const ordinal = course.modules.reduce((max, module) => Math.max(max, Number(module.ordinal) || 0), 0) + 1;
    course.modules.push({
      id: nextId(`${course.id}-m`, course.modules.map((module) => ({ id: module.id }))),
      ordinal,
      name: 'New module',
      hours: 6,
      outcomeIds: [],
      topics: [],
    });
    markDirty();
    renderStructure();
  }

  function removeModule(courseId, moduleId) {
    const course = findCourse(courseId);
    if (!course) return;
    course.modules = (course.modules || []).filter((module) => module.id !== moduleId);
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function addTopic(courseId, moduleId) {
    const module = findModule(findCourse(courseId), moduleId);
    if (!module) return;
    module.topics = Array.isArray(module.topics) ? module.topics : [];
    module.topics.push({ id: nextId(`${moduleId}-t`, module.topics), name: 'New topic', subtopics: [] });
    markDirty();
    renderStructure();
  }

  function removeTopic(courseId, moduleId, topicId) {
    const module = findModule(findCourse(courseId), moduleId);
    if (!module) return;
    module.topics = (module.topics || []).filter((topic) => topic.id !== topicId);
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function addSubtopic(courseId, moduleId, topicId) {
    const topic = findTopic(findModule(findCourse(courseId), moduleId), topicId);
    if (!topic) return;
    topic.subtopics = Array.isArray(topic.subtopics) ? topic.subtopics : [];
    topic.subtopics.push('New subtopic');
    markDirty();
    renderStructure();
  }

  function removeSubtopic(courseId, moduleId, topicId, index) {
    const topic = findTopic(findModule(findCourse(courseId), moduleId), topicId);
    if (!topic || !Array.isArray(topic.subtopics)) return;
    topic.subtopics.splice(index, 1);
    markDirty();
    renderStructure();
    renderCoverage();
  }

  function handleAction(target) {
    const action = target.dataset.action;
    if (!action) return false;
    const { course, module, topic, term } = target.dataset;
    if (action === 'add-term') addTerm();
    else if (action === 'remove-term') removeTerm(term);
    else if (action === 'add-course') addCourse(term);
    else if (action === 'remove-course') removeCourse(course);
    else if (action === 'add-module') addModule(course);
    else if (action === 'remove-module') removeModule(course, module);
    else if (action === 'add-topic') addTopic(course, module);
    else if (action === 'remove-topic') removeTopic(course, module, topic);
    else if (action === 'add-subtopic') addSubtopic(course, module, topic);
    else if (action === 'remove-subtopic') removeSubtopic(course, module, topic, Number(target.dataset.index));
    else return false;
    return true;
  }

  // ── loading ────────────────────────────────────────────────────────────────

  function adoptCurriculum(payload) {
    if (!payload || typeof payload !== 'object' || !payload.curriculum) {
      throw new Error('A curriculum payload needs a "curriculum" object.');
    }
    const courses = Array.isArray(payload.courses) ? payload.courses : [];
    const terms = Array.isArray(payload.terms) ? payload.terms : [];
    state.current = {
      curriculum: { ...payload.curriculum },
      terms,
      courses,
    };
    state.taxonomyDirty = false;
    state.coverage = coverageSummary(state.current);
    // getCurriculum returns the document as `curriculum`, so the optimistic
    // revision travels there; a top-level `revision` is accepted for imports.
    state.revision = Number(payload.revision ?? payload.curriculum.revision) || 0;
    state.validation = { errors: [], warnings: [] };
    state.dirty = false;
    state.selectedId = payload.curriculum.id || '';
    renderOverview();
    renderStructure();
    renderCoverage();
    renderValidation();
    updateButtons();
  }

  async function openCurriculum(curriculumId) {
    if (!curriculumId) return;
    if (state.mode !== 'live') {
      toast('Preview mode shows the repository seed only.');
      return;
    }
    try {
      const payload = await call('getCurriculum', { curriculumId });
      adoptCurriculum(payload);
      state.taxonomy = state.taxonomy || null;
      renderList();
      const status = $('saveStatus');
      if (status) status.textContent = '';
    } catch (error) {
      toast(friendlyError(error));
    }
  }

  async function loadBootstrap(preferredId) {
    try {
      const data = await call('getStudioBootstrap');
      state.role = data.role || '';
      state.email = data.email || '';
      state.curricula = Array.isArray(data.curricula) ? data.curricula : [];
      state.taxonomy = data.taxonomy || state.taxonomy;
      state.publishedTaxonomy = data.publishedTaxonomy || null;
      renderRole();
      renderList();
      const target = preferredId || state.selectedId || (state.curricula[0] && state.curricula[0].id);
      if (target) await openCurriculum(target);
      else {
        state.current = null;
        renderOverview();
        renderStructure();
        renderCoverage();
        renderValidation();
      }
    } catch (error) {
      toast(friendlyError(error));
      if (String(error.code || '').includes('permission-denied')) {
        showAuth('This account does not have an internal content role.');
      }
    }
  }

  // ── saving and publishing ──────────────────────────────────────────────────

  function payloadForSave() {
    if (!state.current) return null;
    const payload = {
      curriculum: state.current.curriculum,
      terms: state.current.terms,
      courses: state.current.courses,
      expectedRevision: state.revision,
    };
    if (state.taxonomy && state.taxonomyDirty) payload.taxonomy = state.taxonomy;
    return payload;
  }

  async function save() {
    if (state.mode !== 'live') {
      toast('Preview mode is read-only. Deploy the Studio functions to save.');
      return;
    }
    if (!state.current || state.busy) return;
    state.busy = true;
    updateButtons();
    const status = $('saveStatus');
    if (status) status.textContent = 'Saving…';
    try {
      const result = await call('saveCurriculum', payloadForSave());
      state.revision = Number(result.revision) || state.revision + 1;
      state.taxonomyDirty = false;
      state.dirty = false;
      state.validation = { errors: [], warnings: result.warnings || [] };
      state.current.curriculum.status = 'draft';
      state.coverage = coverageSummary(state.current);
      toast('Draft saved.');
      await loadBootstrap(state.selectedId);
      if (status) status.textContent = `Saved revision ${state.revision} · ${result.courses} courses.`;
    } catch (error) {
      if (status) status.textContent = '';
      toast(friendlyError(error));
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  async function publish() {
    if (state.mode !== 'live') {
      toast('Preview mode is read-only. Deploy the Studio functions to publish.');
      return;
    }
    if (!state.current || state.busy) return;
    if (state.dirty) {
      toast('Save your changes before publishing.');
      return;
    }
    const id = state.current.curriculum.id;
    if (!window.confirm(`Publish "${id}"? A published version is immutable.`)) return;
    state.busy = true;
    updateButtons();
    const status = $('saveStatus');
    if (status) status.textContent = 'Publishing…';
    try {
      const result = await call('publishCurriculum', { curriculumId: id });
      toast(result.unchanged
        ? 'Nothing changed, so no new version was created.'
        : `Published ${result.visibility} version ${result.version}.`);
      await loadBootstrap(id);
    } catch (error) {
      toast(friendlyError(error));
    } finally {
      state.busy = false;
      if (status) status.textContent = '';
      updateButtons();
    }
  }

  // ── import ─────────────────────────────────────────────────────────────────

  function importText(text) {
    if (state.mode !== 'live') {
      toast('Preview mode is read-only. Open the Studio on the deployed project to import.');
      return Promise.resolve(false);
    }
    let payload;
    try {
      payload = JSON.parse(String(text || ''));
    } catch (error) {
      const status = $('importStatus');
      if (status) status.textContent = `Not valid JSON: ${error.message}`;
      return Promise.resolve(false);
    }
    if (payload && payload.taxonomy) {
      state.taxonomy = payload.taxonomy;
      state.taxonomyDirty = true;
    }
    state.busy = true;
    updateButtons();
    const status = $('importStatus');
    if (status) status.textContent = 'Validating…';
    return call('saveCurriculum', {
      curriculum: payload.curriculum,
      terms: payload.terms,
      courses: payload.courses,
      ...(payload.taxonomy ? { taxonomy: payload.taxonomy } : {}),
    }).then(async (result) => {
      if (status) status.textContent = `Saved ${result.curriculumId} · ${result.courses} courses · revision ${result.revision}.`;
      toast('Curriculum draft imported.');
      await loadBootstrap(result.curriculumId);
      return true;
    }).catch((error) => {
      if (status) status.textContent = friendlyError(error);
      toast(friendlyError(error));
      return false;
    }).finally(() => {
      state.busy = false;
      updateButtons();
    });
  }

  async function importFromFile(file) {
    if (!file) return false;
    const text = await file.text();
    const area = $('importText');
    if (area) area.value = text;
    return importText(text);
  }

  // ── preview mode ───────────────────────────────────────────────────────────

  async function loadPreviewSeed() {
    state.mode = 'preview';
    setBanner(
      'Preview mode — repository seed, not published, not checked',
      'Showing content/btech-cse-model-2024-sem1.json from a local checkout. This is a model B.E. CSE Semester 1 outline, not a university scheme. This page is read-only: saving and publishing happen on the deployed site after signing in.',
      'info'
    );
    showStudio();
    renderRole();
    try {
      const response = await fetch(SEED_PATH, { cache: 'no-store' });
      if (!response.ok) throw new Error(`Could not load ${SEED_PATH} (${response.status}).`);
      const payload = await response.json();
      state.taxonomy = payload.taxonomy || null;
      adoptCurriculum(payload);
      state.curricula = [{
        id: payload.curriculum.id,
        programId: payload.curriculum.programId,
        specializationId: payload.curriculum.specializationId,
        versionLabel: payload.curriculum.versionLabel,
        termCount: (payload.terms || []).length,
        courseCount: (payload.courses || []).length,
        status: 'draft',
        coverage: state.coverage.claim,
      }];
      state.selectedId = payload.curriculum.id;
      renderList();
      renderOverview();
      updateButtons();
    } catch (error) {
      setBanner('Preview could not load', error.message, 'error');
    }
  }

  // ── auth ───────────────────────────────────────────────────────────────────

  function initLive() {
    if (!window.firebase || !window.FIREBASE_CONFIG) {
      setBanner(
        'Firebase is not configured',
        'The Studio needs the Firebase web config and the deployed Studio functions. No content can be read or written from this page without them.',
        'error'
      );
      showAuth('Firebase is not available on this page.');
      return;
    }
    try {
      const app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(window.FIREBASE_CONFIG);
      state.auth = app.auth();
      state.functions = app.functions('asia-south1');
      state.auth.onAuthStateChanged((user) => {
        state.user = user;
        if (!user) {
          state.mode = 'live';
          hideBanner();
          showAuth('');
          renderRole();
          return;
        }
        state.mode = 'live';
        showStudio();
        hideBanner();
        loadBootstrap();
      });
    } catch (error) {
      console.error('Studio Firebase init failed', error);
      setBanner('Firebase could not start', 'Check the web config and network access, then reload.', 'error');
      showAuth('Firebase could not start.');
    }
  }

  async function signIn(event) {
    if (event && event.preventDefault) event.preventDefault();
    const error = $('authError');
    const button = $('signInButton');
    const email = String($('email')?.value || '').trim();
    const password = String($('password')?.value || '');
    if (error) error.textContent = '';
    if (!email || !password) {
      if (error) error.textContent = 'Enter your email and password.';
      return;
    }
    if (!state.auth) {
      if (error) error.textContent = 'Firebase Auth is not available on this page.';
      return;
    }
    if (button) button.disabled = true;
    try {
      await state.auth.signInWithEmailAndPassword(email, password);
    } catch (signInError) {
      const code = String(signInError.code || '');
      if (error) {
        error.textContent = code.includes('invalid-credential') || code.includes('wrong-password') || code.includes('user-not-found')
          ? 'That email and password do not match an internal account.'
          : code.includes('too-many-requests')
            ? 'Too many attempts. Wait a minute and try again.'
            : 'Sign-in failed. Check your connection and try again.';
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function signOut() {
    if (!state.auth) return;
    await state.auth.signOut();
    state.current = null;
    state.curricula = [];
    state.dirty = false;
    showAuth('');
    toast('Signed out.');
  }

  // ── wiring ─────────────────────────────────────────────────────────────────

  function bind() {
    const form = $('signInForm');
    if (form) form.addEventListener('submit', signIn);
    if ($('signOutButton')) $('signOutButton').addEventListener('click', signOut);
    if ($('refreshButton')) $('refreshButton').addEventListener('click', () => loadBootstrap(state.selectedId));
    if ($('saveButton')) $('saveButton').addEventListener('click', save);
    if ($('publishButton')) $('publishButton').addEventListener('click', publish);
    if ($('importButton')) {
      $('importButton').addEventListener('click', () => {
        const area = $('importText');
        importText(area ? area.value : '');
      });
    }
    if ($('importFile')) {
      $('importFile').addEventListener('change', (event) => {
        const file = event.target.files && event.target.files[0];
        importFromFile(file).catch((error) => toast(error.message));
      });
    }

    const list = $('curriculumList');
    if (list) {
      list.addEventListener('click', (event) => {
        const button = event.target.closest ? event.target.closest('[data-curriculum]') : null;
        if (!button) return;
        openCurriculum(button.dataset.curriculum);
      });
    }

    const structure = $('structure');
    if (structure) {
      structure.addEventListener('input', (event) => {
        const target = event.target;
        if (target && target.dataset && target.dataset.path) {
          setPath(target.dataset.path, target.type === 'checkbox' ? target.checked : target.value);
        }
      });
      structure.addEventListener('click', (event) => {
        const target = event.target.closest ? event.target.closest('[data-action]') : null;
        if (target && handleAction(target)) event.preventDefault();
      });
    }
  }

  function boot() {
    bind();
    if (isLocalPreview()) {
      loadPreviewSeed();
      return;
    }
    initLive();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // Exposed for tests and for the inline-free event wiring above.
  window.VriddhiStudio = {
    state,
    boot,
    esc,
    coverageOf,
    coverageSummary,
    renderList,
    renderStructure,
    renderCoverage,
    renderValidation,
    setPath,
    adoptCurriculum,
    importText,
    save,
    publish,
    openCurriculum,
    loadPreviewSeed,
    friendlyError,
    isLocalPreview,
    updateButtons,
  };
})();
