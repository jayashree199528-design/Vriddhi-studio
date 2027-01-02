#!/usr/bin/env bash
# deploy.sh — build, verify, then deploy Vriddhi Lesson Studio.
#
# Usage:
#   ./deploy.sh                 # verify, then deploy rules + functions + hosting
#   ./deploy.sh --dry-run       # verify only, deploy nothing
#   ./deploy.sh --hosting       # hosting only (fast; use for copy changes)
#   ./deploy.sh --functions     # functions + rules only
#   ./deploy.sh --skip-legal    # allow deploying with unfilled legal pages
#
# Why a script instead of a one-line firebase deploy: the things that break a
# launch are (a) a test that was failing, (b) a legal page that still says
# "registered business name", and (c) deploying hosting before the functions it
# calls. This script refuses all three.

set -euo pipefail

cd "$(dirname "$0")"

MODE=all
SKIP_LEGAL=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) MODE=dry ;;
    --hosting) MODE=hosting ;;
    --functions) MODE=functions ;;
    --skip-legal) SKIP_LEGAL=1 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$1" >&2; exit 1; }
ok()   { printf '\033[32m✓ %s\033[0m\n' "$1"; }

# ── preflight ───────────────────────────────────────────────────────────────

step "Checking tooling"
command -v node >/dev/null || fail "node is not installed"
# Windows ships a fake "python3" stub that only prints a Microsoft Store ad;
# probe each candidate with a real import so the stub is rejected.
PYTHON_BIN=""
for cand in python3 python py; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys" >/dev/null 2>&1; then
    PYTHON_BIN="$cand"; break
  fi
done
[ -n "$PYTHON_BIN" ] || fail "python is not installed (install from python.org and tick 'Add python.exe to PATH')"
ok "node $(node --version), python $($PYTHON_BIN --version 2>&1 | cut -d' ' -f2)"

if [ "$MODE" != "dry" ]; then
  command -v firebase >/dev/null || fail "firebase-tools is not installed (npm install -g firebase-tools)"
  firebase projects:list >/dev/null 2>&1 || fail "not logged in to Firebase (run: firebase login)"
  ok "firebase CLI ready"
fi

if [ ! -d functions/node_modules ]; then
  step "Installing function dependencies"
  npm ci --prefix functions
fi

# ── verification ────────────────────────────────────────────────────────────

step "Backend tests (python)"
"$PYTHON_BIN" -m unittest discover -q || fail "python tests failed"
ok "python tests"

step "Backend logic and cost tests (node)"
npm --prefix functions test --silent 2>&1 | tail -5
# npm test swallows the exit code through the pipe on some npm versions, so
# re-run the count check explicitly.
npm --prefix functions test --silent >/tmp/vriddhi-functions.log 2>&1 \
  || { tail -30 /tmp/vriddhi-functions.log; fail "function tests failed"; }
grep -qE '^# fail 0$' /tmp/vriddhi-functions.log || { tail -30 /tmp/vriddhi-functions.log; fail "function tests reported failures"; }
ok "$(grep -E '^# pass' /tmp/vriddhi-functions.log | head -1) in functions"

step "Lesson diagram tests"
if ! node --test lesson-visuals.test.js >/tmp/vriddhi-visuals.log 2>&1; then
  grep -E "^not ok|error:" /tmp/vriddhi-visuals.log | head -20
  fail "lesson diagrams failed their tests"
fi
ok "$(grep -E '# pass' /tmp/vriddhi-visuals.log | head -1) for lesson diagrams"

step "Storefront tests"
node test_prep.js >/tmp/vriddhi-prep.log 2>&1 || { cat /tmp/vriddhi-prep.log; fail "storefront tests failed"; }
tail -2 /tmp/vriddhi-prep.log | head -1
ok "storefront tests"

step "Company prep tests"
node --check companies.js
# The page reads a generated pack; a stale one would show an old pattern with a
# fresh "checked on" date, so the generator must reproduce it byte for byte.
python3 tools/make-company-prep.py >/tmp/vriddhi-company-gen.log 2>&1 \
  || { cat /tmp/vriddhi-company-gen.log; fail "the company-prep pack did not generate"; }
git diff --quiet -- company-prep-2026.js \
  || fail "company-prep-2026.js is stale — commit the regenerated file"
node test_companies.js >/tmp/vriddhi-company.log 2>&1 \
  || { cat /tmp/vriddhi-company.log; fail "company-prep tests failed"; }
ok "company prep pack and page"

step "Studio playback tests"
node test_app.js >/tmp/vriddhi-app.log 2>&1 || { cat /tmp/vriddhi-app.log; fail "app tests failed"; }
ok "studio playback tests"

