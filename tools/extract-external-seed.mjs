#!/usr/bin/env node
// tools/extract-external-seed.mjs
//
// Extracts the 2026 branch study-pack seeds (CSE / ECE / EEE / ME / CV) from the
// companion repo smanoj1813-collab/Vriddhi-engineering into plain JSON under
// content/external/, so the lesson pipeline (validate-curriculum → storyboard →
// seed) can run entirely from this repo without the external checkout.
//
//   node tools/extract-external-seed.mjs [path-to-Vriddhi-engineering]
//
// The source files are TypeScript with one shape quirk each (an inline `export
// const` in the CSE pack, trailing `export { … };` in the others). We strip the
// type-only annotations (import type / param annotations / tuple / return type)
// and evaluate the remainder as plain JS — no compiler dependency.
//
// Provenance (source repo + commit) is recorded inside every JSON file. The
// content is the owner's own authored candidate material: sheet module names are
// verbatim from the college curriculum sheet; overviews/examples/questions are
// outline-level candidate content that must pass the studio review gate.

import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const extRoot = process.argv[2] || path.join('external', 'Vriddhi-engineering')
const dataDir = path.join(extRoot, 'functions', 'src', 'data')
const outDir = path.join('content', 'external')

const PACKS = [
  ['cse', 'cse2026Seed.ts', 'CSE_SEMESTERS_2026'],
  ['ece', 'ece2026Seed.ts', 'ECE_SEMESTERS_2026'],
  ['eee', 'eee2026Seed.ts', 'EEE_SEMESTERS_2026'],
  ['me', 'me2026Seed.ts', 'ME_SEMESTERS_2026'],
  ['cv', 'cv2026Seed.ts', 'CV_SEMESTERS_2026'],
]

/**
 * Detailed VTU 2022 layer (owner decision, 2026-12-31): for ECE, EEE, ME and CV
 * the companion repo ships full-fledged core courses and labs for semesters 3–7
 * (worked examples and MCQs per module) next to the outline packs. Those detailed
 * courses replace the outline core courses of the same semester. Outline courses
 * are kept where no detailed counterpart exists: electives, projects, internships,
 * maths that the VTU scheme does not have, and every course in semesters 1, 2 and 8.
 */
const DETAILED_PACKS = {
  ece: ['eceCoreSemester3.ts:ECE_SEMESTER_3', 'eceCoreSemester4.ts:ECE_SEMESTER_4', 'eceCoreSemester5.ts:ECE_SEMESTER_5',
        'eceCoreSemesters6to7.ts:ECE_SEMESTERS_6_TO_7', 'eceCoreLabsAndOptions.ts:ECE_LABS_AND_OPTIONS'],
  eee: ['eeeCoreSemester3.ts:EEE_SEMESTER_3', 'eeeCoreSemester4.ts:EEE_SEMESTER_4', 'eeeCoreSemester5.ts:EEE_SEMESTER_5',
        'eeeCoreSemesters6to7.ts:EEE_SEMESTERS_6_TO_7', 'eeeCoreLabsAndSupplement.ts:EEE_LABS_AND_SUPPLEMENT'],
  me: ['meCoreSemester3.ts:ME_SEMESTER_3', 'meCoreSemester4.ts:ME_SEMESTER_4', 'meCoreSemester5.ts:ME_SEMESTER_5',
       'meCoreSemesters6to7.ts:ME_SEMESTERS_6_TO_7', 'meCoreLabsAndSupplement.ts:ME_LABS_AND_SUPPLEMENT'],
  cv: ['cvCoreSemester3.ts:CV_SEMESTER_3', 'cvCoreSemester4.ts:CV_SEMESTER_4', 'cvCoreSemester5.ts:CV_SEMESTER_5',
       'cvCoreSemesters6to7.ts:CV_SEMESTERS_6_TO_7', 'cvCoreLabsAndSupplement.ts:CV_LABS_AND_SUPPLEMENT'],
}
const DETAILED_SEMESTERS = new Set([3, 4, 5, 6, 7])
// Outline courses that have no detailed VTU counterpart and must stay as outline.
const NOT_REPLACEABLE = /Elective|Open Elective|Mini Project|Internship|Capstone|Project Phase|Seminar|Placement|Self-study/i
const IS_MATHS = /Mathematic/i
const OPTION_CODE = /\d[A-KM-Z]$/

