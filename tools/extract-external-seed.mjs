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
    const { semesters, courses, modules } = extract(branch, file, exportName)
    const json = {
      provenance: {
        sourceRepo: 'smanoj1813-collab/Vriddhi-engineering',
        sourceFile: `functions/src/data/${file}`,
        sourceCommit,
        extractedOn: new Date().toISOString().slice(0, 10),
        status: 'candidate — authored outline-level content; sheet module names verbatim; studio review gate applies before publish',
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