step "Content Studio tests and curriculum seed"
node tools/validate-curriculum.js >/tmp/vriddhi-curriculum.log 2>&1 \
  || { cat /tmp/vriddhi-curriculum.log; fail "a curriculum seed file is invalid"; }
grep -q '^ok' /tmp/vriddhi-curriculum.log || fail "no curriculum seed was validated"
node --check studio.js
node test_studio.js >/tmp/vriddhi-studio.log 2>&1 \
  || { cat /tmp/vriddhi-studio.log; fail "Content Studio tests failed"; }
ok "Content Studio behaves as specified"

step "Syntax checks"
node --check prep.js
node --check app.js
node --check functions/b2c.js
node --check functions/index.js
npm --prefix functions run check --silent
ok "all JavaScript parses"

step "Dependency audit"
npm --prefix functions audit --audit-level=high >/tmp/vriddhi-audit.log 2>&1 \
  || { tail -20 /tmp/vriddhi-audit.log; fail "high or critical advisory in dependencies"; }
ok "no high or critical advisories"

step "Demo funnel (end to end, no server needed)"
"$PYTHON_BIN" test_demo_funnel.py --spawn >/tmp/vriddhi-funnel.log 2>&1 \
  || { tail -30 /tmp/vriddhi-funnel.log; fail "the funnel no longer works end to end"; }
tail -2 /tmp/vriddhi-funnel.log | head -1
ok "funnel behaves as specified"

step "Legal pages"
if "$PYTHON_BIN" check_legal.py >/tmp/vriddhi-legal.log 2>&1; then
  ok "privacy and terms are complete"
else
  cat /tmp/vriddhi-legal.log
  if [ "$SKIP_LEGAL" = "1" ]; then
    printf '\033[33m! continuing because --skip-legal was passed — DO NOT take payments\033[0m\n'
  else
    fail "fill privacy.html and terms.html before deploying (or pass --skip-legal to stage only)"
  fi
fi

step "Deploy safety"
# A demo build on the live domain would take no money and look like a broken
# checkout. Assert demo mode is host-gated, not build-gated.
grep -q 'function isLocalPreview' prep.js || fail "isLocalPreview is missing from prep.js"
node -e '
  const fs = require("fs");
  const source = fs.readFileSync("prep.js", "utf8");
  const body = source.match(/function isLocalPreview\(\)[\s\S]*?\n}/);
  if (!body) throw new Error("isLocalPreview is missing from prep.js");
  const text = body[0];
  // The allowlist must actually be present.
  for (const host of ["localhost", "127.0.0.1", "e2b", ".local"]) {
    if (!text.includes(host)) throw new Error(`isLocalPreview does not allow ${host}`);
  }
  // And it must fail closed: a falsy host returns false before any allowlist test.
  if (!/if \(!host\) return false;/.test(text)) {
    throw new Error("isLocalPreview does not fail closed on an empty host");
  }
' || fail "demo mode is not safely host-gated"
ok "demo mode cannot activate on the production domain"

# ── deploy ──────────────────────────────────────────────────────────────────

if [ "$MODE" = "dry" ]; then
  printf '\n\033[32mDry run complete. Nothing was deployed.\033[0m\n'
  exit 0
fi

# .firebaserc has no extension, so require() would parse it as JavaScript and
# throw. Read it as data instead, and treat a missing/malformed file as fatal.
PROJECT="$(node -e '
  const fs = require("fs");
  const cfg = JSON.parse(fs.readFileSync(".firebaserc", "utf8"));
  const project = cfg && cfg.projects && cfg.projects.default;
  if (!project) process.exit(1);
  process.stdout.write(project);
')" || fail "could not read projects.default from .firebaserc"

# A hard stop before the only irreversible step in this script.
#
# Firestore rules are project-wide. Deploying this repository's rules to
# vriddhi-engineering or vriddhi-academic would change access rules for live
# multi-college data, so the project name is asserted rather than trusted.
EXPECTED_PROJECT="vriddhi-studio"
if [ "$PROJECT" != "$EXPECTED_PROJECT" ]; then
  fail ".firebaserc points at '$PROJECT' but this repository deploys only to '$EXPECTED_PROJECT'. Refusing."
fi
ok "project is $PROJECT"

step "Deploying to project: $PROJECT"

if [ "$MODE" = "all" ] || [ "$MODE" = "functions" ]; then
  # Rules first: a function that writes a collection needs the rule to permit
  # the write, and the Admin SDK bypasses rules, so a missing rule shows up as a
  # client failure that looks unrelated to this deploy.
  firebase deploy --only firestore:rules,firestore:indexes --project "$PROJECT" --non-interactive
  ok "rules and indexes"

  firebase deploy --only functions --project "$PROJECT" --non-interactive
  ok "functions"
fi

if [ "$MODE" = "all" ] || [ "$MODE" = "hosting" ]; then
  firebase deploy --only hosting --project "$PROJECT" --non-interactive
  ok "hosting"
