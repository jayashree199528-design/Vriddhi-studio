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
