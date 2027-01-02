// account.js — the learner's own page.
//
// It reads only what a learner is allowed to read about themselves:
// `getMyEntitlement` (plan) and `getMyProgress` (practice record). Both are
// callables that check the caller's identity server-side; this page never reads
// Firestore directly, so a tampered client cannot see anyone else's data.
//
// Redeeming a code goes through `redeemAccessCode`, which is the only path that
// can grant a plan. The page cannot grant anything by itself.

(function () {
  'use strict';

  const state = {
    auth: null,
    functions: null,
    user: null,
    entitlement: null,
    progress: null,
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

  /** "Semester · 42 days left" — the sentence a learner actually needs. */
  function planSentence(account) {
    if (!account) return 'Loading your plan…';
    const name = text(account.planName) || 'Free';
    const days = Number(account.daysRemaining);
    if (!Number.isFinite(days) || days <= 0) {
      return account.planId && account.planId !== 'free'
        ? `${name} · expired`
        : `${name} · 3 lessons a month`;
    }
    return `${name} · ${days} day${days === 1 ? '' : 's'} left`;
  }

  function scopeSentence(account) {
    if (!account) return '';
    const scope = account.scope || {};
    const parts = [];
    if (scope.programme) parts.push(text(scope.programme));
    if (scope.semester) parts.push(`semester ${text(scope.semester)}`);
    if (scope.subject) parts.push(text(scope.subject));
    if (parts.length) return `Unlocks ${parts.join(' · ')}`;
    if (account.planId && account.planId !== 'free') return 'Unlocks the whole catalogue';
    return 'Free lessons need no plan. Your plan starts when you buy or redeem one.';
  }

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

  function showAccount() {
    const gate = $('authGate');
    const main = $('main');
    if (gate) gate.hidden = true;
    if (main) main.hidden = false;
  }

  function status(message, tone) {
    const target = $('redeemStatus');
    if (!target) return;
    target.textContent = message || '';
    target.dataset.tone = tone || '';
  }

  function friendlyError(error) {
    const code = String((error && (error.code || error.message)) || '');
    if (code.includes('not-found')) return 'That code is not valid. Check the spelling and try again.';
    if (code.includes('already-exists')) return 'That code has already been redeemed.';
    if (code.includes('failed-precondition')) return (error && error.message) || 'That code cannot be redeemed right now.';
    if (code.includes('invalid-argument')) return (error && error.message) || 'That does not look like a code.';
    if (code.includes('unauthenticated')) return 'Sign in again to redeem a code.';
    if (code.includes('resource-exhausted')) return 'Too many attempts. Wait a minute and try again.';
    if (code.includes('unavailable') || code.includes('internal')) return 'The service is briefly unavailable. Try again shortly.';
    return (error && error.message) || 'Something went wrong.';
  }

  async function call(name, payload) {
    if (!state.functions) throw new Error('The account backend is not available.');
    const response = await state.functions.httpsCallable(name)(payload === undefined ? {} : payload);
    return response && response.data !== undefined ? response.data : response;
  }

  function renderPlan(account) {
    const name = $('planName');
    if (name) name.textContent = planSentence(account);
    const meta = $('planMeta');
    if (meta) meta.textContent = scopeSentence(account);

    const cta = $('planCta');
    if (cta) {
      const free = !account || !account.planId || account.planId === 'free';
      cta.textContent = free ? 'See plans' : 'Compare plans';
      cta.setAttribute('href', './prep.html#plans');
    }
  }

  function renderProgress(progress) {
    const practised = Number(progress && progress.lessonsPractised) || 0;
    const mastered = Number(progress && progress.lessonsMastered) || 0;
    const subjects = Array.isArray(progress && progress.subjects) ? progress.subjects : [];

    const set = (id, value) => { const node = $(id); if (node) node.textContent = String(value); };
    set('statPractised', practised);
    set('statMastered', mastered);
    set('statSubjects', subjects.length);

    const body = $('subjectRows');
    if (body) {
      if (!subjects.length) {
        body.innerHTML = '<tr><td colspan="4" class="muted">No practice yet. Open any free lesson and answer a few questions.</td></tr>';
      } else {
        body.innerHTML = subjects.map((row) => `
          <tr>
            <td>${esc(row.subject)}</td>
            <td>${esc(row.lessons)}</td>
            <td>${esc(row.mastery)}%</td>
            <td>${esc(row.bestScore)}%</td>
          </tr>`).join('');
      }
    }

    const note = $('progressNote');
    if (note) {
      if (progress && progress.truncated) {
        note.textContent = 'Showing your most recent practice; totals above cover everything recorded.';
        note.hidden = false;
      } else {
        note.hidden = true;
      }
    }
  }

  async function loadAccount() {
    showAccount();
    try {
      const [entitlement, progress] = await Promise.all([
        call('getMyEntitlement'),
        call('getMyProgress'),
      ]);
      state.entitlement = entitlement;
      state.progress = progress;
      renderPlan(entitlement);
      renderProgress(progress);
      hideBanner();
    } catch (error) {
      setBanner('Your account could not load', friendlyError(error), 'error');
    }
  }

  async function redeem(event) {
    if (event && event.preventDefault) event.preventDefault();
    const button = $('redeemButton');
    const input = $('codeInput');
    const code = text(input && input.value).trim();

    if (!code) {
      status('Enter the code from your college first.', 'error');
      return;
    }
    if (button) button.disabled = true;
    status('Redeeming…');
    try {
      const result = await call('redeemAccessCode', { code });
      const planName = text(result && (result.planName || result.planId)) || 'your plan';
      status(`Done — ${planName} is active. ${text(result && result.message)}`.trim());
      if (input) input.value = '';
      await loadAccount();
    } catch (error) {
      status(friendlyError(error), 'error');
    } finally {
      if (button) button.disabled = false;
    }
  }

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
    // Back to the public landing page, same as signing out of the app.
    window.location.href = './index.html';
  }

  function initLive() {
    if (!window.firebase || !window.FIREBASE_CONFIG) {
      setBanner('Firebase is not configured', 'This page needs the web config and the deployed account functions.', 'error');
      showGate('Firebase is not available on this page.');
      return;
    }
    try {
      const app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(window.FIREBASE_CONFIG);
      state.auth = app.auth();
      state.functions = app.functions('asia-south1');
      state.auth.onAuthStateChanged((user) => {
        state.user = user;
        const out = $('signOutButton');
        if (out) out.hidden = !user;
        renderVerifyBanner(user);
        if (!user) {
          showGate('');
          return;
        }
        loadAccount();
      });
    } catch (error) {
      console.error('Account Firebase init failed', error);
      setBanner('Firebase could not start', 'Check the web config and network access, then reload.', 'error');
      showGate('Firebase could not start.');
    }
  }

  /**
   * The unlimited-free exemption on the server needs a VERIFIED address: an
   * unverified email is a claim anyone can make by registering it. So the page has
   * to say so, and offer the resend — otherwise a comp account silently drops to
   * three lessons a month with no way to fix it.
   */
  function renderVerifyBanner(user) {
    const banner = $('verifyBanner');
    if (!banner) return;
    banner.hidden = !user || user.emailVerified !== false;
  }

  async function resendVerification() {
    const button = $('verifyResend');
    const detail = $('verifyDetail');
    const user = state.user;
    if (!user || !user.sendEmailVerification) return;
    if (button) button.disabled = true;
    try {
      await user.sendEmailVerification();
      if (detail) detail.textContent = `Sent to ${user.email}. Open it on any device and the banner disappears on your next visit.`;
    } catch (error) {
      if (detail) detail.textContent = 'Could not send it just now. Try again in a minute.';
      console.error('Verification email failed', error && error.code);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function bind() {
    const verifyButton = $('verifyResend');
    if (verifyButton) verifyButton.addEventListener('click', resendVerification);
    const form = $('signInForm');
    if (form) form.addEventListener('submit', signIn);
    const out = $('signOutButton');
    if (out) out.addEventListener('click', signOut);
    const redeemForm = $('redeemForm');
    if (redeemForm) redeemForm.addEventListener('submit', redeem);
  }

  function boot() {
    bind();
    initLive();
  }

  const api = {
    state,
    esc,
    formatPaise,
    planSentence,
    renderVerifyBanner,
    resendVerification,
    scopeSentence,
    friendlyError,
    renderPlan,
    renderProgress,
    redeem,
    boot,
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }

  if (typeof window !== 'undefined') window.VriddhiAccount = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
