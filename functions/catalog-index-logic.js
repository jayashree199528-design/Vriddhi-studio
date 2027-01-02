// functions/catalog-index-logic.js
//
// Pure helpers for the catalogue index: one small summary document that lets
// the storefront show the course list and three free lessons without reading
// the lesson collection. Reading the whole catalogue on every visit was the
// largest Firestore cost (up to ~1,500 reads per visit).
//
// Documents:
//   catalogIndex/summary      { version, courses: { [courseKey]: { program, branch, subject, count } } }
//   catalogIndex/lessons-N    { lessons: { [lessonId]: entry } }   N = 0..INDEX_BUCKETS-1
//
// `entry` is the card a browse or search needs (no deck). Lesson cards are split
// across INDEX_BUCKETS documents because Firestore caps one document at 1 MiB.
// An earlier single-document index reached 4.36 MB and could not be written.
// The browse page reads the summary plus every bucket: 1 + INDEX_BUCKETS reads,
// once per session, cached by the client.
//
// Capacity: each bucket must stay under BUCKET_MAX_BYTES. The rebuild refuses
// to write an oversized bucket, so a too-large catalogue fails loudly instead of
// half-writing the index. Raise INDEX_BUCKETS (a code change and a rebuild) before
// that happens.

// Everything here is deterministic. The trigger in b2c.js applies one change
// per catalogue write; rebuildCatalogIndex recomputes the whole summary once.

const FEATURED_SUMMARY_CHARS = 120;
/** How many free lessons the browse response carries for the shelf's sample row. */
const FEATURED_COUNT = 3;
// Bump when the summary or card shape changes. A summary with another version is
// rebuilt on the next browse, so a deploy never needs a manual rebuild step.
// 2: courses are split by branch (engineering subjects repeat across branches).
// 3: the summary carries the aggregates the course list needs (semester counts,
//    per-programme free lessons, published course codes), so browsing no longer
//    has to load every lesson card to draw the course list.
// 4: sixteen buckets instead of eight — the current shelf already fills half of
//    each 900 KB bucket, and the count is part of the layout, so it is versioned.
const INDEX_VERSION = 4;
const INDEX_BUCKETS = 16;
const BUCKET_MAX_BYTES = 900_000; // headroom under the 1 MiB document cap

/** A map key that is safe as a Firestore field name (no dots, no slashes). */
function courseKey(program, subject, branch = '') {
  const clean = value => String(value || 'Unfiled').trim().replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Unfiled';
  const branchPart = branch ? `${clean(branch)}__` : '';
  return `${clean(program)}__${branchPart}${clean(subject)}`;
}

/** Engineering lessons carry a branch; other programmes do not. */
function branchOf(lesson) {
  return String((lesson && lesson.branch) || '').trim().toUpperCase().slice(0, 20);
}

function emptySummary() {
  return { courses: {}, lessons: {}, showcase: {}, featured: [], codes: {} };
}

/**
 * The semester a published lesson belongs to, as a 1-8 string ('' when it has
 * none, e.g. placement aptitude). Mirrors the field `toCatalogEntry` writes and
 * the module-label fallback the storefront uses for older lessons.
 */
function semesterOf(lesson) {
  const field = String((lesson && lesson.semester) || '').trim();
  if (/^\d{1,2}$/.test(field)) return String(Number(field));
  const match = /^Semester\s+(\d{1,2})/i.exec(String((lesson && lesson.module) || ''));
  return match ? String(Number(match[1])) : '';
}

/** The course code a module label ends with: "… (BCSE104)" → "BCSE104". */
function courseCodeOf(lesson) {
  const match = /\(([^)]+)\)\s*$/.exec(String((lesson && lesson.module) || ''));
  return match ? match[1].trim().toUpperCase() : '';
}

function isPublished(lesson) {
  return Boolean(lesson) && lesson.status === 'published';
}

function isFreePreview(lesson) {
  return isPublished(lesson) && lesson.freePreview !== false;
}

/**
 * Keep the newest free lesson of each programme. The browse page shows one free
 * lesson per group of programmes, so this map is everything it needs — and it
 * never holds an unpublished card, because removals delete the entry.
 */
function rememberFreeByProgram(showcase, lesson, lessonId) {
  const program = String((lesson && lesson.program) || 'Unfiled').slice(0, 120);
  const publishedAt = Number(lesson && lesson.publishedAt) || 0;
  const stored = showcase[program];
  if (stored && Number(stored.publishedAt) >= publishedAt && stored.id !== lessonId) return showcase;
  return { ...showcase, [program]: { ...lessonEntry(lesson, lessonId), publishedAt } };
}

/**
 * Keep the newest free lesson cards (the "start with free lessons" row). Publishes
 * are exact; an unpublished card is dropped from the list, which can leave fewer
 * than three until the next rebuild — never a card that no longer exists.
 */
function insertFeatured(featured, card, limit = FEATURED_COUNT) {
  const without = (Array.isArray(featured) ? featured : []).filter(item => item && item.id !== card.id);
  return [...without, card]
    .sort((a, b) => (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0))
    .slice(0, limit);
}

