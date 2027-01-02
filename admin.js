// admin.js — owner console.
//
// Everything here is a callable. The page can read no Firestore collection
// directly: staff roles, codes and orders are server-only, because a console
// that can read them from a browser is a console an attacker can read too.
//
// The gate is honest: the page asks `adminOverview`, and if the answer is
// permission-denied it says so. It does not hide an author's controls and hope
// they behave — the server refuses the action either way, and that is the only
// thing that matters when someone edits the DOM.

(function () {
  'use strict';

  const state = {
    auth: null,
    functions: null,
    user: null,
    overview: null,
    busy: false,
    plans: [],
    leads: [],
  };

  const $ = (id) => document.getElementById(id);

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function text(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  function formatPaise(paise) {
    const amount = Number(paise);
    if (!Number.isFinite(amount) || amount <= 0) return 'Free';
    return `₹${(amount / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  }

  function formatWhen(millis) {
    if (!millis) return '—';
    const date = new Date(Number(millis));
    if (Number.isNaN(date.getTime())) return '—';
    return date.toISOString().slice(0, 10);
  }

  /** One code per line: the format a person pastes into a message. */
  function codesToText(codes) {
    if (!Array.isArray(codes)) return '';
    return codes.map((code) => text(code).trim()).filter(Boolean).join('\n');
  }

  function formatMoneyNote(overview) {
    return overview && overview.revenueNote ? overview.revenueNote : '';
  }

  // ── chrome ────────────────────────────────────────────────────────────────

  function setBanner(title, detail, tone) {
    const banner = $('modeBanner');
    if (!banner) return;
    $('modeTitle').textContent = title;
    $('modeDetail').textContent = detail || '';
    banner.dataset.tone = tone || 'info';
    banner.hidden = false;
  }

  function hideBanner() {
    const banner = $('modeBanner');
    if (banner) banner.hidden = true;
  }

  function showGate(message) {
    const gate = $('authGate');
    const main = $('main');
    if (gate) gate.hidden = false;
    if (main) main.hidden = true;
    const error = $('authError');
    if (error) error.textContent = message || '';
  }

  function showConsole() {
    const gate = $('authGate');
    const main = $('main');
    if (gate) gate.hidden = true;
    if (main) main.hidden = false;
  }

  function renderChrome() {
    const chip = $('roleChip');
    if (chip) {
      chip.textContent = state.overview ? 'owner' : 'checking role';
      chip.hidden = false;
    }
    const signOut = $('signOutButton');
    if (signOut) signOut.hidden = !state.user;
  }

  function status(element, message, tone) {
    const target = typeof element === 'string' ? $(element) : element;
    if (!target) return;
    target.textContent = message || '';
    target.dataset.tone = tone || '';
  }

  function friendlyError(error) {
    const code = String((error && (error.code || error.message)) || '');
    if (code.includes('permission-denied')) return 'This account is not an owner.';
    if (code.includes('unauthenticated')) return 'Sign in again to continue.';
    if (code.includes('invalid-argument')) return (error && error.message) || 'That value is not valid.';
    if (code.includes('failed-precondition')) return (error && error.message) || 'That action is not allowed right now.';
    if (code.includes('resource-exhausted')) return 'Too many requests just now. Try again in a minute.';
    if (code.includes('unavailable') || code.includes('internal')) return 'The service is briefly unavailable. Try again.';
    return (error && error.message) || 'Something went wrong.';
  }

  // ── data ──────────────────────────────────────────────────────────────────

  async function call(name, payload) {
    if (!state.functions) throw new Error('The console backend is not available.');
    const response = await state.functions.httpsCallable(name)(payload === undefined ? {} : payload);
    return response && response.data !== undefined ? response.data : response;
  }

  function renderTiles(counts) {
    const map = {
      statStaff: counts.staff,
      statCodes: counts.codes,
      statRedeemed: counts.redeemedCodes,
      statOrders: counts.orders,
      statEntitlements: counts.entitlements,
    };
    for (const [id, value] of Object.entries(map)) {
      const node = $(id);
      if (node) node.textContent = String(Number(value) || 0);
    }
  }

  function formatRupees(paise) {
    const rupees = (Number(paise) || 0) / 100;
    return `₹${rupees.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  }

  /**
   * What actually came in. Gross flatters — a refunded order keeps its amount on
   * the document — so the tiles show net, and the refunded total beside it so the
   * two can be reconciled against the Razorpay dashboard.
   */
  function renderRevenue(revenue) {
    const money = revenue && typeof revenue === 'object' ? revenue : {};
    const map = {
      statRevenueWindow: formatRupees(money.windowNetPaise),
      statRevenueAll: formatRupees(money.allTimeNetPaise),
      statRefunded: formatRupees(money.refundedPaise),
    };
    for (const [id, value] of Object.entries(map)) {
      const node = $(id);
      if (node) node.textContent = value;
    }
    const note = $('revenueNote');
    if (note) {
      const orders = Number(money.allTimeOrders) || 0;
      note.textContent = money.note
        ? `${money.note} ${orders ? `${orders} paid order${orders === 1 ? '' : 's'} all time.` : ''}`.trim()
        : '';
    }
  }

  /**
   * The check that separates "a key is configured" from "a payment can be created".
   * Says test keys out loud: that is the failure that looks like a working shop.
   */
  async function checkBilling() {
    const out = $('billingStatus');
    const button = $('checkBilling');
    if (button) button.disabled = true;
    try {
      const status = await call('billingStatus');
      if (out) {
        const lines = [status.note];
        if (status.readyForRealMoney) {
          lines.push(`Live keys ending ${status.keyIdTail}, webhook secret set, Razorpay answered.`);
        } else if (Array.isArray(status.missing) && status.missing.length) {
          lines.push(`Missing: ${status.missing.join('; ')}.`);
          // Secrets are mounted when the functions are BUILT. A key saved after
          // this revision started is not in this process, which is exactly the
          // "but I set them already" trap: say so instead of repeating the check.
          if (status.runningSinceMs) {
            const runningSince = new Date(status.runningSinceMs).toLocaleString();
            lines.push(`This code has been running since ${runningSince}. If the keys were set after that, redeploy the functions — a saved secret only reaches the code on the next deploy.`);
          }
        }
        out.textContent = lines.filter(Boolean).join(' ');
      }
    } catch (error) {
      if (out) out.textContent = 'Could not read the payment settings just now.';
    } finally {
      if (button) button.disabled = false;
    }
  }

  /**
   * Demand, not guesses. The storefront writes one document per distinct ask, so
   * this table is the content roadmap in the order students actually want it.
   */
  function renderRequests(payload) {
    const body = $('requestRows');
    const note = $('requestsNote');
    const rows = payload && Array.isArray(payload.requests) ? payload.requests : [];
    if (note) note.textContent = payload && payload.note ? payload.note : '';
    if (!body) return;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="6" class="muted">Nothing asked yet. A row appears the moment a learner searches for a lesson that does not exist.</td></tr>';
      return;
    }
    body.innerHTML = rows.map((row) => {
      const added = row.status === 'added';
      const next = added ? 'open' : 'added';
      return `
        <tr>
          <td>${esc(row.topic)}</td>
          <td>${esc(row.subject) || '—'}</td>
          <td>${esc(row.programme) || '—'}</td>
          <td>${Number(row.count) || 0}</td>
          <td>${esc(row.status) || 'open'}</td>
          <td><button class="ghost" type="button" data-request="${esc(row.key)}" data-status="${next}">${added ? 'Reopen' : 'Mark added'}</button></td>
        </tr>`;
    }).join('');
  }

  async function loadRequests() {
    try {
      renderRequests(await call('listLessonRequests'));
    } catch (error) {
      status('requestsNote', friendlyError(error), 'error');
    }
  }

  async function markRequest(button) {
    if (!button) return;
    button.disabled = true;
    try {
      await call('setLessonRequestStatus', { key: button.dataset.request, status: button.dataset.status });
      await loadRequests();
    } catch (error) {
      status('requestsNote', friendlyError(error), 'error');
      button.disabled = false;
    }
  }

  function renderOrders(overview) {
    const body = $('orderRows');
    if (!body) return;
    const orders = Array.isArray(overview.recentOrders) ? overview.recentOrders : [];
    if (!orders.length) {
      body.innerHTML = '<tr><td colspan="5" class="muted">No orders yet. The storefront has not taken a payment.</td></tr>';
    } else {
      body.innerHTML = orders.map((order) => `
        <tr>
          <td>${esc(formatWhen(order.createdAt))}</td>
          <td class="mono">${esc(order.email || '—')}</td>
          <td>${esc(order.planId || '—')}</td>
          <td>${esc(formatPaise(order.amountPaise))}</td>
          <td>${esc(order.status || '—')}</td>
        </tr>`).join('');
    }
    const note = $('ordersNote');
    if (note) note.textContent = formatMoneyNote(overview) || 'The ten most recent orders.';
  }

  function renderPlans(overview) {
    const body = $('planRows');
    if (!body) return;
    const plans = Array.isArray(overview.plans) ? overview.plans : [];
    state.plans = plans;
    body.innerHTML = plans.map((plan) => {
      if (plan.id === 'free') {
        return `<tr>
          <td>${esc(plan.name)}</td>
          <td>Free</td>
          <td>Forever</td>
          <td class="muted">not purchasable</td>
        </tr>`;
      }
      const rupees = Math.round(Number(plan.pricePaise || 0) / 100);
      return `<tr>
        <td>
          <input id="name-${esc(plan.id)}" type="text" maxlength="40" value="${esc(plan.name)}" aria-label="${esc(plan.id)} plan name">
          <div class="muted">${esc(plan.scope)} · ${esc(plan.id)}</div>
        </td>
        <td><input id="price-${esc(plan.id)}" type="number" min="1" max="100000" step="1" value="${rupees}" aria-label="${esc(plan.name)} price in rupees"></td>
        <td><input id="days-${esc(plan.id)}" type="number" min="1" max="3650" step="1" value="${esc(plan.durationDays)}" aria-label="${esc(plan.name)} duration in days"></td>
        <td>${plan.custom ? '<span class="chip">custom</span>' : '<span class="muted">default</span>'}</td>
      </tr>`;
    }).join('');
    const note = $('pricingNote');
    if (overview.planOverridesError) {
      // A stored override the server can no longer validate must not hide the
      // table: the defaults are shown, and saving rewrites the doc cleanly.
      if (note) note.textContent = `${overview.planOverridesError} Showing the default prices — save to replace them.`;
      return;
    }
    if (note && overview.planOverridesUpdatedAtMs) {
      note.textContent = `Last saved ${new Date(overview.planOverridesUpdatedAtMs).toLocaleString()}.`;
    }
  }

  async function savePlanOverrides(event) {
    event.preventDefault();
    const note = $('pricingNote');
    if (note) note.textContent = '';
    const plans = Array.isArray(state.plans) ? state.plans : [];
    const overrides = {};
    for (const plan of plans) {
      if (plan.id === 'free') continue;
      const priceInput = $(`price-${plan.id}`);
      const daysInput = $(`days-${plan.id}`);
      const rupees = Number(priceInput && priceInput.value);
      const days = Number(daysInput && daysInput.value);
      if (!Number.isFinite(rupees) || rupees < 1 || rupees > 100000) {
        if (note) note.textContent = `Enter a valid price for ${plan.name} (₹1 to ₹1,00,000).`;
        return;
      }
      if (!Number.isFinite(days) || days < 1 || days > 3650) {
        if (note) note.textContent = `Enter a valid duration for ${plan.name} (1 to 3650 days).`;
        return;
      }
      // The name is copy, so it travels with the price but changes nothing else:
      // the plan id, its scope and every stored order stay exactly as they are.
      const nameInput = $(`name-${plan.id}`);
      const name = String((nameInput && nameInput.value) || '').replace(/\s+/g, ' ').trim();
      if (nameInput && (name.length < 2 || name.length > 40)) {
        if (note) note.textContent = `Give ${plan.id} a name of 2 to 40 characters.`;
        return;
      }
      overrides[plan.id] = {
        pricePaise: Math.round(rupees * 100),
        durationDays: Math.round(days),
        ...(name && name !== plan.name ? { name } : {}),
      };
    }
    try {
      await call('setPlanOverrides', { overrides });
      if (note) note.textContent = 'Prices and names saved — the storefront shows them on its next page load.';
      await loadOverview();
    } catch (error) {
      if (note) note.textContent = friendlyError(error);
    }
  }

  // ── leads: signup profiles as a calling sheet ──────────────────────────────

  function csvCell(value) {
    const raw = String(value ?? '');
    return /[",\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
  }

  function renderLeads(payload) {
    const rows = $('leadRows');
    const note = $('leadsNote');
    const download = $('downloadLeads');
    const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
    state.leads = profiles;
    if (rows) {
      rows.innerHTML = profiles.length
        ? profiles.slice(0, 8).map((lead) => `
          <tr>
            <td>${esc(lead.email || '—')}</td>
            <td class="mono">${esc(lead.phone || '—')}</td>
            <td>${esc(lead.programme || '—')}</td>
            <td>${esc(lead.college || '—')}</td>
            <td>${esc(lead.branch || '—')}</td>
            <td>${esc(String(lead.semester || '—'))}</td>
            <td>${lead.profileComplete ? '<span class="chip">complete</span>' : '<span class="muted">no details yet</span>'}</td>
            <td class="muted">${lead.createdAtMs ? new Date(lead.createdAtMs).toLocaleDateString() : '—'}</td>
          </tr>`).join('')
        : `<tr><td colspan="8" class="muted">No accounts yet. Every account gets a row the first time it signs in, and the signup form fills in the phone, college, branch and semester. If accounts exist in Firebase and this is empty, press <b>Import existing accounts</b>.</td></tr>`;
    }
    const withProfile = Number(payload && payload.withProfile);
    if (note) note.textContent = profiles.length
      ? `${profiles.length} account${profiles.length === 1 ? '' : 's'}, ${Number.isFinite(withProfile) ? withProfile : profiles.filter((lead) => lead.profileComplete).length} with a full profile${payload.truncated ? ' (capped at 200)' : ''} — showing the 8 newest here; the CSV has them all.`
      : 'No accounts yet.';
    if (download) download.hidden = profiles.length === 0;
  }

  async function loadLeads() {
    const note = $('leadsNote');
    if (note) note.textContent = 'Loading…';
    try {
      renderLeads(await call('listLearnerProfiles'));
    } catch (error) {
      if (note) note.textContent = friendlyError(error);
    }
  }

  /**
   * Accounts created before the lead row existed — every Google sign-in and every
   * test signup — are invisible to a collection nobody wrote to. This reads them
   * from Firebase Auth once and writes the missing rows; it never touches a
   * profile a student already completed.
   */
  async function importLeads() {
    const note = $('leadsNote');
    const button = $('importLeads');
    if (note) note.textContent = 'Reading the account list…';
    if (button) button.disabled = true;
    try {
      const result = await call('importExistingLeads');
      const parts = [`${result.created} account${result.created === 1 ? '' : 's'} added`];
      if (result.existingKept) parts.push(`${result.existingKept} already had a profile and were kept`);
      if (result.truncated || result.moreAccounts) parts.push('more accounts remain — press again');
      if (note) note.textContent = `${parts.join(' · ')}.`;
      await loadLeads();
    } catch (error) {
      if (note) note.textContent = friendlyError(error);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function downloadLeadsCsv() {
    const profiles = Array.isArray(state.leads) ? state.leads : [];
    if (!profiles.length) return;
    const header = ['email', 'name', 'phone', 'programme', 'degree', 'college', 'branch', 'semester', 'joined', 'uid'];
    const lines = [header.join(',')];
    for (const lead of profiles) {
      lines.push([
        csvCell(lead.email),
        csvCell(lead.name),
        csvCell(String(lead.phone || '').replace(/[^0-9]/g, '')),
        csvCell(lead.programme),
        csvCell(lead.degree),
        csvCell(lead.college),
        csvCell(lead.branch),
        csvCell(lead.semester || ''),
        csvCell(lead.createdAtMs ? new Date(lead.createdAtMs).toISOString().slice(0, 10) : ''),
        csvCell(lead.uid),
      ].join(','));
    }
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `vriddhi-leads-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderStaff(payload) {
    const body = $('staffRows');
    if (!body) return;
    const staff = Array.isArray(payload.staff) ? payload.staff : [];
    if (!staff.length) {
      body.innerHTML = '<tr><td colspan="3" class="muted">No staff accounts yet. Add the owner UID first.</td></tr>';
    } else {
      body.innerHTML = staff.map((member) => `
        <tr>
          <td class="mono">${esc(member.uid)}</td>
          <td>${esc(member.role || '—')}</td>
          <td class="muted">${esc(member.note || '')}</td>
        </tr>`).join('');
    }
    const truncated = $('staffTruncated');
    if (truncated) truncated.hidden = !payload.truncated;
  }

  function renderCodes(payload) {
    const body = $('codeRows');
    if (!body) return;
    const codes = Array.isArray(payload.codes) ? payload.codes : [];
    if (!codes.length) {
      body.innerHTML = '<tr><td colspan="4" class="muted">No codes issued yet.</td></tr>';
    } else {
      body.innerHTML = codes.map((code) => `
        <tr>
          <td>${esc(code.batch || '—')}</td>
          <td>${esc(code.planId || '—')}</td>
          <td>${esc(code.subject || code.programme || '—')}</td>
          <td>${code.redeemed ? 'redeemed' : 'unused'}</td>
        </tr>`).join('');
    }
    const note = $('codesNote');
    if (note) note.textContent = payload.note || '';
  }

  async function loadOverview() {
    const overview = await call('adminOverview');
    state.overview = overview;
    renderTiles(overview.counts || {});
    renderRevenue(overview.revenue);
    renderOrders(overview);
    renderPlans(overview);
    renderChrome();
  }

  async function loadStaff() {
    const payload = await call('adminListStaff');
    renderStaff(payload);
  }

  async function loadCodes() {
    const payload = await call('adminListCodes');
    renderCodes(payload);
  }

  // ── AI agent queue & publish gate ─────────────────────────────────────────

  function statusChip(job) {
    if (job.status === 'done') return job.cached ? 'done (cached)' : 'done';
    if (job.status === 'running') return 'running';
    if (job.status === 'failed') return 'failed';
    return job.attempts > 0 ? 'retrying' : 'queued';
  }

  function agentAction(job) {
    if (job.status !== 'done' || !job.lessonId) return '';
    if (job.type === 'storyboard') {
      return `<button class="ghost" type="button" data-apply="storyboard" data-job="${esc(job.id)}">Apply to draft</button>`;
    }
    if (job.type === 'mcqs') {
      return `<button class="ghost" type="button" data-apply="practice" data-job="${esc(job.id)}" data-lesson="${esc(job.lessonId)}">Apply to practice bank</button>`;
    }
    return '';
  }

  function renderAgentJobs(payload) {
    const body = $('agentRows');
    if (!body) return;
    const jobs = Array.isArray(payload && payload.jobs) ? payload.jobs : [];
    if (!jobs.length) {
      body.innerHTML = '<tr><td colspan="6">No agent jobs yet. Queue one for a saved lesson above.</td></tr>';
    } else {
      body.innerHTML = jobs.map((job) => `
        <tr>
          <td>${formatWhen(job.queuedAtMs)}</td>
          <td>${esc(job.type || '—')}${job.questionCount ? ` · ${job.questionCount}Q` : ''}</td>
          <td>${esc(job.topic || '—')}</td>
          <td>${esc(statusChip(job))}${job.error ? `<span class="note"> — ${esc(job.error)}</span>` : ''}</td>
          <td>${Number(job.attempts) || 0}/${Number(job.maxAttempts) || 4}</td>
          <td>${agentAction(job)}</td>
        </tr>`).join('');
    }
    const note = $('agentTruncated');
    if (note) note.hidden = jobs.length < 25;
  }

  async function loadAgentQueue() {
    const payload = await call('getAgentJobs');
    renderAgentJobs(payload);
  }

  async function loadPublishGate() {
    const payload = await call('getPublishReviewGate');
    const toggle = $('publishGateToggle');
    if (toggle) toggle.value = payload && payload.requireReview ? 'on' : 'off';
    return payload;
  }

  async function savePublishGate(event) {
    if (event && event.preventDefault) event.preventDefault();
    const toggle = $('publishGateToggle');
    const requireReview = Boolean(toggle && toggle.value === 'on');
    if (!requireReview) {
      const sure = window.confirm('Publish lessons without a second reviewer? Each lesson still passes the automated content checks, but no other person reviews it.');
      if (!sure) return;
    }
    const button = $('gateSave');
    state.busy = true;
    if (button) button.disabled = true;
    status('gateStatus', 'Saving…');
    try {
      const result = await call('setPublishReviewGate', { requireReview, note: 'set from owner console' });
      status('gateStatus', result.requireReview
        ? 'Saved: a second reviewer must approve drafts before publishing.'
        : 'Saved: owners can publish complete drafts directly.');
    } catch (error) {
      status('gateStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  /**
   * Retract or restore one lesson. The owner pastes what they have — a lesson id
   * or a slug — because there is no catalogue picker here on purpose: listing
   * 5,000 lessons in the console would cost a full index read for a control used
   * once a month.
   */
  async function changeLessonStatus(nextStatus, event) {
    if (event && event.preventDefault) event.preventDefault();
    const target = text($('retractLesson') && $('retractLesson').value).trim();
    const reason = text($('retractReason') && $('retractReason').value).trim();
    if (!target) {
      status('retractStatus', 'Paste the lesson id or its slug first.', 'error');
      return;
    }
    if (nextStatus === 'archived') {
      const sure = window.confirm('Take this lesson off the shelf? Learners lose access to it immediately; their plans are unchanged.');
      if (!sure) return;
    }
    const retractButton = $('retractSubmit');
    const restoreButton = $('restoreSubmit');
    state.busy = true;
    if (retractButton) retractButton.disabled = true;
    if (restoreButton) restoreButton.disabled = true;
    status('retractStatus', nextStatus === 'archived' ? 'Retracting…' : 'Restoring…');
    try {
      // The server resolves the id first and falls back to the slug, so the owner
      // can paste either without telling the console which one it is.
      const payload = { lessonId: target, slug: target, ...(reason ? { reason } : {}) };
      const callable = nextStatus === 'archived' ? 'unpublishLesson' : 'restoreLesson';
      const result = await call(callable, payload);
      status('retractStatus', result.changed === false
        ? `That lesson is already ${result.status}.`
        : nextStatus === 'archived'
          ? `Retracted ${result.lessonId || target}. Its URL stays reserved; restore it any time.`
          : `Restored ${result.lessonId || target}. It is back on the shelf.`);
    } catch (error) {
      status('retractStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (retractButton) retractButton.disabled = false;
      if (restoreButton) restoreButton.disabled = false;
    }
  }

  /**
   * Record a refund: the order becomes `refunded` and the access it granted is
   * removed in the same transaction. The money moves in Razorpay — this console
   * cannot and should not be able to — so the message says so instead of implying
   * the learner has been paid.
   */
  async function refundOrder(event) {
    if (event && event.preventDefault) event.preventDefault();
    const orderId = text($('refundOrderId') && $('refundOrderId').value).trim();
    const reason = text($('refundReason') && $('refundReason').value).trim();
    if (!orderId) {
      status('refundStatus', 'Paste the order id first — it is in the orders list above.', 'error');
      return;
    }
    const sure = window.confirm('Record this refund and take back the access it paid for? Refund the money itself in the Razorpay dashboard.');
    if (!sure) return;

    const button = $('refundSubmit');
    state.busy = true;
    if (button) button.disabled = true;
    status('refundStatus', 'Recording…');
    try {
      const result = await call('refundOrder', { orderId, ...(reason ? { reason } : {}) });
      if (result.changed === false) {
        status('refundStatus', `Order ${orderId} was already refunded. Nothing changed.`);
      } else {
        const shared = Number(result.sharedPasses) || 0;
        status('refundStatus', `Order ${orderId} marked refunded (₹${(Number(result.amountPaise) || 0) / 100}). `
          + `${result.removedPasses} pass${result.removedPasses === 1 ? '' : 'es'} removed`
          + (shared ? `; ${shared} kept because another order also paid for it — check that one by hand.` : '.')
          + ' Now refund the money in the Razorpay dashboard.');
      }
      await loadOverview();
    } catch (error) {
      status('refundStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  async function queueAgentJob(event) {
    if (event && event.preventDefault) event.preventDefault();
    const lessonId = text($('agentLessonId') && $('agentLessonId').value).trim();
    const type = text($('agentType') && $('agentType').value).trim() || 'storyboard';
    if (!lessonId) {
      status('agentStatus', 'Paste the internal lesson ID first (it is in the builder URL when the draft is open).', 'error');
      return;
    }
    const button = $('agentQueue');
    state.busy = true;
    if (button) button.disabled = true;
    status('agentStatus', 'Queueing…');
    try {
      const result = await call('enqueueAgentJob', { lessonId, type });
      if (result.deduped) {
        status('agentStatus', `This exact job already exists (${result.status}). It was not queued twice.`);
      } else {
        status('agentStatus', 'Queued. The agent drafts in the background; refresh the queue to follow progress.');
      }
      await loadAgentQueue();
    } catch (error) {
      status('agentStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  async function applyAgentAction(target) {
    if (!target) return;
    const action = target.getAttribute('data-apply');
    const jobId = target.getAttribute('data-job') || '';
    if (!jobId) return;
    if (action === 'storyboard') {
      target.disabled = true;
      try {
        const result = await call('applyAgentStoryboard', { jobId });
        status('agentStatus', `Storyboard applied to draft ${result.lessonId}. Review every scene, then publish.`);
        await loadAgentQueue();
      } catch (error) {
        status('agentStatus', friendlyError(error), 'error');
      } finally {
        target.disabled = false;
      }
      return;
    }
    if (action === 'practice') {
      const catalogLessonId = target.getAttribute('data-lesson') || '';
      if (!window.confirm(`Overwrite the practice bank for published lesson ${catalogLessonId} with this agent draft?`)) return;
      target.disabled = true;
      try {
        const result = await call('applyAgentPracticeBank', { jobId, catalogLessonId });
        status('agentStatus', `Practice bank saved: ${result.stored} questions for ${result.lessonId}.`);
        await loadAgentQueue();
      } catch (error) {
        status('agentStatus', friendlyError(error), 'error');
      } finally {
        target.disabled = false;
      }
    }
  }

  async function loadConsole() {
    showConsole();
    try {
      await loadOverview();
      await Promise.all([loadStaff(), loadCodes()]);
      await loadRequests();
      await Promise.all([loadAgentQueue(), loadPublishGate()]).catch((error) => {
        status('agentStatus', friendlyError(error), 'error');
      });
      hideBanner();
    } catch (error) {
      if (String(error && error.code).includes('permission-denied')) {
        setBanner(
          'Owner access required',
          'This account signed in successfully but does not have the owner role. Ask an owner to give it one in the workspace allow-list.',
          'error'
        );
        showGate('Signed in, but not as an owner.');
        return;
      }
      setBanner('The console could not load', friendlyError(error), 'error');
    }
  }

  // ── actions ───────────────────────────────────────────────────────────────

  async function saveStaffRole(event) {
    if (event && event.preventDefault) event.preventDefault();
    const button = $('staffSave');
    const uid = text($('staffUid') && $('staffUid').value).trim();
    const role = text($('staffRole') && $('staffRole').value).trim();
    const note = text($('staffNote') && $('staffNote').value).trim();

    if (!uid) {
      status('staffStatus', 'Paste the account UID first.', 'error');
      return;
    }
    if (role === 'none' && !window.confirm(`Remove staff access for ${uid}? This takes effect immediately.`)) {
      return;
    }

    state.busy = true;
    if (button) button.disabled = true;
    status('staffStatus', 'Saving…');
    try {
      const result = await call('adminSetStaffRole', { uid, role, note });
      const verb = result.role === 'none' ? 'removed access for' : `set ${result.role} for`;
      status('staffStatus', `Saved: ${verb} ${result.uid}.`);
      const uidField = $('staffUid');
      if (uidField) uidField.value = '';
      const noteField = $('staffNote');
      if (noteField) noteField.value = '';
      await Promise.all([loadStaff(), loadOverview()]);
    } catch (error) {
      status('staffStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  async function issueCodes(event) {
    if (event && event.preventDefault) event.preventDefault();
    const button = $('codeIssue');
    const planId = text($('codePlan') && $('codePlan').value);
    const count = Number(text($('codeCount') && $('codeCount').value) || 0);
    const payload = {
      planId,
      count: Number.isFinite(count) ? count : 0,
      batch: text($('codeBatch') && $('codeBatch').value).trim(),
      programme: text($('codeProgramme') && $('codeProgramme').value).trim(),
      subject: text($('codeSubject') && $('codeSubject').value).trim(),
      semester: text($('codeSemester') && $('codeSemester').value).trim(),
    };

    if (!payload.batch) payload.batch = 'launch';
    if (planId === 'subject_pass' && !payload.subject) {
      status('codeStatus', 'A Subject Pass batch needs the subject it unlocks.', 'error');
      return;
    }
    if (planId === 'semester' && !payload.programme) {
      status('codeStatus', 'A Semester batch needs the programme it unlocks.', 'error');
      return;
    }

    state.busy = true;
    if (button) button.disabled = true;
    status('codeStatus', 'Issuing…');
    try {
      const result = await call('createAccessCodes', payload);
      const codes = Array.isArray(result.codes) ? result.codes : [];
      const box = $('issuedCodes');
      if (box) {
        box.textContent = codesToText(codes);
        box.hidden = codes.length === 0;
      }
      const actions = $('codeActions');
      if (actions) actions.hidden = codes.length === 0;
      status('codeStatus', `Issued ${codes.length} ${planId} code(s), batch “${result.batch}”. Copy them now — only a hash is stored.`);
      await Promise.all([loadCodes(), loadOverview()]);
    } catch (error) {
      status('codeStatus', friendlyError(error), 'error');
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  async function copyCodes() {
    const box = $('issuedCodes');
    if (!box) return;
    const value = box.textContent || '';
    if (!value.trim()) return;
    try {
      await navigator.clipboard.writeText(value);
      status('codeStatus', 'Codes copied to the clipboard.');
    } catch (_) {
      status('codeStatus', 'Copy failed. Select the codes and copy them by hand.', 'error');
    }
  }

  // ── auth ──────────────────────────────────────────────────────────────────

  async function signIn(event) {
    if (event && event.preventDefault) event.preventDefault();
    const error = $('authError');
    const button = $('signInButton');
    const email = text($('email') && $('email').value).trim();
    const password = text($('password') && $('password').value);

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
          ? 'That email and password do not match an account.'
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
    state.user = null;
    state.overview = null;
    showGate('');
    renderChrome();
  }

  function initLive() {
    if (!window.firebase || !window.FIREBASE_CONFIG) {
      setBanner(
        'Firebase is not configured',
        'This page needs the web config and the deployed admin functions. No access data can be read without them.',
        'error'
      );
      showGate('Firebase is not available on this page.');
      return;
    }
    try {
      const app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(window.FIREBASE_CONFIG);
      state.auth = app.auth();
      state.functions = app.functions('asia-south1');
      state.auth.onAuthStateChanged((user) => {
        state.user = user;
        if (!user) {
          showGate('');
          renderChrome();
          return;
        }
        loadConsole();
      });
    } catch (error) {
      console.error('Admin Firebase init failed', error);
      setBanner('Firebase could not start', 'Check the web config and network access, then reload.', 'error');
      showGate('Firebase could not start.');
    }
  }

  function bind() {
    const billing = $('checkBilling');
    if (billing) billing.addEventListener('click', checkBilling);
    const importLeadsButton = $('importLeads');
    if (importLeadsButton) importLeadsButton.addEventListener('click', importLeads);
    const refreshRequests = $('refreshRequests');
    if (refreshRequests) refreshRequests.addEventListener('click', loadRequests);
    const requestRows = $('requestRows');
    if (requestRows) {
      requestRows.addEventListener('click', (event) => {
        const button = event.target && event.target.closest ? event.target.closest('button[data-request]') : null;
        if (button) markRequest(button);
      });
    }
    const form = $('signInForm');
    if (form) form.addEventListener('submit', signIn);
    const out = $('signOutButton');
    if (out) out.addEventListener('click', signOut);
    const staffForm = $('staffForm');
    if (staffForm) staffForm.addEventListener('submit', saveStaffRole);
    const codeForm = $('codeForm');
    if (codeForm) codeForm.addEventListener('submit', issueCodes);
    const copy = $('copyCodes');
    if (copy) copy.addEventListener('click', copyCodes);
    const refresh = $('refreshStaff');
    if (refresh) {
      refresh.addEventListener('click', async () => {
        try { await loadStaff(); } catch (error) { status('staffStatus', friendlyError(error), 'error'); }
      });
    }
    const agentForm = $('agentForm');
    if (agentForm) agentForm.addEventListener('submit', queueAgentJob);
    const refreshAgent = $('refreshAgent');
    if (refreshAgent) {
      refreshAgent.addEventListener('click', async () => {
        try { await loadAgentQueue(); } catch (error) { status('agentStatus', friendlyError(error), 'error'); }
      });
    }
    const gateForm = $('gateForm');
    if (gateForm) gateForm.addEventListener('submit', savePublishGate);
    const refundForm = $('refundForm');
    if (refundForm) refundForm.addEventListener('submit', refundOrder);
    const retractForm = $('retractForm');
    if (retractForm) retractForm.addEventListener('submit', (event) => changeLessonStatus('archived', event));
    const restoreButton = $('restoreSubmit');
    if (restoreButton) restoreButton.addEventListener('click', (event) => changeLessonStatus('published', event));
    const pricingForm = $('pricingForm');
    if (pricingForm) pricingForm.addEventListener('submit', savePlanOverrides);
    const loadLeadsButton = $('loadLeads');
    if (loadLeadsButton) loadLeadsButton.addEventListener('click', loadLeads);
    const downloadLeadsButton = $('downloadLeads');
    if (downloadLeadsButton) downloadLeadsButton.addEventListener('click', downloadLeadsCsv);
    const agentRows = $('agentRows');
    if (agentRows) {
      agentRows.addEventListener('click', (event) => {
        const target = event.target && typeof event.target.closest === 'function'
          ? event.target.closest('[data-apply]')
          : null;
        if (target) applyAgentAction(target);
      });
    }
  }

  function boot() {
    bind();
    initLive();
  }

  const api = {
    state,
    esc,
    formatPaise,
    formatWhen,
    codesToText,
    friendlyError,
    renderTiles,
    renderStaff,
    renderCodes,
    renderOrders,
    renderPlans,
    renderAgentJobs,
    savePublishGate,
    changeLessonStatus,
    refundOrder,
    checkBilling,
    renderRevenue,
    loadRequests,
    renderRequests,
    queueAgentJob,
    saveStaffRole,
    issueCodes,
    boot,
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }

  if (typeof window !== 'undefined') window.VriddhiAdmin = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
