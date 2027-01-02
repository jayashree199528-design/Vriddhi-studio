#!/usr/bin/env python3
"""Regenerate company-prep-2026.js from content/external/company-patterns-2026.json.

The storefront page `companies.html` needs the company patterns *and* the real
aptitude topics they point at. Both live in files that hosting never serves
(`content/**` is in the ignore list), so this writes one small JS payload:

    window.VRIDDHI_COMPANIES = { ... }

Module references in the JSON are written as `quant:5`, `lr:8`, `verbal:13`.
Here they are resolved against the aptitude pack, so a company can never point
at a module that does not exist — a broken reference stops the build instead of
producing a dead "Practise" button on the page.

Run from the repo root:
    python3 tools/make-company-prep.py
"""
import json
import os
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPEC = os.path.join(ROOT, "content", "external", "company-patterns-2026.json")
APTITUDE = os.path.join(ROOT, "content", "seed", "apt-2026-lessons.json")
OUT = os.path.join(ROOT, "company-prep-2026.js")

MODULE_RX = re.compile(r"^Module\s+(\d{1,2})\s*[·.]\s*(.+)$")


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def load_aptitude_modules():
    """{subject: {module_number: {title, lessons, sampleTopic}}} from the pack."""
    payload = read_json(APTITUDE)
    lessons = payload["lessons"] if isinstance(payload, dict) else payload
    subjects = {}
    for lesson in lessons:
        subject = (lesson.get("subject") or "").strip()
        match = MODULE_RX.match((lesson.get("module") or "").strip())
        if not subject or not match:
            continue
        number = int(match.group(1))
        title = match.group(2).strip()
        bucket = subjects.setdefault(subject, {})
        entry = bucket.setdefault(number, {"number": number, "title": title, "lessons": 0, "sampleTopic": ""})
        entry["lessons"] += 1
        if not entry["sampleTopic"]:
            entry["sampleTopic"] = (lesson.get("topic") or "").strip()
    return subjects


# Modules are stored once in a registry and referenced as [topicKey, number],
# so 321 links do not carry 321 copies of the same title.
registry = {}


def resolve(spec, modules_by_subject, where):
    """Validate 'quant:5' and register the module, returning a compact reference."""
    topic_key, _, number = str(spec).partition(":")
    subject = (spec_topics or {}).get(topic_key)
    if not subject:
        raise SystemExit(f"{where}: unknown topic key '{topic_key}' (expected one of {sorted(spec_topics)})")
    if not number.isdigit():
        raise SystemExit(f"{where}: '{spec}' is not <topic>:<module number>")
    module = modules_by_subject.get(subject, {}).get(int(number))
    if not module:
        raise SystemExit(f"{where}: {subject} has no module {number} in the aptitude pack")
    registry.setdefault(topic_key, {})[str(module["number"])] = {
        "subject": subject,
        "title": module["title"],
        "lessons": module["lessons"],
        "sampleTopic": module["sampleTopic"],
    }
    return [topic_key, module["number"]]


spec = read_json(SPEC)
spec_topics = spec.get("topics") or {}
modules_by_subject = load_aptitude_modules()

companies = []
for company in spec["companies"]:
    out_company = {
        "id": company["id"],
        "name": company["name"],
        "kind": company.get("kind", ""),
        "patternConfidence": company.get("patternConfidence", "reported"),
        "verifyNote": company.get("verifyNote", ""),
        "apply": company.get("apply") or {},
        "sources": company.get("sources") or [],
        "audiences": {},
    }
    for audience_id, audience in (company.get("audiences") or {}).items():
        rounds = []
        for round_index, round_ in enumerate(audience.get("rounds") or []):
            where = f"{company['id']}/{audience_id}/round {round_index + 1}"
            sections = []
            for section in round_.get("sections") or []:
                entry = {"difficulty": section.get("difficulty", "moderate")}
                if section.get("note"):
                    entry["note"] = section["note"]
                if section.get("topic"):
                    # A section may span several modules; the page links to each,
                    # in syllabus order, so a student can practise the whole span.
                    entry["refs"] = [
                        resolve(f"{section['topic']}:{number}", modules_by_subject, where)
                        for number in (section.get("modules") or [])
                    ]
                sections.append(entry)
            rounds.append({
                "name": round_.get("name", ""),
                "format": round_.get("format", ""),
                "minutes": round_.get("minutes") or 0,
                # An alternative route is a choice, not an extra stage: it must
                # never be added to the card's "minutes of tests" total.
                "optional": bool(round_.get("optional")),
                "note": round_.get("note", ""),
                "sections": sections,
            })
        out_company["audiences"][audience_id] = {
            "roles": audience.get("roles") or [],
            "eligibility": audience.get("eligibility") or {},
            "rounds": rounds,
            "difficulty": audience.get("difficulty", "moderate"),
            "focus": audience.get("focus", ""),
            "practicePlan": audience.get("practicePlan", ""),
            "shelfNote": audience.get("shelfNote", ""),
        }
    companies.append(out_company)

payload = {
    "version": spec.get("version", 1),
    "checkedOn": spec.get("checkedOn", ""),
    "about": spec.get("about", ""),
    "sections": spec.get("sections") or [],
    "topics": spec_topics,
    "modules": {topic: {number: registry[topic][number] for number in sorted(registry[topic], key=int)}
                for topic in sorted(registry)},
    "companies": companies,
}

with open(OUT, "w", encoding="utf-8") as handle:
    handle.write("/* Generated from content/external/company-patterns-2026.json — company\n"
                 "   placement patterns, eligibility and application routes, with every\n"
                 "   practice reference resolved against the aptitude pack.\n"
                 "   Regenerate with tools/make-company-prep.py if either file changes. */\n")
    handle.write("window.VRIDDHI_COMPANIES = " + json.dumps(payload, ensure_ascii=False) + ";\n")

cards = sum(len(company["audiences"]) for company in companies)
modules = sum(
    len(section.get("refs") or [])
    for company in companies
    for audience in company["audiences"].values()
    for round_ in audience["rounds"]
    for section in round_["sections"]
)
print(f"wrote {OUT}: {len(companies)} companies, {cards} audience cards, {modules} module links")