fi

step "Smoke check"
BASE="https://${PROJECT}.web.app"
for page in / /privacy.html /terms.html /studio.html /admin.html /account.html; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "${BASE}${page}" || echo 000)"
  if [ "$code" = "200" ]; then ok "${page} → 200"; else fail "${page} → ${code}"; fi
done

# Firebase serves index.html at "/" instead of honouring the hosting rewrite,
# so a regression here would silently put every student on the staff login.
# The release only just went out and edge caches can lag a few seconds, so
# retry before declaring failure — propagation lag is not a regression.
root_ok=0
for attempt in 1 2 3 4; do
  root_body="$(curl -s --max-time 15 "$BASE/" || true)"
  if printf '%s' "$root_body" | grep -q './prep.html' && ! printf '%s' "$root_body" | grep -qi 'internal lesson workspace'; then
    root_ok=1; break
  fi
  [ "$attempt" = 4 ] || sleep 10
done
if [ "$root_ok" = 1 ]; then
  ok "/ redirects to the student portal"
else
  fail "/ is not the student portal; index.html must redirect to prep.html (staff login lives at staff-login.html)"
fi

# The curriculum seed is a source file, not a public asset. It is in the
# hosting ignore list; this asserts the ignore list actually took effect.
seed_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15   "${BASE}/content/btech-cse-model-2024.json" || echo 000)"
if [ "$seed_code" = "404" ]; then
  ok "curriculum seed is not served"
else
  fail "curriculum seed is publicly readable (HTTP ${seed_code}); check firebase.json hosting.ignore"
fi

# An anonymous callable must be rejected, which proves the Studio functions
# deployed and are enforcing authentication.
studio_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST   "https://asia-south1-${PROJECT}.cloudfunctions.net/getStudioBootstrap"   -H 'content-type: application/json' -d '{"data":{}}' || echo 000)"
if [ "$studio_code" = "401" ] || [ "$studio_code" = "403" ]; then
  ok "getStudioBootstrap rejects anonymous callers (HTTP ${studio_code})"
else
  fail "getStudioBootstrap answered ${studio_code} without auth; stop and inspect the function"
fi

# The public catalogue is the one callable whose failure is invisible here:
# listCatalog needs composite indexes, and without them it answers
# FAILED_PRECONDITION while the storefront shows "the catalogue could not load"
# and every page check above still passes. This caught a real deploy where the
# functions shipped before the indexes did.
catalogue_body="/tmp/vriddhi-catalogue.json"
catalogue_code="$(curl -s -o "$catalogue_body" -w '%{http_code}' --max-time 20 -X POST \
  "https://asia-south1-${PROJECT}.cloudfunctions.net/listCatalog" \
  -H 'content-type: application/json' -d '{"data":{}}' || echo 000)"
if [ "$catalogue_code" = "200" ] && grep -q '"lessons"' "$catalogue_body"; then
  ok "listCatalog answers (catalogue indexes are built)"
else
  fail "listCatalog answered ${catalogue_code}; run 'firebase deploy --only firestore:indexes' and wait for the indexes to finish building"
fi
rm -f "$catalogue_body"

# The storefront browse page reads one catalogue index document (getCatalogIndex).
# The first call after deploy builds it from the catalogue if it is missing, so
# this check also performs the one-time build. Until it answers, browse shows
# "indexed:false" and the page falls back to the empty state.
index_body="/tmp/vriddhi-catalog-index.json"
index_code="$(curl -s -o "$index_body" -w '%{http_code}' --max-time 60 -X POST \
  "https://asia-south1-${PROJECT}.cloudfunctions.net/getCatalogIndex" \
  -H 'content-type: application/json' -d '{"data":{}}' || echo 000)"
if [ "$index_code" = "200" ] && grep -q '"indexed": *true' "$index_body"; then
  ok "getCatalogIndex answers (catalogue index is built)"
else
  fail "getCatalogIndex answered ${index_code}; check the functions logs, then run rebuildCatalogIndex as the owner"
fi
rm -f "$index_body"

# The owner console's gate is server-side; anonymous callers must be refused.
admin_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST   "https://asia-south1-${PROJECT}.cloudfunctions.net/adminOverview"   -H 'content-type: application/json' -d '{"data":{}}' || echo 000)"
if [ "$admin_code" = "401" ] || [ "$admin_code" = "403" ]; then
  ok "adminOverview rejects anonymous callers (HTTP ${admin_code})"
else
  fail "adminOverview answered ${admin_code} without auth; the owner console is not protected"
fi

printf '\n\033[32mDeployed. Open %s\033[0m\n' "$BASE"
printf 'Next: run a Razorpay test-mode payment before launch day. See docs/DEPLOY.md.\n'
