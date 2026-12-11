# B.E. / B.Tech CSE — Semester 1 topics

> **Model outline, not a university scheme.** Authored in this repository, every course marked unverified.
> Seat your college's own scheme by copying `content/btech-cse-model-2024.json` and importing it under a new curriculum id.

- Curriculum: `generic-btech-cse-model-2024-v1` · scheme 2024 · term type semester
- Semester 1: **5 courses**, **22 modules**, **66 topics**, **198 subtopics**
- Whole curriculum: 8 semesters, 40 courses, 486 topics, 1458 subtopics

| Code | Course | Credits | Modules | Topics |
|---|---|---|---|---|
| `CSE101` | Problem Solving with C | 4 | 5 | 15 |
| `EEE101` | Basic Electrical and Electronics Engineering | 3 | 4 | 12 |
| `MATH101` | Engineering Mathematics I | 4 | 5 | 15 |
| `MEC101` | Engineering Graphics | 3 | 4 | 12 |
| `PHY101` | Engineering Physics | 4 | 4 | 12 |

## CSE101 — Problem Solving with C (4 credits)

**Course outcomes**

- CO1: Convert a problem statement into an algorithm, flowchart and working C program. _(apply)_
- CO2: Use C data types, operators and control structures correctly. _(apply)_
- CO3: Process collections with arrays and strings, including basic searching and sorting. _(apply)_
- CO4: Structure a program with functions, recursion and pointers. _(apply)_
- CO5: Model data with structures and persist it with files and dynamic memory. _(apply)_

### Module 1. Computer Fundamentals and Algorithms — 8 h

- **Computer organisation basics**
  - CPU, memory hierarchy and input/output
  - System software and application software
  - Number systems and data representation
- **From source to program**
  - Source, object and executable files
  - Preprocessor, compiler, assembler and linker
  - Debugging and common build errors
- **Algorithms and flowcharts**
  - Pseudo-code, flowcharts and stepwise refinement
  - Tracing and dry runs
  - Time and space complexity intuition

### Module 2. C Fundamentals — 10 h

- **Data types and declarations**
  - Identifiers, keywords and naming
  - Primary and derived data types, sizes and ranges
  - Constants, type conversion and casting
- **Operators and expressions**
  - Arithmetic, relational and logical operators
  - Increment, decrement and operator precedence
  - Bitwise operators and assignment shortcuts
- **Control flow**
  - if, else-if and switch statements
  - while, do-while and for loops
  - break, continue and avoiding goto

### Module 3. Arrays and Strings — 10 h

- **Arrays**
  - One-dimensional arrays and traversal
  - Two-dimensional arrays and matrices
  - Passing arrays to functions
- **Searching and sorting**
  - Linear and binary search
  - Bubble and selection sort
  - Insertion sort and a first look at efficiency
- **Strings**
  - Character arrays and the null terminator
  - strlen, strcpy, strcat and strcmp
  - Reading and parsing text without unsafe functions

### Module 4. Functions and Pointers — 10 h

- **Functions**
  - Declarations, definitions and prototypes
  - Call by value and call by reference
  - Scope, storage classes and header files
- **Recursion**
  - Base case and recursive case
  - Recursion versus iteration
  - Classic problems: factorial, GCD and Towers of Hanoi
- **Pointers**
  - Pointer declaration, dereferencing and arithmetic
  - Pointers and arrays, pointer to pointer
  - Function pointers and common pointer bugs

### Module 5. Structures, Files and Memory — 10 h

- **Structures and unions**
  - struct, typedef and nested structures
  - Arrays of structures and pointers to structures
  - Unions, enumerations and bit fields
- **File handling**
  - Opening modes and file pointers
  - Formatted and character-level input/output
  - EOF detection, error handling and closing files
- **Dynamic memory**
  - malloc, calloc and realloc
  - free, dangling pointers and memory leaks
  - Building a linked list node by node

## EEE101 — Basic Electrical and Electronics Engineering (3 credits)

**Course outcomes**

- CO1: Analyse DC circuits using Kirchhoff's laws and network theorems. _(apply)_
- CO2: Compute impedance, power and power factor in single-phase AC circuits. _(apply)_
- CO3: Explain the operation of transformers and common electrical machines. _(understand)_
- CO4: Describe diodes, transistors, op-amps and basic digital gates. _(understand)_

### Module 1. DC Circuits — 9 h

- **Basic laws**
  - Ohm's law, resistance and resistivity
  - Kirchhoff's voltage and current laws
  - Series, parallel and star-delta combinations
- **Network theorems**
  - Mesh and nodal analysis
  - Thevenin and Norton equivalents
  - Superposition and maximum power transfer
