# Rubik's Cube Solver

Entry for the make.fun competition
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206).

A two-phase (Kociemba-style) 3x3x3 solver written from scratch in a single `main.ts`
(Node 22, no dependencies). Coordinate move tables and BFS pruning tables are generated
at startup; phase 1 fixes orientation and the UD slice, phase 2 solves the permutation
with the 10 slice-preserving moves. Phase 1 is pruned by three projection tables
(twist x slice, flip x slice, flip x twist), which lets the enumeration complete depths
up to 12 inside the node budget; candidates are solved in phase 2 cheapest lower bound
first, each only up to the depth that would strictly beat the incumbent, and depths 13
to 16 are enumerated with the remaining budget (short solutions of shallow scrambles
often enter the subgroup first at those depths). The inverse cube is tried as a second
view, keeping the shortest total in the half-turn metric. Budgets are node counts rather
than the clock, so runs are deterministic. Every solution is verified against the cubie
model before it is written.

Reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
