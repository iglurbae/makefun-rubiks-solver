# Rubik's Cube Solver

Entry for the make.fun competition
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206).

A two-phase (Kociemba-style) 3x3x3 solver written from scratch in a single `main.ts`
(Node 22, no dependencies). Coordinate move tables and BFS pruning tables are generated
at startup; phase 1 fixes orientation and the UD slice, phase 2 solves the permutation
with the 10 slice-preserving moves. The search improves on its first solution by
enumerating phase-1 solutions at increasing depths, solving each optimally in phase 2,
and also trying the inverse cube, keeping the shortest total in the half-turn metric.
Budgets are node counts rather than the clock, so runs are deterministic. Every
solution is verified against the cubie model before it is written.

Reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
