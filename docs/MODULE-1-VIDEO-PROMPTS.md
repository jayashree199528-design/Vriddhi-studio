# Module 1 video prompts — Computer Fundamentals and Algorithms

Three prompts, one per topic of `CSE101` Module 1 (8 h). Each is written to be
pasted into a text-to-video tool *or* walked through the Studio's seven-scene
lesson builder, because the beat structure is the same one `docs/LESSONS.md`
describes: **intro → concept → steps → formula → example → trick → recap**.

Paste the house style first, then one topic prompt. Keep them separate: a
nine-minute video covering all three topics teaches none of them.

---

## House style (prepend to every prompt)

```
Style: clean whiteboard explainer for first-year engineering students in India.
No talking head, no stock footage, no music with lyrics.
Hand-drawn marker look on off-white paper, one accent colour per video.
16:9, 1080p. English narration, calm and unhurried, about 130 words per minute.
On-screen text: short labels only, maximum six words each; never a paragraph.
Every diagram builds line by line as the narration reaches it; nothing appears
before it is spoken.
Narration must not state any number, unit or formula that is not written on screen.
Captions on, high contrast, large enough to read on a phone.
```

---

## Video 1 — Computer organisation basics (~2 min 30 s)

**Goal:** by the end, the student can name the parts of a computer, order memory by speed, and convert between binary, octal, decimal and hex.

```
Topic: what is inside a computer, how memory is arranged, and how numbers are
written in binary and hex. Audience: first-year CSE students, first week, no
prior hardware knowledge. Duration 2 min 30 s.

SCENE 1 — intro (8 s)
On screen: "Inside the box"
Visual: an empty rectangle that fills in as three labelled blocks appear —
CPU, Memory, Input/Output.
Narration: "Every computer, from a laptop to a server, is the same three things
talking to each other: a processor, memory, and a way in and out."

SCENE 2 — concept (30 s)
On screen: "CPU = fetch, decode, execute"
Visual: a small loop diagram cycling through the three words; a cursor moving
between memory and CPU.
Narration: "The CPU repeats one loop forever: fetch an instruction from memory,
decode what it means, execute it. Memory holds both the instructions and the
data they work on. Input brings data in, output takes results out."

SCENE 3 — steps (30 s)
On screen: "Registers → Cache → RAM → SSD → Disk"
Visual: a five-step staircase, each step labelled with rough access time, each
step smaller and faster as it rises.
Narration: "Memory is a staircase, not a bucket. Registers sit inside the CPU and
are fastest. Then cache, then RAM, then the SSD, then a spinning disk. As you go
down, capacity grows and speed drops by roughly an order of magnitude each step."

SCENE 4 — formula (25 s)
On screen: "1 KB = 1024 B   ·   1 bit = 1 binary digit"
Visual: a byte shown as eight boxes; a kilobyte shown as a 32×32 grid.
Narration: "A bit is one binary digit, zero or one. Eight bits make a byte.
Because computers count in powers of two, a kilobyte is 1024 bytes, not 1000 —
and that is where the missing gigabytes on your hard disk come from."

SCENE 5 — example (30 s)
On screen: "45 → 101101 → 0x2D"
Visual: 45 written in decimal; repeated division by 2 down the left; remainders
stacked bottom-up; the binary then regrouped into 4-bit nibbles to give hex.
Narration: "Take 45. Divide by two again and again, and read the remainders
upwards: one, zero, one, one, zero, one. Group those bits in fours from the
right and each group becomes one hex digit — two, then D. So 45 is 0x2D."

SCENE 6 — trick (20 s)
On screen: "4 bits = 1 hex digit · 3 bits = 1 octal digit"
Visual: a bit string splitting into groups of four, each group flipping to its
hex symbol; then the same string splitting into threes.
Narration: "Never convert binary to hex through decimal. Just cut the bits into
fours from the right and read each group as one digit. Octal is the same trick
with threes. This is the fastest way to do it in an exam."

SCENE 7 — recap (15 s)
On screen: "Three blocks · five-step staircase · group in fours"
Visual: the three blocks, the staircase and the bit-grouping return as small
icons in a row.
Narration: "Three blocks, one loop. Memory as a staircase where each step down
is bigger and slower. And numbers grouped in fours, so binary to hex is reading,
not arithmetic."
```

---

## Video 2 — From source to program (~2 min 30 s)

**Goal:** by the end, the student can name the four build steps in order, say what each produces, and read a build error to tell whether it is a compiler or linker problem.