const HELPER_PREFIX = `const m = (id, title, overview, subtopics, keyModel, workedExample, examTip, question, answer, distractors, explanation, prerequisites) => ({ id, title, overview, subtopics, keyModel, workedExample, examTip, question: { question, answer, distractors, explanation }, ...(prerequisites && prerequisites.length ? { prerequisites } : {}) });\n`

function stripTypes(ts) {
  let js = ts
    .replace(/^import type .*$/gm, '')
    .replace(/^export \{[^}]*\};?$/gm, '')
    .replace(/export const/g, 'const')
    // `prerequisites?: string[]` → `prerequisites`
    .replace(/\?: string\[\](?=\s*[,)])/g, '')
    // const declaration annotation: `: CseCourseSeed[]`
    .replace(/: \w+CourseSeed\[\](?=\s*=)/g, '')
    // helper return annotation: `): CseModuleSeed`
    .replace(/\): \w+ModuleSeed(?=\s*=>)/g, ')')
    // `subtopics: CseModuleSeed['subtopics']`
    .replace(/: \w+ModuleSeed\['subtopics'\](?=\s*[,)])/g, '')
    // `distractors: [string, string, string]`
    .replace(/: \[string, string, string\](?=\s*[,)])/g, '')
    // plain param annotations `: string`
    .replace(/: string(?=\s*[,)])/g, '')
  return js
}

/** Evaluate one detailed Core/Labs file (uses the local m() helper, no compiler). */
function extractDetailed(file, exportName) {
  const src = fs.readFileSync(path.join(dataDir, file), 'utf8')
  const js = stripTypes(src.replace(/^import .*$/gm, ''))
  return new Function(`${HELPER_PREFIX}${js}\nreturn ${exportName};`)()
}

/** Build the ECE/EEE/ME/CV pack: outline for sem 1, 2, 8 and non-replaceable courses; detailed VTU core for sem 3–7. */
function mergeDetailed(branch, outlineSemesters) {
  let detailed = DETAILED_PACKS[branch].flatMap((entry) => {
    const [file, exportName] = entry.split(':')
    return extractDetailed(file, exportName)
  }).filter((course) => DETAILED_SEMESTERS.has(course.semester) && course.courseCode)
  // Options (ESC/AEC/PE, codes such as BEC306C or BEC405A) are not seeded: their
  // titles cannot be verified against the scheme. Labs end in L and stay.
  const options = detailed.filter((course) => OPTION_CODE.test(course.courseCode))
  detailed = detailed.filter((course) => !OPTION_CODE.test(course.courseCode))
  for (const course of detailed) {
    for (const mod of course.modules) {
      if (!mod.id || !mod.title || !mod.overview || !Array.isArray(mod.subtopics) || !mod.keyModel ||
          !mod.workedExample || !mod.examTip || !mod.question || typeof mod.question.question !== 'string') {
        throw new Error(`detailed ${branch}: malformed module record: ${mod.id || '(no id)'}`)
      }
    }
  }
  const detailedMathsSems = new Set(detailed.filter((c) => IS_MATHS.test(c.name)).map((c) => c.semester))
  const kept = outlineSemesters.filter((course) => {
    if (!DETAILED_SEMESTERS.has(course.semester)) return true
    if (NOT_REPLACEABLE.test(course.name)) return true
    if (IS_MATHS.test(course.name) && !detailedMathsSems.has(course.semester)) return true
    return false
  })
  const outlineInDetailedSemesters = outlineSemesters.filter((c) => DETAILED_SEMESTERS.has(c.semester))
  const replaced = outlineInDetailedSemesters.length - kept.filter((c) => DETAILED_SEMESTERS.has(c.semester)).length
  const merged = [...kept, ...detailed.map((course) => ({ ...course, detailedSource: 'vtu2022-detailed' }))]
    .sort((a, b) => (a.semester - b.semester) || ((a.order ?? 999) - (b.order ?? 999)))
  return { semesters: merged, replacedOutlineCourses: replaced, detailedCourses: detailed.length, optionCoursesNotSeeded: options.map((c) => c.courseCode), keptOutlineCourses: kept.filter((c) => DETAILED_SEMESTERS.has(c.semester)).length }
}

