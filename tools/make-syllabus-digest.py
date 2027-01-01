#!/usr/bin/env python3
"""Regenerate syllabus-2026.js from content/external/*-2026-seed.json.

The storefront's drill-down merges these skeletons so every branch shows its
full syllabus (courses still in production render as "In production" rows).
Run from the repo root:
    python3 tools/make-syllabus-digest.py
"""
import json
import os
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Theory only: labs, workshops, projects, internships and seminars are not shown.
# Keep in step with NON_THEORY_RX in tools/build-catalog-seeds.js.
NON_THEORY_RX = re.compile(r"\bLab\b|Workshop|Mini Project|Capstone Project|Project Phase|Internship|Technical Seminar", re.I)
TRACKS = [
    ("cse-2026-seed.json", "CSE"),
    ("ece-2026-seed.json", "ECE"),
    ("eee-2026-seed.json", "EEE"),
    ("me-2026-seed.json", "MECH"),
    ("cv-2026-seed.json", "CIVIL"),
]

registry = {}
for filename, key in TRACKS:
    path = os.path.join(ROOT, "content", "external", filename)
    with open(path, encoding="utf-8") as handle:
        seed = json.load(handle)
    semesters = {}
    for course in seed["semesters"]:
        if NON_THEORY_RX.search(course["name"]):
            continue
        semesters.setdefault(course["semester"], []).append({
            "code": course["courseCode"],
            "name": course["name"],
            "modules": [
                {"title": module["title"], "subtopics": len(module.get("subtopics", []))}
                for module in course["modules"]
            ],
        })
    registry[key] = {
        "programme": "B.E. / B.Tech",
        "branch": key,
        "note": ("Syllabus skeleton from the engineering content pack. Courses without "
                 "published lessons yet are in production; lessons ship as they pass "
                 "human review."),
        "semesters": [
            {"semester": number, "courses": semesters[number]}
            for number in sorted(semesters)
        ],
    }

out = os.path.join(ROOT, "syllabus-2026.js")
with open(out, "w", encoding="utf-8") as handle:
    handle.write("/* Generated from content/external/*-2026-seed.json — the B.E./B.Tech syllabus\n"
                 "   skeletons for every branch (8 semesters each). Regenerate with\n"
                 "   tools/make-syllabus-digest.py if the packs change. */\n")
    handle.write("window.VRIDDHI_SYLLABI = " + json.dumps(registry, ensure_ascii=False) + ";\n")

courses = sum(len(s["semesters"]) for s in [registry[k] for k in registry])
print(f"wrote {out}: {len(registry)} branches, "
      f"{sum(len(t['semesters']) for t in registry.values())} semester blocks, "
      f"{sum(len(c['courses']) for t in registry.values() for c in t['semesters'])} courses")