- **Transients**
  - Capacitor charging and discharging
  - RL and RC time constants
  - Initial and final conditions in switching circuits

### Module 2. AC Fundamentals — 9 h

- **Sinusoids and phasors**
  - RMS and average values, form and peak factor
  - Phasor representation and phase difference
  - Impedance and admittance of R, L and C
- **Single-phase circuits**
  - Series and parallel RLC circuits
  - Resonance, bandwidth and quality factor
  - Active, reactive and apparent power, power factor
- **Three-phase supply**
  - Star and delta connections
  - Line and phase quantities
  - Three-phase power and its measurement

### Module 3. Transformers and Machines — 9 h

- **Transformers**
  - Construction and the EMF equation
  - Ideal transformer and phasor diagram
  - Losses, efficiency and voltage regulation
- **DC machines**
  - DC generator principle and EMF equation
  - DC motor characteristics
  - Starting and speed control
- **Induction motors**
  - Rotating magnetic field
  - Slip, torque and torque-speed curve
  - Starters and industrial applications

### Module 4. Semiconductor Devices and Logic — 9 h

- **Diodes and rectifiers**
  - PN junction and V-I characteristics
  - Half-wave and full-wave rectifiers
  - Zener regulators, clippers and clampers
- **Transistors and op-amps**
  - BJT structure, modes and biasing
  - MOSFET basics and switching
  - Ideal op-amp, inverting and non-inverting amplifiers
- **Digital fundamentals**
  - Logic gates and truth tables
  - Boolean algebra and simplification
  - Half adder, full adder and simple combinational circuits

## MATH101 — Engineering Mathematics I (4 credits)

**Course outcomes**

- CO1: Compute limits, derivatives and applications of a single-variable function. _(apply)_
- CO2: Use partial derivatives and constrained optimisation for functions of several variables. _(apply)_
- CO3: Test sequences and series for convergence and build power-series expansions. _(analyse)_
- CO4: Solve linear systems and use eigenvalues and diagonalisation. _(apply)_
- CO5: Apply vector differential and integral operators, including the integral theorems. _(apply)_

### Module 1. Differential Calculus — 10 h

- **Limits and continuity**
  - Limits of algebraic, trigonometric, exponential and logarithmic functions
  - Continuity at a point, one-sided limits and types of discontinuity
  - Indeterminate forms and L'Hôpital's rule
- **Differentiation techniques**
  - Product, quotient and chain rules
  - Implicit and parametric differentiation
  - Logarithmic differentiation and higher derivatives
- **Applications of derivatives**
  - Tangents, normals and curvature
  - Maxima and minima of one variable
  - Mean value theorems and related rates

### Module 2. Partial Differentiation — 10 h

- **Functions of several variables**
  - Limits and continuity in two variables
  - Partial derivatives and the total differential
  - Homogeneous functions and Euler's theorem
- **Composite functions and Jacobians**
  - Chain rule for several variables
  - Jacobian, its properties and functional dependence
  - Change of variables in double integrals
- **Extrema of several variables**
  - Stationary points, maxima, minima and saddle points
  - Lagrange multipliers for constrained optimisation
  - Applied optimisation problems

### Module 3. Sequences and Series — 8 h

- **Sequences**
  - Convergence of sequences and limit theorems
  - Bounded and monotone sequences
  - Subsequences and the Cauchy criterion
- **Series and convergence tests**
  - Comparison, ratio, root and integral tests
  - p-series, harmonic series and the geometric series
  - Alternating series and absolute convergence
- **Power series and expansions**
  - Radius and interval of convergence
  - Taylor and Maclaurin series
  - Approximation and error estimates

### Module 4. Linear Algebra — 10 h

- **Matrices and linear systems**
  - Elementary row operations and echelon form
  - Rank, consistency and solution structure
  - Inverse of a matrix by Gauss-Jordan elimination
- **Vector spaces**
  - Subspaces, span and linear independence
  - Basis, dimension and rank-nullity
  - Linear transformations and their matrices
- **Eigenvalues and diagonalisation**
  - Characteristic equation and eigenvectors
  - Diagonalisation and similar matrices
  - Cayley-Hamilton theorem and applications

### Module 5. Vector Calculus — 8 h

- **Vector differentiation**
  - Gradient and directional derivative
  - Divergence, curl and the Laplacian
  - Vector identities and solenoidal fields
- **Vector integration**
  - Line integrals and work done
  - Surface integrals and flux
  - Green's theorem in the plane
- **Integral theorems**
  - Stokes' theorem
  - Divergence (Gauss) theorem
  - Applications to electromagnetism and fluid flow

## MEC101 — Engineering Graphics (3 credits)

**Course outcomes**