/** Forget a free card when its lesson is unpublished or deleted. */
function forgetFreeByProgram(showcase, lesson, lessonId) {
  const program = String((lesson && lesson.program) || 'Unfiled').slice(0, 120);
  const stored = showcase[program];
  if (!stored || stored.id !== lessonId) return showcase;
  const next = { ...showcase };
  delete next[program];
  return next;
}

/** Which bucket document holds a lesson. Stable: a lesson always maps to one bucket. */
function bucketOf(lessonId) {
  let hash = 5381;
  const text = String(lessonId || '');
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
  }
  return hash % INDEX_BUCKETS;
}

function bucketName(index) {
  return `lessons-${index}`;
}

/**
 * Full build from every catalogue document. Returns the summary (courses only)
 * and one lessons map per bucket. Throws if a bucket would exceed its size cap.
 */
function buildIndex(documents) {
  const courses = {};
  const buckets = Array.from({ length: INDEX_BUCKETS }, () => ({}));
  let showcase = {};
  let featured = [];
  const codes = {};
  for (const { id, data } of documents) {
    if (!isPublished(data)) continue;
    const key = courseKey(data.program, data.subject, branchOf(data));
    const current = courses[key] || {
      program: String(data.program || 'Unfiled').slice(0, 120),
      branch: branchOf(data),
      subject: String(data.subject || 'Unfiled').slice(0, 180),
      count: 0,
    };
    const semester = semesterOf(data);
    const bySemester = { ...(current.bySemester || {}) };
    if (semester) bySemester[semester] = (bySemester[semester] || 0) + 1;
    courses[key] = { ...current, count: current.count + 1, bySemester };
    buckets[bucketOf(id)][id] = lessonEntry(data, id);
    if (isFreePreview(data)) {
      showcase = rememberFreeByProgram(showcase, data, id);
      featured = insertFeatured(featured, { ...lessonEntry(data, id), publishedAt: Number(data.publishedAt) || 0 });
    }
    const code = courseCodeOf(data);
    if (code && branchOf(data)) {
      const branchCodes = codes[branchOf(data)] || {};
      branchCodes[code] = (branchCodes[code] || 0) + 1;
      codes[branchOf(data)] = branchCodes;
    }
  }
  buckets.forEach((lessons, index) => {
    const bytes = Buffer.byteLength(JSON.stringify({ lessons }), 'utf8');
    if (bytes > BUCKET_MAX_BYTES) {
      throw new Error(`catalogIndex/${bucketName(index)} is ${bytes} bytes, over the ${BUCKET_MAX_BYTES} cap; raise INDEX_BUCKETS`);
    }
  });
  return {
    summary: { version: INDEX_VERSION, courses, showcase, featured, codes },
    buckets: buckets.map(lessons => ({ lessons })),
  };
}

/** Combine the summary and the bucket documents into one view for reads. */
function mergeIndex(summary, bucketDocs) {
  const lessons = {};
  for (const bucket of bucketDocs) {
    Object.assign(lessons, (bucket && bucket.lessons) || {});
  }
  const source = summary && typeof summary === 'object' ? summary : {};
  return {
    courses: source.courses || {},
    lessons,
    showcase: source.showcase || {},
    featured: Array.isArray(source.featured) ? source.featured : [],
    codes: source.codes || {},
  };
}

/** The newest free lesson of each programme, newest first: what the All shelf shows. */
function showcaseCards(summary) {
  return Object.values((summary && summary.showcase) || {})
    .filter(card => card && card.status !== 'unpublished')
    .sort((a, b) => (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0));
}

/** Course codes that already have a published lesson in this branch. */
function publishedCodesIn(summary, branch) {
  const key = String(branch || '').trim().toUpperCase();
  return Object.keys((summary && summary.codes && summary.codes[key]) || {});
}

function lessonEntry(lesson, id) {
  return {
    id: String(id || lesson.id || ''),
    branch: branchOf(lesson),
    slug: String(lesson.slug || '').slice(0, 160),
    topic: String(lesson.topic || '').slice(0, 200),
    subject: String(lesson.subject || '').slice(0, 180),
    program: String(lesson.program || '').slice(0, 120),
    semester: lesson.semester ? String(lesson.semester).slice(0, 40) : '',
    module: String(lesson.module || '').slice(0, 200),
    durationLabel: String(lesson.durationLabel || '').slice(0, 40),
    summary: String(lesson.summary || '').slice(0, FEATURED_SUMMARY_CHARS),
    freePreview: lesson.freePreview === true,
    publishedAt: Number(lesson.publishedAt) || 0,
    // Only when known: the card stays silent rather than invent a count.
    ...(Number(lesson.sceneCount) > 0 ? { sceneCount: Number(lesson.sceneCount) } : {}),
    ...(Number(lesson.practiceCount) > 0 ? { practiceCount: Number(lesson.practiceCount) } : {}),
    ...(Number(lesson.durationSeconds) > 0 ? { durationSeconds: Number(lesson.durationSeconds) } : {}),
  };
}

