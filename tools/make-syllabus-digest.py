#!/usr/bin/env python3
"""Regenerate syllabus-cse-2026.js from content/external/cse-2026-seed.json.

The storefront's drill-down merges this skeleton so every CSE semester shows
its courses (even ones still in production). Run from the repo root:
    python3 tools/make-syllabus-digest.py
"""
import json
import os
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "content", "external", "cse-2026-seed.json")
OUT = os.path.join(ROOT, "syllabus-cse-2026.js")

with open(SRC, encoding="utf-8") as handle:
    seed = json.load(handle)

semesters = {}
for course in seed["semesters"]:
    semesters.setdefault(course["semester"], []).append({
        "code": course["courseCode"],
        "name": course["name"],
        "modules": [
            {"title": module["title"], "subtopics": len(module.get("subtopics", []))}
            for module in course["modules"]
        ],
    })

digest = {
    "programme": "B.E. / B.Tech",
    "note": ("B.E./B.Tech CSE 2026 syllabus skeleton from the engineering content pack. "
             "Courses without published lessons yet are marked in production; lessons "
             "ship as they pass human review."),
    "semesters": [
        {"semester": number, "courses": semesters[number]}
        for number in sorted(semesters)
    ],
}

with open(OUT, "w", encoding="utf-8") as handle:
    handle.write("/* Generated from content/external/cse-2026-seed.json — the CSE 2026 syllabus skeleton "
                 "(8 semesters). Regenerate with tools/make-syllabus-digest.py if the pack changes. */\n")
    handle.write("window.VRIDDHI_SYLLABUS = " + json.dumps(digest, ensure_ascii=False) + ";\n")

print(f"wrote {OUT}: {len(digest['semesters'])} semesters, "
      f"{sum(len(s['courses']) for s in digest['semesters'])} courses")