function extract(branch, file, exportName) {
  const src = fs.readFileSync(path.join(dataDir, file), 'utf8')
  const js = stripTypes(src)
  const semesters = new Function(`${js}\nreturn ${exportName};`)()
  if (!Array.isArray(semesters) || semesters.length === 0) {
    throw new Error(`${file}: ${exportName} is not a non-empty array`)
  }
  let courses = 0
  let modules = 0
  for (const course of semesters) {
    if (!course.id || !course.courseCode || !Array.isArray(course.modules)) {
      throw new Error(`${file}: malformed course record: ${JSON.stringify(course).slice(0, 120)}`)
    }
    courses += 1
    modules += course.modules.length
    for (const mod of course.modules) {
      if (!mod.id || !mod.title || !mod.overview || !Array.isArray(mod.subtopics) ||
          !mod.keyModel || !mod.workedExample || !mod.examTip ||
          !mod.question || typeof mod.question.question !== 'string') {
        throw new Error(`${file}: malformed module record: ${mod.id || '(no id)'}`)
      }
    }
  }
  return { semesters, courses, modules }
}

function main() {
  const sourceCommit = execSync('git rev-parse HEAD', { cwd: extRoot }).toString().trim()
  fs.mkdirSync(outDir, { recursive: true })
  const report = []
  for (const [branch, file, exportName] of PACKS) {
    const outline = extract(branch, file, exportName)
    let semesters = outline.semesters
    let sourceFile = `functions/src/data/${file}`
    let status = 'candidate — authored outline-level content; sheet module names verbatim; studio review gate applies before publish'
    let detailedNote = null
    if (DETAILED_PACKS[branch]) {
      const merged = mergeDetailed(branch, outline.semesters)
      semesters = merged.semesters
      sourceFile = [sourceFile, ...DETAILED_PACKS[branch].map((entry) => `functions/src/data/${entry.split(':')[0]}`)].join(' + ')
      status = 'candidate — semesters 3–7 core and labs are the detailed VTU 2022 mirror (worked examples and MCQs, codes VTU); electives, projects, semesters 1–2 and 8 remain outline-only. Confirm unit boundaries with the college before publish.'
      detailedNote = { detailedCourses: merged.detailedCourses, replacedOutlineCourses: merged.replacedOutlineCourses, keptOutlineCourses: merged.keptOutlineCourses, optionCoursesNotSeeded: merged.optionCoursesNotSeeded }
    }
    const { courses, modules } = { courses: semesters.length, modules: semesters.reduce((n, c) => n + c.modules.length, 0) }
    const json = {
      provenance: {
        sourceRepo: 'smanoj1813-collab/Vriddhi-engineering',
        sourceFile,
        sourceCommit,
        extractedOn: new Date().toISOString().slice(0, 10),
        status,
        ...(detailedNote ? { detailedLayer: detailedNote } : {}),
      },
      semesters,
    }
    const outPath = path.join(outDir, `${branch}-2026-seed.json`)
    fs.writeFileSync(outPath, JSON.stringify(json, null, 2) + '\n')
    report.push({ branch, file, courses, modules, outPath })
  }
  console.log('Extracted branch packs:')
  for (const r of report) {
    console.log(`  ${r.branch.padEnd(4)} ${r.file.padEnd(18)} → ${r.outPath}  (${r.courses} courses, ${r.modules} modules)`)
  }
}

main()
