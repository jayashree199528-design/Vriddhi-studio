#!/usr/bin/env python3
"""End-to-end funnel test against demo_server.py.

Run the server first, then:
    python3 demo_server.py &
    python3 test_demo_funnel.py

Or let the test start its own server on a spare port:
    python3 test_demo_funnel.py --spawn

This is the test a human would run by clicking. It asserts the commercial
rules a paying learner feels:
  * the catalogue is readable without an account, and leaks no answers
  * the free allowance is three lessons, re-opening is free
  * the fourth lesson is refused, with a paywall that names the real price
  * a Subject Pass opens its own subject and NOT another one
  * a replayed payment does not extend the plan twice
  * practice is withheld until the lesson is open, and graded server-side
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse

# Windows consoles default to a legacy codec (cp1252) that cannot print the
# arrows and middle dots used in check names — the funnel must never die on
# its own output (owner deploy crash: 'charmap' codec can't encode \u2192).
# Force UTF-8, and replace anything the terminal still cannot show.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("", 0))
        return sock.getsockname()[1]


class Client:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        self.token = None

    def post(self, path: str, body: dict | None = None, expect: int = 200):
        request = urllib.request.Request(
            f"{self.base}{path}",
            data=json.dumps(body or {}).encode("utf-8"),
            headers={
                "content-type": "application/json",
                **({"authorization": f"Bearer {self.token}"} if self.token else {}),
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=25) as response:
                payload = json.loads(response.read().decode("utf-8"))
                status = response.status
        except urllib.error.HTTPError as error:
            payload = json.loads(error.read().decode("utf-8") or "{}")
            status = error.code
        if status != expect:
            raise AssertionError(f"{path} returned {status}, expected {expect}: {payload}")
        return payload


def raw_get(base: str, path: str) -> tuple[int, str]:
    """Send an un-normalized GET path (urllib collapses `..` before sending)."""
    parsed = urllib.parse.urlsplit(base)
    with socket.create_connection((parsed.hostname, parsed.port or 80), timeout=5) as sock:
        sock.sendall(
            f"GET {path} HTTP/1.1\r\nHost: {parsed.netloc}\r\nConnection: close\r\n\r\n".encode("ascii")
        )
        chunks = []
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            chunks.append(chunk)
    data = b"".join(chunks).decode("utf-8", errors="replace")
    status = int(data.split(" ", 2)[1]) if data.startswith("HTTP/") else 0
    return status, data


PASSED: list[str] = []
FAILED: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        PASSED.append(name)
        print(f"  ok   {name}")
    else:
        FAILED.append(name)
        print(f"  FAIL {name} {detail}")


def run(base: str) -> None:
    anonymous = Client(base)
    learner = Client(base)

    print("\n1. catalogue is public and leaks nothing")
    catalog = anonymous.post("/api/listCatalog")
    lessons = catalog["lessons"]
    check("catalogue readable without an account", len(lessons) >= 4, f"got {len(lessons)}")
    serialized = json.dumps(catalog)
    check("no answer index in any listing", "answerIndex" not in serialized)
    check("no full deck in any listing", '"scenes"' not in serialized)
    check("teaser scenes are provided", all(len(l["previewScenes"]) == 3 for l in lessons))
    check("every card has a duration", all(l["durationLabel"] for l in lessons))

    print("\n1a. the browse page is small and the search cards load on demand")
    index = anonymous.post("/api/getCatalogIndex")
    check("the course list arrives without every lesson card", "lessons" not in index)
    check("courses carry their semester counts",
          all(isinstance(c.get("bySemester"), dict) for g in index["programmes"] for c in g["courses"]))
    check("one free lesson per programme is on offer", len(index["showcase"]) >= 1)
    check("the free-lesson row is capped at three", len(index["featured"]) <= 3)
    cards = anonymous.post("/api/getCatalogLessons")
    check("search asks for the cards separately", len(cards["lessons"]) >= 4)
    check("and they are the same lessons", {c["id"] for c in cards["lessons"]} >= {l["id"] for l in lessons})
    check("the browse response is far smaller than the cards",
          len(json.dumps(index)) < len(json.dumps(cards)),
          f'{len(json.dumps(index))} vs {len(json.dumps(cards))}')

    print("\n1b. the catalogue filters actually filter")
    for label, body, expect in [
        ("by program", {"program": "B.Com"}, "B.Com"),
        ("by subject", {"subject": "Microeconomics"}, "Microeconomics"),
        ("by semester", {"semester": "3"}, None),
    ]:
        result = anonymous.post("/api/listCatalog", body)
        picked = result["lessons"]
        if expect:
            check(f"{label} returns only that filter", all(
                (l["program"] == expect or l["subject"] == expect) for l in picked
            ), str([(l["program"], l["subject"]) for l in picked]))
        check(f"{label} returns something", len(picked) >= 1, f"got {len(picked)}")
        check(f"{label} is echoed back", any(result.get("filters", {}).values()), str(result.get("filters")))

    everything = anonymous.post("/api/listCatalog")
    narrowed = anonymous.post("/api/listCatalog", {"semester": "3"})
    check(
        "a semester filter returns fewer than everything",
        len(narrowed["lessons"]) < len(everything["lessons"]) or len(narrowed["lessons"]) == 1,
        f"{len(narrowed['lessons'])} of {len(everything['lessons'])}",
    )

    print("\n2. a new learner starts on the free plan")
    signup = learner.post("/api/demo/signup", {"email": "funnel@example.com", "password": "secret123"})
    learner.token = signup["token"]
    plan = learner.post("/api/getMyEntitlement")
    check("plan is free", plan["planId"] == "free")
    check("allowance is three", plan["monthlyLessonLimit"] == 3)
    check("nothing used yet", plan["usedThisMonth"] == 0)

    print("\n3. the free allowance behaves like a person expects")
    first = learner.post("/api/getLesson", {"lessonId": "les-elasticity"})
    check("first lesson opens", first["allowed"] is True)
    check("first lesson consumes a credit", first["consumedFreeCredit"] is True)
    check("the deck has seven scenes", len(first["lesson"]["scenes"]) == 7)
    check("narration is present", first["lesson"]["narrationAvailable"] is True)

    again = learner.post("/api/getLesson", {"lessonId": "les-elasticity"})
    check("re-opening is allowed", again["allowed"] is True)
    check("re-opening does not consume", again["consumedFreeCredit"] is False)
    check("and says why", again["reason"] == "already_unlocked")

    for lesson_id in ("les-depreciation", "les-ohms-law"):
        response = learner.post("/api/getLesson", {"lessonId": lesson_id})
        check(f"{lesson_id} opens on the allowance", response["consumedFreeCredit"] is True)

    blocked = learner.post("/api/getLesson", {"lessonId": "les-cashflow"})
    check("the fourth lesson is refused", blocked["allowed"] is False)
    check("reason is the free limit", blocked["reason"] == "free_limit_reached")
    check("paywall names the limit", "3 free lessons" in blocked["paywall"]["headline"])
    check("paywall suggests a subject pass", blocked["paywall"]["suggestedPlan"] == "subject_pass")

    print("\n4. practice is gated and graded on the server")
    practice = learner.post("/api/getLessonPractice", {"lessonId": "les-elasticity"})
    check("practice is available for an unlocked lesson", practice["allowed"] is True)
    check("five questions", len(practice["questions"]) == 5)
    check("four options each", all(len(q["options"]) == 4 for q in practice["questions"]))
    check("answers are stripped before sending", "answerIndex" not in json.dumps(practice))
    check("no explanations before submission", "explanation" not in json.dumps(practice))

    locked_practice = learner.post("/api/getLessonPractice", {"lessonId": "les-cashflow"})
    check("practice is withheld for a paywalled lesson", locked_practice["allowed"] is False)

    grade = learner.post("/api/submitPracticeAttempt", {
        "lessonId": "les-elasticity",
        "attemptId": "attempt-1",
        "answers": {
            "les-elasticity-p1": 0,
            "les-elasticity-p2": 1,
            "les-elasticity-p3": 0,
            "les-elasticity-p4": 0,
            "les-elasticity-p5": 2,
        },
    })
    check("two of five correct", grade["score"] == 2 and grade["total"] == 5, str(grade.get("score")))
    check("percentage is computed", grade["percent"] == 40)
    check("did not pass at 40 percent", grade["passed"] is False)
    check("missed questions are named", len(grade["mistakes"]) == 3)
    check("explanation returned after grading", bool(grade["results"][0]["explanation"]))

    partial = learner.post("/api/submitPracticeAttempt", {
        "lessonId": "les-elasticity",
        "attemptId": "attempt-2",
        "answers": {"les-elasticity-p1": 0},
    })
    check("omitted answers count as wrong", partial["score"] <= 1)

    print("\n5. buying a subject pass")
    order = learner.post("/api/createPlanOrder", {"planId": "subject_pass", "subject": "Microeconomics"})
    check("order carries the server price", order["amountPaise"] == 19900)
    check("order id returned", bool(order["orderId"]))

    bad_order = Client(base)
    bad_order.token = learner.token
    try:
        bad_order.post("/api/createPlanOrder", {"planId": "subject_pass"}, expect=400)
        check("a subject pass without a subject is refused", True)
    except AssertionError as error:
        check("a subject pass without a subject is refused", False, str(error))

    confirmed = learner.post("/api/confirmCheckoutPayment", {"orderId": order["orderId"]})
    check("payment activates the plan", confirmed["ok"] is True)
    after = learner.post("/api/getMyEntitlement")
    check("plan is now subject_pass", after["planId"] == "subject_pass")
    check("forty-five days", after["daysRemaining"] == 45)
    check("scoped to the subject bought", after["scopeSubject"] == "Microeconomics")

    replay = learner.post("/api/confirmCheckoutPayment", {"orderId": order["orderId"]})
    check("a replayed payment is idempotent", replay.get("alreadyPaid") is True)
    still = learner.post("/api/getMyEntitlement")
    check("replay did not extend the window", still["daysRemaining"] == 45)

    print("\n6. the pass is scoped, not a blanket unlock")
    physics = learner.post("/api/getLesson", {"lessonId": "les-ohms-law"})
    check("another subject is refused", physics["allowed"] is False)
    check("reason is out of scope", physics["reason"] == "out_of_scope")
    owned = learner.post("/api/getLesson", {"lessonId": "les-elasticity"})
    check("the bought subject still opens", owned["allowed"] is True)
    check("and no longer consumes credits", owned["consumedFreeCredit"] is False)

    print("\n7. the learner's own data")
    revision = learner.post("/api/getRevisionQueue")
    check("revision queue responds", isinstance(revision["items"], list))
    check("nothing due the same day", revision["dueCount"] == 0)
    progress = learner.post("/api/getMyProgress")
    check("progress reports the plan", progress["plan"]["planId"] == "subject_pass")
    check("progress counts practice", progress["lessonsPractised"] >= 1)
    check("progress groups by subject", any(s["subject"] == "Microeconomics" for s in progress["subjects"]))

    print("\n8. an anonymous visitor cannot act on lessons")
    try:
        anonymous.post("/api/getLesson", {"lessonId": "les-elasticity"}, expect=401)
        check("lessons require sign-in", True)
    except AssertionError as error:
        check("lessons require sign-in", False, str(error))

    print("\n9. one learner cannot touch another's order")
    other = Client(base)
    other.token = other.post("/api/demo/signup", {"email": "other@example.com", "password": "secret123"})["token"]
    try:
        other.post("/api/confirmCheckoutPayment", {"orderId": order["orderId"]}, expect=403)
        check("another account cannot confirm someone else's order", True)
    except AssertionError as error:
        check("another account cannot confirm someone else's order", False, str(error))

    print("\n10. a semester pass is scoped to its semester (owner: buy 1 sem, get 1 sem)")
    sem = Client(base)
    sem.token = sem.post("/api/demo/signup", {"email": "sem1@example.com", "password": "secret123"})["token"]
    missing = sem.post("/api/createPlanOrder", {"planId": "semester"}, expect=400)
    check("a semester order demands its programme", "programme" in missing["error"])
    sem_order = sem.post("/api/createPlanOrder", {
        "planId": "semester", "programme": "B.E. / B.Tech", "semester": "1",
    })
    check("semester order carries the scope", sem_order["planId"] == "semester")
    sem.post("/api/confirmCheckoutPayment", {"orderId": sem_order["orderId"]})
    sem_plan = sem.post("/api/getMyEntitlement")
    check("plan is semester", sem_plan["planId"] == "semester")
    check("scoped to the bought semester", sem_plan["scopeSemester"] == "1")
    check("scoped to the bought programme", sem_plan["scopeProgramme"] == "B.E. / B.Tech")
    inside = sem.post("/api/getLesson", {"lessonId": "les-loops-fundamentals"})
    check("a Semester 1 lesson opens on a Semester 1 pass", inside["allowed"] is True)
    check("opened via the semester plan", inside.get("viaPlan") == "semester")
    outside = sem.post("/api/getLesson", {"lessonId": "les-diff-equations"})
    check("same programme, Semester 2 → refused", outside["allowed"] is False)
    check("reason is out of scope", outside["reason"] == "out_of_scope")
    check("paywall names the semester wall", "Semester 2" in outside["paywall"]["headline"])
    check("paywall suggests the semester pass", outside["paywall"]["suggestedPlan"] == "semester")
    sem_practice = sem.post("/api/getLessonPractice", {"lessonId": "les-diff-equations"})
    check("practice is withheld outside the semester", sem_practice["allowed"] is False)

    print("\n11. translation endpoint is honest in demo mode (5 languages live)")
    translation = sem.post("/api/translateLesson", {"lessonId": "les-loops-fundamentals", "lang": "kn"})
    check("demo translation says it is not switched on yet", translation.get("unavailable") is True)
    check("the note names the launch languages", "Kannada" in translation.get("note", ""))
    bad_lang = sem.post("/api/getLesson", {"lessonId": "les-loops-fundamentals"})
    check("the lesson still opens while translation is off", bad_lang["allowed"] is True)
    anonymous_translation = anonymous.post("/api/translateLesson", {"lessonId": "les-loops-fundamentals", "lang": "kn"}, expect=401)
    check("translation requires sign-in", "Sign in" in anonymous_translation["error"])

    print("\n12. the demo server serves only public web assets")
    for path in (
        "/../../../etc/passwd", "/.git/config", "/.firebaserc",
        "/demo_server.py", "/content/seed/cse-sem1-lessons.json",
    ):
        status, body = raw_get(base, path)
        check(f"refuses {path}", status == 404 and "not found" in body.lower(), f"HTTP {status}")
    status, body = raw_get(base, "/prep.html")
    check("still serves the storefront", status == 200 and "<!doctype html>" in body.lower())
    status, _ = raw_get(base, "/art/brand/icon-192.png")
    check("still serves art assets", status == 200)


def main() -> int:
    spawn = "--spawn" in sys.argv
    base = os.environ.get("DEMO_BASE", "http://127.0.0.1:8080")
    process = None

    if spawn:
        port = free_port()
        base = f"http://127.0.0.1:{port}"
        process = subprocess.Popen(
            [sys.executable, os.path.join(ROOT, "demo_server.py")],
            cwd=ROOT,
            env={**os.environ, "PORT": str(port), "HOST": "127.0.0.1"},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        for _ in range(50):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            print("demo server did not start")
            if process.stderr:
                print(process.stderr.read().decode()[:800])
            return 1

    print(f"Funnel test against {base}")
    try:
        run(base)
    except Exception as error:  # noqa: BLE001
        FAILED.append(f"crashed: {error}")
        print(f"\n  CRASH {type(error).__name__}: {error}")
    finally:
        if process:
            process.terminate()
            process.wait(timeout=10)

    print(f"\n{len(PASSED)} passed, {len(FAILED)} failed")
    if FAILED:
        for name in FAILED:
            print(f"  - {name}")
        return 1
    print("Funnel behaves as specified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