- CO1: Apply drawing standards, scales, lettering and standard geometric constructions. _(apply)_
- CO2: Draw orthographic projections of points, lines and planes. _(apply)_
- CO3: Project solids and draw sectional views with true shapes. _(apply)_
- CO4: Develop surfaces and construct isometric views of engineering objects. _(apply)_

### Module 1. Drawing Fundamentals — 8 h

- **Standards and conventions**
  - BIS line types, thicknesses and conventions
  - Lettering, dimensioning and tolerance notation
  - Sheet sizes, title block and layout
- **Scales**
  - Representative fraction and scale selection
  - Plain and diagonal scales
  - Comparative scales and units
- **Geometric constructions and curves**
  - Ellipse: concentric-circle, arc and trammel methods
  - Parabola and hyperbola constructions
  - Cycloidal and involute curves

### Module 2. Orthographic Projection — 10 h

- **Principles of projection**
  - First-angle and third-angle projection
  - Principal planes, quadrants and symbols
  - Projection of points
- **Projection of lines**
  - Lines parallel or perpendicular to reference planes
  - True length and inclination
  - Traces of lines and auxiliary plane method
- **Projection of planes**
  - Plane surfaces and edge views
  - Inclination to both reference planes
  - Auxiliary plane construction

### Module 3. Solids and Sections — 10 h

- **Projection of solids**
  - Prisms, pyramids, cylinders and cones
  - Axis inclined to one or both planes
  - Solids resting on edges or corners
- **Sections of solids**
  - Section planes and true shape of section
  - Sectional views of common solids
  - Hatching and section conventions
- **Intersections**
  - Intersection of two prisms
  - Intersection of cylinder and cone
  - Applications in machine components

### Module 4. Development and Isometric Views — 8 h

- **Development of surfaces**
  - Parallel-line and radial-line methods
  - Development of prisms, cylinders and cones
  - Development of transition pieces
- **Isometric projection**
  - Isometric axes, scale and isometric lines
  - Isometric views of simple solids
  - Converting orthographic views to isometric
- **Computer-aided drafting**
  - CAD interface, coordinates and tools
  - Creating and editing 2D drawings
  - Layers, dimensioning and plotting standards

## PHY101 — Engineering Physics (4 credits)

**Course outcomes**

- CO1: Analyse oscillations and waves using the equation of motion and superposition. _(analyse)_
- CO2: Explain interference, diffraction and polarisation with experimental conditions. _(understand)_
- CO3: Apply the basic postulates of quantum mechanics to simple systems. _(apply)_
- CO4: Describe laser action and optical fibre propagation with their engineering uses. _(understand)_

### Module 1. Oscillations and Waves — 9 h

- **Simple harmonic motion**
  - Differential equation of SHM and its solution
  - Energy in SHM and phase relationships
  - Spring-mass and simple pendulum examples
- **Damped and forced oscillations**
  - Under-damped, critically damped and over-damped motion
  - Forced oscillations and the amplitude response
  - Resonance, bandwidth and quality factor
- **Wave motion**
  - Wave equation and superposition
  - Standing waves and normal modes
  - Phase velocity, group velocity and dispersion

### Module 2. Optics — 10 h

- **Interference**
  - Coherent sources and conditions for sustained interference
  - Young's double-slit experiment and fringe width
  - Newton's rings and thin-film interference
- **Diffraction**
  - Fraunhofer diffraction at a single slit
  - Diffraction grating, resolving power and dispersive power
  - Fresnel diffraction and zone plates
- **Polarisation**
  - Polarisation by reflection and Brewster's law
  - Malus' law and polarisers
  - Double refraction, Nicol prism and wave plates

### Module 3. Quantum Mechanics — 9 h

- **Origins of quantum theory**
  - Black-body radiation and Planck's hypothesis
  - Photoelectric effect and Einstein's explanation
  - Compton effect and photon momentum
- **Wave-particle duality**
  - de Broglie wavelength and electron diffraction
  - Heisenberg uncertainty principle
  - Wave function and the Born interpretation
- **Schrödinger equation**
  - Time-independent Schrödinger equation
  - Particle in a one-dimensional infinite well
  - Quantum tunnelling and its applications

### Module 4. Lasers and Fibre Optics — 8 h

- **Laser fundamentals**
  - Absorption, spontaneous emission and stimulated emission
  - Population inversion and metastable states
  - Optical resonator and coherence properties
- **Laser systems and applications**
  - Ruby and He-Ne lasers
  - Semiconductor lasers
  - Holography, machining and medical applications
- **Optical fibres**
  - Total internal reflection, acceptance angle and numerical aperture
  - Step-index and graded-index fibres, modes
  - Attenuation, dispersion and fibre communication