/**
 * Apply one catalogue write to a summary. `before` and `after` are the lesson
 * documents (or null). Returns a new summary; the input is not mutated.
 */
function applyLessonChange(summary, lessonId, before, after) {
  const source = summary && typeof summary === 'object' ? summary : {};
  const next = {
    courses: { ...(source.courses || {}) },
    lessons: { ...(source.lessons || {}) },
    showcase: { ...(source.showcase || {}) },
    featured: Array.isArray(source.featured) ? [...source.featured] : [],
    codes: { ...(source.codes || {}) },
  };

  const bumpCode = (lesson, delta) => {
    const code = courseCodeOf(lesson);
    const branch = branchOf(lesson);
    if (!code || !branch) return;
    const branchCodes = { ...(next.codes[branch] || {}) };
    const count = (Number(branchCodes[code]) || 0) + delta;
    if (count > 0) branchCodes[code] = count;
    else delete branchCodes[code];
    if (Object.keys(branchCodes).length) next.codes[branch] = branchCodes;
    else delete next.codes[branch];
  };

  if (isPublished(before)) {
    const key = courseKey(before.program, before.subject, branchOf(before));
    const current = next.courses[key];
    if (current) {
      const count = (Number(current.count) || 0) - 1;
      const semester = semesterOf(before);
      const bySemester = { ...(current.bySemester || {}) };
      if (semester) {
        const remaining = (Number(bySemester[semester]) || 0) - 1;
        if (remaining > 0) bySemester[semester] = remaining;
        else delete bySemester[semester];
      }
      if (count > 0) next.courses[key] = { ...current, count, bySemester };
      else delete next.courses[key];
    }
    delete next.lessons[lessonId];
    if (isFreePreview(before)) {
      next.showcase = forgetFreeByProgram(next.showcase, before, lessonId);
      next.featured = next.featured.filter(card => card && card.id !== lessonId);
    }
    bumpCode(before, -1);
  }

  if (isPublished(after)) {
    const key = courseKey(after.program, after.subject, branchOf(after));
    const current = next.courses[key] || {
      program: String(after.program || 'Unfiled').slice(0, 120),
      branch: branchOf(after),
      subject: String(after.subject || 'Unfiled').slice(0, 180),
      count: 0,
    };
    const semester = semesterOf(after);
    const bySemester = { ...(current.bySemester || {}) };
    if (semester) bySemester[semester] = (Number(bySemester[semester]) || 0) + 1;
    next.courses[key] = { ...current, count: (Number(current.count) || 0) + 1, bySemester };
    next.lessons[lessonId] = lessonEntry(after, lessonId);
    if (isFreePreview(after)) {
      next.showcase = rememberFreeByProgram(next.showcase, after, lessonId);
      next.featured = insertFeatured(next.featured, {
        ...lessonEntry(after, lessonId),
        publishedAt: Number(after.publishedAt) || 0,
      });
    }
    bumpCode(after, 1);
  }

  return next;
}

/** Programmes in a fixed order, each with its courses sorted by subject. */
function courseList(summary, programmeOrder = []) {
  const groups = new Map();
  for (const course of Object.values((summary && summary.courses) || {})) {
    if (!groups.has(course.program)) groups.set(course.program, []);
    groups.get(course.program).push({
      subject: course.subject,
      program: course.program,
      branch: course.branch || '',
      count: Number(course.count) || 0,
      // Semester histogram, so the course list can filter and count without
      // every lesson card on the client.
      bySemester: course.bySemester || {},
      key: courseKey(course.program, course.subject, course.branch || ''),
    });
  }
  const rank = programme => {
    const index = programmeOrder.indexOf(programme);
    return index === -1 ? programmeOrder.length : index;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([program, courses]) => ({
      program,
      total: courses.reduce((sum, course) => sum + course.count, 0),
      courses: courses.sort((a, b) => a.branch.localeCompare(b.branch) || a.subject.localeCompare(b.subject)),
    }));
}

/** The newest free-preview lessons, newest first. */
function featuredLessons(summary, limit = 3) {
  return Object.values((summary && summary.lessons) || {})
    .filter(entry => entry.freePreview)
    .sort((a, b) => (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0))
    .slice(0, limit);
}

/** Every published lesson's card, for search and the course lists. */
function allLessons(summary) {
  return Object.values((summary && summary.lessons) || {});
}

module.exports = {
  BUCKET_MAX_BYTES,
  INDEX_VERSION,
  FEATURED_SUMMARY_CHARS,
  INDEX_BUCKETS,
  bucketName,
  bucketOf,
  buildIndex,
  courseKey,
  emptySummary,
  applyLessonChange,
  allLessons,
  courseList,
  featuredLessons,
  mergeIndex,
  showcaseCards,
  publishedCodesIn,
  insertFeatured,
  semesterOf,
  courseCodeOf,
  isFreePreview,
};
