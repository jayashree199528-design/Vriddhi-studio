#!/usr/bin/env python3
"""Convert seed lessons (content/seed/cse-sem1-lessons.json) into demo_server.py
SEED entries, so the local demo storefront shows every authored lesson.

    python3 tools/seed-to-demo.py            # convert any NEW mapped lessons
    python3 tools/seed-to-demo.py --check    # verify demo_server.py parses + counts

The lesson-id → demo-id map below decides which seed lessons become demo
entries. Ids already present in demo_server.py are skipped, so the tool is
idempotent and can be re-run after each authoring batch (m3, m4, …, new
subjects) — just extend the map first.
"""

import json
import re
import sys

SEED_PATH = "content/seed/cse-sem1-lessons.json"
DEMO_PATH = "demo_server.py"

# seed lesson id -> demo storefront id (les-…)
DEMO_IDS = {
    "cse-bcse104-m1-t1": "les-algo-fundamentals",
    "cse-bcse104-m1-t2": "les-flowcharts",
    "cse-bcse104-m1-t3": "les-big-o",
    "cse-bcse104-m1-t4": "les-searching",
    "cse-bcse104-m1-t5": "les-sorting",
    "cse-bmat101-m1-t1": "les-matrices",
    "cse-bcse104-m4-t1": "les-c-pointers",
    "cse-bcse104-m2-t1": "les-loops-fundamentals",
    "cse-bcse104-m2-t2": "les-trace-tables",
    "cse-bcse104-m2-t3": "les-arrays-indexing",
    "cse-bcse104-m2-t4": "les-array-traversal",
    "cse-bcse104-m2-t5": "les-marks-analysis",
    "cse-bcse104-m3-t1": "les-function-anatomy",
    "cse-bcse104-m3-t2": "les-call-by-value",
    "cse-bcse104-m3-t3": "les-scope-and-arrays",
    "cse-bcse104-m3-t4": "les-recursion-basics",
    "cse-bcse104-m3-t5": "les-recursion-traces",
    "cse-bcse104-m4-t2": "les-addr-vs-value",
    "cse-bcse104-m4-t3": "les-null-dangling",
    "cse-bcse104-m4-t4": "les-pointers-arrays",
    "cse-bcse104-m4-t5": "les-pointer-swap",
    "cse-bcse104-m5-t1": "les-struct-records",
    "cse-bcse104-m5-t2": "les-union-enum",
    "cse-bcse104-m5-t3": "les-file-streams",
    "cse-bcse104-m5-t4": "les-eof-cleanup",
    "cse-bcse104-m5-t5": "les-file-copy",
}


def py_str(value):
    return json.dumps(value, ensure_ascii=False)


def scene_call(slide):
    anim = slide.get("animation", {})
    lines = [
        f"        scene({py_str(slide['kind'])}, {py_str(slide['kicker'])}, {py_str(slide['title'])},",
        f"              {py_str(slide['body'])},",
        f"              {py_str(slide.get('narration', ''))},",
    ]
    if slide.get("steps"):
        lines.append(f"              steps={py_str(slide['steps'])},")
    lines.append(f"              visual={py_str(anim.get('visualType', 'concept-map'))},")
    if anim.get("visualValues"):
        lines.append(f"              values={py_str(anim['visualValues'])},")
    lines.append(f"              labels={py_str(anim.get('visualLabels', []))}),")
    return "\n".join(lines)


def entry_block(lesson, demo_id):
    scenes = "\n".join(scene_call(s) for s in lesson["slides"])
    practice = ",\n".join(
        "            {\n"
        f"                \"question\": {py_str(q['question'])},\n"
        f"                \"options\": {py_str(q['options'])},\n"
        f"                \"answerIndex\": {q['answerIndex']},\n"
        f"                \"explanation\": {py_str(q['explanation'])},\n"
        "            }"
        for q in lesson["practice"]
    )
    return (
        "    {\n"
        f"        \"id\": \"{demo_id}\",\n"
        f"        \"program\": {py_str(lesson['program'])},\n"
        f"        \"branch\": {py_str(lesson['branch'])},\n"
        f"        \"subject\": {py_str(lesson['subject'])},\n"
        f"        \"module\": {py_str(lesson['module'])},\n"
        f"        \"topic\": {py_str(lesson['topic'])},\n"
        f"        \"summary\": {py_str(lesson['summary'])},\n"
        "        \"scenes\": [\n"
        f"{scenes}\n"
        "        ],\n"
        "        \"practice\": [\n"
        f"{practice}\n"
        "        ],\n"
        "    },"
    )


def existing_demo_ids(src):
    return set(re.findall(r'"id": "(les-[^"]+)"', src))


def main():
    check_only = "--check" in sys.argv
    seed = json.load(open(SEED_PATH))
    src = open(DEMO_PATH).read()
    present = existing_demo_ids(src)

    pending = []
    for lesson in seed["lessons"]:
        demo_id = DEMO_IDS.get(lesson["id"])
        if not demo_id:
            continue
        if demo_id in present:
            continue
        pending.append((lesson, demo_id))

    print(f"seed lessons: {len(seed['lessons'])} | demo entries present: {len(present)} | pending conversion: {len(pending)}")
    if check_only or not pending:
        return

    anchor = "\n]\n\n\ndef seed_catalog"
    if src.count(anchor) != 1:
        sys.exit("SEED array closing anchor not found exactly once — inspect demo_server.py")
    blocks = "\n".join(entry_block(lesson, demo_id) for lesson, demo_id in pending)
    src = src.replace(anchor, "\n" + blocks + "\n]\n\n\ndef seed_catalog")
    open(DEMO_PATH, "w").write(src)
    for lesson, demo_id in pending:
        print(f"  + {demo_id}  ({lesson['topic']})")
    print(f"demo_server.py: added {len(pending)} entries")


if __name__ == "__main__":
    main()
