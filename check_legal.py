#!/usr/bin/env python3
"""Fail while the published legal pages still contain placeholders.

A privacy notice with "registered business name" left in it is worse than no
notice at all: it is evidence that compliance was intended and abandoned. This
checker is meant to run in CI and in the launch rehearsal, so the pages cannot
go live half-filled.

    python3 check_legal.py              # exits 1 if any placeholder remains
    python3 check_legal.py --list       # just list them
    python3 check_legal.py --soft       # report, but exit 0 (used by CI)

`--soft` exists because a check that is red on every pull request stops being
read. While the business details are still being gathered, CI reports them as
warnings; `deploy.sh` keeps the hard gate, which is the moment it actually
matters. Do not use `--soft` in a deploy path.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PAGES = ["privacy.html", "terms.html"]

# The pages mark placeholders with class="fill", which renders as a dashed box.
PLACEHOLDER = re.compile(r'<span class="fill">(.*?)</span>', re.S)

# These strings are what a real page must also contain, so an empty or stub file
# cannot pass by simply having no placeholders.
REQUIRED = {
    "privacy.html": [
        "Grievance officer",
        "DPDP Act",
        "delete",
        "Razorpay",
        "asia-south1",
        "under 18",
        "Data Protection Board",
    ],
    "terms.html": [
        "Refund policy",
        "7 days",
        "fewer than 5 lessons",
        "Consumer Protection Act",
        "GST",
        "not a university",
    ],
}


def strip_tags(value: str) -> str:
    return re.sub(r"<[^>]+>", "", value).strip()


def check_page(path: Path) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    missing: list[str] = []
    if not path.exists():
        problems.append(f"{path.name}: file is missing")
        return problems, missing

    html = path.read_text(encoding="utf-8")

    for match in PLACEHOLDER.finditer(html):
        placeholder = strip_tags(match.group(1)) or "(empty)"
        problems.append(f"{path.name}: placeholder not filled → “{placeholder}”")

    for needle in REQUIRED.get(path.name, []):
        if needle.lower() not in html.lower():
            missing.append(f"{path.name}: required statement missing → “{needle}”")

    # A stub page must not pass.
    if len(strip_tags(html)) < 1_500:
        problems.append(f"{path.name}: page looks like a stub ({len(strip_tags(html))} chars of text)")

    return problems, missing


def main() -> int:
    list_only = "--list" in sys.argv
    soft = "--soft" in sys.argv
    all_problems: list[str] = []
    all_missing: list[str] = []

    for name in PAGES:
        problems, missing = check_page(ROOT / name)
        all_problems.extend(problems)
        all_missing.extend(missing)

    if list_only:
        for line in all_problems:
            print(line)
        print(f"\n{len(all_problems)} placeholder(s) to fill.")
        return 0

    for line in all_problems:
        print(f"BLOCKER  {line}")
    for line in all_missing:
        print(f"INCOMPLETE  {line}")

    if all_problems or all_missing:
        print(
            f"\n{len(all_problems)} placeholder(s) and {len(all_missing)} missing statement(s)."
            "\nThese pages are a launch blocker: fill them, then re-run this check."
        )
        if soft:
            print(
                "\nReported as a warning because --soft was passed."
                "\n`deploy.sh` still refuses to deploy while these remain."
            )
            return 0
        return 1

    print("Legal pages are complete and placeholder-free.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