```
Topic: how a C file becomes a running program, and how to read build errors.
Audience: first-year CSE students, first lab session. Duration 2 min 30 s.

SCENE 1 — intro (8 s)
On screen: "hello.c → hello.exe"
Visual: one file on the left, one running program on the right, four empty boxes
between them.
Narration: "You write one file and get one program, but four things happen in
between. Knowing them turns a wall of red text into a single sentence."

SCENE 2 — concept (30 s)
On screen: "Source → Object → Program"
Visual: the four boxes fill in one at a time with their tool names underneath:
preprocessor, compiler, assembler, linker.
Narration: "The preprocessor expands your includes and macros into one big file.
The compiler turns that into assembly. The assembler turns assembly into machine
code inside an object file. The linker joins your object file with library code
to produce the executable."

SCENE 3 — steps (35 s)
On screen: "hello.c → hello.i → hello.s → hello.o → hello.exe"
Visual: file names appear left to right, each arrow labelled with its tool.
Narration: "Preprocessing gives dot-i, text. Compiling gives dot-s, assembly.
Assembling gives dot-o, the object file — machine code, but not yet runnable.
Linking gives the executable. Four arrows, four tools."

SCENE 4 — formula (20 s)
On screen: "program = your .o + library .o"
Visual: two object blocks sliding together inside a bracket labelled
"executable"; a missing-piece gap highlighted.
Narration: "An executable is your object file plus whatever library objects it
uses. printf is not in your program — it is in the C library, and the linker is
what fetches it."

SCENE 5 — example (30 s)
On screen: "error: expected ';'  →  compiler"
then "undefined reference to 'foo'  →  linker"
Visual: two error windows, each with one line highlighted and an arrow pointing to
the responsible tool in the four-step chain.
Narration: "Two errors, two different stages. 'Expected semicolon' is syntax — the
compiler stopped before anything was built. 'Undefined reference' means your code
compiled fine but a symbol could not be found, so you are at the linker: usually
a missing function, a typo in a name, or a library you forgot to pass."

SCENE 6 — trick (20 s)
On screen: "Syntax = compiler · Symbol = linker"
Visual: two stencils, one labelled syntax, one labelled symbol; each error line
snapping into the matching stencil.
Narration: "One question decides it: is it about grammar or about a name? Grammar
is the compiler. A name it cannot find is the linker. That single test answers
most of your first-month build errors."

SCENE 7 — recap (15 s)
On screen: "Four arrows · .c .i .s .o · syntax vs symbol"
Visual: the chain, the four extensions, and the two stencils, shrunk into a row.
Narration: "Four arrows from source to program. Syntax errors are the compiler;
missing names are the linker. Everything else is a detail on top of that."
```

---

## Video 3 — Algorithms and flowcharts (~3 min)

**Goal:** by the end, the student can turn a word problem into a flowchart, dry-run it with a table, and estimate how the work grows with input size.

```
Topic: writing an algorithm as a flowchart, tracing it, and judging how it scales.
Audience: first-year CSE students, before their first C program. Duration 3 min.

SCENE 1 — intro (8 s)
On screen: "Think first, type later"
Visual: a blank page with a pencil, then a keyboard sliding away.
Narration: "An algorithm is the recipe. The program is one kitchen's version of
it. Write the recipe first, in shapes, and the code almost writes itself."

SCENE 2 — concept (35 s)
On screen: "Oval · Parallelogram · Rectangle · Diamond"
Visual: each shape drawn as its name is spoken, with its meaning underneath:
start/stop, input/output, process, decision.
Narration: "Four shapes carry almost every flowchart. An oval starts and stops.
A parallelogram reads or prints. A rectangle does a calculation. A diamond asks
a question with one way in and two ways out — yes and no. Arrows show the order."

SCENE 3 — steps (35 s)
On screen: "Read n → Set i = 1 → while i ≤ n → add → i = i + 1 → print"
Visual: a small loop drawn as a diamond sitting between two rectangles, with the
"yes" edge returning upward and the "no" edge leaving to the print step.
Narration: "To sum the first n numbers: read n, set a counter and a total to
zero, then loop — while the counter is at most n, add it to the total and
increment it — then print and stop. Note the loop: one diamond, one arrow going
back up."

SCENE 4 — formula (25 s)
On screen: "sum = n(n+1)/2"
Visual: the formula, with each symbol arrowed to its meaning: n is how many
numbers, sum is the result.
Narration: "That loop is the slow way to add up to n. The closed form is n times
n plus one, over two. For ten numbers it gives fifty-five, and it takes the same
three operations whether n is ten or ten thousand."

SCENE 5 — example (35 s)
On screen: "n = 5 → 1, 3, 6, 10, 15"
Visual: a trace table with columns i, total, and a row per pass; each row fills
as the number is spoken.
Narration: "Dry run it with n equals five. The table has three columns: pass
number, i, and total. Pass one adds one, pass two adds two, and by pass five the
total is fifteen. The dry run is not optional — it is how you find the off-by-one
before the compiler does."

SCENE 6 — trick (25 s)
On screen: "loop in loop → n² · halving → log₂n"
Visual: a double loop drawn as a square grid of dots; then a value halving shown
as a bar losing half its length, count ticking 1000 → 500 → 250.
Narration: "Two shortcuts for guessing cost before you count operations. A loop
inside a loop squares the work. Repeatedly halving something — like binary search
— is a logarithm: from a thousand items, ten halvings, because two to the tenth
is about a thousand. Halving means log."

SCENE 7 — recap (15 s)
On screen: "Shapes → flowchart → trace table → cost"
Visual: the four shapes, a small trace table and the two growth curves as icons.
Narration: "Four shapes to draw it, a trace table to prove it, and two rules of
thumb to guess its cost. That order — draw, trace, estimate — is the whole
method."
```

---

## What to check before publishing

- **Numbers on screen equal numbers in the voice.** The one rule that makes an
  explainer trustworthy. Video 1's `45 → 101101 → 0x2D` and Video 3's trace table
  are the two places a tool will happily invent something plausible and wrong.
- **The B/bit distinction in Video 1.** `1 KB = 1024 B` is binary kilobyte;
  drive manufacturers use 1000. Say which one you mean or a sharp student will
  correct you in the comments.
- **`log₂n` in Video 3 is intuition, not a proof.** The narration says "about a
  thousand", which is honest. Do not let an edit turn it into "always ten steps".
- **No invented library functions.** Video 2 must not name a compiler flag or a
  specific library that the course never uses.

## Using these in the product

The Studio's lesson builder takes the same seven beats, so a reviewed script can
be pasted in scene by scene and published through `publishLessonToCatalog` —
which means one artefact serves both the video tool and the app. This repository
has no server-side MP4 exporter; see `docs/LESSONS.md` for what that would cost.
