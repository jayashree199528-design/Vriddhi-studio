#!/usr/bin/env python3
"""Sandbox demo backend for the Vriddhi Lesson Studio storefront.

WHY THIS EXISTS
    The real storefront talks to Firebase callables that are not deployed in
    this sandbox. Without this, the page opens on "the catalogue could not
    load" and the product cannot be tested by a person clicking it.

WHAT IT IS NOT
    It is not a production server and must never be deployed. It is a faithful
    *mirror of the contract*, backed by the same b2c-logic.js / practice-logic.js
    rules the live functions use, with in-memory state and a fake payment.

    The two things it deliberately fakes are the two things that need a real
    account: Firebase Auth and Razorpay. Everything else — plan scoping, the
    free allowance, idempotent consumption, grading, the revision ladder —
    runs through the real rules by shelling out to Node.

Run:
    python3 demo_server.py            # http://127.0.0.1:8080
    PORT=9000 python3 demo_server.py
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
SERVE_DIR = ROOT
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8080"))

# The demo server's document root is the repository root, so an unrestricted
# static handler would serve .git/config, .env, service-account keys and content
# seeds next to the storefront. Ship only the files the web app actually needs.
WEB_ROOT_FILES = {
    "index.html", "prep.html", "offline.html", "privacy.html", "terms.html",
    "staff-login.html", "studio.html", "admin.html", "account.html",
    "companies.html",
    "app.js", "prep.js", "studio.js", "admin.js", "account.js", "companies.js",
    "lesson-visuals.js", "syllabus-2026.js", "company-prep-2026.js", "firebase-config.js",
    "manifest.webmanifest", "sw.js",
}

# The demo bridge: a thin Node shim over the real logic modules, so the sandbox
# cannot drift from what the deployed functions do.
BRIDGE = r"""
const path = require('node:path');
// With `node -e`, process.argv is [node, ...userArgs] — there is no script path.
const [fn, payload] = [process.argv[1], JSON.parse(process.argv[2] || '{}')];
const LIB = process.argv[3];
const b2c = require(path.join(LIB, 'b2c-logic.js'));
const practice = require(path.join(LIB, 'practice-logic.js'));

function out(value) { process.stdout.write(JSON.stringify(value)); }

