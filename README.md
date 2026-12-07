# Rubik's Cube Solver

Entry for the make.fun competition
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206).

A two-phase (Kociemba-style) 3x3x3 solver written from scratch in a single `main.ts`
(Node 22, no dependencies). Coordinate move tables and BFS pruning tables are generated
at startup; phase 1 fixes orientation and the UD slice, phase 2 solves the permutation
with the 10 slice-preserving moves. Phase 1 is pruned by three projection tables
(twist x slice, flip x slice, flip x twist) plus an exact pattern database of phase-1
distances within 6 moves of the subgroup; phase 2 is pruned by two projection tables
plus an exact pattern database of phase-2 distances within 7 moves of solved, and
states inside it are finished by exact guided descent instead of search. Candidates
are solved in phase 2 cheapest lower bound first, each only up to the depth that
would strictly beat the incumbent, and are deduplicated by phase-2 state. Every cube
is tried in six views - the two-phase decomposition about each of the three axes
(whole-cube rotations, derived geometrically from the cubie tables), each also
inverted - keeping the shortest total in the half-turn metric.

The search runs in three passes with node-count budgets. Pass 1 solves every cube at a small budget per view and stops its
improvement loop at phase-1 depth 11. Pass 2 re-solves every cube at a larger budget
per view (3.5M nodes, the three most promising views, phase-1 depth 12), resuming each view from the first phase-1 depth pass 1 did not finish -
the per-view search state (completed depths, deduplicated candidates, best candidate
key) is kept across passes, so pass 2 walks phase-1 depth 12 instead of
re-enumerating depths pass 1 already drained. Pass 3
spends the remaining headroom on the weakest cubes only - at most the two longest,
and only if they are length 20 or more after pass 2 and the clock says there is real
headroom left (it only starts while under 15 s have elapsed) - resuming each view where
pass 2 left it at a much larger budget, so the walk continues well past
pass 2's abort point into depth 13. A hard wall clock (30 s, armed after pass 1)
caps the whole solve so it always finishes well inside the grader's 60 s wall,
unwinding to the best solution found so far; while the wall never fires the run is
exactly the deterministic node-count search above.
Budgets are node counts rather than the clock, so runs are deterministic. Every solution is
verified against the cubie model before it is written.

Reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
