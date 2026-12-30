#!/usr/bin/env python3
"""Sandbox demo backend for the Vriddhi Prep storefront.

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
        self.send_file(SERVE_DIR / path.lstrip("/"))

    def do_POST(self):
        path = urlparse(self.path).path
        handlers = {
            "/api/demo/signin": self.signin,
            "/api/demo/signup": self.signup,
            "/api/demo/reset": self.reset,
            "/api/listCatalog": self.list_catalog,
            "/api/getMyEntitlement": self.get_entitlement,
            "/api/getLesson": self.get_lesson,
            "/api/getLessonPractice": self.get_practice,
            "/api/submitPracticeAttempt": self.submit_attempt,
            "/api/getRevisionQueue": self.revision_queue,
            "/api/getMyProgress": self.get_progress,
            "/api/createPlanOrder": self.create_order,
            "/api/confirmCheckoutPayment": self.confirm_payment,
            "/api/redeemAccessCode": self.redeem_code,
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

        with LOCK:
            entries = [e for e in STATE["catalog"].values() if e["status"] == "published"]

        if program:
            entries = [e for e in entries if e.get("program") == program]
        elif subject:
            entries = [e for e in entries if e.get("subject") == subject]
        if semester:
            entries = [e for e in entries if e.get("semester") == semester]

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
                    "detail": "Unlock this subject for 90 days, or take the whole semester.",
                    "suggestedPlan": "subject_pass",
                    "scopeHint": entry.get("subject", ""),
                }
            elif reason == "out_of_scope":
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
    PLANS = {"subject_pass": (9900, 90, "subject"), "semester": (19900, 150, "programme"),
             "annual": (49900, 365, "all")}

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

    def redeem_code(self, _data):
        self.send_json(400, {
            "error": "Access codes are disabled in demo mode. Use the sandbox payment instead — it activates the same plan."
        })


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Vriddhi Prep demo running at http://{HOST}:{PORT}")
    print("Demo mode: Firebase Auth and Razorpay are simulated. Every access rule is real.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