try {
  if (fn === 'resolveAccount') {
    out(b2c.resolveAccount(payload.raw, payload.now));
  } else if (fn === 'decide') {
    const account = b2c.resolveAccount(payload.raw, payload.now);
    const decision = b2c.decideLessonAccess(account, payload.lesson, payload.now);
    const patch = decision.allowed && decision.willConsume
      ? b2c.applyConsumption(account, payload.lesson, decision, payload.now)
      : null;
    out({ account, decision, patch });
  } else if (fn === 'grade') {
    const grade = practice.gradeAttempt(payload.questions, payload.answers, { passMark: payload.passMark || 60 });
    const state = practice.mergeAttemptIntoState(payload.state || {}, payload.questions, grade, payload.now, payload.lessonId);
    out({ grade, state, mastery: practice.lessonMastery(state) });
  } else if (fn === 'queue') {
    out(practice.buildReviewQueue(payload.items, { now: payload.now, limit: payload.limit || 10 }));
  } else {
    out({ error: 'unknown fn ' + fn });
  }
} catch (error) {
  out({ error: error.message });
}
"""

# ── seed catalogue ──────────────────────────────────────────────────────────
# Real, reviewed-shape lessons across the programmes in the plan cards. Written
# by hand rather than generated so the demo shows the voice the product is for.

SCENE_KINDS = ["intro", "concept", "steps", "formula", "example", "trick", "recap"]


def scene(kind, kicker, title, body, narration="", steps=None, visual=None,
          labels=None, values=None, series=None, marker=None, shift=False,
          x_label=None, y_label=None):
    """One lesson scene.

    `visual` picks the diagram from lesson-visuals.js. Passing `values`, `series`,
    `marker` or `shift` makes the diagram carry the lesson's own numbers, which is
    the difference between an animation that teaches and one that decorates: a
    depreciation curve drawn with this lesson's ₹ figures is the explanation.
    """
    animation = {
        "visualType": visual or ("flow" if kind == "steps" else "concept-map"),
        "visualLabels": labels or [],
        "durationSeconds": 6,
    }
    if values:
        animation["visualValues"] = values
    if series:
        animation["series"] = series
    if marker:
        animation["marker"] = marker
    if shift:
        animation["shift"] = True
    if x_label:
        animation["xLabel"] = x_label
    if y_label:
        animation["yLabel"] = y_label
    return {
        "kind": kind,
        "kicker": kicker,
        "title": title,
        "body": body,
        "narration": narration or body,
        "steps": steps or [],
        "animation": animation,
    }


SEED = [
    {
        "id": "les-elasticity",
        "program": "B.Com",
        "branch": "Commerce",
        "subject": "Microeconomics",
        "module": "Semester 3 · Demand and supply",
        "topic": "Price elasticity of demand",
        "summary": "Why a small price change moves some products and not others.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Price elasticity of demand",
                  "Why a ₹5 change feels huge on a textbook and invisible on a phone plan.",
                  "Today we look at why the same price change means different things to different products.",
                  visual="supply-demand", shift=True),
            scene("concept", "THE CORE IDEA", "Responsiveness, not direction",
                  "Elasticity measures how much quantity reacts to a price change. Because it is a ratio of two percentages, it has no units — which is what lets you compare coffee with cars.",
                  "Elasticity is about responsiveness, not direction. It is a ratio of percentage changes, so it has no units.",
                  visual="bars", values=[0.25, 0.75, 1.0, 2.4],
                  labels=["Salt", "Coffee", "Unit", "Brand water"]),
            scene("steps", "BREAK IT DOWN", "Four steps, every time",
                  "Use the percentage method unless the question specifies point elasticity.",
                  "Here is the method you will use in the exam.",
                  steps=["Find the change in quantity", "Divide by the original quantity",
                         "Find the change in price", "Divide, then read the sign"],
                  labels=["Quantity", "Price"]),
            scene("formula", "FORMULA & KEY TERMS", "A ratio of percentages",
                  "Ed = (% change in quantity demanded) ÷ (% change in price). A negative sign is normal for most goods; |Ed| > 1 is elastic.",
                  labels=["Ed = %ΔQ ÷ %ΔP", "|Ed| > 1 → elastic", "no units"], visual="formula-set"),
            scene("example", "APPLY THE IDEA", "Worked example: the filter coffee",
                  "A café raises filter coffee from ₹30 to ₹36 and daily sales fall from 200 to 170 cups. %ΔQ = −15%, %ΔP = +20%, so Ed = −0.75. Demand is inelastic: raising the price still raised revenue."),
            scene("trick", "REMEMBER IT", "The revenue test",
                  "If price goes up and revenue goes up, demand is inelastic. If revenue falls, it is elastic. You can answer a 10-mark question from two numbers.",
                  visual="balance", values=[120, 120], labels=["Price ↑", "Revenue ↑"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Elasticity is a ratio of percentages, so it has no units. Use the revenue test to sanity-check your answer before you write it down."),
        ],
        "practice": [
            {
                "question": "A café raises its coffee price by 20% and quantity sold falls by 15%. What is the price elasticity of demand?",
                "options": ["−0.75", "−1.33", "+0.75", "+5.00"],
                "answerIndex": 0,
                "explanation": "Ed = %ΔQ ÷ %ΔP = −15 ÷ 20 = −0.75. The sign is negative for an ordinary good, which is expected.",
            },
            {
                "question": "With |Ed| = 0.4, demand is best described as:",
                "options": ["Elastic", "Inelastic", "Perfectly elastic", "Unit elastic"],
                "answerIndex": 1,
                "explanation": "Any |Ed| below 1 is inelastic: quantity responds proportionally less than price.",
            },
            {
                "question": "A seller raises price and total revenue also rises. This tells you demand is:",
                "options": ["Elastic", "Inelastic", "Perfectly elastic", "Impossible to tell"],
                "answerIndex": 1,
                "explanation": "The revenue test: price up and revenue up means the quantity drop did not offset the price gain, so demand is inelastic.",
            },
            {
                "question": "Why does elasticity have no units?",
                "options": [
                    "Because prices are always in rupees",
                    "Because it is a ratio of two percentage changes",
                    "Because quantity is measured in kilograms",
                    "Because economists ignore units",
                ],
                "answerIndex": 1,
                "explanation": "A percentage divided by a percentage cancels the units, which is why you can compare coffee with cars.",
            },
            {
                "question": "Which product is most likely to have the most elastic demand?",
                "options": ["Insulin for a diabetic patient", "A specific brand of bottled water", "Salt", "Electricity for a factory"],
                "answerIndex": 1,
                "explanation": "Elasticity rises with the availability of close substitutes. A specific water brand has many; insulin has none.",
            },
        ],
    },
    {
        "id": "les-depreciation",
        "program": "B.Com",
        "branch": "Commerce",
        "subject": "Financial Accounting",
        "module": "Semester 2 · Final accounts",
        "topic": "Depreciation: straight line vs written down value",
        "summary": "Two methods, one exam question, and the trap that costs marks.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Depreciation is an allocation, not a loss",
                  "It spreads the cost of an asset across the years that benefit from it.",
                  visual="area-growth", x_label="Years", y_label="Cost allocated"),
            scene("concept", "THE CORE IDEA", "Matching, not market value",
                  "Depreciation matches an asset’s cost to the revenue it helps earn. It is not a guess at resale value, so a machine does not ‘lose’ ₹40,000 in year one — the business simply charges that slice of its cost.",
                  labels=["Cost", "Useful life", "Matching"]),
            scene("steps", "BREAK IT DOWN", "Straight line, four steps",
                  "The method an examiner expects unless the question says WDV.",
                  steps=["Cost less scrap value", "Divide by useful life", "Charge the same amount each year",
                         "Stop at scrap value"],
                  labels=["Cost", "Life"]),
            scene("formula", "FORMULA & KEY TERMS", "The two formulas",
                  "Straight line = (Cost − Scrap) ÷ Life. Written down value = Opening book value × Rate. WDV charges more in early years.",
                  labels=["SLM = (Cost − Scrap) ÷ Life", "WDV = Book value × Rate"], visual="formula-set"),
            scene("example", "APPLY THE IDEA", "Worked example: a ₹2,00,000 machine",
                  "Cost ₹2,00,000, scrap ₹20,000, life 6 years. Straight line = (2,00,000 − 20,000) ÷ 6 = ₹30,000 every year. At 15% WDV, year one is ₹30,000 and year two is ₹25,500 — the charge falls as the book value falls.",
                  visual="line-chart", x_label="Years", y_label="Book value (₹’000)",
                  # Straight line: 200 → 50 at a constant 25 a year.
                  # WDV at 15%: 200, 170, 144.5, 122.8, 104.4, 88.8 — each year's
                  # drop is smaller than the last, so the curve flattens. That
                  # flattening *is* the lesson, and a straight line would teach it wrong.
                  series=[
                      {"points": [[0, 200], [20, 170], [40, 140], [60, 110], [80, 80], [100, 50]]},
                      {"points": [[0, 200], [20, 170], [40, 144], [60, 123], [80, 104], [100, 89]],
                       "dashed": True},
                  ],
                  marker={"x": 40, "y": 144, "label": "WDV yr 2"}),
            scene("example", "READ THE CHART", "Two lines, one exam question",
                  "The straight line falls evenly; the written-down value curve flattens because each year’s charge is a percentage of a smaller balance. If the question asks why WDV charges less later, the chart is the answer.",
                  visual="line-chart", x_label="Years", y_label="Book value (₹’000)",
                  series=[
                      {"points": [[0, 200], [20, 170], [40, 140], [60, 110], [80, 80], [100, 50]]},
                      {"points": [[0, 200], [20, 170], [40, 144], [60, 123], [80, 104], [100, 89]],
                       "dashed": True},
                  ]),
            scene("trick", "REMEMBER IT", "The under-charge trap",
                  "In WDV, forgetting to apply the rate to the *written down* value rather than the original cost is the single most common mark-losing mistake.",
                  visual="bars", values=[200, 170, 144, 122],
                  labels=["Cost", "Yr 1", "Yr 2", "Yr 3"]),
            scene("recap", "QUICK RECAP", "Before you write",
                  "Straight line is equal every year; WDV is a fixed rate on a falling balance. Always subtract scrap before dividing."),
        ],
        "practice": [
            {
                "question": "An asset costs ₹1,00,000 with scrap ₹10,000 and a life of 5 years. Annual straight-line depreciation is:",
                "options": ["₹18,000", "₹20,000", "₹22,000", "₹10,000"],
                "answerIndex": 0,
                "explanation": "(1,00,000 − 10,000) ÷ 5 = ₹18,000. Dividing the full cost by five is the classic error.",
            },
            {
                "question": "Under the written down value method, the depreciation charge each year:",
                "options": ["Stays constant", "Increases each year", "Decreases each year", "Equals scrap value"],
                "answerIndex": 2,
                "explanation": "The rate is applied to a falling book value, so the rupee charge falls over time.",
            },
            {
                "question": "Depreciation is best described as:",
                "options": ["A cash payment", "An allocation of cost over useful life", "The resale value of an asset", "A provision for repairs"],
                "answerIndex": 1,
                "explanation": "Depreciation allocates cost; it involves no cash outflow in the year it is charged.",
            },
            {
                "question": "WDV rate 10% on an asset bought for ₹50,000. Year-two depreciation is:",
                "options": ["₹5,000", "₹4,500", "₹10,000", "₹4,000"],
                "answerIndex": 1,
                "explanation": "Year one is ₹5,000, leaving ₹45,000. Year two is 10% of ₹45,000 = ₹4,500.",
            },
            {
                "question": "Why does the straight-line method suit a building better than a delivery van?",
                "options": [
                    "Buildings do not depreciate",
                    "A building’s benefit is spread evenly; a van loses value faster early",
                    "Vans are cheaper",
                    "Buildings are always sold at a profit",
                ],
                "answerIndex": 1,
                "explanation": "Method follows the pattern of benefit consumed — even for a building, front-loaded for a vehicle.",
            },
        ],
    },
    {
        "id": "les-ohms-law",
        "program": "B.Sc",
        "branch": "Physics",
        "subject": "Electricity and Magnetism",
        "module": "Semester 2 · Current electricity",
        "topic": "Ohm’s law and resistivity",
        "summary": "Why V = IR is a special case, not a law of nature.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "V = IR, and when it stops being true",
                  "Ohm’s law is a property of certain materials, not a universal rule.",
                  visual="circuit", labels=["6", "2"]),
            scene("concept", "THE CORE IDEA", "A material property, not a law",
                  "V = IR defines resistance. Ohm’s law is the extra claim that R stays constant as V changes — true for metals at fixed temperature, false for a filament lamp or a diode.",
                  visual="line-chart", x_label="Current (A)", y_label="Voltage (V)",
                  series=[{"points": [[0, 5], [25, 28], [50, 52], [75, 76], [100, 100]]}]),
            scene("steps", "BREAK IT DOWN", "Resistivity in three steps",
                  "Separate the object from the material.",
                  steps=["Measure R from V and I", "Multiply by area A", "Divide by length L"],
                  labels=["R", "A", "L"]),
            scene("formula", "FORMULA & KEY TERMS", "R and ρ are different things",
                  "R = V ÷ I. Resistivity ρ = R·A ÷ L. Resistance depends on shape; resistivity is a property of the material alone.",
                  labels=["R = V ÷ I", "ρ = R·A ÷ L", "ρ is the material, R is the object"], visual="formula-set"),
            scene("example", "APPLY THE IDEA", "Worked example: a copper wire",
                  "A 2 m wire of cross-section 1 mm² has R = 0.034 Ω. Then ρ = (0.034 × 1×10⁻⁶) ÷ 2 = 1.7×10⁻⁸ Ω·m — the textbook value for copper. Same material, any shape, same ρ."),
            scene("trick", "REMEMBER IT", "The filament lamp test",
                  "If a V–I graph curves, Ohm’s law is failing — resistance is rising with temperature. A straight line through the origin is the whole test.",
                  visual="line-chart", x_label="Current (A)", y_label="Voltage (V)",
                  series=[
                      {"points": [[0, 4], [100, 96]]},
                      {"points": [[0, 3], [30, 16], [60, 38], [100, 74]], "dashed": True},
                  ]),
            scene("recap", "QUICK RECAP", "The distinction to write down",
                  "Resistance is a property of an object; resistivity is a property of a material. Ohm’s law is the claim that R is constant."),
        ],
        "practice": [
            {
                "question": "A wire has resistance 5 Ω and carries 2 A. The potential difference across it is:",
                "options": ["2.5 V", "10 V", "7 V", "0.4 V"],
                "answerIndex": 1,
                "explanation": "V = IR = 2 × 5 = 10 V.",
            },
            {
                "question": "Resistivity depends on:",
                "options": ["The length of the wire", "The cross-sectional area", "The material and its temperature", "The applied voltage"],
                "answerIndex": 2,
                "explanation": "Resistivity is a material property. Length and area change resistance, not resistivity.",
            },
            {
                "question": "A filament lamp’s V–I graph curves upward in slope. This shows:",
                "options": ["Ohm’s law holds", "Resistance falls as current rises", "Resistance rises as it heats up", "The lamp is broken"],
                "answerIndex": 2,
                "explanation": "A non-linear graph means R is not constant; for a filament, temperature — and therefore resistance — rises with current.",
            },
            {
                "question": "Doubling the length of a wire while keeping area fixed will:",
                "options": ["Halve its resistance", "Double its resistance", "Leave resistance unchanged", "Double its resistivity"],
                "answerIndex": 1,
                "explanation": "R = ρL/A, so R is proportional to length. Resistivity is unchanged.",
            },
            {
                "question": "Ohm’s law is best stated as:",
                "options": [
                    "V always equals IR for every device",
                    "R is constant for a given conductor at constant temperature",
                    "Current always flows from positive to negative",
                    "Resistance equals resistivity",
                ],
                "answerIndex": 1,
                "explanation": "V = IR defines resistance; the law is the additional claim that R does not change.",
            },
        ],
    },
    {
        "id": "les-cashflow",
        "program": "BBA",
        "branch": "Management",
        "subject": "Financial Management",
        "module": "Semester 4 · Working capital",
        "topic": "The cash conversion cycle",
        "summary": "Profit is an opinion; cash is a fact — and this is the formula that proves it.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "A profitable company can still run out of cash",
                  "Growth consumes cash, and the gap is measurable.",
                  visual="cash-cycle", labels=["20", "45"]),
            scene("concept", "THE CORE IDEA", "Three clocks running at once",
                  "You pay suppliers on one clock, hold inventory on another, and collect from customers on a third. The cash conversion cycle is the net time your money is tied up.",
                  labels=["Payables", "Inventory", "Receivables"]),
            scene("steps", "BREAK IT DOWN", "Compute it in three steps",
                  "Each component comes from the same year’s statements.",
                  steps=["Days inventory outstanding", "Add days sales outstanding",
                         "Subtract days payable outstanding"],
                  labels=["DIO", "DSO", "DPO"]),
            scene("formula", "FORMULA & KEY TERMS", "CCC = DIO + DSO − DPO",
                  "Days inventory (Inventory ÷ COGS × 365), days sales (Receivables ÷ Revenue × 365), days payable (Payables ÷ COGS × 365). A lower CCC frees cash.",
                  labels=["CCC = DIO + DSO − DPO", "DIO = Inventory ÷ COGS × 365", "DSO = Receivables ÷ Revenue × 365"], visual="formula-set"),
            scene("example", "APPLY THE IDEA", "Worked example: a ₹10 crore retailer",
                  "DIO 45 days, DSO 30 days, DPO 40 days. CCC = 45 + 30 − 40 = 35 days. At ₹10 crore annual cost, 35 days ties up roughly ₹96 lakh of working capital — the number to argue about in an interview.",
                  visual="bars", values=[45, 30, 40],
                  labels=["Inventory", "Receivables", "Payables"]),
            scene("trick", "REMEMBER IT", "Sign is the whole trick",
                  "Payables are the only term you subtract: delaying payment to suppliers is free financing. Adding DPO instead of subtracting it is the standard exam error.",
                  visual="process", labels=["Add DIO", "Add DSO", "Subtract DPO"]),
            scene("recap", "QUICK RECAP", "One sentence to remember",
                  "CCC = DIO + DSO − DPO. Lower is better, and payables are the term that helps you."),
        ],
        "practice": [
            {
                "question": "DIO = 50, DSO = 25, DPO = 35. The cash conversion cycle is:",
                "options": ["110 days", "40 days", "60 days", "10 days"],
                "answerIndex": 1,
                "explanation": "50 + 25 − 35 = 40 days.",
            },
            {
                "question": "Which change would shorten the cash conversion cycle?",
                "options": ["Paying suppliers earlier", "Collecting receivables faster", "Holding more inventory", "Extending credit to more customers"],
                "answerIndex": 1,
                "explanation": "Faster collection reduces DSO, which reduces the cycle. The other three lengthen it.",
            },
            {
                "question": "A negative cash conversion cycle means:",
                "options": ["The firm is insolvent", "Customers pay before suppliers are paid", "Inventory is zero", "The firm has no payables"],
                "answerIndex": 1,
                "explanation": "Negative CCC means suppliers effectively finance the business — the model large retailers run on.",
            },
            {
                "question": "Days payable outstanding is subtracted because:",
                "options": ["Payables are a loss", "Supplier credit is a source of free financing", "Payables are always overdue", "It avoids double counting revenue"],
                "answerIndex": 1,
                "explanation": "The longer you legitimately hold payables, the less of your own cash is tied up in the cycle.",
            },
            {
                "question": "A firm’s profit rises while its CCC lengthens sharply. The most likely consequence is:",
                "options": ["Automatic cash surplus", "Growing working-capital requirement", "Lower inventory", "Faster collections"],
                "answerIndex": 1,
                "explanation": "Growth that lengthens the cycle needs more working capital — the classic reason a profitable company fails.",
            },
        ],
    },
    {
        "id": "les-c-pointers",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 4 · Pointers (CSE-BCSE104)",
        "topic": "Pointers Fundamentals",
        "summary": "What a pointer really is: a variable that stores a location, and how & and * flip between address and value.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Pointers: the variable that points",
                  "Every variable lives somewhere in memory. A pointer is just a variable whose value is that somewhere — another variable's address.",
                  "Today we look at the one idea behind pointers: a variable that stores not a value, but a location.",
                  visual="concept-map",
                  labels=["int x = 25", "&x → its address", "p stores the address"]),
            scene("concept", "THE CORE IDEA", "The box, the location, and the arrow",
                  "Think of x as a box holding 25. &x is where that box stands in memory. A pointer p stores that location, and *p means 'whatever is inside the box p points at'.",
                  "Separate the three ideas: the box and its value, the address of the box, and the pointer that remembers the address.",
                  visual="concept-map",
                  labels=["x: box with 25", "&x: where it lives", "p: holds &x", "*p: what's inside"]),
            scene("steps", "BREAK IT DOWN", "Declare, point, read, write",
                  "Four moves cover almost every pointer question in the exam.",
                  "Here is the routine.",
                  steps=["Declare: int *p;", "Point it: p = &x;", "Read: printf(\"%d\", *p);", "Write: *p = 30; changes x"],
                  labels=["declare", "point", "read", "write"]),
            scene("formula", "FORMULA & KEY TERMS", "Two operators, one rule",
                  "& gives the address of a variable. * gives the value at an address. They are inverses: *&x is just x.",
                  "The two operators undo each other, which is the fastest way to check any pointer expression.",
                  visual="formula-set",
                  labels=["int *p = &x;", "&x → address of x", "*p → value at address", "*&x is just x"]),
            scene("example", "APPLY THE IDEA", "Worked example: change x without touching x",
                  "Suppose x sits at address 1000 holding 25. After p = &x, the line *p = *p + 5 reads 25 through the pointer, adds 5, and writes 30 back into x. x is now 30 — even though the code never wrote x.",
                  "Watch the indirect write: the pointer changes x without naming x.",
                  visual="process",
                  labels=["x at 1000 → 25", "p = &x → 1000", "*p = *p + 5", "x is now 30"]),
            scene("trick", "REMEMBER IT", "Read * as 'value at'",
                  "Never memorise pointer syntax as stars and ampersands. Read &x as 'address of x' and *p as 'value at p'. Every confusing line becomes a plain sentence.",
                  "Say the sentence out loud and the syntax stops being scary.",
                  visual="concept-map",
                  labels=["&x → 'address of x'", "*p → 'value at p'", "declaration ≠ dereference"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "A pointer stores an address. & takes an address; * follows one. *p = 30 writes into whatever p points at, and a pointer that points nowhere must stay NULL.",
                  "Pointer = address holder. & goes from value to address, * goes from address back to value.",
                  visual="concept-map",
                  labels=["pointer = address holder", "& : value → address", "* : address → value", "NULL → points nowhere"]),
        ],
        "practice": [
            {
                "question": "What does &x give you when x is an int variable?",
                "options": ["The value stored in x", "The memory address of x", "A second copy of x", "The size of x in bytes"],
                "answerIndex": 1,
                "explanation": "& is the address-of operator: &x evaluates to the location where x is stored.",
            },
            {
                "question": "After int x = 25; int *p = &x; what does *p evaluate to?",
                "options": ["The address of p", "The value 25", "The address 1000", "Nothing — it is a declaration"],
                "answerIndex": 1,
                "explanation": "*p means 'the value at the address p holds'. p holds x's address, so *p is 25.",
            },
            {
                "question": "p points at x, which holds 25. The code runs *p = 30;. What is x now?",
                "options": ["25 — x is untouched", "30 — the write went through the pointer", "0 — the pointer cleared it", "Undefined behaviour"],
                "answerIndex": 1,
                "explanation": "*p = 30 writes 30 into the location p points at, which is x. Writing through the pointer changes x itself.",
            },
            {
                "question": "Which line declares a pointer to an int correctly?",
                "options": ["int p*;", "int *p;", "pointer int p;", "*int p;"],
                "answerIndex": 1,
                "explanation": "The * belongs with the name: int *p; declares p as a pointer to int.",
            },
            {
                "question": "Why must an unused pointer be set to NULL?",
                "options": ["NULL makes the program faster", "A NULL pointer clearly points nowhere, so dereferencing it is an obvious bug to spot", "NULL pointers use less memory", "It is only a style rule with no effect"],
                "answerIndex": 1,
                "explanation": "A wild pointer holds a random address; dereferencing it corrupts memory silently. A NULL pointer crashes immediately and visibly, which is far easier to debug.",
            },
        ],
    },
    {
        "id": "les-matrices",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Engineering Mathematics - I",
        "module": "Semester 1 · Module 1 · Matrices (CSE-BMAT101)",
        "topic": "Matrices Fundamentals",
        "summary": "Rows first, columns second: reading a matrix, its order, and the one rule that decides whether AB even exists.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "A matrix is a table with rules",
                  "A matrix is just numbers in a grid — but the position of each number carries the meaning, and one rule governs every product.",
                  "Today we read matrices the way exams write them: order, elements, and the multiplication rule.",
                  visual="concept-map",
                  labels=["rows × columns", "a_ij = element", "order decides everything"]),
            scene("concept", "THE CORE IDEA", "Order: rows first, columns second",
                  "An m×n matrix has m rows and n columns — always rows first. The element a_ij sits at row i, column j, and swapping those two indices is the most common exam mistake.",
                  "Rows first, columns second, and a_ij means row i, column j. Everything else follows from that.",
                  visual="concept-map",
                  labels=["m×n: m rows, n cols", "a₂₃ = row 2, col 3", "order is not optional"]),
            scene("steps", "BREAK IT DOWN", "Can I multiply A and B?",
                  "Run this check before writing anything in a product question.",
                  "One check, then four moves.",
                  steps=["Write each order: A is m×n", "Check: columns of A = rows of B", "Multiply row by column, element by element", "Sum into c_ij — the answer is m×(p)"],
                  labels=["orders", "match", "multiply", "sum"]),
            scene("formula", "FORMULA & KEY TERMS", "The product rule and the identity",
                  "AB exists only when columns of A equal rows of B, and the result has order m×p. The identity I satisfies AI = IA = A.",
                  "If the inner numbers disagree, the product does not exist — that is a full-mark answer, not a failure.",
                  visual="formula-set",
                  labels=["(AB)_ij = Σ a_ik · b_kj", "A(m×n)·B(n×p) → m×p", "AI = IA = A"]),
            scene("example", "APPLY THE IDEA", "Worked example: a 2×2 product",
                  "A = [2 1; 3 4] and B = [1 0; 5 2]. c₁₁ = 2·1 + 1·5 = 7, c₁₂ = 2·0 + 1·2 = 2, and the same move on row 2 gives AB = [7 2; 23 8].",
                  "Row of A meets column of B, pair by pair, and the sum lands in that cell.",
                  visual="process",
                  labels=["A = [2 1; 3 4]", "B = [1 0; 5 2]", "c₁₁ = 2·1 + 1·5 = 7", "AB = [7 2; 23 8]"]),
            scene("trick", "REMEMBER IT", "Rows meet columns",
                  "For AB, the inner numbers must match — rows of A against columns of B. Draw the two orders side by side: if the touching numbers are equal, go ahead; if not, write 'not defined'.",
                  "The touching numbers must shake hands. When they match, multiply; when they do not, the product is not defined.",
                  visual="balance",
                  values=[3, 3],
                  labels=["rows of A", "cols of B"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Order is rows × columns, a_ij is row i column j, AB needs columns of A = rows of B, and the identity leaves a matrix unchanged.",
                  "Rows first, columns second; match the inner numbers; and AI = A.",
                  visual="concept-map",
                  labels=["order = rows × cols", "a_ij: row i, col j", "inner numbers must match", "AI = IA = A"]),
        ],
        "practice": [
            {
                "question": "A matrix has 3 rows and 2 columns. What is its order?",
                "options": ["2×3", "3×2", "6", "5×5"],
                "answerIndex": 1,
                "explanation": "Order is written rows first: 3 rows and 2 columns gives 3×2.",
            },
            {
                "question": "A is 2×3 and B is 2×3. Does the product AB exist?",
                "options": ["Yes — orders are equal", "No — columns of A (3) ≠ rows of B (2)", "Yes — the result is 3×3", "Only if both are square"],
                "answerIndex": 1,
                "explanation": "For AB, the columns of A must equal the rows of B. Here 3 ≠ 2, so AB is not defined.",
            },
            {
                "question": "The element a₂₃ of a matrix lies in:",
                "options": ["Row 3, column 2", "Row 2, column 3", "Row 2 of 3", "The 23rd position counting left to right"],
                "answerIndex": 1,
                "explanation": "a_ij is row i, column j, so a₂₃ is row 2, column 3 — rows first.",
            },
            {
                "question": "A is 2×3 and B is 3×4. What is the order of AB?",
                "options": ["3×3", "2×4", "4×2", "2×3"],
                "answerIndex": 1,
                "explanation": "The inner dimensions (3) cancel, and the result takes the outer ones: 2×4.",
            },
            {
                "question": "Which statement about the identity matrix I is true for any square matrix A?",
                "options": ["AI = 0", "AI = IA = A", "AI = I only when A is symmetric", "I changes the order of A"],
                "answerIndex": 1,
                "explanation": "The identity acts like the number 1 in multiplication: AI = IA = A.",
            },
        ],
    },
    {
        "id": "les-algo-fundamentals",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 1 · Algorithms (CSE-BCSE104)",
        "topic": "Algorithms Fundamentals",
        "summary": "An algorithm is a recipe: finite, unambiguous steps that turn an input into an output — and five properties prove it.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "An algorithm is a recipe",
                  "A recipe takes ingredients, does finite unambiguous steps, and produces a dish. An algorithm takes input, does finite unambiguous steps, and produces output.",
                  "Today we define the word every exam uses: algorithm — and the five properties that make a set of steps one.",
                  visual="concept-map",
                  labels=["input", "finite unambiguous steps", "output"]),
            scene("concept", "THE CORE IDEA", "Five properties, every time",
                  "Every algorithm must: take zero or more inputs, produce at least one output, be unambiguous (each step means exactly one thing), be finite (it must stop), and be effective (each step is actually doable).",
                  "Five boxes to tick: input, output, unambiguous, finite, effective. Miss one and it is a wish, not an algorithm.",
                  visual="concept-map",
                  labels=["input", "output", "unambiguous", "finite", "effective"]),
            scene("steps", "BREAK IT DOWN", "Building one: largest of three",
                  "Assume the first number is the biggest, then let each other number challenge it. Two comparisons decide.",
                  "Here is the standard pattern: hold a champion and challenge it.",
                  steps=["Assume BIG is the first number", "Compare BIG with the second; keep the bigger", "Compare BIG with the third; keep the bigger", "Announce BIG"],
                  labels=["champion", "challenge", "replace", "result"]),
            scene("formula", "FORMULA & KEY TERMS", "How exams want it written",
                  "Numbered steps with a fixed vocabulary: Start, Read, If … then, Print, Stop. Pseudocode is the language between English and C.",
                  "Learn the exam vocabulary once and every algorithm answer becomes fill-in-the-blanks.",
                  visual="formula-set",
                  labels=["Step 1: Start", "Step 2: Read A, B, C", "If condition then…", "Print / Stop"]),
            scene("example", "APPLY THE IDEA", "Worked example: largest of 12, 45, 27",
                  "BIG←12. Is 45>BIG? Yes, BIG←45. Is 27>BIG? No. Print 45. Exactly two comparisons, regardless of the order of the numbers.",
                  "Count the comparisons: two. The order of the inputs cannot change that — finiteness you can see.",
                  visual="process",
                  labels=["BIG←12", "45>BIG → BIG←45", "27>BIG? No", "Print 45"]),
            scene("trick", "REMEMBER IT", "The two-question test",
                  "Ask any step-list two questions: must it eventually stop, and could any step mean two different things? Both no → algorithm. Either yes → not yet an algorithm.",
                  "Two questions catch almost every mistake students make in definitions.",
                  visual="concept-map",
                  labels=["Must it stop?", "Is every step single-meaning?"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Algorithm = input → finite, unambiguous, effective steps → output. Write it with numbered steps and the Start/Read/If/Print/Stop vocabulary.",
                  "Five properties, one vocabulary, and the two-question test. That is the whole topic.",
                  visual="concept-map",
                  labels=["five properties", "numbered steps", "Start…Stop"]),
        ],
        "practice": [
            {
                "question": "Which of these is NOT a required property of an algorithm?",
                "options": ["Finiteness", "Definiteness (unambiguous steps)", "Effectiveness", "Fewer than 100 steps"],
                "answerIndex": 3,
                "explanation": "There is no length limit. The required properties are input, output, definiteness, finiteness and effectiveness.",
            },
            {
                "question": "A step-list sometimes loops forever. Which property does it fail?",
                "options": ["Definiteness", "Finiteness", "Input", "Output"],
                "answerIndex": 1,
                "explanation": "Finiteness means it must stop after a finite number of steps, for every input.",
            },
            {
                "question": "Finding the largest of three numbers needs at most how many comparisons?",
                "options": ["1", "2", "3", "4"],
                "answerIndex": 1,
                "explanation": "Hold one as champion and run two challenges: compare with the second, then with the third.",
            },
            {
                "question": "Which step is AMBIGUOUS (so not algorithmic)?",
                "options": ["Set A to 10", "Set A to the biggest value", "Add 3 to A", "Print A"],
                "answerIndex": 1,
                "explanation": "'The biggest value' does not say biggest of what. Every step must mean exactly one thing.",
            },
            {
                "question": "How many inputs may an algorithm take?",
                "options": ["Exactly one", "Zero or more", "At least two", "Exactly as many as its outputs"],
                "answerIndex": 1,
                "explanation": "The definition allows zero or more inputs — but at least one output is required.",
            },
        ],
    },
    {
        "id": "les-flowcharts",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 1 · Algorithms (CSE-BCSE104)",
        "topic": "Flowcharts and pseudocode",
        "summary": "Plan before you code: four shapes, arrows for direction, and pseudocode as the language between English and C.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Draw the plan, then write the code",
                  "A flowchart draws the algorithm as shapes and arrows; pseudocode writes it as structured English. Both are plans that make the C code almost mechanical.",
                  "Today: the four flowchart symbols, and how to write pseudocode an examiner recognises instantly.",
                  visual="concept-map",
                  labels=["flowchart", "pseudocode", "plan first"]),
            scene("concept", "THE CORE IDEA", "Shape = meaning",
                  "Oval starts or ends. Parallelogram reads input or prints output. Rectangle processes (assignments). Diamond asks a yes/no question. Arrows show the direction of flow.",
                  "Four shapes carry the whole language. Shape alone tells the reader what kind of thing is happening.",
                  visual="concept-map",
                  labels=["oval → start/end", "parallelogram → read/print", "rectangle → process", "diamond → decision"]),
            scene("steps", "BREAK IT DOWN", "Flowchart of largest-of-three",
                  "The whole flowchart is six boxes and two diamonds.",
                  "Trace the shapes in order and the algorithm draws itself.",
                  steps=["Oval: Start", "Parallelogram: Read A, B, C", "Rectangle: BIG←A", "Diamond: B>BIG? and C>BIG?", "Parallelogram: Print BIG", "Oval: Stop"],
                  labels=["start", "input", "process", "decide", "output"]),
            scene("formula", "FORMULA & KEY TERMS", "Pseudocode conventions",
                  "BEGIN and END wrap the algorithm, each step numbered, IF condition THEN …, WHILE condition … ENDWHILE, Read/Print for I/O.",
                  "Same conventions in every textbook and every exam scheme.",
                  visual="formula-set",
                  labels=["BEGIN … END", "IF cond THEN", "WHILE … ENDWHILE", "Read / Print"]),
            scene("example", "APPLY THE IDEA", "Pseudocode: largest of three",
                  "BEGIN; READ A,B,C; BIG←A; IF B>BIG THEN BIG←B; IF C>BIG THEN BIG←C; PRINT BIG; END. Compare this with the flowchart: one diamond per IF.",
                  "Each IF in pseudocode is one diamond in the flowchart — two IFs, two diamonds.",
                  visual="process",
                  labels=["READ A,B,C", "BIG←A", "IF B>BIG THEN BIG←B", "IF C>BIG THEN BIG←C", "PRINT BIG"]),
            scene("trick", "REMEMBER IT", "One diamond, one question",
                  "A diamond can only answer yes or no. If a decision has three outcomes, split it into two diamonds. This one rule fixes most flowchart mistakes.",
                  "Count your diamonds: it should equal the number of yes/no questions your algorithm asks.",
                  visual="concept-map",
                  labels=["diamond = yes/no", "3 outcomes? use 2 diamonds"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Four shapes (oval, parallelogram, rectangle, diamond), arrows for direction, one question per diamond, and pseudocode with BEGIN/END and IF/THEN.",
                  "Draw the four shapes, count your diamonds, and write pseudocode the examiner expects.",
                  visual="concept-map",
                  labels=["4 shapes", "arrows = direction", "1 diamond = 1 question"]),
        ],
        "practice": [
            {
                "question": "Which shape represents a decision in a flowchart?",
                "options": ["Oval", "Diamond", "Rectangle", "Parallelogram"],
                "answerIndex": 1,
                "explanation": "A diamond asks a yes/no question; the two answers leave by two different arrows.",
            },
            {
                "question": "A parallelogram is used for:",
                "options": ["Start and end", "Input and output", "Decisions", "Loops"],
                "answerIndex": 1,
                "explanation": "Parallelograms are reserved for reading input and printing output.",
            },
            {
                "question": "Why do flowchart arrows matter?",
                "options": ["Decoration", "They show the direction the algorithm flows", "They count the steps", "They mark errors"],
                "answerIndex": 1,
                "explanation": "Arrows define the order of execution; without direction, the chart is ambiguous.",
            },
            {
                "question": "In pseudocode, a WHILE loop must eventually:",
                "options": ["Be indented", "Make its condition false, or it never ends", "Print something", "Use a counter variable"],
                "answerIndex": 1,
                "explanation": "Finiteness lives here: something inside must move the condition toward false.",
            },
            {
                "question": "How many diamonds does the largest-of-three flowchart need?",
                "options": ["1", "2", "3", "4"],
                "answerIndex": 1,
                "explanation": "Two comparisons (B>BIG, C>BIG) — each comparison is one diamond.",
            },
        ],
    },
    {
        "id": "les-big-o",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 1 · Algorithms (CSE-BCSE104)",
        "topic": "Time complexity and Big-O basics",
        "summary": "Count operations, not seconds: how 3n+2 becomes O(n), why nested loops mean O(n²), and halving means O(log n).",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Count the work, not the clock",
                  "Two programs can finish in different seconds on different machines, yet do exactly the same work. Big-O measures the work — how the step count grows as the input grows.",
                  "Today we learn the exam's favourite question: what is the time complexity of this loop?",
                  visual="concept-map",
                  labels=["count operations", "not seconds", "machine-independent"]),
            scene("concept", "THE CORE IDEA", "Keep the dominant term, drop constants",
                  "As n grows huge, the fastest-growing piece decides everything: 3n+2 grows like n, so it is O(n). n²+100n+500 grows like n², so it is O(n²).",
                  "Big-O is about the shape of growth. Constants and slow terms vanish as n gets large.",
                  visual="concept-map",
                  labels=["3n+2 → O(n)", "n²+100n → O(n²)", "dominant term wins"]),
            scene("steps", "BREAK IT DOWN", "Finding Big-O in four moves",
                  "Apply these to any loop question and the answer falls out.",
                  "The exam routine, in order.",
                  steps=["Count operations in terms of n", "Drop constants: 3n → n", "Keep the dominant term: n²+n → n²", "Report the worst case"],
                  labels=["count", "drop constants", "dominant", "worst case"]),
            scene("formula", "FORMULA & KEY TERMS", "The four you must recognise",
                  "O(1): fixed work, like arr[5]. O(log n): the range halves each step. O(n): one pass over the data. O(n²): a loop inside a loop.",
                  "Four growth rates cover almost every first-year question.",
                  visual="formula-set",
                  labels=["O(1) constant", "O(log n) halving", "O(n) single pass", "O(n²) nested loops"]),
            scene("example", "APPLY THE IDEA", "Worked example: nested loops at n = 100",
                  "The inner loop runs n times, and the outer runs it n times: n·n = n². At n=100 that is 10,000 operations — while a single pass does 100. The bars say it all.",
                  "Watch the explosion: nesting one loop inside another multiplies, not adds.",
                  visual="bars",
                  values=[1, 7, 100, 10000],
                  labels=["O(1)", "O(log n)", "O(n)", "O(n²)"]),
            scene("trick", "REMEMBER IT", "Halving means log, nesting means square",
                  "Anything that halves the remaining work each step (like binary search) is O(log n). Anything nested inside anything is O(n²). Memorise those two patterns and most answers are instant.",
                  "Halve → log. Nest → square. Single pass → n.",
                  visual="concept-map",
                  labels=["halving → log n", "nesting → n²", "one pass → n"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Big-O = worst-case growth rate. Simplify by dropping constants and keeping the dominant term. Know O(1), O(log n), O(n), O(n²) on sight.",
                  "Count, simplify, report the worst case — and recognise the four growth rates.",
                  visual="concept-map",
                  labels=["worst case", "drop constants", "four rates"]),
        ],
        "practice": [
            {
                "question": "3n + 2 simplifies to which Big-O?",
                "options": ["O(3n)", "O(n)", "O(n+2)", "O(2)"],
                "answerIndex": 1,
                "explanation": "Constants are dropped in Big-O: 3n+2 grows linearly, so it is O(n).",
            },
            {
                "question": "n² + 100n + 500 simplifies to:",
                "options": ["O(n)", "O(n²)", "O(500)", "O(n³)"],
                "answerIndex": 1,
                "explanation": "The n² term dominates as n grows; everything slower is dropped.",
            },
            {
                "question": "Accessing arr[5] in an array costs:",
                "options": ["O(1)", "O(n)", "O(log n)", "O(n²)"],
                "answerIndex": 0,
                "explanation": "Direct indexing does the same fixed work no matter how big the array is — constant time.",
            },
            {
                "question": "A loop runs n times, and inside it another loop runs n times. Total work?",
                "options": ["O(n)", "O(2n)", "O(n²)", "O(log n)"],
                "answerIndex": 2,
                "explanation": "The inner loop runs n times for EACH of the n outer runs: n·n = n².",
            },
            {
                "question": "Halving the search range every step gives:",
                "options": ["O(n)", "O(n²)", "O(log n)", "O(1)"],
                "answerIndex": 2,
                "explanation": "Halving again and again reaches 1 in about log₂ n steps — the binary search pattern.",
            },
        ],
    },
    {
        "id": "les-searching",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 1 · Algorithms (CSE-BCSE104)",
        "topic": "Linear search and binary search",
        "summary": "Linear checks every item; binary halves a sorted list each guess — 1024 items take 1024 checks or just 10.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "The guessing-game insight",
                  "Find a page in a 1000-page sorted book: you open the middle, and instantly half the book is gone. That is binary search — and it only works because the book is sorted.",
                  "Today: linear search for when you must look everywhere, binary search for when you can cut the world in half.",
                  visual="concept-map",
                  labels=["sorted data", "open the middle", "half is gone"]),
            scene("concept", "THE CORE IDEA", "One-by-one versus cut-in-half",
                  "Linear search checks items one by one — works on anything, costs up to n checks. Binary search jumps to the middle of a SORTED list, compares, and throws away the half that cannot contain the target.",
                  "Linear is universal and slow; binary is lightning and demands sorted data.",
                  visual="concept-map",
                  labels=["linear: any list, n checks", "binary: sorted only", "discard half each step"]),
            scene("steps", "BREAK IT DOWN", "Binary search, four moves",
                  "Low and high fence the part of the list that could still hold the target.",
                  "The routine, exactly as you write it in C.",
                  steps=["low←0, high←n−1", "mid←(low+high)/2", "Compare a[mid] with the target", "Keep the half that can hold it; repeat"],
                  labels=["fence", "middle", "compare", "halve"]),
            scene("formula", "FORMULA & KEY TERMS", "The two costs",
                  "mid = (low + high) ÷ 2. Linear: O(n) — up to n checks. Binary: O(log₂ n) — 1024 items need at most 10 checks.",
                  "One line of arithmetic decides the whole algorithm, and one logarithm explains the speed.",
                  visual="formula-set",
                  labels=["mid = (low+high)/2", "linear: O(n)", "binary: O(log₂ n)", "1024 → 10 steps"]),
            scene("example", "APPLY THE IDEA", "Trace: find 23 in [7,14,23,41,56,78,90]",
                  "low=0, high=6, mid=3 → a[3]=41 > 23, so keep the LEFT half: high=2. mid=1 → 14 < 23, keep the RIGHT: low=2. mid=2 → a[2]=23. Found in 3 steps.",
                  "Each line halves the fence. Linear would have checked items one at a time to reach position 3.",
                  visual="process",
                  labels=["mid=3 → 41 too big", "go left: high=2", "mid=1 → 14 too small", "mid=2 → 23 found"]),
            scene("trick", "REMEMBER IT", "Sorted, or it lies to you",
                  "Binary search on unsorted data answers fast AND wrong. Sorting once and searching many times beats linear; for a single search on unsorted data, just do linear.",
                  "Ask: is it sorted, and how many times will I search? Those two answers pick the algorithm.",
                  visual="bars",
                  values=[1024, 10],
                  labels=["linear: 1024 checks", "binary: 10 checks"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Binary needs sorted data, computes mid=(low+high)/2, and halves the range: O(log₂ n). Linear works anywhere: O(n). 1024 items → 10 binary steps.",
                  "Fence, middle, compare, halve — and never binary-search an unsorted list.",
                  visual="concept-map",
                  labels=["sorted first", "mid=(low+high)/2", "halve each step"]),
        ],
        "practice": [
            {
                "question": "Binary search requires the list to be:",
                "options": ["Sorted", "Made of unique numbers", "Stored in a tree", "Small"],
                "answerIndex": 0,
                "explanation": "Halving only works because sortedness lets you decide which half to throw away.",
            },
            {
                "question": "At most how many checks does binary search need on 1024 items?",
                "options": ["1024", "512", "10", "100"],
                "answerIndex": 2,
                "explanation": "2¹⁰ = 1024, so ten halvings reach a single item: O(log₂ n) = 10.",
            },
            {
                "question": "With low = 0 and high = 6, what is mid?",
                "options": ["3", "3.5", "2", "6"],
                "answerIndex": 0,
                "explanation": "mid = (0+6)/2 = 3 — integer division in C.",
            },
            {
                "question": "Linear search on 500 items checks at most how many?",
                "options": ["1", "250", "500", "1000"],
                "answerIndex": 2,
                "explanation": "Worst case: the item is last or missing — every one of the 500 items is checked.",
            },
            {
                "question": "You must search an UNSORTED list of 1000 items once. Best choice?",
                "options": ["Sort, then binary search", "Linear search", "Binary search anyway", "Shuffle and guess"],
                "answerIndex": 1,
                "explanation": "One linear pass is O(n). Sorting first costs O(n log n) — only worth it for many searches.",
            },
        ],
    },
    {
        "id": "les-sorting",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 1 · Algorithms (CSE-BCSE104)",
        "topic": "Bubble sort and selection sort",
        "summary": "Bubble swaps neighbours so the largest bubbles to the end; selection picks the smallest into the front — both do n(n−1)/2 comparisons.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "Two simple ways to sort",
                  "Bubble sort fixes the END first: compare neighbours, swap if wrong, and the largest bubbles to the last position each pass. Selection sort fixes the FRONT first: pick the smallest of what remains.",
                  "Today: the two sorts every first-year exam asks, traced by hand.",
                  visual="concept-map",
                  labels=["bubble → neighbours swap", "selection → pick smallest", "both: n(n−1)/2 compares"]),
            scene("concept", "THE CORE IDEA", "Fix the end versus fix the front",
                  "Bubble: after one full pass, the largest element is guaranteed to sit at the end — the sorted region grows from the right. Selection: after one pass, the smallest sits at the front — it grows from the left.",
                  "Same comparisons, different guarantees. Knowing what one pass PROVES is the exam question.",
                  visual="concept-map",
                  labels=["bubble: end grows", "selection: front grows", "one pass, one guarantee"]),
            scene("steps", "BREAK IT DOWN", "One bubble pass",
                  "Walk the array left to right, swapping any wrong-order neighbours. The biggest value rides the swaps to the end.",
                  "Four moves, then repeat on the unsorted part.",
                  steps=["Compare a[0] and a[1]; swap if left is bigger", "Move to the next pair", "Reach the end — the largest is now last", "Repeat on the unsorted part"],
                  labels=["compare pair", "swap if wrong", "largest lands last", "shrink the range"]),
            scene("formula", "FORMULA & KEY TERMS", "The counts you will be asked for",
                  "Comparisons for both: n(n−1)/2 — for n=5 that is 10. Bubble with a swapped-flag can stop early: best case O(n). Selection always does all passes: O(n²). Selection swaps at most n−1 times.",
                  "One formula for comparisons, two different swap counts, one early exit.",
                  visual="formula-set",
                  labels=["compares = n(n−1)/2", "bubble best (flag): O(n)", "selection always: O(n²)", "selection swaps ≤ n−1"]),
            scene("example", "APPLY THE IDEA", "Trace: one bubble pass on [29,10,14,37,13]",
                  "(29,10) swap → [10,29,14,37,13]. (29,14) swap → [10,14,29,37,13]. (29,37) fine. (37,13) swap → [10,14,29,13,37]. One pass done: 37 is fixed at the end.",
                  "Three swaps, four comparisons, and the largest value is locked in place.",
                  visual="bars",
                  values=[10, 14, 29, 13, 37],
                  labels=["10", "14", "29", "13", "37"]),
            scene("trick", "REMEMBER IT", "The swapped flag is free speed",
                  "If a bubble pass makes no swaps, the list is sorted — stop right there. That flag turns an already-sorted list into one O(n) pass. Selection has no such luck: it always finishes all its passes.",
                  "Exam line worth memorising: 'bubble with a flag is O(n) in the best case; selection is always O(n²)'.",
                  visual="concept-map",
                  labels=["no swaps → stop", "already sorted → O(n)", "selection: no early exit"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Bubble swaps neighbours, largest lands last each pass. Selection picks the smallest into the front. Both compare n(n−1)/2 times; bubble can exit early, selection swaps least.",
                  "Two guarantees, one comparison count, and the flag trick.",
                  visual="concept-map",
                  labels=["bubble: end first", "selection: front first", "n(n−1)/2 compares"]),
        ],
        "practice": [
            {
                "question": "After ONE full bubble-sort pass, what is guaranteed?",
                "options": ["The whole list is sorted", "The largest element is at the end", "The smallest is at the front", "The middle is sorted"],
                "answerIndex": 1,
                "explanation": "Each pass carries the largest remaining value to the end; the rest may still be unsorted.",
            },
            {
                "question": "Each selection-sort pass places:",
                "options": ["The largest remaining, at the end", "The smallest remaining, at the front", "Any out-of-place pair", "The median value"],
                "answerIndex": 1,
                "explanation": "Selection finds the minimum of the unsorted region and swaps it into the front.",
            },
            {
                "question": "How many comparisons does either sort make for n = 5?",
                "options": ["10", "15", "25", "5"],
                "answerIndex": 0,
                "explanation": "n(n−1)/2 = 5·4/2 = 10 comparisons for both bubble and selection.",
            },
            {
                "question": "Which can finish an already-sorted list in ONE pass (O(n) best case)?",
                "options": ["Selection sort", "Bubble sort with a swapped flag", "Both", "Neither"],
                "answerIndex": 1,
                "explanation": "No swaps in a pass means sorted: the flag stops bubble immediately. Selection always completes all passes.",
            },
            {
                "question": "Which sort does FEWER swaps (data allowing)?",
                "options": ["Bubble sort", "Selection sort — at most n−1", "They always swap equally", "Neither swaps"],
                "answerIndex": 1,
                "explanation": "Selection does one swap per pass (at most n−1 total); bubble can swap many times per pass.",
            },
        ],
    },
    {
        "id": "les-loops-fundamentals",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 2 · Loops & Arrays (CSE-BCSE104)",
        "topic": "Loops Fundamentals",
        "summary": "Every loop is the same three moves — init, test, update — and C gives you for, while and do-while to express them.",
        "scenes": [
scene("intro", "TODAY’S IDEA", "100 lines, or three",
                  "Printing the numbers 1 to 100 by hand is a hundred printf lines. A loop writes the plan once — start, check, repeat — and does the boring part for you.",
                  "Here is the first tool that makes programs feel powerful. You could print one to one hundred by typing a hundred lines — or you could describe the pattern once and let the loop do the repeating. That idea, repetition, is what today is about, and it is on every exam.",
                  visual="concept-map",
                  labels=["100 printf lines?", "one loop instead", "start · check · repeat"]),
scene("concept", "THE CORE IDEA", "Every loop has three parts",
                  "Initialise a counter, test a condition before every turn, and update the counter inside the body. Miss the update and the condition never changes — the loop spins forever.",
                  "Whatever the loop looks like, it is always the same three moves. You start something, usually a counter. You test a condition to decide whether to go again. And inside the body you update that counter so the test can eventually fail. Forget the update and the condition stays true forever — that is the classic infinite loop.",
                  visual="concept-map",
                  labels=["init: i = 1", "test: i <= 100", "update: i = i + 1"]),
scene("steps", "BREAK IT DOWN", "The while loop, traced",
                  "The while loop checks first and runs second. Follow its four beats: check, body, update, back to the check.",
                  "Watch a while loop walk. First the condition is tested. If it is false you never enter at all. If it is true the body runs, the counter updates, and control jumps straight back to the test. That loop of check-body-update repeats until the test finally says no.",
                  steps=["Check i <= 5", "If false, leave the loop", "Run the body", "Add 1 to i", "Back to the check"],
                  visual="flow",
                  labels=["check", "body", "update", "repeat"]),
scene("formula", "FORMULA & KEY TERMS", "Three loops, one job",
                  "for(init; cond; update) packs all three parts in one line. while tests first — it may run zero times. do-while runs the body first — it always runs at least once.",
                  "C gives you three spellings for the same idea. Use for when you know how many times: init, condition and update sit neatly between the semicolons. Use while when you are waiting for something. And remember the odd one out: do-while tests at the bottom, so its body always runs at least once — a favourite exam question.",
                  visual="formula-set",
                  labels=["for: known count", "while: 0 or more runs", "do-while: 1 or more runs"]),
scene("example", "APPLY THE IDEA", "Worked: sum of 1 to 5",
                  "Trace it: sum starts at 0. After i=1 the sum is 1, by i=3 it is 6, and by i=5 it is 15. When i becomes 6 the condition fails and the answer is ready.",
                  "Let us trace an accumulator loop by hand, because exams love this. sum starts at zero. i is one: sum becomes one. i is two: sum becomes three. By i equal to five the sum is fifteen, and on the next turn i is six, the condition i less than or equal to five fails, and the loop ends with the answer waiting in sum.",
                  visual="process",
                  labels=["i=1 → sum 1", "i=3 → sum 6", "i=5 → sum 15", "ends: i=6"]),
scene("trick", "REMEMBER IT", "do-while runs at least once",
                  "Ask of any loop: can the body be skipped completely? while can — a false condition skips everything. do-while cannot — the body has already run by the time the test happens.",
                  "If you remember one thing from today, make it this. The while loop can run zero times because it tests before entering. The do-while always runs at least once because it tests after. Menu-driven programs are written with do-while precisely because the menu must show at least once.",
                  visual="concept-map",
                  labels=["while: may run 0 times", "do-while: always 1+", "menus love do-while"]),
scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Loops are init, test, update. for when the count is known, while to check first, do-when to run first. A missing update means an infinite loop.",
                  "Carry this away: every loop is init, test, update no matter which keyword you use. for counts for you, while checks first and can skip everything, do-while runs at least once. And when a loop never ends, hunt for the missing update first. Next up: the loop patterns every exam traces.",
                  visual="concept-map",
                  labels=["init · test · update", "for = known count", "do-while = at least once"]),
        ],
        "practice": [
            {
                "question": "Which loop always executes its body at least once?",
                "options": ["for", "while", "do-while", "They are all identical"],
                "answerIndex": 2,
                "explanation": "do-while tests the condition after the body, so the body runs once before any test can stop it.",
            },
            {
                "question": "How many times does the body of for(i = 1; i <= 5; i = i + 2) run?",
                "options": ["2", "3", "4", "5"],
                "answerIndex": 1,
                "explanation": "i takes the values 1, 3 and 5 — three turns — and stops when i becomes 7.",
            },
            {
                "question": "A while loop never ends. What is the most likely mistake?",
                "options": ["The condition is false at the start", "The counter is never updated in the body", "The body has a printf", "The loop uses a variable"],
                "answerIndex": 1,
                "explanation": "Without an update the condition never changes, so the test stays true forever — the classic infinite loop.",
            },
            {
                "question": "int x = 10; while(x < 3) { x++; } — how many times does the body run?",
                "options": ["0", "1", "3", "7"],
                "answerIndex": 0,
                "explanation": "while tests first: 10 < 3 is false, so the body is skipped completely.",
            },
            {
                "question": "You know exactly how many repetitions you need. Which loop fits best?",
                "options": ["do-while", "while", "for", "Any, but for shows the count in one line"],
                "answerIndex": 3,
                "explanation": "for packs init, condition and update into one line — the cleanest fit for a known count.",
            },
        ],
    },
    {
        "id": "les-trace-tables",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 2 · Loops & Arrays (CSE-BCSE104)",
        "topic": "Loop patterns and trace tables",
        "summary": "Exams hand you a loop and ask for the output — accumulators, champions and nested loops traced turn by turn answer it.",
        "scenes": [
scene("intro", "TODAY’S IDEA", "Exams give you the loop, not the words",
                  "Very few questions ask “what is a loop”. They hand you four lines of code and ask what it prints. Tracing — turn by turn on paper — is the skill that answers them.",
                  "Today is about reading loops like an examiner. You will rarely be asked to define a loop. Instead you get a small piece of code and the words predict the output. The skill is tracing: run the loop on paper, one turn at a time, and write down what changes. Master the trace table and these questions become free marks.",
                  visual="concept-map",
                  labels=["read the code", "trace every turn", "predict the output"]),
scene("concept", "THE CORE IDEA", "Three patterns cover most loops",
                  "An accumulator adds or counts as it goes (sum = sum + i). A champion keeps the biggest seen so far (if a > max, max = a). Nested loops print grids — the outer one is slow, the inner one fast.",
                  "Almost every exam loop is one of three patterns. The accumulator builds an answer bit by bit — that is your sums and counts. The champion holds the best value seen so far — that is your maximum. And nested loops, a loop inside a loop, produce rows and columns, like multiplication tables and patterns.",
                  visual="concept-map",
                  labels=["accumulator: sum/count", "champion: keeps max", "nested loops: grids"]),
scene("steps", "BREAK IT DOWN", "Tracing a nested loop",
                  "Fix the outer variable, run the inner loop completely, write down what printed, then move the outer one along. Total work multiplies.",
                  "Nested loops trace in a fixed rhythm. Hold the outer variable still. Let the inner loop run from its start to its end — completely. Note what printed for that outer value. Then the outer variable steps once, and the inner loop starts all over again. The total number of turns is rows times columns.",
                  steps=["Fix outer i", "Run inner j fully", "Note what printed", "Next i", "Total = rows × columns"],
                  visual="flow",
                  labels=["outer is slow", "inner is fast", "i × j total"]),
scene("formula", "FORMULA & KEY TERMS", "Counting iterations",
                  "A plain loop to n runs n times. Nested n × m runs n·m times. A triangular loop (inner j runs to i) runs 1 + 2 + … + n = n(n+1)/2 times.",
                  "Counting turns is the half-mark nobody should lose. One loop to n gives n turns. A nested rectangle of n by m gives n times m. The triangular one — where the inner loop runs up to the outer value — gives one plus two plus dots plus n, which is n into n plus one over two. Recognise the shape, quote the count.",
                  visual="formula-set",
                  labels=["plain loop: n", "nested box: n × m", "triangle: n(n+1)/2"]),
scene("example", "APPLY THE IDEA", "Trace: a 2 by 3 grid",
                  "for(i=1..2) { for(j=1..3) print(i,j) } prints i=1 with j=1,2,3, then i=2 with j=1,2,3 — six prints, then the grid is done.",
                  "Here is the trace on a real board. i is one: the inner loop prints one-one, one-two, one-three. i becomes two: the inner loop starts over and prints two-one, two-two, two-three. Then i would be three, the outer condition fails, and we stop. Six prints in total — two rows times three columns, just as the formula promised.",
                  visual="process",
                  labels=["i=1: j=1,2,3", "i=2: j=1,2,3", "6 prints total"]),
scene("trick", "REMEMBER IT", "break, continue and off-by-one",
                  "break leaves the loop entirely; continue skips to the next turn. And the classic lost mark: i < n runs n times but i <= n runs n+1 — one of them walks off the end of an array.",
                  "Three sharp edges to remember. break quits the loop straight away — inside a nested pair, only the inner one. continue abandons this turn and jumps to the next iteration, but the loop lives on. And the off-by-one: for i less than n runs exactly n times; i less than or equal to n runs one more than you planned. On arrays, that one extra turn is a crash.",
                  visual="concept-map",
                  labels=["break: leave the loop", "continue: skip a turn", "i<n vs i<=n"]),
scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Trace turn by turn: accumulator, champion, nested. Count iterations — n, n×m, or n(n+1)/2. break leaves, continue skips, and i<=n is one turn too many.",
                  "Sum it up. Read a loop by tracing it turn by turn on paper — accumulators grow, champions compare, nested loops make grids. Count the iterations with the three formulas. And treat break, continue and the off-by-one as the three places marks hide. Next: the data structure loops were born to walk — arrays.",
                  visual="concept-map",
                  labels=["trace turn by turn", "n · n×m · n(n+1)/2", "break leaves, continue skips"]),
        ],
        "practice": [
            {
                "question": "for(i=0;i<3;i++) { for(j=0;j<4;j++) { x++; } } — what is x afterwards?",
                "options": ["7", "12", "34", "3"],
                "answerIndex": 1,
                "explanation": "3 outer turns × 4 inner turns = 12 — nested loops multiply their work.",
            },
            {
                "question": "What does break do inside the inner loop of two nested loops?",
                "options": ["Leaves both loops", "Leaves only the inner loop", "Skips to the next inner turn", "Ends the program"],
                "answerIndex": 1,
                "explanation": "break exits the loop it sits in — the inner one. The outer loop carries on with its next turn.",
            },
            {
                "question": "sum = 0; for(i = 1; i <= 4; i++) sum += i; — what is sum?",
                "options": ["4", "6", "10", "24"],
                "answerIndex": 2,
                "explanation": "1 + 2 + 3 + 4 = 10 — the accumulator adds one more term each turn.",
            },
            {
                "question": "for(i = 1; i < 5; i++) runs how many times?",
                "options": ["4", "5", "6", "It never ends"],
                "answerIndex": 0,
                "explanation": "i takes 1, 2, 3, 4 — four turns. i < 5 stops before 5.",
            },
            {
                "question": "What does continue do inside a loop?",
                "options": ["Restarts the loop from turn zero", "Exits the loop", "Skips the rest of this turn and moves to the next iteration", "Pauses the loop"],
                "answerIndex": 2,
                "explanation": "continue abandons only the current turn — control jumps to the update and the test, and the loop goes on.",
            },
        ],
    },
    {
        "id": "les-arrays-indexing",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 2 · Loops & Arrays (CSE-BCSE104)",
        "topic": "Arrays and indexing fundamentals",
        "summary": "An array is one name for a row of numbered boxes in contiguous memory — and C counts the boxes from zero.",
        "scenes": [
scene("intro", "TODAY’S IDEA", "Sixty marks, one name",
                  "Storing 60 marks as m1, m2, m3… means 60 variables and no way to loop over them. An array gives the whole set one name and numbered boxes.",
                  "Imagine storing every student’s marks with a separate variable — m one, m two, up to m sixty. You could never loop over that. The array fixes it: one name, and inside it a row of numbered boxes. Give me the name and a number, and I can reach any mark. That single idea unlocks everything loops can do.",
                  visual="concept-map",
                  labels=["m1, m2, … m60?", "one array instead", "a name, many boxes"]),
scene("concept", "THE CORE IDEA", "A row of numbered boxes",
                  "An array holds many values of the same type side by side in memory. Each box has an index, and C starts counting at zero — the first box is a[0], not a[1].",
                  "An array is a row of boxes in memory, all the same type, sitting side by side — contiguous is the word exams want. Each box is numbered by its index, and here is the part every beginner trips on: the counting starts at zero. The first box is a of zero. The second is a of one. The number in brackets is not position one-two-three; it is the distance from the start.",
                  visual="concept-map",
                  labels=["same type", "contiguous memory", "index starts at 0"]),
scene("steps", "BREAK IT DOWN", "Declaring and using one in C",
                  "int a[5] = {10,20,30,40,50}; reads a[0] as 10, writes a[2] = 99, and walks the lot with for(i=0;i<5;i++). The size is fixed when you declare it.",
                  "In C you declare the array with its size — int a of five, filled with those five values. Reading is a of index: a of zero is ten. Writing is the same on the left side: a of two equals ninety-nine changes just that box. And the loop for i from zero while i less than five touches every box exactly once. Remember the size is fixed at declaration — no growing later.",
                  steps=["Declare: int a[5] = {10,20,30,40,50};", "Read: a[0] is the first box", "Write: a[2] = 99;", "Walk it: for(i=0;i<5;i++)", "Never touch a[5]"],
                  visual="flow",
                  labels=["declaration", "index 0..4", "loop to fill"]),
scene("formula", "FORMULA & KEY TERMS", "Where a[i] lives in memory",
                  "Address of a[i] = base + i × size. For an int array at base 1000 with 4-byte ints: a[0] is at 1000, a[1] at 1004, a[2] at 1008.",
                  "Here is the formula examiners love, because it proves you know arrays are real memory. The address of a of i equals the base address plus i times the size of one element. Ints take four bytes, so at base one thousand: a of zero sits at one thousand, a of one at one thousand and four, a of two at one thousand and eight. Multiply, never guess.",
                  visual="formula-set",
                  labels=["a[i] = base + i × size", "int = 4 bytes", "a[2] = 1000 + 8"]),
scene("example", "APPLY THE IDEA", "One array, five boxes",
                  "int a[5] = {10,20,30,40,50} draws exactly this: five boxes, indices 0 to 4, values 10 to 50. a[0] is the first box; a[4] is the last.",
                  "Look at this array as the machine sees it. Five boxes, values ten, twenty, thirty, forty, fifty. The labels underneath are the indices — zero, one, two, three, four. Notice they stop one short of the size: five boxes means indices zero to four. Ask for a of five and you have stepped past the row into memory that is not yours.",
                  visual="bars",
                  values=[10, 20, 30, 40, 50],
                  labels=["a[0] = 10", "a[4] = 50", "indices 0 to 4"]),
scene("trick", "REMEMBER IT", "The last index is n−1",
                  "For an array of size n the valid indices are 0 to n−1. On int a[5], a[5] is out of bounds — and C does not stop you; it just reads garbage or crashes later.",
                  "Burn this in: size five, indices zero to four. The last index is always size minus one. Asking for a of five on a five-box array is out of bounds — and here is the dangerous part. C will not warn you. It happily reads whatever sits next door in memory, and the bug shows up somewhere else entirely. Exams call it undefined behaviour.",
                  visual="concept-map",
                  labels=["size 5 → indices 0..4", "a[5] = out of bounds", "C will not warn you"]),
scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "One name, many boxes, contiguous memory. Indices run 0 to n−1; a[i] lives at base + i × size. The size is fixed at declaration.",
                  "Carry this away: an array is one name for a fixed row of same-type boxes in contiguous memory. Counting starts at zero, so the last index is size minus one, and the address formula is base plus i times element size. Next lesson we put loops and arrays together — that is where the real marks are.",
                  visual="concept-map",
                  labels=["one name, numbered boxes", "0 to n−1", "base + i × size"]),
        ],
        "practice": [
            {
                "question": "int a[6]; — which expression reads the FIRST element?",
                "options": ["a[1]", "a[0]", "a[6]", "a[first]"],
                "answerIndex": 1,
                "explanation": "C indexes from zero: a[0] is the first box, no matter the size.",
            },
            {
                "question": "An array is declared with size 8. What is its LAST valid index?",
                "options": ["8", "7", "9", "0"],
                "answerIndex": 1,
                "explanation": "Indices run 0 to n−1, so size 8 means indices 0 through 7.",
            },
            {
                "question": "int a[4] = {5,10,15,20}; — what is a[2]?",
                "options": ["10", "15", "20", "2"],
                "answerIndex": 1,
                "explanation": "Index 2 is the third box: 5, then 10, then 15.",
            },
            {
                "question": "int a[8]; … a[8] = 99; — what happens?",
                "options": ["Writes the last element", "Writes the first element", "Out of bounds: undefined behaviour", "Compiler error, always"],
                "answerIndex": 2,
                "explanation": "a[8] on a size-8 array is one past the end — valid indices stop at 7. C compiles it, but behaviour is undefined.",
            },
            {
                "question": "In memory, the elements of one array are stored…",
                "options": ["In scattered locations chosen at random", "Contiguously — side by side", "In reverse order", "Split across two banks"],
                "answerIndex": 1,
                "explanation": "Contiguous storage is what makes the address formula work: base + i × size.",
            },
        ],
    },
    {
        "id": "les-array-traversal",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 2 · Loops & Arrays (CSE-BCSE104)",
        "topic": "Array traversal patterns",
        "summary": "for(i=0;i<n;i++) visits every box once — the same walk sums, finds champions, reverses with half the swaps.",
        "scenes": [
scene("intro", "TODAY’S IDEA", "A cupboard you never open",
                  "An array without a loop is a cupboard you never open. Traversal — visiting every box exactly once with for(i=0;i<n;i++) — is where arrays pay off.",
                  "You now own two tools: loops from the first lesson, arrays from the last. Put them together and you get traversal — one loop that opens every box in the array, exactly once. Almost every array question in the exam is a traversal in disguise: total the marks, find the tallest, reverse the row. One pattern, many costumes.",
                  visual="concept-map",
                  labels=["visit every box once", "the loop is the key", "traversal"]),
scene("concept", "THE CORE IDEA", "One pattern visits them all",
                  "for(i = 0; i < n; i++) with a[i] inside is the whole trick. Read traversal uses a[i] — print it, add it. Write traversal stores into a[i] — scanf, assignment.",
                  "Here is the pattern to tattoo on your brain: for i from zero, while i is less than n, do something with a of i. That something decides the flavour. If you read the box — printing it, adding it to a sum — that is a read traversal. If you write into the box — scanf into a of i — that is a write traversal. Same loop, opposite directions of data.",
                  visual="concept-map",
                  labels=["for i = 0..n−1", "read: use a[i]", "write: store into a[i]"]),
scene("steps", "BREAK IT DOWN", "Sum and champion in one walk",
                  "Start sum at 0 and max at a[0]. Walk the array once: add each a[i] to sum, and if a[i] beats max, crown a new champion. Both answers wait at the end.",
                  "The champion pattern trips students, so trace it slowly. Start sum at zero — but start max at a of zero, the first value, not at zero. Now walk the array: add each value into sum, and test each value against the champion. If a of i is bigger, it takes the crown. When the loop ends, sum and max are both finished. One walk, two answers.",
                  steps=["sum = 0, max = a[0]", "Visit each a[i]", "sum = sum + a[i]", "If a[i] > max, max = a[i]", "After the loop: answers ready"],
                  visual="flow",
                  labels=["start sum at 0", "champion = a[0]", "update both"]),
scene("formula", "FORMULA & KEY TERMS", "Bounds that never bite",
                  "First box: i = 0. Last box: i = n−1. The safe loop: for(i = 0; i < n; i++). Writing i <= n is one turn too many — it visits a[n], which does not exist.",
                  "Every traversal lives or dies by its bounds. The first index is zero. The last index is n minus one. So the safe loop condition is i strictly less than n. Change that to less than or equal and the loop visits a of n — a box that is not yours — and the program steps into undefined behaviour. Three signs, one habit: zero, n minus one, strictly less.",
                  visual="formula-set",
                  labels=["first: i = 0", "last: i = n−1", "loop: i < n"]),
scene("example", "APPLY THE IDEA", "Reverse with half the work",
                  "Reversing {10,20,30,40,50} swaps a[0]↔a[4], then a[1]↔a[3] — the middle never moves. Two swaps, not five: n/2 is enough.",
                  "Watch the clever version of reverse. The array is ten, twenty, thirty, forty, fifty. Swap the first with the last — ten and fifty trade places. Swap the second with the second-last — twenty and forty trade. Now the pointers have met in the middle; thirty never moves. Two swaps reversed five boxes, because each swap places two values at once.",
                  visual="process",
                  labels=["swap a[0]↔a[4]", "swap a[1]↔a[3]", "middle stays", "n/2 swaps only"]),
scene("trick", "REMEMBER IT", "Two pointers meet in the middle",
                  "start = 0, end = n−1: swap, walk both inward, stop when start >= end. Reversing, palindrome checks and pairing questions all use this walk.",
                  "The reverse walk has a name worth remembering: two pointers. One starts at zero, one at the last index. Swap the pair, walk both pointers inward, and stop the moment they meet or cross. The same skeleton solves palindrome checks and pairing questions. If an exam problem says reverse or mirror, your hand should reach for two pointers.",
                  visual="concept-map",
                  labels=["start = 0, end = n−1", "swap, walk inward", "stop when start >= end"]),
scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "for(i=0;i<n;i++) is the universal walk. Sum starts at 0, champion starts at a[0]. Reversal needs only n/2 swaps via two pointers. Bounds: i < n, never i <= n.",
                  "Carry this away: one loop pattern walks every array. Accumulators start at zero; champions start at the first element — mix those up and the answer is wrong. Two pointers reverse in half the swaps. And the bounds chant: first is zero, last is n minus one, the condition is strictly less than. Next: a full case study that uses every pattern at once.",
                  visual="concept-map",
                  labels=["for i=0..n−1", "n/2 swaps to reverse", "i < n, never i <= n"]),
        ],
        "practice": [
            {
                "question": "Which loop correctly visits every element of int a[10]?",
                "options": ["for(i=0;i<=10;i++)", "for(i=1;i<10;i++)", "for(i=0;i<10;i++)", "for(i=1;i<=10;i++)"],
                "answerIndex": 2,
                "explanation": "Indices are 0 to 9: i starts at 0 and the condition is i < 10. The others skip a box or walk off the end.",
            },
            {
                "question": "Reversing an array of 6 elements in place needs how many swaps?",
                "options": ["6", "5", "3", "12"],
                "answerIndex": 2,
                "explanation": "Each swap places two values, so n/2 = 3 swaps reverse the whole array.",
            },
            {
                "question": "To find the maximum while traversing, the champion (max) should start as…",
                "options": ["0", "a[0]", "the last element", "any negative number"],
                "answerIndex": 1,
                "explanation": "Start the champion at the first real value, a[0]. Starting at 0 fails when every element is negative.",
            },
            {
                "question": "sum = 0; for(i=0;i<n;i++) sum += a[i]; — what does sum hold afterwards?",
                "options": ["The largest element", "The total of all elements", "The average", "The number of elements"],
                "answerIndex": 1,
                "explanation": "The accumulator adds every box once, so sum is the total. Divide by n and you have the average.",
            },
            {
                "question": "for(i=0;i<=10;i++) on int a[10] — what is wrong?",
                "options": ["Nothing, it is correct", "It skips the first element", "It visits a[10], one box past the end", "It stops one box early"],
                "answerIndex": 2,
                "explanation": "Valid indices end at 9. i <= 10 walks into a[10] — undefined behaviour.",
            },
        ],
    },
    {
        "id": "les-marks-analysis",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 2 · Loops & Arrays (CSE-BCSE104)",
        "topic": "Marks analysis case study",
        "summary": "The exam classic: read n marks into an array, then passes for sum, average, highest and fails — every Module 2 pattern in one program.",
        "scenes": [
scene("intro", "TODAY’S IDEA", "The exam classic",
                  "“Read n marks, print the average, the highest, and who failed.” It sounds like three questions — it is one array walked four times.",
                  "Here is the question every C paper asks in some costume. Read n marks, print the average, print the highest, and list who failed. Students panic because it looks like three programs. It is one program: read the marks into an array, then walk that array a few times, each walk answering one question. Today you build it end to end.",
                  visual="concept-map",
                  labels=["read n marks", "average · highest", "who failed?"]),
scene("concept", "THE CORE IDEA", "One array, four passes",
                  "Pass 1 reads the marks in. Pass 2 sums them. Pass 3 finds the champion. Pass 4 classifies each mark against 35. The array is what lets you walk the data again — a single total could not.",
                  "The plan is passes. First pass: read every mark into the array. Second: add them all up. Third: run the champion to find the highest. Fourth: compare each mark against thirty-five and count the failures. Why an array? Because after the reading loop ends, the marks are still there, box by box, ready to be walked again. If you had only kept a running total, the individual marks would be gone.",
                  visual="concept-map",
                  labels=["pass 1: read", "pass 2: sum", "pass 3: max", "pass 4: classify"]),
scene("steps", "BREAK IT DOWN", "The exam skeleton",
                  "Read n. Loop 1: scanf into marks[i]. Loop 2: sum += marks[i]. Then average = sum / n. Loop 3: if marks[i] < 35, count and print the roll number.",
                  "Write the skeleton once and every version of this question becomes filling in blanks. Read n. First loop: scan each mark into marks of i. Second loop: accumulate the sum. Then one line of arithmetic: average equals sum over n. Third loop: walk again, compare each mark to the pass mark, and print the index of anyone below it. Four passes, one array, full marks.",
                  steps=["Read n", "Loop 1: scanf into marks[i]", "Loop 2: sum += marks[i]", "average = sum / n", "Loop 3: flag marks[i] < 35"],
                  visual="flow",
                  labels=["read first", "then compute", "classify last"]),
scene("formula", "FORMULA & KEY TERMS", "The three answers",
                  "average = sum ÷ n. highest = the champion from the max pass. fail = marks[i] < 35. Careful: with int types, 301/5 is 60 — integer division drops the .2.",
                  "Three formulas carry the marks. Average is sum divided by n — but in C, if sum and n are both ints, three-oh-one over five is sixty, not sixty point two: integer division throws away the remainder. Say that in your answer and the examiner smiles. Highest comes from the champion walk. And a fail is any mark strictly below thirty-five.",
                  visual="formula-set",
                  labels=["average = sum ÷ n", "highest = champion", "fail = marks[i] < 35"]),
scene("example", "APPLY THE IDEA", "Real numbers, end to end",
                  "Marks {45,78,32,90,56}: sum = 301, average = 60 (60.2 real), highest = 90, and exactly one mark — 32 — sits below 35. Every pass in one picture.",
                  "Run the whole machine on real marks: forty-five, seventy-eight, thirty-two, ninety, fifty-six. The sum pass gives three hundred and one. The average is sixty point two — sixty in integer C. The champion walk crowns ninety. And the classify pass finds exactly one failure: thirty-two. Five boxes, four passes, three answers. That is the whole question done.",
                  visual="bars",
                  values=[45, 78, 32, 90, 56],
                  labels=["sum = 301", "highest = 90", "one mark below 35"]),
scene("trick", "REMEMBER IT", "One pass can do two jobs",
                  "Reading and summing can share one loop, and the champion can update while reading too. But classification must wait — you cannot compare marks to 35 until you know them all.",
                  "The efficient version folds passes together. Read and sum in the same loop, and crown the champion while you are at it — three passes become one. But there is a limit: classifying against the average needs the average first, and the average needs all the marks. Some passes can merge; some must wait. Saying which is which is exactly what the examiner wants to read.",
                  visual="concept-map",
                  labels=["read + sum together", "update max while reading", "classify after average"]),
scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "Read into an array, then walk it: sum, average (watch integer division), champion, classify. Merge the passes you can; keep the array — it is what makes re-walking possible.",
                  "The whole case study in one breath: read the marks into an array, because the array lets you walk the data again and again. Sum it, average it — remembering integer division — champion the highest, classify the failures. Merge passes where you can. That is loops, arrays and traversal working as one program, and that is Module 2 complete.",
                  visual="concept-map",
                  labels=["array → walk again", "integer division!", "merge passes"]),
        ],
        "practice": [
            {
                "question": "Marks are {45,78,32,90,56} stored as ints. What does average = sum / n print in C?",
                "options": ["60.2", "60", "61", "301"],
                "answerIndex": 1,
                "explanation": "sum = 301, n = 5: integer division gives 60 — the .2 is dropped, not rounded.",
            },
            {
                "question": "In the same array, the highest mark is found by the champion walk. Which value wins?",
                "options": ["56", "78", "90", "45"],
                "answerIndex": 2,
                "explanation": "The champion keeps the biggest seen so far: 90 beats everything it meets.",
            },
            {
                "question": "Why store the marks in an array instead of just adding them to a running total?",
                "options": ["Arrays are faster to type", "The array keeps each mark so later passes can re-read them", "A total cannot be printed", "Arrays avoid loops"],
                "answerIndex": 1,
                "explanation": "Classification needs every individual mark again after reading — only the array still has them.",
            },
            {
                "question": "What MUST you do to sum before the addition loop?",
                "options": ["Nothing", "Set sum = 0", "Set sum = n", "Set sum = a[0]"],
                "answerIndex": 1,
                "explanation": "An accumulator starts at zero. Starting on garbage adds garbage into every turn.",
            },
            {
                "question": "In marks {45,78,32,90,56}, how many students scored below 35?",
                "options": ["0", "1", "2", "3"],
                "answerIndex": 1,
                "explanation": "Only 32 is below the pass mark of 35 — the classify pass counts exactly one failure.",
            },
        ],
    },
    {
        "id": "les-function-anatomy",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 3 · Functions & Recursion (CSE-BCSE104)",
        "topic": "Function anatomy and call flow",
        "summary": "Every function is four parts — return type, name, parameters, body — and a call jumps in, runs, and hands one value back.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Write once, call forever",
              "Computing an area ten times means ten copies of the same formula — unless you package it as a function and simply call it ten times.",
              "Here is the tool that turns a hundred-line program into a short one. Anything you compute more than once — an area, a maximum, a bill — can be packaged into a function with a name, and from then on one line calls the whole thing. Every C program you will ever write leans on this idea, and the exam tests it every single year.",
              visual="concept-map",
              labels=["one body", "many calls", "write once · call forever"]),
        scene("concept", "THE CORE IDEA", "The four parts of every function",
              "A function has a return type, a name, its parameters, and a body. The prototype is the same header with a semicolon — a promise the compiler can check calls against.",
              "Look at any C function and you will see the same skeleton: a return type saying what comes back, a name you will call it by, parameters that carry the inputs in, and a body that does the work. Write that header again with a semicolon and no body, and you have a prototype — a promise that lets you call the function before the compiler has seen its body.",
              visual="concept-map",
              labels=["return type · name", "parameters · body", "prototype = promise"]),
        scene("steps", "BREAK IT DOWN", "What happens on a call",
              "A call pauses the caller, copies the arguments in, runs the body, and the return hands one value back at the exact spot the call happened.",
              "Follow one call from the inside. The caller reaches the line with the call and freezes right there. The arguments are copied into the parameters, the body runs from top to bottom, and when a return fires, the value flies back to the frozen spot and the caller resumes as if nothing happened. That round trip is the whole story of a function call.",
              steps=["Caller reaches the call and pauses", "Arguments copied into parameters", "Body runs line by line", "return sends one value back", "Caller resumes exactly there"],
              visual="concept-map",
              labels=["pause", "copy in", "run body", "return · resume"]),
        scene("formula", "FORMULA & KEY TERMS", "Prototype and definition",
              "int area(int w, int h); promises. int area(int w, int h) { return w * h; } delivers. Prototypes live at the top so every call below is checked.",
              "Here is the spelling you must never confuse. The prototype ends in a semicolon — it promises the name, the inputs and the return type without any body. The definition carries the actual braces and code that deliver the promise. Put prototypes at the top of the file and main can call helpers written further down, with the compiler checking every call against the promise.",
              visual="concept-map",
              labels=["…; — the promise", "…{ … } — the delivery", "prototypes on top"]),
        scene("example", "APPLY THE IDEA", "Worked: a maximum helper",
              "int maxi(int a, int b) { return a > b ? a : b; } — one call, maxi(7, 4), compares and returns 7; the same helper reused as maxi(3, 9) returns 9.",
              "Let us build and use one. maxi takes two integers and returns the bigger: if a is greater than b it returns a, otherwise b. Call maxi of seven and four — seven is bigger, so seven comes back and lands wherever the call was written. Call it again as maxi of three and nine, and nine comes back. One tiny body, unlimited calls — that is the payoff you are exam-tested on.",
              visual="concept-map",
              labels=["maxi(7, 4) → 7", "maxi(3, 9) → 9", "one body · many calls"]),
        scene("trick", "REMEMBER IT", "return ends the call — immediately",
              "A return hands back its value and ends the function on the spot. Code written after a return never runs, and one call returns at most one value.",
              "If you remember one thing, make it this: return is a full stop. The moment it runs, the function is over — any line after it is dead code that never executes. And a C function can hand back at most one value per call. If a paper asks what happens to the printf placed after return, the answer is simply: it never runs.",
              visual="concept-map",
              labels=["return = full stop", "one value per call", "code after return: dead"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Four parts: return type, name, parameters, body. Prototype promises, definition delivers. A call pauses the caller, and return ends everything at once.",
              "Carry this away: every function is return type, name, parameters, body, and the prototype is that header with a semicolon. A call pauses the caller, runs the body, and return flies one value back — then the caller resumes. Next up: what exactly gets copied in, and why the callee can never change your originals.",
              visual="concept-map",
              labels=["4 parts · 1 return", "prototype ≠ definition", "call = pause · run · resume"]),
        ],
        "practice": [
            {
                "question": "What does a function prototype provide?",
                "options": ["The full function body", "A checked promise of name, inputs and return type", "A faster way to run the function", "A second copy of the function"],
                "answerIndex": 1,
                "explanation": "The prototype declares the header so calls written before the definition can be type-checked by the compiler.",
            },
            {
                "question": "Execution of a hosted C program begins at:",
                "options": ["The first function in the file", "Whichever function is called first", "main", "The last prototype"],
                "answerIndex": 2,
                "explanation": "main is the entry point of every hosted C program; helpers run only when main (or code it calls) reaches them.",
            },
            {
                "question": "The moment a return statement runs, the function:",
                "options": ["Loops back to its first line", "Ends and hands the value back", "Waits for the caller", "Starts the next parameter"],
                "answerIndex": 1,
                "explanation": "return delivers the value and terminates the call immediately — nothing after it runs in that call.",
            },
            {
                "question": "Which of these is NOT part of a function header?",
                "options": ["Return type", "The statements of the body", "The function name", "The parameter list"],
                "answerIndex": 1,
                "explanation": "The header is return type, name and parameters; the body lives inside the braces and is not part of the header.",
            },
            {
                "question": "A function declared void:",
                "options": ["Returns exactly one integer", "Returns no value at all", "Must take no parameters", "Cannot be called twice"],
                "answerIndex": 1,
                "explanation": "void means the function returns nothing — it runs for its side effects, not for a value.",
            }
        ],
    },
    {
        "id": "les-call-by-value",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 3 · Functions & Recursion (CSE-BCSE104)",
        "topic": "Call by value and return values",
        "summary": "C photocopies every argument into its parameter — the callee works on a copy, and return is the only thing that travels back.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "The photocopy rule",
              "Hand a function your variable and it receives a photocopy, not the original. Every C argument is passed by value — the single most exam-quoted rule of this module.",
              "Today is about one rule with big consequences. When you pass a variable to a function, C makes a photocopy of it, and the function spends its whole life working on that copy. The original back in the caller never moves. Exams love asking why a swap fails or why a counter did not change — and the answer is always this photocopy rule.",
              visual="process",
              labels=["pass = photocopy", "callee owns the copy", "original never moves"]),
        scene("concept", "THE CORE IDEA", "Copies, not originals",
              "The caller’s argument is copied into the callee’s parameter. Change the parameter inside the function and only the copy changes — the caller’s variable stays exactly as it was.",
              "Arguments and parameters are different people. The argument lives in the caller; the parameter is the function’s own local variable, initialised with a copy of the argument’s value. Assign a new value to the parameter and you have only redecorated the copy. The caller’s variable never hears about it — that is call by value.",
              visual="process",
              labels=["argument: caller’s value", "parameter: the copy", "copy changes · original safe"]),
        scene("steps", "BREAK IT DOWN", "Trace a failed swap",
              "swap(x, y) with x=1, y=2 copies 1 and 2 into a and b, exchanges the copies, and returns. The originals in main were never touched — it prints 1 2.",
              "Watch the classic exam trap. main holds x equal to one and y equal to two. swap receives copies: a is one, b is two. Inside, a and b are exchanged beautifully — but they are photocopies. The function returns, the copies die, and main still prints one and then two. The swap worked perfectly on the wrong paper.",
              steps=["x = 1, y = 2 in main", "swap gets copies a = 1, b = 2", "a and b are exchanged", "Copies die when swap returns", "main still prints: 1 2"],
              visual="process",
              labels=["copies swapped", "originals untouched", "swap fails"]),
        scene("formula", "FORMULA & KEY TERMS", "return = result + exit",
              "return expression computes a value AND ends the call — the only channel from callee back to caller. Multiple returns are allowed; the first one taken wins.",
              "If copies cannot carry information back, what can? The return statement — one value, delivered and the call ended in the same breath. A function may have several returns, for example one per branch, but the first one to run takes the prize and the rest are never reached. Void functions simply return nothing.",
              visual="process",
              labels=["return: value + exit", "the only channel back", "first return taken wins"]),
        scene("example", "APPLY THE IDEA", "Worked: the copy that doubles",
              "twice(int x) { x = x * 2; return x; } — with n = 4, the call twice(n) returns 8, but n is still 4 afterwards. The copy was doubled, not the original.",
              "One trace to make it permanent. n is four in main. The call twice of n copies four into the parameter x. The body doubles x to eight and returns eight — so the call’s value is eight. But n back home was never x; n is still four. If you need the change to stick in n, this module cannot do it — and that is the perfect trailer for pointers in Module 4.",
              visual="process",
              labels=["n = 4 stays 4", "twice(n) → 8", "the copy was doubled"]),
        scene("trick", "REMEMBER IT", "“Why did my swap fail?”",
              "Because C passes by value: the function swapped its own copies. To change the caller’s variables you must pass their addresses — pointers — which is exactly Module 4.",
              "Exams phrase it as a question: this swap function ran, yet nothing changed — why? Write the one-line diagnosis: C passes arguments by value, so the function exchanged its own copies. Then the fix: to touch the caller’s originals, pass their addresses instead of their values. That mechanism is called pointers, and it opens the very next module.",
              visual="process",
              labels=["diagnosis: by value", "fix: pass addresses", "pointers → module 4"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Arguments are copied into parameters; parameter changes die at return. return is the only way back, one value, and it ends the call. A by-value swap cannot work.",
              "Carry this away: in C every argument is a photocopy, so a callee can compute with your data but never damage it. The return statement is the single channel back — one value, and the call ends the moment it fires. When a swap fails, say call by value in one confident line. Next up: what happens when the thing you pass is a whole array.",
              visual="process",
              labels=["by value, always", "return = only channel", "failed swap = by value"]),
        ],
        "practice": [
            {
                "question": "How does C pass arguments to a function?",
                "options": ["By reference to the original", "As a copy of each value", "By global sharing", "It depends on the type name"],
                "answerIndex": 1,
                "explanation": "C is call by value: every argument is copied into its parameter, and the callee works only on that copy.",
            },
            {
                "question": "A by-value swap(x, y) runs and returns. In main, x and y are:",
                "options": ["Swapped", "Unchanged", "Both zero", "Undefined"],
                "answerIndex": 1,
                "explanation": "The function exchanged its own copies; the caller’s originals were never touched.",
            },
            {
                "question": "A return statement does two things at once:",
                "options": ["Prints and loops", "Delivers a value and ends the call", "Copies and clears the parameters", "Restarts the function"],
                "answerIndex": 1,
                "explanation": "return hands one value back to the caller and terminates the function immediately.",
            },
            {
                "question": "How many values can one C function return per call?",
                "options": ["As many as it has parameters", "Exactly one", "None, ever", "Two"],
                "answerIndex": 1,
                "explanation": "One call returns at most one value; several return statements are allowed but only the first taken runs.",
            },
            {
                "question": "Inside f, the parameter a is set to 99. The caller’s argument:",
                "options": ["Becomes 99 too", "Is unchanged", "Becomes 0", "Depends on the return type"],
                "answerIndex": 1,
                "explanation": "The parameter is a copy; assigning to it never reaches the caller’s variable under call by value.",
            }
        ],
    },
    {
        "id": "les-scope-and-arrays",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 3 · Functions & Recursion (CSE-BCSE104)",
        "topic": "Scope and passing arrays to functions",
        "summary": "Names are local to their braces — and an array is never copied into a function: the address of element zero travels, so pass the length too.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Where do names live?",
              "A total inside one function and a total inside another never collide — scope keeps every block’s names private. And arrays follow a different passing rule you must know cold.",
              "Two questions run this lesson. First: where is a name visible? Declare a variable inside a function and it belongs to that function alone — two functions can both have a total and never step on each other. Second: what exactly travels when you pass an array? Not the array. Something much smaller — and much more powerful. Both answers are exam regulars.",
              visual="concept-map",
              labels=["scope: where names live", "locals stay private", "arrays pass differently"]),
        scene("concept", "THE CORE IDEA", "Local until proven otherwise",
              "A variable declared inside a block { } is visible only inside that block. Two functions can each declare int total; — separate variables, zero conflict.",
              "The rule is simple: braces make homes. A name declared between braces exists only inside those braces — enter the block and it is born, leave and it is gone. That is why both main and a helper can declare their own total without any fight: they are two different variables that happen to share a spelling. Locals are private property.",
              visual="concept-map",
              labels=["inside { } = local", "outside: invisible", "same name · no clash"]),
        scene("steps", "BREAK IT DOWN", "Passing an array the right way",
              "sum(int a[], int n) receives the address of a[0] — the array itself is never copied — and n carries the length, because the function cannot know where to stop.",
              "Pass an array to a function and here is the surprise: nothing is copied. The function receives the address of element zero, so it is looking straight at your real data. And because an address says nothing about size, you pass the length separately — that is why every such helper reads sum of a, n. Two things travel: the address and the count.",
              steps=["int marks[5] lives in main", "Call sum(marks, 5)", "The function sees the SAME array", "Loop i < n walks it", "No copy was ever made"],
              visual="concept-map",
              labels=["array NOT copied", "address of a[0] travels", "pass the length too"]),
        scene("formula", "FORMULA & KEY TERMS", "The array parameter rule",
              "int sum(int a[], int n) — a[] is really the address of a[0] and n is where to stop. Forgetting n is the classic one-mark loss.",
              "Write the signature until your hand knows it: int sum, open paren, int a square brackets, comma, int n. The a bracket notation says the function gets the starting address, and n says how far to walk. Without n the function has no idea where the array ends — there is no length stored inside a C array. State both facts in the exam and that mark is yours.",
              visual="concept-map",
              labels=["a[] = address of a[0]", "n = where to stop", "no length inside an array"]),
        scene("example", "APPLY THE IDEA", "Worked: sum of marks",
              "int total = 0; for (i = 0; i < n; i++) total += a[i]; — marks {45, 78, 32} walks 45 → 123 → 155 and returns 155 to main.",
              "Put it together. The helper starts total at zero and walks i from zero to n minus one, adding each element: forty-five makes one-twenty-three, thirty-two finishes at one-fifty-five. Notice the loop bound — i less than n — survives only because n was passed in. The return carries one-fifty-five back to main, while the array itself never moved from home.",
              visual="concept-map",
              labels=["45 + 78 = 123", "+ 32 = 155", "bound: i < n"]),
        scene("trick", "REMEMBER IT", "Changes travel back",
              "Because the helper sees the real array, filling or editing it inside the function changes main’s data too. Powerful — and the reason passing n matters as a guard.",
              "Here is the double-edged sword. Since no copy is made, a helper that writes a of i equal to ninety-nine is editing the caller’s actual array — the change is real in main. That is the standard way helpers fill arrays, and it is also why careless bounds are dangerous: n is the guardrail that stops the loop from walking past the end. Say both halves in the exam and you sound like an engineer.",
              visual="concept-map",
              labels=["helper edits = real", "no copy protects nothing", "n is the guardrail"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Scope is the braces a name lives in. Array parameters pass the address of element zero — never a copy — so the length n must travel with them, and edits inside helpers are real.",
              "Carry this away: names are local to their braces, and two same-named locals are strangers. An array parameter is the address of element zero, never a copy, so pass the length n every time — and know that a helper editing the array is editing the caller’s data. Next up: the headline act of this module, a function that calls itself.",
              visual="concept-map",
              labels=["scope = braces", "arrays: address + n", "helper edits are real"]),
        ],
        "practice": [
            {
                "question": "A variable declared inside a function is visible:",
                "options": ["Everywhere in the program", "Only inside that function", "Only in main", "In every function declared after it"],
                "answerIndex": 1,
                "explanation": "Locals are scoped to their block: born at the declaration, gone when the block ends.",
            },
            {
                "question": "When an array is passed to a function, what is actually copied?",
                "options": ["Every element", "Only the first element", "The address of the first element", "Nothing at all"],
                "answerIndex": 2,
                "explanation": "The parameter receives the address of element zero; the array itself is never duplicated.",
            },
            {
                "question": "Why must the length n be passed along with an array?",
                "options": ["To make the call faster", "Because the function cannot know where the array ends", "Because C copies n elements automatically", "To enable call by value"],
                "answerIndex": 1,
                "explanation": "A C array carries no stored length; without n the loop has no valid stopping bound.",
            },
            {
                "question": "main and a helper each declare int total; locally. The result is:",
                "options": ["A compile error", "Two separate variables with no conflict", "One shared variable", "The second declaration is ignored"],
                "answerIndex": 1,
                "explanation": "Scope makes them distinct locals — same spelling, different homes.",
            },
            {
                "question": "A helper sets a[0] = 99 on an array passed in. In main, a[0] is:",
                "options": ["Unchanged — a copy was passed", "99 — the helper saw the real array", "Undefined", "Zero"],
                "answerIndex": 1,
                "explanation": "Array parameters carry the address of element zero, so writes inside the helper edit the caller’s actual data.",
            }
        ],
    },
    {
        "id": "les-recursion-basics",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 3 · Functions & Recursion (CSE-BCSE104)",
        "topic": "Recursion and base cases",
        "summary": "Every recursive function is two moves: a base case that answers directly, and a recursive step that shrinks the problem toward it.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "A function that calls itself",
              "Recursion sounds like magic — a function invoking its own name. It is really just two disciplined moves: answer the tiny case directly, shrink the big case toward it.",
              "Today is the idea students fear and examiners adore: a function that calls itself. Here is the secret — there is no magic. Every recursive function is a two-line contract: I can answer the smallest case immediately, and for bigger cases I solve a smaller copy of the same problem and build from its answer. Miss either half and the program falls over. Master both and recursion becomes the most elegant tool you own.",
              visual="flow",
              labels=["calls itself?", "really: two moves", "base + shrink"]),
        scene("concept", "THE CORE IDEA", "Base case + smaller step",
              "The base case answers without calling (fact(0) = 1). The recursive step calls itself on smaller input (n · fact(n−1)). A self-call with the same input never ends.",
              "Look at the contract on paper. The base case is the exit door — a condition you can answer outright, like factorial of zero is one. The recursive step is the staircase — call yourself on a strictly smaller input. Both are compulsory. If the input never shrinks, every call is as big as the last and the chain never reaches the door. That failure has a name: infinite recursion.",
              visual="flow",
              labels=["base case: exit door", "recursive step: staircase", "same input = never ends"]),
        scene("steps", "BREAK IT DOWN", "factorial climbs down",
              "fact(3) asks fact(2), which asks fact(1), which asks fact(0) — the base returns 1, then the answers multiply back up: 1, 2, 6.",
              "Watch factorial of three walk. fact of three needs fact of two. fact of two needs fact of one. fact of one needs fact of zero — and fact of zero is the base case: it returns one without calling anyone. Now the tide turns: one times one is one, two times one is two, three times two is six. Calls went down the stairs; answers came back up them.",
              steps=["fact(3) needs fact(2)", "fact(2) needs fact(1)", "fact(1) needs fact(0)", "fact(0) = 1 — BASE, no call", "Multiply back up: 1 · 2 · 6"],
              visual="flow",
              labels=["calls go down", "base returns 1", "returns multiply up"]),
        scene("formula", "FORMULA & KEY TERMS", "The two-case skeleton",
              "if (n <= 1) return 1; else return n * fact(n - 1); — guard first, then shrink. Every recursive function you will ever write fits this shape.",
              "Here is the skeleton you should be able to write asleep. Line one guards: if n is at most one, return one — that is the base case, and it comes first. Line two shrinks: otherwise return n times fact of n minus one — a strictly smaller input on every call. Guard first, shrink second. Examiners award marks for exactly this structure, so keep the if before the call, always.",
              visual="flow",
              labels=["if: base case first", "else: call on n − 1", "guard before call"]),
        scene("example", "APPLY THE IDEA", "Worked: fact(4) end to end",
              "4 · fact(3) = 4 · 3 · fact(2) = 4 · 3 · 2 · fact(1) = 4 · 3 · 2 · 1 · fact(0) = 4 · 3 · 2 · 1 = 24 — calls descend, then the returns rebuild the product.",
              "The full exam-grade trace. fact of four opens: four times fact of three. Three opens three times fact of two, and so on down to fact of zero, which answers one outright. Freeze that moment — the calls have all been made and nothing has multiplied yet. Now the returns climb back: one, then two, then six, then twenty-four. Write the down-chain and the up-chain as two separate lines and the examiner sees you truly understand.",
              visual="flow",
              labels=["calls: 4→3→2→1→0", "base fact(0) = 1", "returns: 1·2·3·4 = 24"]),
        scene("trick", "REMEMBER IT", "Trace calls and returns separately",
              "Calls go down with the arguments; returns come up with the contributions. Then verify both: the base case is reachable, and every call strictly shrinks the input.",
              "If you remember one thing, make it the tracing discipline. Draw calls going down the page — four, three, two, one, zero — each with its argument. Draw returns coming back up — one, two, six, twenty-four — each with its contribution. Two arrows, two directions. Then run the two safety checks: can the base actually be reached, and does every call get strictly smaller? Any exam recursion question bends to this routine.",
              visual="flow",
              labels=["down: the arguments", "up: the results", "check: base reachable · input shrinks"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Recursion = base case + strictly shrinking call. fact: guard n ≤ 1 returns 1, else n · fact(n−1). Trace calls down and returns up, then verify reach and shrink.",
              "Carry this away: every recursive function is an exit door and a staircase — a base case that answers directly, and a call on strictly smaller input. Factorial is the textbook skeleton: guard first, shrink second. Trace with two arrows, calls down and returns up, and always verify the base is reachable. Next up: factorial’s famous partner Fibonacci — where recursion gets expensive.",
              visual="flow",
              labels=["base + shrink", "guard before call", "two-arrow trace"]),
        ],
        "practice": [
            {
                "question": "What must a recursive function guarantee to avoid infinite recursion?",
                "options": ["A global variable for every parameter", "A reachable base case", "A call to itself with the same input", "A second recursive call every time"],
                "answerIndex": 1,
                "explanation": "Without a reachable base case the call chain grows without bound; each call must move the problem toward a directly solvable instance.",
            },
            {
                "question": "A recursive function with no base case will:",
                "options": ["Return zero immediately", "Recurse forever until the stack fails", "Skip the recursive step", "Convert itself into a loop"],
                "answerIndex": 1,
                "explanation": "Calls keep piling on the stack with nothing to stop them — the classic infinite recursion crash.",
            },
            {
                "question": "In fact(n) = n · fact(n−1), what shrinks on every call?",
                "options": ["The return type", "n, by exactly one", "The number of parameters", "Nothing — inputs stay equal"],
                "answerIndex": 1,
                "explanation": "Each call passes n − 1, a strictly smaller input, which is what guarantees the base case is eventually reached.",
            },
            {
                "question": "With the standard definition, fact(0) returns:",
                "options": ["0", "1", "It recurses once", "Undefined"],
                "answerIndex": 1,
                "explanation": "The base case defines factorial of zero as one — the exit door of the whole chain.",
            },
            {
                "question": "Each active recursive call holds:",
                "options": ["Shared variables with all other calls", "Its own copy of its parameters", "No variables at all", "The caller’s variables directly"],
                "answerIndex": 1,
                "explanation": "Every call gets fresh parameters on the stack — that is why two levels of fact can hold different n values at once.",
            }
        ],
    },
    {
        "id": "les-recursion-traces",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 3 · Functions & Recursion (CSE-BCSE104)",
        "topic": "Recursion case study: factorial & Fibonacci",
        "summary": "Factorial is a straight chain of calls; Fibonacci branches into a tree and repeats work — knowing which shape you have decides loop vs recursion.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Two classics, one lens",
              "Factorial and Fibonacci are the two recursion questions every paper sets. One is a chain of single calls; the other is a tree — and the shape decides everything.",
              "Time to put the machinery to work on the two famous names. Factorial you can now trace blindfolded. Fibonacci is its mischievous cousin: the same idea of base plus shrink, but every level calls itself twice. That one extra call changes the whole geometry — from a chain into a tree — and by the end of this lesson you will know why that matters for speed, and when a plain loop simply wins.",
              visual="formula-set",
              labels=["factorial: the chain", "fibonacci: the tree", "shape decides cost"]),
        scene("concept", "THE CORE IDEA", "Chain vs tree",
              "factorial calls itself ONCE per level — a straight chain of n calls. fibonacci calls itself TWICE — the calls branch, and the same subproblem gets computed over and over.",
              "Here is the core distinction. Factorial makes one call per level: four asks three asks two — a neat chain, n calls deep and no wider. Fibonacci makes two calls per level: fib of four asks fib of three and fib of two at the same time — each of those asks two more. The picture stops being a line and becomes a tree, and trees grow explosively. One extra call per level is all it takes.",
              visual="formula-set",
              labels=["factorial: 1 call/level", "fibonacci: 2 calls/level", "chain → tree → explosion"]),
        scene("steps", "BREAK IT DOWN", "fib(4) by tree",
              "fib(4) = fib(3) + fib(2); fib(3) = fib(2) + fib(1) — fib(2) is computed twice, and deeper trees repeat far more. The bases fib(0)=0, fib(1)=1 stop it.",
              "Trace fib of four as a tree. The root asks fib of three and fib of two. Fib of three asks fib of two and fib of one. Stop and notice: fib of two appears twice — the same question answered twice by the same expensive method. The bases, fib of zero is zero and fib of one is one, are the leaves where the tree stops, and the answers bubble upward to make three. In bigger trees, that repeated work multiplies — that is the exam insight.",
              steps=["fib(4) → fib(3) + fib(2)", "fib(3) → fib(2) + fib(1)", "fib(2) computed TWICE", "Bases: fib(0) = 0, fib(1) = 1", "Answers bubble up → 3"],
              visual="formula-set",
              labels=["same work, twice", "a tree, not a chain", "loop skips the repeats"]),
        scene("formula", "FORMULA & KEY TERMS", "The two definitions",
              "fact(n) = n · fact(n−1), fact(0) = 1. fib(n) = fib(n−1) + fib(n−2), fib(0) = 0, fib(1) = 1. One base for factorial, two for Fibonacci.",
              "Write both definitions side by side, because papers ask for them verbatim. Factorial: n times factorial of n minus one, anchored at factorial of zero equals one — a single base case. Fibonacci: the sum of the previous two, anchored at two bases, zero and one. The number of base cases is not decoration — it is exactly the number of self-calls plus one, and forgetting the second Fibonacci base is the classic crash.",
              visual="formula-set",
              labels=["fact: n · fact(n−1)", "fib: f(n−1) + f(n−2)", "bases: 1 for fact · 2 for fib"]),
        scene("example", "APPLY THE IDEA", "Worked: fact(4) = 24 by returns",
              "fact(0)=1 returns, fact(1)=1·1=1, fact(2)=2·1=2, fact(3)=3·2=6, fact(4)=4·6=24 — each level multiplies its own n by the level below.",
              "One clean numeric trace to bank the marks. At the bottom, fact of zero returns one. Fact of one takes its own one and multiplies the one below: one. Fact of two: two times one is two. Fact of three: three times two is six. Fact of four: four times six is twenty-four. Each level did exactly one multiplication — that is the chain shape paying off, linear work for a linear problem.",
              visual="formula-set",
              labels=["fact(1) = 1", "fact(2) = 2", "fact(3) = 6", "fact(4) = 24"]),
        scene("trick", "REMEMBER IT", "When the loop wins",
              "Flat, linear repetition — factorial, sums — is simpler and faster as a loop. Nested subproblems — trees, divide and conquer — are where recursion shines. Know both spellings.",
              "If you remember one thing, make it the chooser’s rule. When the repetition is flat and linear — sum one to n, factorial — a plain loop is shorter, faster, and cannot overflow anything. When the problem naturally nests — tree traversal, divide and conquer — recursion is the honest shape of the solution. Papers love the question write Fibonacci iteratively, so make sure you can spell both versions before the exam does.",
              visual="formula-set",
              labels=["flat repeat → loop", "nested → recursion", "know both spellings"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Factorial: one call per level, a chain, fact(4) = 24. Fibonacci: two calls per level, a tree that repeats work. Linear repetition → loop; nested problems → recursion.",
              "Carry this away: the call shape tells you the cost. One self-call per level builds a chain like factorial — trace it as a ladder of multiplications to twenty-four. Two self-calls build a tree like Fibonacci — beautiful, correct, and wasteful because it recomputes the same subproblems. Choose loops for flat repetition and recursion for nested problems. Module 4 arrives next, and it unlocks the trick this module promised: functions that truly change their caller.",
              visual="formula-set",
              labels=["chain: fact = 24", "tree: fib repeats work", "loop or recursion: choose"]),
        ],
        "practice": [
            {
                "question": "With fib(0) = 0 and fib(1) = 1, fib(4) equals:",
                "options": ["2", "3", "5", "4"],
                "answerIndex": 1,
                "explanation": "fib(2)=1, fib(3)=2, fib(4)=fib(3)+fib(2)=2+1=3.",
            },
            {
                "question": "Why is naive recursive Fibonacci slow for large n?",
                "options": ["It uses too many parameters", "The same subproblems are recomputed many times", "It has too many base cases", "Loops are always slower"],
                "answerIndex": 1,
                "explanation": "The call tree repeats identical questions — fib(2), fib(3), … — so the work grows exponentially with n.",
            },
            {
                "question": "Recursive factorial’s call shape is:",
                "options": ["A tree with two branches per level", "A single chain — one call per level", "A circle of calls", "No calls at all"],
                "answerIndex": 1,
                "explanation": "Each level makes exactly one call (n · fact(n−1)), so the calls form a straight chain n levels deep.",
            },
            {
                "question": "The best tool for summing 1 to n is usually:",
                "options": ["Recursive fib", "A simple loop — the repetition is linear", "A tree of calls", "Two nested recursions"],
                "answerIndex": 1,
                "explanation": "Flat, linear repetition is exactly what a for loop expresses cheapest; recursion earns its keep on nested subproblems.",
            },
            {
                "question": "fact(4) returns:",
                "options": ["12", "24", "16", "120"],
                "answerIndex": 1,
                "explanation": "4 · fact(3) = 4 · 6 = 24, with fact(0) = 1 as the base of the chain.",
            }
        ],
    },
    {
        "id": "les-diff-equations",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Engineering Mathematics - II",
        "module": "Semester 2 · Module 1 · Differential Equations & Transforms (CSE-BMAT201)",
        "topic": "First-order differential equations",
        "summary": "A differential equation is a rule for change — separate the variables, integrate both sides, and never drop the +C.",
        "scenes": [
            scene("intro", "TODAY’S IDEA", "When change has a rule",
                  "A cooling coffee cup and a decaying battery both obey a rule: the rate of change depends on the current value. Differential equations turn that rule into a formula.",
                  "Here is the idea that separates the engineers from the calculators. Some quantities change at a rate that depends on where they are right now — hot coffee cools fast at first, then slowly. A differential equation writes that rule in symbols, dy by dx equals something, and solving it predicts the whole future from one rule. Semester two opens with this, and it never leaves the exam.",
                  visual="concept-map",
                  labels=["rate depends on value", "one rule → whole future", "dy/dx = f(x, y)"]),
            scene("concept", "THE CORE IDEA", "What dy/dx = f(x, y) says",
                  "The equation says: at every point (x, y), the slope of the solution is f(x, y). A solution is the curve whose slope agrees with f everywhere.",
                  "Read the equation as a set of instructions for slopes. Walk along the plane; at each spot the equation hands you a number — the slope your curve must have there. A solution is simply the path that obeys every instruction. That picture is why first-order equations are solvable at all: you are following a slope field, not guessing a formula.",
                  visual="concept-map",
                  labels=["at each point: a slope", "solution follows the field", "slope agrees everywhere"]),
            scene("steps", "BREAK IT DOWN", "Separate, integrate, solve",
                  "Variable-separable method: collect all y with dy and all x with dx, integrate each side, and finish with one constant C.",
                  "The workhorse method of this module has three beats. First, separate: push every y to the dy side and every x to the dx side. Second, integrate both sides — each adds its own antiderivative. Third, fold the two constants into one C and solve for y if the exam wants y explicit. If the equation will not separate, that is a different method — say so in one line and move to the next question.",
                  steps=["Get all y on the dy side", "Get all x on the dx side", "Integrate both sides", "One constant: C", "Solve for y if asked"],
                  visual="process",
                  labels=["separate", "integrate", "+C", "solve"]),
            scene("formula", "FORMULA & KEY TERMS", "The general solution",
                  "∫(1/y) dy = ∫k dx gives ln|y| = kx + C, so y = Ae^(kx). The constant C (or A) is fixed by one initial condition.",
                  "Write the two results every paper quotes. The general solution keeps the constant: ln of y equals kx plus C, which unfolds into y equals A times e to the kx. A is not decoration — it is the one free choice the equation leaves you. One initial condition, like y of zero equals three, pins A down and turns the general solution into the particular one.",
                  visual="formula",
                  labels=["ln|y| = kx + C", "y = A·e^(kx)", "one condition pins A"]),
            scene("example", "APPLY THE IDEA", "Worked: dy/dx = y, y(0) = 3",
                  "Separate: dy/y = dx. Integrate: ln|y| = x + C. So y = Ae^x, and y(0) = 3 forces A = 3 — the answer is y = 3e^x.",
                  "Trace the full method once, slowly. Separate: dy over y equals dx. Integrate: ln of y equals x plus C. Exponentiate: y equals A e to the x. Now use the condition — at x equals zero, y is three, so three equals A times one, and A is three. The particular solution is y equals three e to the x. Check it: differentiate — the derivative is three e to the x, which is y itself. The rule holds.",
                  visual="process",
                  labels=["dy/y = dx", "ln|y| = x + C", "y(0)=3 → A=3", "y = 3e^x ✓"]),
            scene("trick", "REMEMBER IT", "Never drop the +C",
                  "Every indefinite integral carries an arbitrary constant. Drop it and the initial condition has nothing to fix — examiners cut one mark for a missing C every single time.",
                  "If you remember one thing, make it the plus C. The moment you integrate without limits, a constant is born, and it is not optional. Drop it and your initial condition becomes useless — you cannot solve for a constant that does not exist. And note the two sides each make a constant, but subtracting them merges into one: always write one C, not two.",
                  visual="concept-map",
                  labels=["indefinite ⇒ +C", "condition fixes C", "two sides → one C"]),
            scene("recap", "QUICK RECAP", "What to carry into the exam",
                  "First-order equation = slope rule. Separable ones: separate, integrate, one C, apply the condition. General solution keeps C; particular solution pins it.",
                  "Carry this away: a first-order equation is a rule for slopes, and the separable kind falls to the three-beat method — separate, integrate, one constant. The general solution carries C; the initial condition pins it; y equals A e to the kx is the growth-and-decay shape you will reuse all semester. Next lecture: exact equations and integrating factors.",
                  visual="concept-map",
                  labels=["slope rule", "separate · integrate · C", "condition → particular"]),
        ],
        "practice": [
            {
                "question": "A first-order differential equation specifies:",
                "options": ["The value of y at every x", "The slope of the solution at every point", "Only the initial condition", "The area under the curve"],
                "answerIndex": 1,
                "explanation": "dy/dx = f(x, y) gives the slope at each point; the solution is the curve whose slope agrees everywhere.",
            },
            {
                "question": "The variable-separable method applies when:",
                "options": ["The equation is linear in x", "f(x, y) factors as g(x)·h(y)", "y is always positive", "The derivative is constant"],
                "answerIndex": 1,
                "explanation": "Separation needs the right-hand side to split into a pure-x factor times a pure-y factor.",
            },
            {
                "question": "Solving dy/dx = 5y gives the family:",
                "options": ["y = 5x + C", "y = Ce^(5x)", "y = x^5 + C", "y = ln(5x) + C"],
                "answerIndex": 1,
                "explanation": "Separate to dy/y = 5 dx, integrate to ln|y| = 5x + C, exponentiate: y = Ce^(5x).",
            },
            {
                "question": "The initial condition y(0) = 3 is used to:",
                "options": ["Choose the method of integration", "Fix the arbitrary constant", "Check the slope", "Make the equation separable"],
                "answerIndex": 1,
                "explanation": "The general solution carries an arbitrary constant; one condition pins it to a particular solution.",
            },
            {
                "question": "How many arbitrary constants does ONE initial condition determine in a first-order equation?",
                "options": ["None", "Exactly one", "Two", "All of them"],
                "answerIndex": 1,
                "explanation": "A first-order general solution has exactly one constant, so one condition fixes it completely.",
            },
        ],
    },
    {
        "id": "les-addr-vs-value",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 4 · Pointers (CSE-BCSE104)",
        "topic": "& and *: address vs value",
        "summary": "Two symbols run the pointer world: & asks for a variable’s address, and * follows an address back to the value.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Two symbols, one idea",
              "Every variable lives somewhere in memory, at a numbered address. Today’s two symbols — & to ask where, and * to follow there — turn addresses into a tool you can hold.",
              "Welcome to the module students fear and toppers love. Here is the whole mystery, small enough to say in one breath: every variable lives in memory at a numbered address, like a house on a street. Ampersand asks for the house number, and star walks to that house and knocks. Two symbols — that is pointers. The exam tests these two every single year.",
              visual="concept-map",
              labels=["memory = numbered houses", "& asks the address", "* follows it"]),
        scene("concept", "THE CORE IDEA", "A pointer stores an address",
              "int *p = &a; declares a pointer p that stores the address of a. The type is fixed at declaration — an int* can only point at an int.",
              "Read the declaration piece by piece. int a equals five puts five in a house. int star p says: p is a pointer that will hold the address of an int — the type is fixed forever at declaration. Ampersand a fetches a’s address, and the equals stores that address in p. Now p points at a. It does not copy the five — it holds the address where five lives.",
              visual="concept-map",
              labels=["int a = 5", "int *p = &a", "p holds a’s address"]),
        scene("steps", "BREAK IT DOWN", "Reading the line, beat by beat",
              "int a = 5; int *p = &a; — a gets the value, &a asks for its address, p stores that address, and *p follows it back to the 5.",
              "Walk the classic pair of lines slowly, because every exam question is built on them. First line: a is born and receives five. Second line, first symbol: ampersand a asks the memory system where a lives. Second symbol: the star in the declaration says p will hold such an address. Now p points at a, and star p is another spelling for the five inside a.",
              steps=["int a = 5 — the value moves in", "&a — ask where a lives", "p stores that address", "*p — follow it back to the 5"],
              visual="concept-map",
              labels=["a = 5", "p = &a", "*p → 5"]),
        scene("formula", "FORMULA & KEY TERMS", "The two operators",
              "& is “address of” — it reads the house number. * is “the thing pointed to” — it walks to the house. Writing through *p changes the original: *p = 99 sets a to 99.",
              "Here are the two operators as one table. Ampersand is the asking operator: ampersand a evaluates to the address of a. Star is the following operator: star p evaluates to whatever lives at the address in p — and it reads AND writes. Star p equals ninety-nine walks to a’s house and repaints the wall: a is now ninety-nine. No copies, no messengers — direct access.",
              visual="concept-map",
              labels=["& = address of", "* = thing pointed to", "*p = 99 changes a"]),
        scene("example", "APPLY THE IDEA", "Worked: *p = 99",
              "a = 5, p = &a. Reading *p gives 5. Assigning *p = 99 rewrites a’s storage — printf(\"%d\", a) now prints 99, not 5.",
              "One complete trace to make it permanent. a holds five and p holds its address. Read star p: follow the address, find five — so star p is five. Now write star p equals ninety-nine: follow the same address, and repaint — a itself is now ninety-nine. Print a and ninety-nine comes out. The pointer never copied anything; it worked on a’s real storage through the address.",
              visual="concept-map",
              labels=["a = 5 · p = &a", "*p read → 5", "*p = 99 → a is 99"]),
        scene("trick", "REMEMBER IT", "They cancel each other",
              "& and * are inverse moves: *&a is a, and &*p is p. If a paper asks what *&x evaluates to, the answer is simply x.",
              "If you remember one thing, make it the cancellation. Ampersand walks upstairs to the address; star walks back down to the value. Do them in a row and you are home: star ampersand a is just a, and ampersand star p is just p. The one-mark question writes star ampersand x and waits — answer: x itself, because the two moves undo each other.",
              visual="concept-map",
              labels=["*&a = a", "&*p = p", "inverse moves"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "A pointer holds an address; & fetches one; * follows one. Declaration int *p = &a binds p to a’s address, and *p = 99 writes into a itself. & and * cancel.",
              "Carry this away: a pointer variable stores an address, ampersand asks for one, star follows one. The type is fixed at declaration, and writing through star p changes the original — that is the whole power. And the two moves cancel, so star ampersand is a no-op. Next up: the two ways pointers bite — null and the dangling kind.",
              visual="concept-map",
              labels=["p holds an address", "& asks · * follows", "*&a = a"]),
        ],
        "practice": [
            {
                "question": "What does the asterisk (*) operator do to a pointer variable?",
                "options": ["Declares a new pointer", "Dereferences it — accesses the object it points to", "Reads the size of the object", "Applies the address-of operator"],
                "answerIndex": 1,
                "explanation": "Dereferencing reads or writes the value stored at the address the pointer holds; the address-of operator (&) obtains the address.",
            },
            {
                "question": "After int a = 5; int *p = &a;, the value of *p is:",
                "options": ["The address of a", "5", "The address of p", "Undefined"],
                "answerIndex": 1,
                "explanation": "p holds a’s address, so *p follows it back and evaluates to a’s value, 5.",
            },
            {
                "question": "The expression *&x evaluates to:",
                "options": ["The address of x", "x itself", "A copy of x’s address in a new pointer", "A compile error"],
                "answerIndex": 1,
                "explanation": "& and * are inverse moves — asking for the address and following it cancel out, leaving x.",
            },
            {
                "question": "Which statement is TRUE about pointer types?",
                "options": ["Any pointer can point at any variable safely", "An int* may hold a double’s address and dereference it fine", "The type is fixed at declaration — an int* points at int", "The type is decided at the first dereference"],
                "answerIndex": 2,
                "explanation": "A pointer’s type is fixed when declared; dereferencing through a mismatched type is not safe.",
            },
            {
                "question": "After int a = 5; int *p = &a; *p = 99;, printf(\"%d\", a) prints:",
                "options": ["5", "99", "The address of a", "0"],
                "answerIndex": 1,
                "explanation": "Writing through *p rewrites a’s real storage — a is 99 now; the pointer changed no copy.",
            }
        ],
    },
    {
        "id": "les-null-dangling",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 4 · Pointers (CSE-BCSE104)",
        "topic": "NULL and dangling pointers",
        "summary": "A pointer must point at something alive: NULL means “nothing, on purpose”, and a dangling pointer points at a dead object — both crash.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "The two ways pointers bite",
              "A pointer that points at nothing on purpose is NULL. A pointer that still holds the address of something that has died is dangling. Both end in crashes — and both are one rule away from safety.",
              "Today is the safety lesson, and it is short. A pointer is only useful while it points at something alive. Point it at nothing on purpose and we call it null. Let it keep the address of something that has died and we call it dangling. Every pointer crash you will ever debug is one of these two — and the exam asks for both by name.",
              visual="flow",
              labels=["null: nothing, on purpose", "dangling: the target died", "both crash"]),
        scene("concept", "THE CORE IDEA", "NULL means “pointing at nothing”",
              "An uninitialized pointer holds an arbitrary address — dangerous from birth. Assign NULL until you have a real target: int *p = NULL; and dereferencing NULL stops the program.",
              "Here is the trap nobody warns you about. A declared-but-uninitialized pointer does not hold zero — it holds an arbitrary address, whatever was in that memory. Following it is a dice roll. The fix is the first rule of pointers: initialize on declaration. If you have no target yet, say so honestly with NULL — int star p equals NULL. NULL means pointing at nothing, on purpose, and the system knows to stop you if you follow it.",
              visual="flow",
              labels=["uninitialized = arbitrary address", "init: int *p = NULL", "never follow NULL"]),
        scene("steps", "BREAK IT DOWN", "The null-check ritual",
              "Four beats, every time: initialize to NULL, aim the pointer at a real object, check if (p != NULL) before following it, and only then dereference.",
              "Turn the rule into a ritual you do without thinking. One: initialize to NULL the moment you declare. Two: aim it at something real when the target exists. Three: before any star p, ask the question — if p not equal to NULL. Four: only then dereference. Examiners give marks for writing that check; real programs stay alive because of it. Missing step three is how crashes are born.",
              steps=["Initialize: int *p = NULL", "Aim: p = &target", "Check: if (p != NULL)", "Then dereference *p"],
              visual="flow",
              labels=["init → aim → check → use", "check before follow", "the ritual"]),
        scene("formula", "FORMULA & KEY TERMS", "The lifetime rule",
              "A pointer is valid only while its target is alive. Locals die when their function returns; a pointer into a dead frame is dangling, and using it is undefined behaviour.",
              "Now the second failure mode, stated as one law. A pointer is a forwarding address, and a forwarding address is only good while the place still exists. Locals are born when a function runs and die when it returns. Keep an address of a local after the return and you hold a forwarding address to a demolished house — a dangling pointer. Following it is undefined behaviour: the program may crash, may corrupt data, may appear to work. That silence is what makes it exam-worthy.",
              visual="flow",
              labels=["valid only while target lives", "locals die at return", "dead address = undefined"]),
        scene("example", "APPLY THE IDEA", "Worked: the dangling return",
              "int* f() { int x = 5; return &x; } — x dies the moment f returns, so the caller receives the address of a dead local. Dereferencing it is undefined.",
              "Trace the classic exam snippet. f creates a local x equal to five and returns its address. The return value travels out — but x itself died the instant f ended. The caller now holds an address to a demolished house. Star of it is undefined behaviour. Say the fix in one line: never return the address of a local — use caller-owned storage, a static variable, or pass the address in from outside.",
              visual="flow",
              labels=["return &x — x dies", "caller holds a dead address", "fix: never return a local’s address"]),
        scene("trick", "REMEMBER IT", "Two rules catch most crashes",
              "Initialize every pointer on declaration (NULL if no target), and check for NULL before every dereference. Add the lifetime law — no addresses of dead locals — and pointers stop being scary.",
              "If you remember one thing, make it the pocket rulebook. Rule one: every pointer is born pointing at NULL or at a real target — never at garbage. Rule two: every dereference is preceded by a null check. Rule three, the lifetime law: never hold an address past its target’s death. Three sentences — write them in the margin of any pointer question and the answer usually falls out.",
              visual="flow",
              labels=["rule 1: init on declaration", "rule 2: check before *", "rule 3: outlive nothing"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "NULL = nothing, on purpose; uninitialized = arbitrary address. Dangling = the target died (locals die at return). Ritual: init, aim, check, dereference. Never return a local’s address.",
              "Carry this away: null is honest nothing — assign it until you have a target, and check before you follow. Dangling is a dead target — locals die at return, so never hand out a local’s address. The ritual is four beats: init, aim, check, dereference. Next up: pointers meet arrays, and you finally learn why Module 3’s helpers never copied your data.",
              visual="flow",
              labels=["null vs dangling", "init · aim · check · use", "no local addresses out"]),
        ],
        "practice": [
            {
                "question": "A declared but uninitialized pointer:",
                "options": ["Automatically points at NULL", "Holds an arbitrary address and is unsafe to use", "Points at itself", "Causes a compile error"],
                "answerIndex": 1,
                "explanation": "Uninitialized storage holds whatever was there before — the first rule is to initialize pointers (to a target or NULL) before use.",
            },
            {
                "question": "Dereferencing a NULL pointer:",
                "options": ["Returns 0", "Is undefined behaviour — the program typically stops", "Skips the statement", "Initializes the pointer"],
                "answerIndex": 1,
                "explanation": "There is nothing at address NULL to follow; the check `if (p != NULL)` exists precisely to prevent this.",
            },
            {
                "question": "A dangling pointer is one that:",
                "options": ["Was never declared", "Still holds the address of an object that has died", "Points at a global variable", "Was compared with NULL"],
                "answerIndex": 1,
                "explanation": "Locals die at return; an address that outlives its target is dangling, and using it is undefined behaviour.",
            },
            {
                "question": "Why is returning &x from a function with local int x dangerous?",
                "options": ["It leaks memory", "x dies at return, so the address points at a dead object", "The compiler copies x first", "It is only dangerous in loops"],
                "answerIndex": 1,
                "explanation": "The local’s lifetime ends with its frame; the caller receives the address of dead storage.",
            },
            {
                "question": "The safe order of operations for using a pointer is:",
                "options": ["Dereference, then check, then initialize", "Initialize, aim at a target, check for NULL, dereference", "Check, dereference, then assign NULL", "Dereference freely; C checks for you"],
                "answerIndex": 1,
                "explanation": "Init on declaration, aim at something real, check before following — the ritual that catches most pointer crashes.",
            }
        ],
    },
    {
        "id": "les-pointers-arrays",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 4 · Pointers (CSE-BCSE104)",
        "topic": "Pointers and arrays",
        "summary": "An array name is the address of element zero; a pointer + one step lands on the next element — p[i] is literally *(p + i).",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "The array’s secret identity",
              "In an expression, an array name quietly becomes the address of its first element. That one fact explains why Module 3’s helpers never copied your array — and how pointer arithmetic walks it.",
              "Time for the reveal behind a trick you have been using all semester. When you pass an array to a function, no copy is made — because in an expression, the array name IS the address of element zero. Today we take that address in our own hands with a pointer, and walk the array one element at a time. The exam calls it pointer arithmetic, and it is one sentence long.",
              visual="process",
              labels=["array name = &a[0]", "no copy, ever", "walk it with a pointer"]),
        scene("concept", "THE CORE IDEA", "A pointer can hold the array’s start",
              "int *p = a; aims p at element zero — the array name decays to &a[0]. Now *p reads a[0], and p is a typed cursor into the array.",
              "One line and the array is yours to walk. int star p equals a — the array name hands over the address of element zero, and p holds it. From this moment p is a cursor sitting on the first box. Star p reads that box: it is a of zero. No copying happened; the pointer is just standing on the array’s real storage. This is exactly what your Module 3 helpers were receiving all along.",
              visual="process",
              labels=["int *p = a", "p sits on a[0]", "*p reads the box"]),
        scene("steps", "BREAK IT DOWN", "Walking the array",
              "p + 1 does NOT add one byte — it advances one ELEMENT, landing on a[1]. Each step moves by the element’s size; *(p + i) reads the i-th box.",
              "Here is the sentence exams quote word for word. p plus one does not move one byte — it moves one ELEMENT. For an int array on a typical machine, that is four bytes per step, computed for you by the compiler. So p plus one stands on a of one, p plus two on a of two. The star in front reads wherever the cursor landed. Point, step, read — that is the whole walk.",
              steps=["p = a — stand on a[0]", "p + 1 — one ELEMENT forward", "p + 2 — stands on a[2]", "*(p + i) — read the i-th box"],
              visual="process",
              labels=["+1 = one element", "not one byte", "step by sizeof(type)"]),
        scene("formula", "FORMULA & KEY TERMS", "p[i] is *(p + i)",
              "The bracket you have always used is sugar for pointer arithmetic: a[i] literally means *(a + i). That is why it works on pointers too — and why arrays pass as address + length.",
              "Now the identity that ties the semester together. a of i — the bracket you typed in lesson one — literally means star, a plus i. The compiler was doing pointer arithmetic for you from day one. Because it is the same operation, brackets work on pointers: p of i is star p plus i. And it explains Module 3: the helper received the starting address and walked it with brackets — the length n told it where to stop.",
              visual="process",
              labels=["a[i] ≡ *(a + i)", "p[i] ≡ *(p + i)", "brackets = arithmetic"]),
        scene("example", "APPLY THE IDEA", "Worked: sum via pointer",
              "int *p = marks; for (i = 0; i < 3; i++) sum += *(p + i); — marks {45, 78, 32} traces 45 → 123 → 155. Same walk as before, new spelling.",
              "Run the familiar sum, dressed in pointer clothes. p aims at marks element zero. i zero: star p plus zero is forty-five, sum becomes forty-five. i one: the cursor lands on seventy-eight, sum is one hundred twenty-three. i two: thirty-two arrives and sum finishes at one hundred fifty-five. Compare it with Module 3’s bracket loop — identical trace. The bracket and the star-plus are two spellings of one walk.",
              visual="process",
              labels=["45 → 123 → 155", "same walk, new spelling", "brackets ≡ star-plus"]),
        scene("trick", "REMEMBER IT", "Say the size line",
              "The exam one-liner: “pointer arithmetic advances by the element’s size, not one byte.” For int*, p + 1 typically adds 4 bytes; for double*, 8. The type drives the step.",
              "If you remember one thing, make it the sentence to write when the question says explain pointer arithmetic: it advances by the element’s size, not one byte. An int pointer steps four bytes on typical machines; a double pointer steps eight — the type drives the stride. Write that line and its example, and that whole one-mark theory box is yours.",
              visual="process",
              labels=["“by the element’s size”", "int* step = 4 B", "type drives the stride"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "An array name is &a[0] in an expression. int *p = a aims at element zero; p + 1 advances one element; p[i] and *(p + i) are the same thing. This is why arrays pass as address + length.",
              "Carry this away: the array name is the address of element zero, a pointer parks on it, and p plus i walks elements — sized steps, not bytes. Brackets were pointer arithmetic all along: p of i equals star p plus i. Next up, the finish line of this module — the swap that finally works, because now you can pass addresses.",
              visual="process",
              labels=["name = &a[0]", "step = one element", "p[i] ≡ *(p + i)"]),
        ],
        "practice": [
            {
                "question": "In an expression, the array name a refers to:",
                "options": ["A copy of the whole array", "The address of a[0]", "The address of the last element", "The size of the array"],
                "answerIndex": 1,
                "explanation": "The name decays to a pointer to its first element — which is why arrays pass without copying.",
            },
            {
                "question": "For int *p pointing into an int array, p + 1 moves:",
                "options": ["One byte forward", "One element forward (typically 4 bytes)", "To a[0] always", "One index backward"],
                "answerIndex": 1,
                "explanation": "Pointer arithmetic advances by the element’s size, computed from the pointer’s type — not by one byte.",
            },
            {
                "question": "The expression p[i] is equivalent to:",
                "options": ["*(p + i)", "&p + i", "*p + i", "p + i"],
                "answerIndex": 0,
                "explanation": "Brackets are sugar for pointer arithmetic: p[i] literally means *(p + i) — and the same identity holds for arrays.",
            },
            {
                "question": "After int a[3] = {45, 78, 32}; int *p = a; the value of *(p + 2) is:",
                "options": ["45", "78", "32", "The address of a[2]"],
                "answerIndex": 2,
                "explanation": "p + 2 lands on a[2]; dereferencing reads 32.",
            },
            {
                "question": "This identity explains why Module 3 helpers needed the length n, because:",
                "options": ["C copies n elements into functions", "The pointer carries no size information", "Brackets require n to compile", "n makes the call faster"],
                "answerIndex": 1,
                "explanation": "The helper receives only a starting address — no length is stored in an array — so n must say where to stop.",
            }
        ],
    },
    {
        "id": "les-pointer-swap",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 4 · Pointers (CSE-BCSE104)",
        "topic": "Pointers with functions: swap",
        "summary": "Module 3’s swap failed on copies. Pass addresses instead — swap(&a, &b) writes through *p into the caller’s real storage, and it finally works.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "The revenge of swap",
              "Module 3 ended with a broken swap: C copied the arguments, and the originals never moved. Today the fix takes one line — pass the addresses.",
              "Remember the great betrayal of Module 3? We wrote a swap function, ran it, and main printed the same two numbers — because C passed copies. Today that story ends. You now own the one tool that reaches back into the caller: the address. Pass ampersand a and ampersand b, and swap finally swaps. This is the single most exam-asked pointer program in the syllabus.",
              visual="process",
              labels=["module 3: swap failed", "why: copies", "fix: pass addresses"]),
        scene("concept", "THE CORE IDEA", "Pass the address, not the value",
              "swap(&a, &b) gives the function the addresses where a and b live. The callee cannot see the caller’s names, but through *p it can write into the caller’s storage.",
              "Here is the change of contract. Instead of handing over the values one and two, main hands over the house numbers — ampersand a, ampersand b. The function receives two pointers and still cannot see the names a and b; it never will. But it does not need names. Star p1 follows the first address into main’s own storage, star p2 the second. Through those doors, it can rearrange main’s furniture.",
              visual="process",
              labels=["call: swap(&a, &b)", "callee gets addresses", "*p reaches main’s storage"]),
        scene("steps", "BREAK IT DOWN", "swap, line by line",
              "void swap(int *p1, int *p2) { int temp = *p1; *p1 = *p2; *p2 = temp; } — three beats, all writing through addresses into the caller’s variables.",
              "Read the three lines as choreography. Line one: temp equals star p1 — walk to a’s house and carry its value out. Line two: star p1 equals star p2 — walk to b’s house, take its value, repaint a’s wall with it. Line three: star p2 equals temp — finish the exchange with the carried value. Every star is a real write into the caller’s variables. The function ends, the pointers die, and the changes stay.",
              steps=["temp = *p1 — carry a’s value", "*p1 = *p2 — b’s value into a", "*p2 = temp — finish the exchange"],
              visual="process",
              labels=["temp = *p1", "*p1 = *p2", "*p2 = temp"]),
        scene("formula", "FORMULA & KEY TERMS", "Still call by value!",
              "The pointer itself is copied — the copy of the ADDRESS, not the object. The copy points at the same object, so dereferencing mutates the caller’s data. C never stopped being call-by-value.",
              "Now the nuance that separates toppers. C did not break its own rule — nothing is passed by reference in C. The pointers p1 and p2 are themselves copies, just like Module 3’s ints were. But copying an address still lands you at the same house. Two keys to one lock: whoever turns it, the same door opens. So star p writes reach a and b. Say it exactly: the pointer is passed by value; dereferencing mutates the object at that address.",
              visual="process",
              labels=["the pointer is copied too", "copy of the address", "same house → real mutation"]),
        scene("example", "APPLY THE IDEA", "Worked: a = 1, b = 2",
              "swap(&a, &b): p1 = &a, p2 = &b. temp = *p1 → 1; *p1 = *p2 → a = 2; *p2 = temp → b = 1. main prints 2 1 — the originals really moved.",
              "The full trace, numbers and all. main holds a equal to one and b equal to two, and calls swap with their addresses. Inside, temp takes star p1 — one. Star p1 takes star p2 — so a becomes two. Star p2 takes temp — so b becomes one. Return; main prints two then one. Compare Module 3: identical three lines of intent, but the writes now land in main’s storage through addresses. The promise is redeemed.",
              visual="process",
              labels=["a=1 · b=2", "a→2 · b→1", "main prints: 2 1"]),
        scene("trick", "REMEMBER IT", "The one-line exam answer",
              "“C passes by value; passing an address by value still mutates the caller’s object through that address.” The same mechanism is why helpers can fill arrays — no copy, shared storage.",
              "If you remember one thing, make it the sentence that answers half the theory paper: C passes by value, but passing an address by value still mutates the caller’s object through that address. One mechanism, two powers — functions can now swap variables and fill arrays, because both write through shared addresses. Write that line and watch the marks land.",
              visual="process",
              labels=["by value, always", "address ⇒ shared storage", "swap + array-fill: same trick"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "swap(&a, &b) passes addresses; the pointer is copied, but the copy points at the same object, so *p writes reach main. void swap(int *p1, int *p2) with temp = *p1; *p1 = *p2; *p2 = temp; is the canonical answer.",
              "Carry this away: the working swap takes two pointers, calls itself with ampersands, and writes everything through stars. Nothing in C stopped being call-by-value — copying an address simply still points at the original. That is the module: two symbols, a safety ritual, array walks, and a swap that finally swaps. Module 5 closes the course with structures and file handling — where pointers do their last big favour.",
              visual="process",
              labels=["swap(&a, &b)", "copy of address, same house", "module 5 awaits"]),
        ],
        "practice": [
            {
                "question": "Why does swap(&a, &b) work when swap(a, b) did not?",
                "options": ["Addresses are faster to copy", "The function writes through the addresses into the caller’s storage", "C switches to by-reference for pointers", "The compiler detects the swap"],
                "answerIndex": 1,
                "explanation": "Passing the addresses lets *p1 and *p2 reach a and b’s real storage; by-value ints only gave it copies.",
            },
            {
                "question": "Inside void swap(int *p1, int *p2), the pointers p1 and p2 are:",
                "options": ["References to the caller’s variables", "Copies of the addresses — still call by value", "Global variables", "Stored outside the stack"],
                "answerIndex": 1,
                "explanation": "Nothing in C stops being by-value: the addresses themselves are copied — but a copy of an address still points at the same object.",
            },
            {
                "question": "The first line of the canonical swap body is:",
                "options": ["*p1 = *p2;", "int temp = *p1;", "temp = p1;", "int temp = *p2;"],
                "answerIndex": 1,
                "explanation": "Carry one value out through the pointer first, or the first assignment would destroy it before the exchange.",
            },
            {
                "question": "After swap(&x, &y) with x = 1, y = 2, main sees:",
                "options": ["x = 1, y = 2", "x = 2, y = 1", "x = 0, y = 0", "Depends on the compiler"],
                "answerIndex": 1,
                "explanation": "The writes through *p landed in x’s and y’s real storage — the originals really swapped.",
            },
            {
                "question": "Filling an array inside a helper works by the same mechanism because:",
                "options": ["Arrays are global by default", "The helper receives the array’s address and writes through it", "C copies arrays into helpers", "The length n enables writes"],
                "answerIndex": 1,
                "explanation": "The array name passes the address of element zero; the helper’s writes through that address are real — same trick as swap, no copy ever made.",
            }
        ],
    },
    {
        "id": "les-struct-records",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 5 · Structures & File Handling (CSE-BCSE104)",
        "topic": "Structures: grouping different types",
        "summary": "A structure packs a name, an age and marks into ONE record — and the dot reads a field while the arrow reads through a pointer.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "One record for a whole student",
              "A student has a name (text), an age (whole number) and marks (a fraction). Five loose variables scatter one person across memory — a structure packs them into a single record with a name.",
              "The final module opens with the idea that tames real programs. A student is not one number: a name made of letters, an age made of one whole number, marks made of a fraction. Three different types, one person. Scattering them across five loose variables works until it does not — a structure gives that person ONE name in your program, one record you can pass, copy and store. Exams open and close the course with this.",
              visual="concept-map",
              labels=["name · age · marks", "three types, one record", "struct packs them"]),
        scene("concept", "THE CORE IDEA", "struct: a box with labelled compartments",
              "struct Student { char name[20]; int age; float marks; }; declares a new TYPE. struct Student s1; then builds one record. No memory is used until a variable is declared.",
              "Read the declaration as a blueprint, not a building. struct Student with braces lists the compartments: twenty characters for the name, an int for the age, a float for the marks. That line creates a TYPE — no memory yet, just the shape. struct Student s1 is the moment the building is constructed and a real record exists. The exam loves this distinction: declaration defines, variable allocates.",
              visual="concept-map",
              labels=["struct = the blueprint", "members = compartments", "variable = the building"]),
        scene("steps", "BREAK IT DOWN", "Members and the dot",
              "s.age reads a member, s.marks = 91.0 writes one. With the struct itself in hand, the dot connects record to field — s.age, never s->age.",
              "Working with a record is one symbol: the dot. s dot age reads the age out. s dot marks equals ninety-one writes the marks in. The dot is the door between the record and its compartment — and it is the correct door exactly when you hold the record itself. Hold an address instead, and a different symbol takes over — that is the very next scene.",
              steps=["Declare: struct Student s", "Fill: strcpy name, set age", "Read: s.age", "Update: s.marks = 91.0"],
              visual="concept-map",
              labels=["s.age reads", "s.marks = writes", "dot = the door"]),
        scene("formula", "FORMULA & KEY TERMS", "Pass it: copy or address",
              "Passing s copies the WHOLE record (safe, costly). Passing &s hands the address: void bump(struct Student *p) { p->age += 1; } mutates the caller’s record. Dot for the variable, arrow for the pointer.",
              "Module 4 taught you the two ways anything travels, and structures follow both. Pass s by value and the function gets a full photocopy of the record — every member — safe to work on, costly to carry. Pass ampersand s and the function holds the address: p arrow age adds one to the caller’s real record. And now the rule that scores the mark: dot when you hold the variable, arrow when you hold a pointer. p arrow age is literally star p dot age, written short.",
              visual="concept-map",
              labels=["pass s → full copy", "pass &s → mutation", "dot vs arrow"]),
        scene("example", "APPLY THE IDEA", "Worked: one student record",
              "struct Student s = {\"Ananya\", 18, 88.5}; — s.name is \"Ananya\", s.age is 18. bump(&s) makes s.age 19 through p->age += 1. The caller sees the change.",
              "One complete tour. Declare and initialise in one line: Ananya, eighteen, eighty-eight point five. Read s dot name — Ananya comes out. Call bump with ampersand s: inside, p arrow age plus equals one writes nineteen into the caller’s record. Back in main, s dot age is nineteen — no copy took the change to the grave. Record in hand, address to mutate, dot and arrow each in their place.",
              visual="concept-map",
              labels=["{\"Ananya\", 18, 88.5}", "bump(&s): age → 19", "caller sees 19"]),
        scene("trick", "REMEMBER IT", "Arrow = star-dot, written short",
              "p->age is exactly (*p).age. When a paper asks which operator a pointer to a struct uses, answer: the arrow — and mention it expands to star-dot. Dot on a pointer is a compile error.",
              "If you remember one thing, make it the expansion. p arrow age and star p dot age are the same sentence in two fonts. The arrow exists because star p dot age is clumsy and everyone writes the short form. So the one-mark question answers itself: hold the record, use the dot; hold the address, use the arrow — and the arrow is just star-dot wearing a suit.",
              visual="concept-map",
              labels=["p->age ≡ (*p).age", "record → dot", "pointer → arrow"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "struct declares a type; a variable allocates. The dot reads and writes members on the record itself; &s plus the arrow mutates the caller’s copy. Arrow = star-dot. Next: two space-savers — unions and enums.",
              "Carry this away: a structure is a blueprint until you declare a variable, the dot is its door, and passing the address lets a helper rearrange the caller’s furniture through the arrow. Say arrow equals star-dot and you sound like an engineer. Next up: the union that shares one whiteboard, and the enum that gives names to numbers.",
              visual="concept-map",
              labels=["type ≠ variable", "dot · arrow", "arrow = (*p).field"]),
        ],
        "practice": [
            {
                "question": "Declaring struct Student { char name[20]; int age; float marks; };",
                "options": ["Allocates memory for one student", "Defines a new type; no memory until a variable is declared", "Creates an array of students", "Is a compile error"],
                "answerIndex": 1,
                "explanation": "The struct definition is a blueprint; memory exists only once you declare a variable of that type.",
            },
            {
                "question": "With struct Student s;, you read the age as:",
                "options": ["s->age", "s.age", "age.s", "*s.age"],
                "answerIndex": 1,
                "explanation": "When you hold the record itself, the dot connects it to a member — s.age.",
            },
            {
                "question": "Passing &s to a helper lets it:",
                "options": ["Work on a private copy only", "Mutate the caller’s record through the arrow", "Not access members at all", "Automatically copy the record back"],
                "answerIndex": 1,
                "explanation": "The address lets the helper write through p->field into the caller’s real record — same mechanism as swap.",
            },
            {
                "question": "For struct Student *p pointing at a record, p->age means:",
                "options": ["p.age", "(*p).age", "&p.age", "*(p.age)"],
                "answerIndex": 1,
                "explanation": "The arrow is shorthand for star-then-dot: follow the pointer, then take the member.",
            },
            {
                "question": "Passing a large struct by value:",
                "options": ["Is impossible in C", "Copies every member into the function’s parameter", "Passes it by reference automatically", "Shares storage with the caller"],
                "answerIndex": 1,
                "explanation": "Call by value copies the whole record; pass a pointer when the copy would be wasteful or mutation is needed.",
            }
        ],
    },
    {
        "id": "les-union-enum",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 5 · Structures & File Handling (CSE-BCSE104)",
        "topic": "Unions and enumerated types",
        "summary": "A union’s members share one overlapping storage — only the last writer wins — and an enum gives readable names to a fixed set of numbers.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Two space-savers",
              "A union lets several members SHARE one storage — only the most recently written member is meaningful. An enum names a finite set of integral values so code reads like English. Both are theory-paper regulars.",
              "Two short topics today, both famous for one-mark questions. First, the union: a strange box where all members live in the SAME space, taking turns. Second, the enum: a way to give names to a small set of numbers so your program says PASS instead of one. Neither is difficult — each is one clean idea, stated exactly, worth easy marks.",
              visual="formula-set",
              labels=["union: shared storage", "enum: named numbers", "easy marks, stated exactly"]),
        scene("concept", "THE CORE IDEA", "The union’s overlapping storage",
              "union Value { int i; float f; }; — i and f START at the same address. The union is as big as its largest member. Writing f overwrites i’s bytes: only the most recently written member is meaningful.",
              "Picture a single whiteboard with two labels pinned to it. union Value holds an int i and a float f — and both names point at the SAME bytes. The union’s size is the largest member, not the sum. Write f, and its bytes land wherever i lived; read i now and you are reinterpreting a float’s bytes as an int — garbage, not an error. That is the whole idea: members share overlapping storage, and only the most recently written member is meaningful.",
              visual="formula-set",
              labels=["one whiteboard, two labels", "size = largest member", "last writer wins"]),
        scene("steps", "BREAK IT DOWN", "The tag discipline",
              "Because nothing marks WHICH member is live, you track it yourself: write one member, record which in a tag, read only that member. A tagged union stores tag + value together.",
              "Here is how real programs keep the whiteboard honest. Beat one: write exactly one member. Beat two: record which one — a small tag field, say zero for int and one for float. Beat three: on reading, check the tag first and read only that member. Package them together — a struct holding the tag beside the union — and you have a tagged union, the pattern behind every serious data format. Skip the tag and you are reading yesterday’s writing as today’s.",
              steps=["Write ONE member", "Record which: set the tag", "On read: check the tag", "Read only that member"],
              visual="formula-set",
              labels=["write · tag · check · read", "tag + value together", "never trust the other"]),
        scene("formula", "FORMULA & KEY TERMS", "enum: names for numbers",
              "enum Status { FAIL, PASS, TOPPER }; gives FAIL=0, PASS=1, TOPPER=2 (counting from zero unless set). Readability for states — and raw ints from input must be validated before treated as an enum value.",
              "The enum is the polite member of the family. enum Status lists three names, and C numbers them from zero: FAIL is zero, PASS is one, TOPPER is two — unless you assign your own values. Now the code can say if mark equals PASS instead of if mark equals one. One warning the exam rewards: a raw int typed by a user is NOT an enum value until you validate it — an input of seven is no Status at all.",
              visual="formula-set",
              labels=["FAIL=0 · PASS=1 · TOPPER=2", "states read like English", "validate raw ints first"]),
        scene("example", "APPLY THE IDEA", "Worked: one storage, two views",
              "union Value v; v.i = 65; reading v.f is garbage — the bytes of 65 reinterpreted. v.f = 2.5; now v.i is garbage. With tag=INT set before v.i = 65, reading v.i returns 65 — honest.",
              "Trace it with numbers. v dot i equals sixty-five writes an int’s bytes onto the whiteboard. Read v dot f now — the same bytes, reinterpreted as a float: garbage. Write v dot f equals two point five, and v dot i becomes garbage in return. One storage, two views, never simultaneously valid. Now add the tag: set tag to INT, write v dot i sixty-five, and every read that checks the tag first gets sixty-five back — honest data, disciplined program.",
              visual="formula-set",
              labels=["v.i = 65 → v.f is garbage", "v.f = 2.5 → v.i is garbage", "tag first → honest read"]),
        scene("trick", "REMEMBER IT", "Whiteboard vs notebooks",
              "The memory hook: a struct gives each member its OWN notebook; a union gives all members ONE whiteboard. The exam sentence: “union members share overlapping storage; the program must track which member is currently valid.”",
              "If you remember one thing, make it the furniture. A struct is a shelf of notebooks — every member has its own pages, all live at once. A union is one whiteboard — writing one member smears the other. When the theory question asks what a union allows, write the exact sentence: members share overlapping storage, and the program must track which member currently holds a valid value. That sentence IS the mark.",
              visual="formula-set",
              labels=["struct = notebooks", "union = one whiteboard", "share overlapping storage"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Union: overlapping storage, size of the largest member, last writer wins, tag to track the live member. Enum: names from zero unless set, readable states, validate input. Next: files — programs that remember.",
              "Carry this away: the union is one whiteboard shared by its members — sized by the largest, valid only for the last writer, kept honest by a tag. The enum names a small set of numbers from zero, turning states into readable words, and raw input stays invalid until checked. Next up: the file workflow — where your program finally remembers things after it exits.",
              visual="formula-set",
              labels=["overlap · tag · last wins", "enum from zero", "validate input"]),
        ],
        "practice": [
            {
                "question": "What does a union allow its members to do?",
                "options": ["Occupy separate storage exactly like a structure", "Share overlapping storage", "Automatically select the active member", "Store only character strings"],
                "answerIndex": 1,
                "explanation": "Union members share the same memory region; the program must track which member currently contains a valid value.",
            },
            {
                "question": "After v.f = 2.5 on union Value { int i; float f; }, reading v.i gives:",
                "options": ["2", "Garbage — the float’s bytes reinterpreted as an int", "A compile error", "0 always"],
                "answerIndex": 1,
                "explanation": "Only the most recently written member is meaningful; the other view reinterprets the same bytes.",
            },
            {
                "question": "The size of a union is:",
                "options": ["The sum of all members", "The size of its largest member", "Always one byte", "The size of the first member"],
                "answerIndex": 1,
                "explanation": "All members overlap, so one region big enough for the largest member suffices.",
            },
            {
                "question": "In enum Status { FAIL, PASS, TOPPER }; the value of PASS is:",
                "options": ["0", "1", "2", "Undefined"],
                "answerIndex": 1,
                "explanation": "Enumerations count from zero unless you assign values: FAIL=0, PASS=1, TOPPER=2.",
            },
            {
                "question": "Why does a tagged union store a tag beside the value?",
                "options": ["To save memory", "To record which member currently holds a valid value", "To make the union larger", "To convert between types automatically"],
                "answerIndex": 1,
                "explanation": "Nothing in the union itself marks the live member — the tag is the program’s honest memory of what was written last.",
            }
        ],
    },
    {
        "id": "les-file-streams",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 5 · Structures & File Handling (CSE-BCSE104)",
        "topic": "File streams: open, read, write, close",
        "summary": "fopen opens a stream, modes promise what happens to your data, and the workflow is five beats: fopen → check → read/write → check → fclose.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Programs that remember",
              "Every variable you have ever declared died at return. Files outlive the program. fopen opens the door, and the five-beat workflow — open, check, read/write, check, close — is the skeleton of every file program.",
              "Everything this course built lived and died inside one run: marks calculated, arrays sorted, records filled — then the program ended and it was all gone. Today that changes. A file is storage that OUTLIVES your program, and C hands you the door handle: fopen. The entire skill is one workflow you will chant today — open, check, read or write, check, close. Learn the beats once; every exam question is just these five in some costume.",
              visual="flow",
              labels=["variables die at return", "files outlive the run", "five beats, every time"]),
        scene("concept", "THE CORE IDEA", "fopen and the stream",
              "FILE *fp = fopen(\"marks.txt\", \"r\"); — fopen returns a FILE* stream, or NULL if it failed. The mode (\"r\", \"w\", \"a\") states your intention. Check the result the moment you hold it.",
              "Meet the signature you will write for the rest of your career. FILE star, fp equals fopen, filename comma mode. The mode is a single letter of intent: r asks to read, w asks to write, a asks to append. And the return is a stream — a handle to the open file — or NULL when the door did not open: file missing, no permission, disk full. NULL is not rare; it is the normal answer to a wrong filename. Which is why beat two exists.",
              visual="flow",
              labels=["FILE *fp = fopen(…)", "r · w · a", "NULL = the door did not open"]),
        scene("steps", "BREAK IT DOWN", "The five-beat workflow",
              "Beat 1: fopen with a mode. Beat 2: check fp != NULL. Beat 3: read or write (fgets, fscanf, fprintf). Beat 4: check those results too. Beat 5: fclose — on every exit path.",
              "The skeleton, beat by beat. One: open with an honest mode. Two: check the stream — if fp equals NULL, the story ends here with a report, not a crash. Three: do the work — fgets reads lines, fscanf parses values, fprintf writes. Four: check those results as well; reads can fail midway. Five: close the door with fclose, every time, from every exit. Miss beat two and a NULL stream crashes you at beat three. Skip beat five and you leak a handle the operating system needed.",
              steps=["fopen with a mode", "check: fp != NULL", "read / write the data", "check those results", "fclose — every exit path"],
              visual="flow",
              labels=["open → check", "work → check", "close"]),
        scene("formula", "FORMULA & KEY TERMS", "Modes and their promises",
              "\"r\" = read; fails if the file is missing. \"w\" = write; CREATES or TRUNCATES to zero length. \"a\" = append; keeps existing bytes. Choose \"w\" carelessly and the old file is erased before your first write.",
              "Know what each mode promises, because one of them destroys data by design. r reads, and honestly fails when the file is absent. w writes — and if the file already exists, it is TRUNCATED to zero length the moment you open: every old byte gone before you have written a single new one. a appends, keeping what is there and adding at the end. The truncation trap is a real exam question and a real career scar: pick w when you meant a, and yesterday’s data is already ashes.",
              visual="flow",
              labels=["r: fail if missing", "w: truncate to zero!", "a: keep and append"]),
        scene("example", "APPLY THE IDEA", "Worked: write, then read back",
              "fopen(\"marks.txt\",\"w\") → check → three fprintf lines → fclose. Reopen with \"r\" → check → fgets loop prints each line → fclose. The round trip proves the file remembered.",
              "Run the full round trip once. Open marks dot txt for writing, check the stream, print three lines of marks, close. Now reopen for reading — check again — and fgets in a loop echoes each line to the screen until there is nothing left, then close. Between the two closes, the program even exited no memory of those marks — the FILE remembered them. That persistence is the entire point of today, and the trace above is the exam’s favourite fill-in-the-blanks.",
              visual="flow",
              labels=["w: 3 lines → fclose", "r: fgets loop", "the file remembered"]),
        scene("trick", "REMEMBER IT", "NULL stream = no door",
              "Using a NULL stream is undefined behaviour. The one-liner that guards every open: if (fp == NULL) { report and stop; } — write it the same instant you write fopen, never “later”.",
              "If you remember one thing, pair fopen with its bodyguard. A NULL stream is not an empty file — it is NO file, and reading or writing through it is undefined behaviour. The professional reflex is to write the check in the same breath as the open: if fp equals NULL, report and stop. Students add it “later”; later is where crashes live. Two lines, always together — fopen and its NULL check.",
              visual="flow",
              labels=["NULL = no door", "check in the same breath", "never “later”"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "FILE *fp = fopen(name, mode); NULL on failure — check immediately. r fails if missing, w truncates, a appends. Five beats: open, check, work, check, close. Next: EOF versus real errors, and cleanup discipline.",
              "Carry this away: fopen hands you a stream or NULL, the modes make promises — r fails, w truncates, a appends — and the five-beat workflow is the skeleton of every file program ever written. Write the check the moment you write the open. Next up: the two ways reading ends, and the discipline of closing what you opened.",
              visual="flow",
              labels=["stream or NULL", "r · w(truncate!) · a", "five beats"]),
        ],
        "practice": [
            {
                "question": "fopen returns:",
                "options": ["The file’s contents as a string", "A FILE* stream, or NULL when the open fails", "The number of bytes in the file", "Always zero"],
                "answerIndex": 1,
                "explanation": "The stream is the handle you read and write through; NULL means the door did not open and must be checked immediately.",
            },
            {
                "question": "Opening an EXISTING file with mode \"w\":",
                "options": ["Appends to it", "Truncates it to zero length before any write", "Fails with NULL", "Opens it read-only"],
                "answerIndex": 1,
                "explanation": "\"w\" promises a fresh file: the old contents are erased at open — choose \"a\" to keep them.",
            },
            {
                "question": "The correct order of the file workflow is:",
                "options": ["Read, open, check, close", "fopen, check for NULL, read/write, check results, fclose", "fopen, read, check, reopen", "check, fopen, write, forget"],
                "answerIndex": 1,
                "explanation": "Open, check, work, check, close — skipping the first check is how NULL-stream crashes are born.",
            },
            {
                "question": "fprintf(fp, \"%d\", n) writes:",
                "options": ["To the screen only", "To the file the stream fp refers to", "To a new file named n", "Nowhere until fclose"],
                "answerIndex": 1,
                "explanation": "The stream argument decides the destination — that is how the same function serves any open file.",
            },
            {
                "question": "Every successful fopen must eventually be matched by:",
                "options": ["A reopen", "An fclose on every exit path", "A rewind", "A NULL check"],
                "answerIndex": 1,
                "explanation": "A stream left open leaks an operating-system file handle — close it on the normal path AND the error path.",
            }
        ],
    },
    {
        "id": "les-eof-cleanup",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 5 · Structures & File Handling (CSE-BCSE104)",
        "topic": "EOF, errors and cleanup discipline",
        "summary": "Reading can end two ways: EOF is the normal “stream is empty” report, an error means something broke — and fclose belongs on every exit path.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "Two ways reading ends",
              "The loop finishes because the file ran out (EOF — normal) or because a read failed (error). Confusing them is the classic exam trap. And today’s second law: close the stream on every exit path.",
              "Last lesson you learned to open doors; today you learn how stories end. A read loop stops for exactly two reasons: the file ran out of data — that is EOF, a polite report, not a problem — or a read genuinely failed, which IS a problem. Papers adore swapping those two on you. And the second law of the day: every door you open, you close — from every exit, not just the happy one.",
              visual="flow",
              labels=["EOF: normal exhaustion", "error: something broke", "close on every exit"]),
        scene("concept", "THE CORE IDEA", "EOF is a report, not a crash",
              "Reads signal the end by returning EOF (or NULL from fgets). Reaching EOF means the stream is exhausted — success, not failure. feof and ferror tell you WHICH ending you got.",
              "Recalibrate your instincts: EOF is good news. When fgets returns NULL or a read returns EOF, the stream is simply saying there is no more data — the job finished. An actual failure is a different event: a disk hiccup, a broken stream, and it is reported separately. C gives you the two questions to ask after a loop: feof — did we end because the data ran out? ferror — did something break along the way? Two functions, two honest answers.",
              visual="flow",
              labels=["EOF = no more data", "a success signal", "feof · ferror ask why"]),
        scene("steps", "BREAK IT DOWN", "The read-loop shape",
              "while (fgets(line, sizeof line, fp) != NULL) { process } — loop on SUCCESS. After the loop, ask feof: did we end because the data ran out? The “while not EOF” antipattern processes a phantom last record.",
              "Here is the shape to copy forever: while fgets does NOT return NULL, process the line. You loop while reads succeed, and you ask questions only after the loop ends. Now the famous antipattern the exam dangles: checking for EOF BEFORE reading — while not eof, read, process. That shape processes one phantom record at the end, because EOF is only known after a read fails. Loop on success; classify the ending after. That one discipline kills a whole family of bugs.",
              steps=["Loop while fgets != NULL", "Process each line inside", "After the loop: feof?", "Or ferror — a real failure?"],
              visual="flow",
              labels=["loop on success", "classify after", "never while(!eof)"]),
        scene("formula", "FORMULA & KEY TERMS", "Close on EVERY exit path",
              "Normal return OR error bail-out: fclose(fp) before leaving. A leaked stream holds an OS file handle; leaks pile up until the system refuses new files. One exit path — or fclose before each return.",
              "The cleanup law has teeth. Every open stream holds an operating-system file handle, and handles are finite — leak enough and the machine refuses to open anything new, for your program and sometimes for others. So fclose belongs on the happy path AND the sad path: write the file, close it; discover a bad read halfway, close it on the way out. The engineering trick is to funnel every ending through ONE exit path with a single fclose — or, failing that, to close before every return you write.",
              visual="flow",
              labels=["handles are finite", "happy path AND sad path", "one exit, one fclose"]),
        scene("example", "APPLY THE IDEA", "Worked: the failed open",
              "fopen(\"grades.txt\",\"r\") returns NULL → report, return early: no reads attempted, nothing to leak. And a botched destination \"w\" open can truncate a file BEFORE any write — check before writing.",
              "Two short endings, traced. First: grades dot txt does not exist, fopen returns NULL, and the program reports and returns — no reads were attempted, no stream leaks, the caller hears an honest error. That is beat two saving your program. Second, the sneakier one: you open a DESTINATION with w and the open half-works — the old file is already truncated, before a single byte was written. The fuel of every backup script is this check: verify the open BEFORE you let the mode do its damage.",
              visual="flow",
              labels=["NULL → report, return", "nothing leaked", "w truncates BEFORE writing"]),
        scene("trick", "REMEMBER IT", "“EOF is not an error”",
              "The exam sentence, verbatim: “reaching EOF is normal termination — it signals the stream is exhausted; a read or write failure is a real error.” Name feof and ferror as the two checks and the mark is yours.",
              "If you remember one thing, it is the sentence to write when the question says distinguish EOF from an error: reaching EOF is normal termination — the stream is exhausted; a read or write failure is a real error. Then name your tools: feof asks whether we ended by running out, ferror asks whether something broke. Two sentences, two function names — that is a full-mark answer in any paper that sets this topic.",
              visual="flow",
              labels=["EOF = normal end", "failure = real error", "feof · ferror"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Loop while reads SUCCEED; classify the ending after with feof/ferror. EOF is normal exhaustion, never a failure. fclose on every exit path — handles are finite. Next: the capstone — copying a whole file.",
              "Carry this away: end your loops on success, ask feof and ferror who ended them, treat EOF as the friendly report it is, and close every stream from every exit — handles are finite and examiners know it. Next up, the finale: one program that uses every beat of this module to copy a file, line by line.",
              visual="flow",
              labels=["loop on success", "feof vs ferror", "close everywhere"]),
        ],
        "practice": [
            {
                "question": "Reaching EOF means:",
                "options": ["A read error occurred", "The stream is exhausted — normal termination", "The file is corrupted", "fclose was forgotten"],
                "answerIndex": 1,
                "explanation": "EOF is not an error; it signals there is no more data. A failed read is a separate, real error.",
            },
            {
                "question": "After a read loop ends, the two functions that classify WHY are:",
                "options": ["fopen and fclose", "feof and ferror", "fgets and fputs", "malloc and free"],
                "answerIndex": 1,
                "explanation": "feof asks whether the stream simply ran out; ferror reports a genuine read/write failure.",
            },
            {
                "question": "The “while (!feof(fp)) read” shape is wrong because:",
                "options": ["feof crashes on NULL", "EOF is only known after a read fails, so it processes a phantom last record", "It skips the first line", "feof is not callable inside loops"],
                "answerIndex": 1,
                "explanation": "Loop while the READ succeeds instead — while (fgets(…) != NULL) — and classify the ending after the loop.",
            },
            {
                "question": "A stream that is never closed:",
                "options": ["Is closed automatically at the first read", "Leaks an operating-system file handle", "Becomes NULL", "Truncates the file"],
                "answerIndex": 1,
                "explanation": "Handles are finite; leaked streams pile up until opens start failing — fclose belongs on every exit path.",
            },
            {
                "question": "Opening a DESTINATION file with \"w\" that fails midway can:",
                "options": ["Append to the source", "Corrupt or truncate the destination before any bytes are written", "Duplicate the file safely", "Return a non-NULL stream always"],
                "answerIndex": 1,
                "explanation": "The \"w\" truncation happens at open — which is why the open result is checked before any writing begins.",
            }
        ],
    },
    {
        "id": "les-file-copy",
        "program": "B.E. / B.Tech",
        "branch": "CSE",
        "subject": "Problem Solving through C Programming",
        "module": "Semester 1 · Module 5 · Structures & File Handling (CSE-BCSE104)",
        "topic": "Case study: copying a text file",
        "summary": "The capstone exam program: copy a text file line by line — two streams, checks on every open, loop on success, feof to confirm, both closed.",
        "scenes": [
        scene("intro", "TODAY’S IDEA", "The capstone program",
              "Copy one file to another: two streams, two checks, one loop, one feof confirmation, two closes. Fifteen lines that use every beat of this module — a standard full-question exam program.",
              "Every course deserves a finale, and this is yours. Copying a text file sounds humble — until you see that it needs EVERYTHING this module taught: two opens with two checks, the success-shaped loop, the EOF confirmation, and closes on every path. Examiners set it as a full question because it cannot be faked: every beat you skip leaves a visible hole. Fifteen lines today — write them with me.",
              visual="process",
              labels=["two streams · one loop", "every beat, one program", "the full-question classic"]),
        scene("concept", "THE CORE IDEA", "Two streams, one loop",
              "Open the source \"r\" and the destination \"w\", CHECK both (NULL = not found / cannot create), copy line by line until a read returns NULL, then close both. Line-at-a-time keeps memory constant at any file size.",
              "See the shape before the code. Two doors: the source for reading, the destination for writing — and BOTH gets the NULL check, because each can fail for its own reason. One loop: read a line from the source, write it to the destination, repeat while reads succeed. Line by line — not the whole file at once — so a two-gigabyte file copies in the same tiny memory as a two-kilobyte one. Then both doors close. That is the whole architecture; now the details.",
              visual="process",
              labels=["src \"r\" · dst \"w\"", "check BOTH streams", "line-at-a-time = constant memory"]),
        scene("steps", "BREAK IT DOWN", "The copy skeleton, beat by beat",
              "1: fopen src \"r\", check. 2: fopen dst \"w\", check. 3: while (fgets != NULL) fputs to dst. 4: confirm feof(src) — ended by exhaustion, not error. 5: fclose both. Five beats, in this order, on purpose.",
              "The skeleton in five beats — and the order is exam marks. Beat one, open the source for reading and check it. Beat TWO, only then open the destination for writing — the order matters, and the trick scene explains why. Beat three, the loop: while fgets returns a line, fputs it across. Beat four, after the loop, confirm feof of src is true — the copy ended because the source ran out, not because a read broke. Beat five, fclose both streams. Say the beats in this order and the program writes itself.",
              steps=["fopen src \"r\" → check", "fopen dst \"w\" → check", "while fgets: fputs across", "confirm feof(src)", "fclose both"],
              visual="process",
              labels=["src first, then dst", "loop on success", "confirm · close both"]),
        scene("formula", "FORMULA & KEY TERMS", "The exam signatures",
              "FILE *src = fopen(argv[1], \"r\"); FILE *dst = fopen(argv[2], \"w\"); while (fgets(buf, sizeof buf, src) != NULL) fputs(buf, dst); — write these three lines verbatim; the paper expects exactly them.",
              "Three lines that carry most of the marks — write them verbatim. FILE star src equals fopen of the source name, r. FILE star dst equals fopen of the destination name, w. While fgets of buffer, its size, src does not return NULL — fputs of buffer, dst. Read a line, ship a line, in a loop that ends on success. Around them live the checks and the closes from the previous two lessons. The examiner looks for exactly these signatures; give them exactly.",
              visual="process",
              labels=["fopen(argv[1], \"r\")", "fopen(argv[2], \"w\")", "fgets → fputs, until NULL"]),
        scene("example", "APPLY THE IDEA", "Worked: marks.txt → backup.txt",
              "src opens ✓, dst opens ✓, three lines cross (\"45\\n78\\n32\\n\"), fgets returns NULL, feof(src) is true — ended honestly — both streams close. backup.txt now holds the three lines.",
              "Trace it with a real file. marks dot txt holds forty-five, seventy-eight, thirty-two — one per line. Source opens; destination opens; both checks pass. The loop: forty-five crosses, seventy-eight crosses, thirty-two crosses. Next fgets returns NULL — the loop ends. Beat four: feof of src is TRUE, so we ended because the file ran out, not because anything broke. Both streams close. Open backup dot txt later and the three marks are sitting there. The copy is real; the discipline made it trustworthy.",
              visual="process",
              labels=["45 · 78 · 32 cross", "fgets → NULL", "feof ✓ → both closed"]),
        scene("trick", "REMEMBER IT", "Open the source FIRST",
              "If the destination \"w\" opens first and THEN the source fails, backup.txt is already truncated — destroyed for nothing. Order: src → check → dst → check → copy → close. One-line exam wisdom.",
              "If you remember one thing, make it the order. Imagine opening the destination first: w truncates backup dot txt at open — and THEN the source open fails, file missing. You have now destroyed the backup you were trying to make. So the order is law: source first, check it, destination second, check it, copy, close both. One sentence of exam wisdom — and one real career scar prevented.",
              visual="process",
              labels=["\"w\" truncates at open", "src first — or destroy nothing-ly", "order IS the mark"]),
        scene("recap", "QUICK RECAP", "What to carry into the exam",
              "Copy program: src \"r\" → check, dst \"w\" → check, while fgets != NULL fputs, confirm feof(src), fclose both. Source opens FIRST — a failed source must not truncate the destination. The C course is complete.",
              "Carry this away, and carry the whole course with it: the copy program is your module in miniature — opens checked, loop on success, EOF confirmed, both doors closed, source opened first. And look how far you have come: algorithms, loops, functions, pointers, and now records and files. The C course is complete — every next program you write is just these ideas, arranged anew.",
              visual="process",
              labels=["five beats, one program", "src opens first", "course complete ✓"]),
        ],
        "practice": [
            {
                "question": "The correct order for the file-copy program is:",
                "options": ["Open dst, open src, copy, close src", "fopen src \"r\" → check, fopen dst \"w\" → check, copy, close both", "Open both, copy, close dst only", "Copy, then open, then check"],
                "answerIndex": 1,
                "explanation": "Source first (a failed source must not truncate the destination), every open checked, both streams closed.",
            },
            {
                "question": "Why copy line by line instead of loading the whole file?",
                "options": ["Lines are easier to print", "Memory use stays constant no matter how large the file is", "fgets is faster than fread", "Files must be copied in lines"],
                "answerIndex": 1,
                "explanation": "A fixed-size buffer processes any file size with constant memory — the stated advantage of the line-at-a-time design.",
            },
            {
                "question": "After the copy loop ends, the program should confirm:",
                "options": ["fclose returned zero", "feof(src) is true — ended by exhaustion, not a read error", "The destination is open", "argv is non-empty"],
                "answerIndex": 1,
                "explanation": "A loop can end by failure too; feof confirms the copy reached the true end of the source.",
            },
            {
                "question": "The copy loop’s condition is:",
                "options": ["while (!feof(src))", "while (fgets(buf, sizeof buf, src) != NULL)", "while (src != NULL)", "while (ferror(src))"],
                "answerIndex": 1,
                "explanation": "Loop while the READ succeeds; the !feof shape processes a phantom last record.",
            },
            {
                "question": "Opening the destination before the source risks:",
                "options": ["Nothing — order is irrelevant", "Truncating backup.txt even when the source is missing", "Appending instead of writing", "A double fclose"],
                "answerIndex": 1,
                "explanation": "\"w\" truncates at open; if the source open then fails, the destination was destroyed for nothing.",
            }
        ],
    },
]


def seed_catalog():
    catalog = {}
    for item in SEED:
        scenes = item["scenes"]
        duration = sum(s.get("animation", {}).get("durationSeconds", 6) for s in scenes)
        catalog[item["id"]] = {
            "id": item["id"],
            "slug": slugify(f"{item['program']}-{item['subject']}-{item['topic']}"),
            "program": item["program"],
            "branch": item["branch"],
            "subject": item["subject"],
            "module": item["module"],
            "semester": semester_from(item["module"]),
            "topic": item["topic"],
            "summary": item["summary"],
            "sceneCount": len(scenes),
            "practiceCount": len(item.get("practice", [])),
            "durationSeconds": duration,
            "durationLabel": format_duration(duration),
            "freePreview": True,
            "previewSceneKinds": ["intro", "concept", "trick"],
            "scenes": scenes,
            "status": "published",
            "version": 1,
        }
    return catalog


def slugify(value):
    value = re.sub(r"[^a-z0-9]+", "-", str(value).lower())
    return value.strip("-")[:160]


def semester_from(module):
    match = re.search(r"(?:sem(?:ester)?|module|unit)\s*[.\-:]?\s*(\d{1,2})", str(module), re.I)
    return match.group(1) if match else ""


def format_duration(seconds):
    seconds = int(seconds or 0)
    return f"{seconds // 60}m {seconds % 60:02d}s"


def public_view(entry):
    kinds = entry.get("previewSceneKinds") or ["intro", "concept", "trick"]
    return {
        "id": entry["id"],
        "slug": entry.get("slug", ""),
        "program": entry.get("program", ""),
        "branch": entry.get("branch", ""),
        "subject": entry.get("subject", ""),
        "module": entry.get("module", ""),
        "semester": entry.get("semester", ""),
        "topic": entry.get("topic", ""),
        "summary": entry.get("summary", ""),
        "durationSeconds": entry.get("durationSeconds", 0),
        "durationLabel": entry.get("durationLabel", ""),
        "freePreview": True,
        "sceneCount": entry.get("sceneCount", 0),
        "subtopics": [s["title"] for s in entry.get("scenes", []) if s.get("title")][:7],
        "practiceCount": entry.get("practiceCount", 0),
        "version": entry.get("version", 1),
        "previewScenes": [
            {"kind": s["kind"], "kicker": s["kicker"], "title": s["title"],
             "body": s["body"], "steps": s.get("steps", []),
             "animation": s.get("animation", {})}
            for s in entry.get("scenes", []) if s["kind"] in kinds
        ],
    }


# ── state ───────────────────────────────────────────────────────────────────

LOCK = threading.Lock()

STATE = {
    "catalog": seed_catalog(),
    "practice": {item["id"]: item["practice"] for item in SEED},
    "accounts": {},     # token -> {email, uid}
    "entitlements": {}, # uid -> raw entitlement doc
    "progress": {},     # uid -> {lessonId: {questions: {...}, mastery, lastScore}}
    "orders": {},
}


def bridge(fn, payload):
    """Run a pure decision through the real logic modules."""
    result = subprocess.run(
        ["node", "-e", BRIDGE, fn, json.dumps(payload), str(ROOT / "functions")],
        capture_output=True, text=True, timeout=20,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip()[:400] or "bridge failed")
    return json.loads(result.stdout)


def now_ms():
    import time
    return int(time.time() * 1000)


def uid_for(email):
    return "demo-" + re.sub(r"[^a-z0-9]", "", email.lower())[:24]


# ── request handling ────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    server_version = "VriddhiDemo/1.0"

    def log_message(self, fmt, *args):
        pass  # keep the preview console readable

    # helpers -------------------------------------------------------------
    def send_json(self, status, value):
        body = json.dumps(value).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path: Path):
        if not path.exists() or not path.is_file():
            self.send_json(404, {"error": "not found"})
            return
        content_type = {
            ".html": "text/html; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
        }.get(path.suffix.lower(), "application/octet-stream")
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}

    def bearer_uid(self):
        header = self.headers.get("Authorization") or ""
        token = header.replace("Bearer ", "").strip()
        with LOCK:
            account = STATE["accounts"].get(token)
        return account["uid"] if account else None

    # routing -------------------------------------------------------------
    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/prep.html"):
            self.send_file(SERVE_DIR / "prep.html")
            return
        if path.startswith("/api/"):
            self.send_json(404, {"error": "unknown route"})
            return
        rel = path.lstrip("/")
        root = SERVE_DIR.resolve()
        target = (SERVE_DIR / rel).resolve()
        allowed = rel in WEB_ROOT_FILES or (
            rel.startswith("art/") and all(part not in ("..", ".") for part in rel.split("/"))
        )
        if not allowed or not target.is_relative_to(root):
            self.send_json(404, {"error": "not found"})
            return
        self.send_file(target)

    def do_POST(self):
        path = urlparse(self.path).path
        handlers = {
            "/api/demo/signin": self.signin,
            "/api/demo/signup": self.signup,
            "/api/demo/reset": self.reset,
            "/api/listCatalog": self.list_catalog,
            "/api/getCatalogIndex": self.get_catalog_index,
            "/api/getCatalogLessons": self.get_catalog_lessons,
            "/api/getMyEntitlement": self.get_entitlement,
            "/api/getLesson": self.get_lesson,
            "/api/getLessonPractice": self.get_practice,
            "/api/submitPracticeAttempt": self.submit_attempt,
            "/api/getRevisionQueue": self.revision_queue,
            "/api/getMyProgress": self.get_progress,
            "/api/createPlanOrder": self.create_order,
            "/api/confirmCheckoutPayment": self.confirm_payment,
            "/api/redeemAccessCode": self.redeem_code,
            "/api/translateLesson": self.translate_lesson,
            "/api/requestLesson": self.request_lesson,
        }
        handler = handlers.get(path)
        if not handler:
            self.send_json(404, {"error": "unknown route"})
            return
        try:
            handler(self.read_json())
        except RuntimeError as error:
            self.send_json(500, {"error": str(error)})
        except Exception as error:  # noqa: BLE001 - demo server must not die
            self.send_json(500, {"error": f"{type(error).__name__}: {error}"})

    # auth ----------------------------------------------------------------
    def signup(self, data):
        email = str(data.get("email", "")).strip().lower()
        password = str(data.get("password", ""))
        if not email or "@" not in email:
            self.send_json(400, {"error": "Enter a valid email address."})
            return
        if len(password) < 6:
            self.send_json(400, {"error": "Use at least 6 characters for the password."})
            return
        with LOCK:
            for account in STATE["accounts"].values():
                if account["email"] == email:
                    self.send_json(409, {"error": "That email already has an account. Sign in instead."})
                    return
            token = uuid.uuid4().hex
            uid = uid_for(email)
            STATE["accounts"][token] = {"email": email, "uid": uid}
        self.send_json(200, {"token": token, "uid": uid, "email": email})

    def signin(self, data):
        email = str(data.get("email", "")).strip().lower()
        password = str(data.get("password", ""))
        with LOCK:
            for token, account in STATE["accounts"].items():
                if account["email"] == email:
                    if len(password) < 6:
                        self.send_json(401, {"error": "That email and password do not match."})
                        return
                    self.send_json(200, {"token": token, "uid": account["uid"], "email": email})
                    return
        self.send_json(404, {"error": "No account with that email. Create one instead."})

    def reset(self, _data):
        self.send_json(200, {"ok": True, "note": "Demo mode: no email is sent. Create a new account if you forget the password."})

    # catalogue -----------------------------------------------------------
    def get_catalog_index(self, _data):
        """Mirror of getCatalogIndex: course list, free lessons and search cards.

        Built from the same published entries as listCatalog, so the local preview
        shows the same shelf production shows (one request, no lesson pages).
        """
        with LOCK:
            entries = [e for e in STATE["catalog"].values() if e.get("status") == "published"]

        def card(e):
            summary = str(e.get("summary") or "")[:120]
            out = {
                "id": e.get("id", ""),
                "slug": e.get("slug", ""),
                "topic": e.get("topic", ""),
                "subject": e.get("subject", ""),
                "program": e.get("program", ""),
                "semester": str(e.get("semester") or ""),
                "module": str(e.get("module") or "")[:200],
                "durationLabel": str(e.get("durationLabel") or ""),
                "summary": summary,
                "freePreview": e.get("freePreview") is True,
                "publishedAt": e.get("publishedAt") or 0,
            }
            if e.get("sceneCount"):
                out["sceneCount"] = e["sceneCount"]
            if e.get("practiceCount"):
                out["practiceCount"] = e["practiceCount"]
            return out

        cards = [card(e) for e in entries]
        order = ["B.Com", "B.Sc", "BBA", "BA", "BCA", "B.E. / B.Tech", "Placement Aptitude"]

        # Course rows carry their semester histogram, so the shelf never needs the
        # lesson cards to draw the course list (the live index does the same).
        rows = {}
        for entry, c in zip(entries, cards):
            key = (c["program"], c["subject"], str(c.get("branch") or "").upper())
            row = rows.setdefault(key, {"program": c["program"], "subject": c["subject"],
                                        "branch": str(c.get("branch") or "").upper(),
                                        "count": 0, "bySemester": {}})
            row["count"] += 1
            semester = str(entry.get("semester") or "").strip()
            if semester.isdigit():
                row["bySemester"][str(int(semester))] = row["bySemester"].get(str(int(semester)), 0) + 1

        programmes = {}
        for row in rows.values():
            programmes.setdefault(row["program"], []).append(row)
        groups = []
        for program in sorted(programmes, key=lambda p: (order.index(p) if p in order else len(order), p)):
            items = sorted(programmes[program], key=lambda c: (c["branch"], c["subject"]))
            groups.append({"program": program, "total": sum(c["count"] for c in items), "courses": items})

        free = sorted((c for c in cards if c["freePreview"]), key=lambda c: c["publishedAt"], reverse=True)
        showcase = {}
        for c in free:
            showcase.setdefault(c["program"], c)
        codes = {}
        for entry in entries:
            branch = str(entry.get("branch") or "").upper()
            module = str(entry.get("module") or "")
            if not branch:
                continue
            if module.endswith(")") and "(" in module:
                code = module[module.rfind("(") + 1:-1].strip().upper()
                if code:
                    codes.setdefault(branch, [])
                    if code not in codes[branch]:
                        codes[branch].append(code)

        self.send_json(200, {
            "programmes": groups,
            "showcase": list(showcase.values()),
            "featured": free[:3],
            "publishedCodes": codes,
            "indexed": True,
        })

    def get_catalog_lessons(self, _data):
        """Mirror of getCatalogLessons: every published card, fetched on demand.

        The browse page draws its course list without these; the storefront asks
        for them the first time a learner searches or opens the purchase sheet.
        """
        with LOCK:
            entries = [e for e in STATE["catalog"].values() if e.get("status") == "published"]
        cards = [{
            "id": e.get("id", ""),
            "slug": e.get("slug", ""),
            "topic": e.get("topic", ""),
            "subject": e.get("subject", ""),
            "program": e.get("program", ""),
            "branch": e.get("branch", ""),
            "semester": str(e.get("semester") or ""),
            "module": str(e.get("module") or "")[:200],
            "durationLabel": str(e.get("durationLabel") or ""),
            "summary": str(e.get("summary") or "")[:120],
            "freePreview": e.get("freePreview") is True,
            "publishedAt": e.get("publishedAt") or 0,
        } for e in entries]
        self.send_json(200, {"lessons": cards, "indexed": True})

    def list_catalog(self, data):
        """Catalogue listing, mirroring listCatalog's filter semantics.

        Every filter the response reports must be applied. The demo previously
        ignored `subject` and `semester`, which meant the sandbox answered
        "everything" while the response echoed back a filter it had not used —
        the exact bug that was just fixed in the real callable.
        """
        program = str(data.get("program") or "").strip()
        subject = str(data.get("subject") or "").strip()
        semester = str(data.get("semester") or "").strip()
        branch = str(data.get("branch") or "").strip()

        with LOCK:
            entries = [e for e in STATE["catalog"].values() if e["status"] == "published"]

        if program:
            entries = [e for e in entries if e.get("program") == program]
        elif subject:
            entries = [e for e in entries if e.get("subject") == subject]
        if semester:
            entries = [e for e in entries if e.get("semester") == semester]
        if branch:
            entries = [e for e in entries if e.get("branch") == branch]

        entries.sort(key=lambda e: (e.get("program", ""), e.get("subject", "")))
        limit = max(1, min(50, int(data.get("limit") or 20)))
        page = entries[:limit]
        self.send_json(200, {
            "lessons": [public_view(e) for e in page],
            "nextCursor": None if len(entries) <= limit else str(limit),
            "filters": {
                "program": program,
                "subject": subject,
                "semester": semester or None,
                "branch": branch or None,
            },
        })

    def get_entitlement(self, _data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        with LOCK:
            raw = STATE["entitlements"].get(uid)
        account = bridge("resolveAccount", {"raw": raw, "now": now_ms()})
        self.send_json(200, account)

    # lessons -------------------------------------------------------------
    def get_lesson(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        lesson_id = str(data.get("lessonId", ""))
        with LOCK:
            entry = STATE["catalog"].get(lesson_id)
            raw = STATE["entitlements"].get(uid)
        if not entry:
            self.send_json(404, {"error": "That lesson is not published."})
            return

        result = bridge("decide", {"raw": raw, "lesson": entry, "now": now_ms()})
        decision = result["decision"]

        if decision["allowed"] and decision["willConsume"] and result.get("patch"):
            with LOCK:
                current = STATE["entitlements"].get(uid) or {}
                current.update(result["patch"])
                current["updatedAt"] = now_ms()
                STATE["entitlements"][uid] = current

        if not decision["allowed"]:
            reason = decision["reason"]
            if reason == "free_limit_reached":
                paywall = {
                    "headline": "You have used your 3 free lessons this month.",
                    "detail": "Unlock this subject for 45 days, or take the whole semester.",
                    "suggestedPlan": "subject_pass",
                    "scopeHint": entry.get("subject", ""),
                }
            elif reason == "out_of_scope":
                scoped = str((raw or {}).get("scopeSemester") or "")
                lesson_sem = str(entry.get("semester") or "")
                if scoped and lesson_sem and scoped != lesson_sem:
                    paywall = {
                        "headline": f"Semester {lesson_sem} isn't in your Semester {scoped} pass.",
                        "detail": (f"Your pass covers Semester {scoped}. The Semester {lesson_sem} pass "
                                   f"opens every Semester {lesson_sem} lesson."),
                        "suggestedPlan": "semester",
                        "scopeHint": lesson_sem,
                    }
                else:
                    paywall = {
                        "headline": "This lesson is outside your current pass.",
                        "detail": f"Your pass covers {entry.get('program') or entry.get('subject')}. Extend it to include this subject.",
                        "suggestedPlan": "subject_pass",
                        "scopeHint": entry.get("subject", ""),
                    }
            else:
                paywall = {"headline": "This lesson is not available yet.",
                           "detail": "It may still be in review.", "suggestedPlan": None, "scopeHint": ""}
            self.send_json(200, {"allowed": False, "reason": reason, "paywall": paywall,
                                 "lesson": public_view(entry)})
            return

        view = public_view(entry)
        view["scenes"] = entry["scenes"]
        # Mirrors the real callable: the browser uses this to decide whether to
        # offer narration, so the demo must report it too.
        view["narrationAvailable"] = any(str(s.get("narration") or "").strip() for s in entry["scenes"])
        self.send_json(200, {
            "allowed": True,
            "reason": decision["reason"],
            "viaPlan": decision["viaPlan"],
            "consumedFreeCredit": bool(decision["willConsume"]),
            "lesson": view,
        })

    # practice ------------------------------------------------------------
    def _access(self, uid, lesson_id):
        with LOCK:
            entry = STATE["catalog"].get(lesson_id)
            raw = STATE["entitlements"].get(uid)
        if not entry:
            return None, None
        return entry, bridge("decide", {"raw": raw, "lesson": entry, "now": now_ms()})["decision"]

    def get_practice(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        lesson_id = str(data.get("lessonId", ""))
        entry, decision = self._access(uid, lesson_id)
        if not entry:
            self.send_json(404, {"error": "That lesson is not published."})
            return
        if not decision["allowed"]:
            self.send_json(200, {"allowed": False, "reason": decision["reason"],
                                 "paywall": {"headline": "Practice is included with the paid plans."}})
            return
        with LOCK:
            questions = STATE["practice"].get(lesson_id) or []
            progress = (STATE["progress"].get(uid) or {}).get(lesson_id) or {}
        qs = [{"id": f"{lesson_id}-p{i + 1}", "question": q["question"],
               "options": q["options"], "skill": "recall"} for i, q in enumerate(questions)]
        mastery = bridge("grade", {"questions": [], "answers": {}, "state": progress.get("questions", {}),
                                  "now": now_ms(), "lessonId": lesson_id}) if progress else None
        self.send_json(200, {
            "allowed": True,
            "questions": qs,
            "passMark": 60,
            "mastery": (mastery or {}).get("mastery", {"mastery": 0, "total": 0, "secure": 0}),
        })

    def submit_attempt(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        lesson_id = str(data.get("lessonId", ""))
        entry, decision = self._access(uid, lesson_id)
        if not entry:
            self.send_json(404, {"error": "That lesson is not published."})
            return
        if not decision["allowed"]:
            self.send_json(403, {"error": "Open this lesson before answering its practice questions."})
            return

        with LOCK:
            questions = STATE["practice"].get(lesson_id) or []
            progress = (STATE["progress"].get(uid) or {}).get(lesson_id) or {}
        bank = [{"id": f"{lesson_id}-p{i + 1}", "question": q["question"], "options": q["options"],
                 "answerIndex": q["answerIndex"], "explanation": q.get("explanation", ""), "skill": "recall"}
                for i, q in enumerate(questions)]

        result = bridge("grade", {
            "questions": bank,
            "answers": data.get("answers") or {},
            "state": progress.get("questions", {}),
            "now": now_ms(),
            "lessonId": lesson_id,
        })
        grade = result["grade"]

        with LOCK:
            bucket = STATE["progress"].setdefault(uid, {})
            bucket[lesson_id] = {
                "questions": result["state"],
                "mastery": result["mastery"]["mastery"],
                "lastScore": grade["percent"],
            }
        self.send_json(200, {
            "score": grade["score"], "total": grade["total"], "percent": grade["percent"],
            "passed": grade["passed"], "results": grade["results"], "mistakes": grade["mistakes"],
        })

    def revision_queue(self, _data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        with LOCK:
            lessons = dict(STATE["progress"].get(uid) or {})

        items = []
        for lesson_id, progress in lessons.items():
            for question_id, state in (progress.get("questions") or {}).items():
                items.append({"questionId": question_id, "state": state, "lessonId": lesson_id})

        due = bridge("queue", {"items": items, "now": now_ms(), "limit": 10})

        hydrated = []
        with LOCK:
            for item in due:
                entry = STATE["catalog"].get(item["lessonId"]) or {}
                questions = STATE["practice"].get(item["lessonId"]) or []
                index = None
                match = re.search(r"-p(\d+)$", item["questionId"])
                if match:
                    index = int(match.group(1)) - 1
                if index is None or index >= len(questions):
                    continue
                q = questions[index]
                hydrated.append({
                    "lessonId": item["lessonId"],
                    "subject": entry.get("subject", ""),
                    "topic": entry.get("topic", ""),
                    "question": {"id": item["questionId"], "question": q["question"],
                                 "options": q["options"], "skill": "recall"},
                })
        self.send_json(200, {"items": hydrated, "dueCount": len(hydrated), "moreDue": 0})

    def get_progress(self, _data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        with LOCK:
            lessons = dict(STATE["progress"].get(uid) or {})
            raw = STATE["entitlements"].get(uid)
        subjects = {}
        for lesson_id, progress in lessons.items():
            with LOCK:
                entry = STATE["catalog"].get(lesson_id) or {}
            subject = entry.get("subject", "Unfiled")
            row = subjects.setdefault(subject, {"lessons": 0, "sum": 0, "best": 0})
            row["lessons"] += 1
            row["sum"] += progress.get("mastery", 0)
            row["best"] = max(row["best"], progress.get("lastScore", 0))
        account = bridge("resolveAccount", {"raw": raw, "now": now_ms()})
        self.send_json(200, {
            "plan": {"planId": account["planId"], "planName": account["planName"],
                     "daysRemaining": account["daysRemaining"]},
            "lessonsPractised": len(lessons),
            "lessonsMastered": sum(1 for p in lessons.values() if p.get("mastery", 0) >= 70),
            "subjects": [{"subject": k, "lessons": v["lessons"],
                          "mastery": round(v["sum"] / max(1, v["lessons"])),
                          "bestScore": v["best"]} for k, v in subjects.items()],
        })

    # money ---------------------------------------------------------------
    PLANS = {"subject_pass": (19900, 45, "subject"), "semester": (49900, 120, "programme"),
             "annual": (89900, 365, "all")}

    def create_order(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        plan_id = str(data.get("planId", ""))
        plan = self.PLANS.get(plan_id)
        if not plan:
            self.send_json(400, {"error": "Choose a paid plan."})
            return
        amount, days, scope = plan
        if scope == "subject" and not data.get("subject"):
            self.send_json(400, {"error": "A Subject Pass needs the subject it unlocks."})
            return
        if scope == "programme" and not data.get("programme"):
            self.send_json(400, {"error": "A Semester pass needs the programme it unlocks."})
            return
        order_id = uuid.uuid4().hex[:16]
        with LOCK:
            STATE["orders"][order_id] = {
                "uid": uid, "planId": plan_id, "amountPaise": amount,
                "subject": data.get("subject", ""), "programme": data.get("programme", ""),
                "semester": data.get("semester", ""), "status": "awaiting_payment",
            }
        # The real callable returns a Razorpay order; demo mode returns the
        # flag the storefront uses to swap in the sandbox checkout.
        self.send_json(200, {
            "orderId": order_id, "planId": plan_id, "amountPaise": amount, "currency": "INR",
            "demoCheckout": True,
            "planName": {"subject_pass": "Subject Pass", "semester": "Semester", "annual": "Annual"}[plan_id],
        })

    def confirm_payment(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        order_id = str(data.get("orderId", ""))
        with LOCK:
            order = STATE["orders"].get(order_id)
            if not order:
                self.send_json(404, {"error": "That order no longer exists."})
                return
            if order["uid"] != uid:
                self.send_json(403, {"error": "That order belongs to another account."})
                return
            if order["status"] == "paid":
                self.send_json(200, {"ok": True, "planId": order["planId"], "alreadyPaid": True})
                return
            plan = self.PLANS[order["planId"]]
            now = now_ms()
            STATE["entitlements"][uid] = {
                "plan": order["planId"],
                "validFrom": now,
                "validUntil": now + plan[1] * 86_400_000,
                "scopeSubject": order["subject"],
                "scopeProgramme": order["programme"],
                "scopeSemester": order["semester"],
                "usedThisMonth": 0,
                "lastPlanId": order["planId"],
                "updatedAt": now,
            }
            order["status"] = "paid"
        self.send_json(200, {"ok": True, "planId": order["planId"]})

    def request_lesson(self, data):
        """Mirrors `requestLesson`: signed in, counted once per learner, no AI."""
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in to ask for a lesson."})
            return
        topic = " ".join(str(data.get("topic", "")).split())[:120]
        if len("".join(ch for ch in topic if ch.isalnum())) < 3:
            self.send_json(400, {"error": "Type at least three characters so we know what to write."})
            return
        programme = " ".join(str(data.get("programme", "")).split())[:60]
        with LOCK:
            requests = STATE.setdefault("lesson_requests", {})
            quota = STATE.setdefault("lesson_request_quota", {})
            today = quota.get(uid, {})
            used = int(today.get("used", 0))
            key = f"{(programme or 'any').lower()}--{topic.lower()}"
            record = requests.get(key)
            already = bool(record and uid in record.get("uids", []))
            if not already and used >= 5:
                self.send_json(429, {"error": "You have asked for 5 lessons today. They are written in the order students ask for them — try again tomorrow."})
                return
            if record is None:
                record = {"key": key, "topic": topic, "programme": programme, "count": 1, "uids": [uid], "status": "open"}
                requests[key] = record
            elif not already:
                record["uids"].append(uid)
                record["count"] = int(record.get("count", 1)) + 1
            if not already:
                quota[uid] = {"used": used + 1}
        self.send_json(200, {
            "ok": True,
            "key": key,
            "topic": record["topic"],
            "count": record["count"],
            "alreadyAsked": already,
            "status": record["status"],
            "remainingToday": max(0, 5 - quota[uid]["used"]),
        })

    def redeem_code(self, _data):
        self.send_json(400, {
            "error": "Access codes are disabled in demo mode. Use the sandbox payment instead — it activates the same plan."
        })

    def translate_lesson(self, data):
        uid = self.bearer_uid()
        if not uid:
            self.send_json(401, {"error": "Sign in first."})
            return
        # Honest, not fake: the sandbox has no AI keys, so demo mode says so
        # instead of inventing a translation. The live callable does the real
        # work and caches it per lesson + language.
        self.send_json(200, {
            "unavailable": True,
            "note": "Translation is being switched on in the demo — the live site reads lessons in Kannada, Hindi, Tamil, Telugu and Malayalam.",
        })


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Vriddhi Lesson Studio demo running at http://{HOST}:{PORT}")
    print("Demo mode: Firebase Auth and Razorpay are simulated. Every access rule is real.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
