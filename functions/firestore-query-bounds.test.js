// functions/firestore-query-bounds.test.js
//
// Static guard for the cost gate. Every collection read with `.get()` must
// either be a single document (`.doc(`) or carry an explicit `.limit(`.
// A bare collection scan bills one read per document it touches, and it stays
// invisible in review because the code reads like ordinary async JavaScript.
//
// Known full scans are listed in ALLOWED_SCANS with the reason they are bounded
// some other way. Adding an entry is a deliberate review decision.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_SCANS = {
  // Owner-only; the result is memoised for ten minutes, so it runs at most
  // once per window regardless of how often the dashboard opens.
  'b2c.js:getCatalogCoverage': 'memoised 10 min, owner-only',
};

function findUnboundedScans(source) {
  const found = [];
  let index = -1;
  while ((index = source.indexOf('.get()', index + 1)) !== -1) {
    const start = source.lastIndexOf('collection(', index);
    if (start === -1 || index - start > 600) continue;
    const chain = source.slice(start, index);
    if (/\.doc\(/.test(chain) || /\.limit\(/.test(chain)) continue;
    const line = source.slice(0, index).split('\n').length;
    found.push({ line, chain: chain.replace(/\s+/g, ' ').slice(-120) });
  }
  return found;
}

function enclosingName(source, line) {
  const lines = source.split('\n').slice(0, line);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/exports\.(\w+)\s*=/);
    if (match) return match[1];
  }
  return '?';
}

test('no callable scans a whole collection without a limit', () => {
  const dir = __dirname;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js') && !f.includes('.test.'));
  const problems = [];
  const seen = new Set();
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const scan of findUnboundedScans(source)) {
      const name = enclosingName(source, scan.line);
      const key = `${file}:${name}`;
      seen.add(key);
      if (ALLOWED_SCANS[key]) continue;
      problems.push(`${file}:${scan.line} (${name}) ${scan.chain}`);
    }
  }
  assert.deepEqual(problems, [], 'unbounded collection scans must add .limit() or be reviewed into ALLOWED_SCANS');
  for (const key of Object.keys(ALLOWED_SCANS)) {
    assert.ok(seen.has(key), `${key} is allow-listed but no longer scans; remove the entry`);
  }
});
