// functions/app-check.js
//
// One switch for App Check enforcement across the anonymous browse endpoints
// and the student AI callables. Keep it false until a reCAPTCHA site key is
// registered in the console and window.APP_CHECK_SITE_KEY is set in
// firebase-config.js; enforcing earlier would block the storefront.
//
// Learner and payment endpoints are deliberately not gated by App Check: their
// auth token, server-side entitlement checks and Razorpay signatures are the
// security boundary, and a lost App Check token must never block a paying user.

const ENFORCE_APP_CHECK = false;

module.exports = { ENFORCE_APP_CHECK };
