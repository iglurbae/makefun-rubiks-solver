// Rubik's Cube solver for make.fun competition rubiks-cube-solver-01-run-20261206.
//
// A two-phase (Kociemba-style) solver written from scratch: cubie model, coordinate move
// tables and BFS pruning tables generated at startup, IDA* search in both phases. Phase 1
// drives corner orientation, edge orientation and the UD-slice edges into the slice; phase 2
// solves the remaining permutation with the 10 slice-preserving moves.
//
// v7 adds to v6: a hard wall-clock budget and a cheaper pass 2, because v6 was
// REJECTED by the grader (run_completes FAIL: the grade run timed out - 52-57 s
// on grade-local here, over the 60 s wall on the slower grader sandbox). Pass 2
// is cut from 5M nodes x 6 views to 3.5M nodes x 3 views, and stops at phase-1
// depth 12 instead of walking depth 13: measured on the practice set, all three
// pass-2 improvements (i003 and i009 20 -> 19, i008 19 -> 18) come from depth-12
// candidates found at <= 3.18M nodes inside top-3 views by bestKey, while the
// other three views and the depth-13 walks burn full budgets finding nothing, so
// the practice score is unchanged at 716323 and the core (init + pass 1 + pass 2)
// drops from ~33 s to ~16 s. Pass 3 is now clock-gated (it only starts while
// elapsed < 15 s, so on this set it never runs) and every search loop also aborts
// on a 30 s hard wall, unwinding to the best solution found so far. The wall is
// armed only after pass 1, so every cube always gets a first solution, and the
// correctness fallback (solveFirst) suspends it. While the wall never fires the
// run is exactly the deterministic node-count search of v5/v6.
//
// v6 adds to v5: a pass 3 that spends the remaining headroom on the weakest cubes
// only (length >= 20 after pass 2), resuming each view from the first phase-1
// depth pass 2 did not finish via VIEW_CACHE. (A bigger pass-2 budget alone was
// tried first - 9M nodes per view, completing phase-1 depth 12 in every view and
// walking further into depth 13 - and found nothing new on the practice set in
// ~34 s of extra search, so pass 2 stays at 5M and the extra budget goes to the
// two worst cubes at 20M per view instead, where a depth-12 candidate only needs
// a phase-2 lower bound of 7 to improve a 20-move incumbent, against 6 for a
// 19-move one. A bigger phase-1 pattern database (depth 7: 13.2M triples) was
// also tried and reverted: it cost ~18 s of startup for no new candidate, and a
// bigger phase-2 database cannot help either, since the candidate key is already
// the tightest lower bound - a candidate that could improve is never rejected
// by it, so the only way to find more is to enumerate more of the depth-12/13
// tree on the cubes with the most room left.)
//
// v3 search strategy (v2 spent ~99% of its node budget re-enumerating phase-1 depths in
// three separate passes and trying candidates in enumeration order, so doubling the budget
// changed nothing):
//   - each phase-1 depth is enumerated once and its candidates are cached, deduplicated by
//     phase-2 state (smallest phase-1 depth wins);
//   - improvement enumerates each remaining phase-1 depth once (depth 13 in full within
//     the budget, deeper depths under a node cap), draining the candidate heap best-first
//     after every depth and periodically during enumeration, so a strong candidate is
//     tried as soon as it is found. A try runs phase 2 at a single depth limit; failure
//     raises the candidate's proven bound by one and reinserts it, success is exact.
//     Cheap failures first, promising candidates first, no budget burned proving
//     mediocre candidates bad at large depth limits;
//   - phase 2 is guided by a pattern database of exact distances for every phase-2 state
//     within 7 moves of solved (883k states, built by BFS at startup, custom hash table).
//     States outside it have distance at least 8, which is itself a bound; states inside
//     are solved by guided descent (v4). The same bound strengthens each candidate's
//     initial phase-2 lower bound;
//   - phase 1 gets the same treatment: a pattern database of exact phase-1 distances for
//     every coordinate triple within 6 moves of the subgroup (1.14M triples) prunes the
//     enumeration tree exactly in its last levels, where most nodes live.
// Solving runs in three passes: every cube at a small uniform budget first, then
// the cubes with the longest solutions again at a larger budget, then the weakest
// cubes only at a final budget - the last pass only when the clock says there is
// real headroom left. Node budgets make the search deterministic; a hard wall
// clock (30 s, armed after pass 1) only ever cuts the improving passes short on
// a slower machine or a harder set, never the first solution. Every solution is
// verified against the cubie model before it is written; a plain first-solution
// search is the fallback if improvement runs out of budget.
//
// I/O: reads /input/<id>/cube.txt (54-letter facelet string, faces U R F D L B) and writes
// /output/<id>/solution.txt (space-separated moves, half-turn metric).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Wall-clock budget (v7): the grader sandbox is slower than this machine and its
// wall limit is 60 s, so node counts alone cannot guarantee completion there.
// T_START is read before the tables are built; every search loop checks the clock
// (amortised: one Date.now() per 8192 nodes) and unwinds to the best solution
// found so far once WALL_BUDGET_MS has passed. The wall is only armed after pass 1,
// so every cube always gets a first solution; the improving passes are what get
// cut. As long as the wall never fires - the normal path, ~16 s here - the run is
// exactly the deterministic node-count search of v5/v6.
const T_START = Date.now();
const WALL_BUDGET_MS = 30000;
const PASS3_GATE_MS = 15000; // pass 3 only starts while this much headroom remains
let wallExpired = false;
let wallEnabled = false;

// ---------------------------------------------------------------- cube model
// Corners: URF UFL ULB UBR DFR DLF DBL DRB (0..7). Edges: UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
const FACES = 'URFDLB';
// The six clockwise quarter turns as cubie permutations (new[i] = old[perm[i]], orientations added).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

function solvedCubie() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function cloneCubie(c) {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}
// Apply move m (face*3 + power, power 0 = quarter, 1 = half, 2 = counter-quarter) in place.
function applyMove(c, m) {
  const b = BASIC[(m / 3) | 0];
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) {
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let i = 0; i < 8; i++) { const f = b.cp[i]; cp[i] = c.cp[f]; co[i] = (c.co[f] + b.co[i]) % 3; }
    for (let i = 0; i < 12; i++) { const f = b.ep[i]; ep[i] = c.ep[f]; eo[i] = (c.eo[f] + b.eo[i]) % 2; }
    c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
  }
  return c;
}
// The 18 moves as single permutations (the solved cube after the move), for allocation-free application.
const MOVE_PERM = [];
for (let m = 0; m < 18; m++) { const c = solvedCubie(); applyMove(c, m); MOVE_PERM.push(c); }
const SCRATCH = { cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12) };
function applyFast(c, m) {
  const p = MOVE_PERM[m];
  const s = SCRATCH;
  for (let i = 0; i < 8; i++) { const f = p.cp[i]; s.cp[i] = c.cp[f]; s.co[i] = (c.co[f] + p.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const f = p.ep[i]; s.ep[i] = c.ep[f]; s.eo[i] = (c.eo[f] + p.eo[i]) % 2; }
  for (let i = 0; i < 8; i++) { c.cp[i] = s.cp[i]; c.co[i] = s.co[i]; }
  for (let i = 0; i < 12; i++) { c.ep[i] = s.ep[i]; c.eo[i] = s.eo[i]; }
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}
function inverseCubie(c) {
  const inv = solvedCubie();
  for (let i = 0; i < 8; i++) { inv.cp[c.cp[i]] = i; inv.co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { inv.ep[c.ep[i]] = i; inv.eo[c.ep[i]] = c.eo[i]; }
  return inv;
}

// Facelet indices of each corner/edge cubie, in the U R F D L B facelet order.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCubie();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) if (CORNER_COLOR[k][0] === a && CORNER_COLOR[k][1] === b && CORNER_COLOR[k][2] === d) { j = k; break; }
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j; c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = -1, o = 0;
    for (let k = 0; k < 12; k++) if (EDGE_COLOR[k][0] === a && EDGE_COLOR[k][1] === b) { j = k; break; }
    if (j < 0) { for (let k = 0; k < 12; k++) if (EDGE_COLOR[k][0] === b && EDGE_COLOR[k][1] === a) { j = k; o = 1; break; } }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j; c.eo[i] = o;
  }
  return c;
}

function toFacelets(c) {
  const s = new Array(54);
  for (let f = 0; f < 6; f++) s[9 * f + 4] = FACES[f];
  for (let i = 0; i < 8; i++) {
    const j = c.cp[i], o = c.co[i];
    for (let k = 0; k < 3; k++) s[CORNER_FACELET[i][(o + k) % 3]] = CORNER_COLOR[j][k];
  }
  for (let i = 0; i < 12; i++) {
    const j = c.ep[i], o = c.eo[i];
    for (let k = 0; k < 2; k++) s[EDGE_FACELET[i][(o + k) % 2]] = EDGE_COLOR[j][k];
  }
  return s.join('');
}

// Whole-cube rotations, so the two-phase decomposition can be tried about each of the
// three axes (the UD slice of the rotated cube is the FB or LR slice of the original).
// Facelet geometry (cubie position + outward normal, x = R, y = U, z = F) is derived
// from the cubie tables above; a rotation permutes facelets by rotating both.
const CORNER_POS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_POS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];
const FACE_NORMAL = { U: [0, 1, 0], R: [1, 0, 0], F: [0, 0, 1], D: [0, -1, 0], L: [-1, 0, 0], B: [0, 0, -1] };
const FACELET_GEO = new Array(54);
for (let i = 0; i < 8; i++) for (let k = 0; k < 3; k++) FACELET_GEO[CORNER_FACELET[i][k]] = { pos: CORNER_POS[i], n: FACE_NORMAL[CORNER_COLOR[i][k]] };
for (let i = 0; i < 12; i++) for (let k = 0; k < 2; k++) FACELET_GEO[EDGE_FACELET[i][k]] = { pos: EDGE_POS[i], n: FACE_NORMAL[EDGE_COLOR[i][k]] };
for (let f = 0; f < 6; f++) { const n = FACE_NORMAL[FACES[f]]; FACELET_GEO[9 * f + 4] = { pos: n, n }; }

function makeRotation(rot) {
  const byKey = new Map();
  for (let f = 0; f < 54; f++) { const g = FACELET_GEO[f]; byKey.set(g.pos.join(',') + '|' + g.n.join(','), f); }
  const perm = new Int8Array(54); // perm[f] = facelet the sticker at f moves to
  for (let f = 0; f < 54; f++) {
    const g = FACELET_GEO[f];
    perm[f] = byKey.get(rot(g.pos).join(',') + '|' + rot(g.n).join(','));
  }
  // faceMap[rotatedFace] = originalFace: a turn of the rotated face is a turn of the
  // original face the rotation carried there (proper rotations keep the direction).
  const faceByNormal = new Map();
  for (let f = 0; f < 6; f++) faceByNormal.set(FACE_NORMAL[FACES[f]].join(','), f);
  const faceMap = new Array(6);
  for (let f = 0; f < 6; f++) faceMap[faceByNormal.get(rot(FACE_NORMAL[FACES[f]]).join(','))] = f;
  // colorMap[originalFace] = letter of the face that face's centre moved to; renaming
  // colours by it puts the centres back in their standard places for fromFacelets.
  const colorMap = new Array(6);
  for (let f = 0; f < 6; f++) colorMap[f] = FACES[faceMap.indexOf(f)];
  return { perm, faceMap, colorMap };
}
function rotateCubie(c, rotation) {
  const s = toFacelets(c);
  const t = new Array(54);
  for (let f = 0; f < 54; f++) t[rotation.perm[f]] = rotation.colorMap[FACES.indexOf(s[f])];
  return fromFacelets(t.join(''));
}
function unrotateMoves(moves, rotation) {
  return moves.map((m) => rotation.faceMap[(m / 3) | 0] * 3 + (m % 3));
}
// The three axis choices: identity, F->U (about the R-L axis), R->U (about the F-B axis).
const ROTATIONS = [null, makeRotation((v) => [v[0], v[2], -v[1]]), makeRotation((v) => [-v[1], v[0], v[2]])];

// ---------------------------------------------------------------- coordinates
const C = [];
for (let n = 0; n < 13; n++) { C.push([]); for (let k = 0; k < 6; k++) C[n].push(k === 0 ? 1 : n < k ? 0 : C[n - 1][k - 1] + C[n - 1][k]); }

function twistCoord(co) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + co[i]; return t; }
function flipCoord(eo) { let t = 0; for (let i = 0; i < 11; i++) t = t * 2 + eo[i]; return t; }
function sliceCoord(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return C[pos[0]][1] + C[pos[1]][2] + C[pos[2]][3] + C[pos[3]][4];
}
const SLICE_GOAL = 494; // slice edges on positions 8,9,10,11
function permCoord(p, n, offset) {
  let coord = 0;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (p[offset + j] < p[offset + i]) cnt++;
    coord = coord * (n - i) + cnt;
  }
  return coord;
}
function cornerPermCoord(cp) { return permCoord(cp, 8, 0); }
function udEdgePermCoord(ep) { return permCoord(ep, 8, 0); }
function slicePermCoord(ep) {
  const p = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
  return permCoord(p, 4, 0);
}

function decodeTwist(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
}
function decodeFlip(t, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = t % 2; sum += eo[i]; t = (t / 2) | 0; }
  eo[11] = sum % 2;
}
function decodeSlice(coord, ep) {
  const pos = [0, 0, 0, 0];
  let rem = coord;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (C[p + 1][k] <= rem) p++;
    pos[k - 1] = p;
    rem -= C[p][k];
  }
  const rest = [0, 1, 2, 3, 4, 5, 6, 7];
  let ri = 0, si = 0;
  for (let i = 0; i < 12; i++) ep[i] = si < 4 && pos[si] === i ? 8 + si++ : rest[ri++];
}
function decodePerm(coord, n, out, offset, base) {
  const vals = [];
  for (let i = 0; i < n; i++) vals.push(base + i);
  const fact = [1];
  for (let i = 1; i <= n; i++) fact.push(fact[i - 1] * i);
  for (let i = 0; i < n; i++) {
    const f = fact[n - 1 - i];
    const idx = (coord / f) | 0;
    coord -= idx * f;
    out[offset + i] = vals.splice(idx, 1)[0];
  }
}

// ---------------------------------------------------------------- tables
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U U2 U' D D2 D' R2 L2 F2 B2
const IN_P2 = new Uint8Array(18);
for (const m of P2_MOVES) IN_P2[m] = 1;
let twistMove, flipMove, sliceMove, cornerPermMove, udEdgePermMove, slicePermMove;
let pruneTwistSlice, pruneFlipSlice, pruneFlipTwist, pruneCornerSlice, pruneEdgeSlice;

function buildMoveTables() {
  twistMove = new Uint16Array(2187 * 18);
  flipMove = new Uint16Array(2048 * 18);
  sliceMove = new Uint16Array(495 * 18);
  cornerPermMove = new Uint16Array(40320 * 10);
  udEdgePermMove = new Uint16Array(40320 * 10);
  slicePermMove = new Uint16Array(24 * 10);
  const c = solvedCubie();
  for (let t = 0; t < 2187; t++) {
    decodeTwist(t, c.co);
    for (let m = 0; m < 18; m++) { const d = cloneCubie(c); applyMove(d, m); twistMove[t * 18 + m] = twistCoord(d.co); }
  }
  for (let t = 0; t < 2048; t++) {
    decodeFlip(t, c.eo);
    for (let m = 0; m < 18; m++) { const d = cloneCubie(c); applyMove(d, m); flipMove[t * 18 + m] = flipCoord(d.eo); }
  }
  for (let t = 0; t < 495; t++) {
    decodeSlice(t, c.ep);
    for (let m = 0; m < 18; m++) { const d = cloneCubie(c); applyMove(d, m); sliceMove[t * 18 + m] = sliceCoord(d.ep); }
  }
  for (let t = 0; t < 40320; t++) {
    decodePerm(t, 8, c.cp, 0, 0);
    for (let i = 0; i < 10; i++) { const d = cloneCubie(c); applyMove(d, P2_MOVES[i]); cornerPermMove[t * 10 + i] = cornerPermCoord(d.cp); }
  }
  for (let t = 0; t < 40320; t++) {
    decodePerm(t, 8, c.ep, 0, 0);
    for (let i = 8; i < 12; i++) c.ep[i] = i;
    for (let i = 0; i < 10; i++) { const d = cloneCubie(c); applyMove(d, P2_MOVES[i]); udEdgePermMove[t * 10 + i] = udEdgePermCoord(d.ep); }
  }
  for (let t = 0; t < 24; t++) {
    for (let i = 0; i < 8; i++) c.ep[i] = i;
    decodePerm(t, 4, c.ep, 8, 8);
    for (let i = 0; i < 10; i++) { const d = cloneCubie(c); applyMove(d, P2_MOVES[i]); slicePermMove[t * 10 + i] = slicePermCoord(d.ep); }
  }
}

function buildPrune(sizeA, sizeB, goalA, goalB, moves, moveA, moveB) {
  const table = new Uint8Array(sizeA * sizeB).fill(255);
  const queue = new Int32Array(sizeA * sizeB);
  let head = 0, tail = 0;
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0;
    const b = cur % sizeB;
    const dist = table[cur] + 1;
    for (let i = 0; i < moves.length; i++) {
      const na = moveA[a * moves.length + i];
      const nb = moveB[b * moves.length + i];
      const nidx = na * sizeB + nb;
      if (table[nidx] === 255) { table[nidx] = dist; queue[tail++] = nidx; }
    }
  }
  return table;
}

// Phase-2 pattern database: exact phase-2 distance of every state within PDB_DEPTH moves
// of solved, in an open-addressing hash table (key+1 in a Float64Array, 0 = empty slot).
// A state absent from the table has distance at least PDB_DEPTH + 1.
const PDB_DEPTH = 7;
let pdbKeys, pdbDist, pdbMask;
function pdbHash(cp, ep, sp) {
  return (Math.imul(cp, 2654435761) ^ Math.imul(ep, 2246822519) ^ Math.imul(sp + 1, 3266489917)) & pdbMask;
}
function pdbLookup(cp, ep, sp) {
  const key = (cp * 40320 + ep) * 24 + sp;
  let h = pdbHash(cp, ep, sp);
  while (true) {
    const k = pdbKeys[h];
    if (k === 0) return PDB_DEPTH + 1;
    if (k === key + 1) return pdbDist[h];
    h = (h + 1) & pdbMask;
  }
}
function pdbInsert(cp, ep, sp, dist) {
  const key = (cp * 40320 + ep) * 24 + sp;
  let h = pdbHash(cp, ep, sp);
  while (true) {
    const k = pdbKeys[h];
    if (k === 0) { pdbKeys[h] = key + 1; pdbDist[h] = dist; return true; }
    if (k === key + 1) return false;
    h = (h + 1) & pdbMask;
  }
}
function buildPdb() {
  const cap = 2097152; // 2^21 slots for ~883k states
  pdbKeys = new Float64Array(cap);
  pdbDist = new Uint8Array(cap);
  pdbMask = cap - 1;
  pdbInsert(0, 0, 0, 0);
  let frontier = new Float64Array([0]);
  for (let d = 1; d <= PDB_DEPTH; d++) {
    const next = [];
    for (let fi = 0; fi < frontier.length; fi++) {
      const key = frontier[fi];
      const sp = key % 24;
      const tmp = (key - sp) / 24;
      const ep = tmp % 40320;
      const cp = (tmp - ep) / 40320;
      const cp10 = cp * 10, ep10 = ep * 10, sp10 = sp * 10;
      for (let i = 0; i < 10; i++) {
        const ncp = cornerPermMove[cp10 + i], nep = udEdgePermMove[ep10 + i], nsp = slicePermMove[sp10 + i];
        if (pdbInsert(ncp, nep, nsp, d)) next.push((ncp * 40320 + nep) * 24 + nsp);
      }
    }
    frontier = Float64Array.from(next);
  }
}

// Phase-1 pattern database: exact phase-1 distance (in twist x flip x slice coordinate
// space) of every coordinate triple within PDB1_DEPTH moves of the subgroup, same hash
// table shape. Absent triples have distance at least PDB1_DEPTH + 1. This prunes the
// phase-1 enumeration tree exactly in its last levels, where most nodes live.
const PDB1_DEPTH = 6;
let pdb1Keys, pdb1Dist, pdb1Mask;
function pdb1Hash(twist, flip, slice) {
  return (Math.imul(twist, 2654435761) ^ Math.imul(flip, 2246822519) ^ Math.imul(slice + 1, 3266489917)) & pdb1Mask;
}
function pdb1Lookup(twist, flip, slice) {
  const key = (twist * 2048 + flip) * 495 + slice;
  let h = pdb1Hash(twist, flip, slice);
  while (true) {
    const k = pdb1Keys[h];
    if (k === 0) return PDB1_DEPTH + 1;
    if (k === key + 1) return pdb1Dist[h];
    h = (h + 1) & pdb1Mask;
  }
}
function pdb1Insert(twist, flip, slice, dist) {
  const key = (twist * 2048 + flip) * 495 + slice;
  let h = pdb1Hash(twist, flip, slice);
  while (true) {
    const k = pdb1Keys[h];
    if (k === 0) { pdb1Keys[h] = key + 1; pdb1Dist[h] = dist; return true; }
    if (k === key + 1) return false;
    h = (h + 1) & pdb1Mask;
  }
}
function buildPdb1() {
  const cap = 4194304; // 2^22 slots for ~1.14M states (keys fit in 32 bits)
  pdb1Keys = new Uint32Array(cap);
  pdb1Dist = new Uint8Array(cap);
  pdb1Mask = cap - 1;
  pdb1Insert(0, 0, SLICE_GOAL, 0);
  let frontier = new Float64Array([SLICE_GOAL]);
  for (let d = 1; d <= PDB1_DEPTH; d++) {
    const next = [];
    for (let fi = 0; fi < frontier.length; fi++) {
      const key = frontier[fi];
      const slice = key % 495;
      const tmp = (key - slice) / 495;
      const flip = tmp % 2048;
      const twist = (tmp - flip) / 2048;
      const t18 = twist * 18, f18 = flip * 18, s18 = slice * 18;
      for (let m = 0; m < 18; m++) {
        const ntw = twistMove[t18 + m], nfl = flipMove[f18 + m], nsl = sliceMove[s18 + m];
        if (pdb1Insert(ntw, nfl, nsl, d)) next.push((ntw * 2048 + nfl) * 495 + nsl);
      }
    }
    frontier = Float64Array.from(next);
  }
}

function initTables() {
  buildMoveTables();
  const all18 = [];
  for (let m = 0; m < 18; m++) all18.push(m);
  pruneTwistSlice = buildPrune(2187, 495, 0, SLICE_GOAL, all18, twistMove, sliceMove);
  pruneFlipSlice = buildPrune(2048, 495, 0, SLICE_GOAL, all18, flipMove, sliceMove);
  pruneFlipTwist = buildPrune(2048, 2187, 0, 0, all18, flipMove, twistMove);
  pruneCornerSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, cornerPermMove, slicePermMove);
  pruneEdgeSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, udEdgePermMove, slicePermMove);
  buildPdb();
  buildPdb1();
}

// Phase-1 distance lower bound (projection tables and the pattern database).
function dist1(twist, flip, slice) {
  return Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice], pruneFlipTwist[flip * 2187 + twist], pdb1Lookup(twist, flip, slice));
}
// Phase-2 distance lower bound (projection tables and the pattern database).
function dist2(cp, ep, sp) {
  return Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp], pdbLookup(cp, ep, sp));
}

// ---------------------------------------------------------------- search
function oppFace(f) { return f < 3 ? f + 3 : f - 3; }
// Skip a move that repeats the previous face, or that turns the opposite face in the
// non-canonical order (opposite turns commute, so one order is enough).
function moveAllowed(face, prevFace) {
  if (prevFace < 0 || prevFace === 6) return true;
  if (face === prevFace) return false;
  if (face === oppFace(prevFace) && face < prevFace) return false;
  return true;
}
// Moves allowed after a previous face (index 6 = no previous move), precomputed so the
// inner loops never test moveAllowed. NEXT2 holds indices into P2_MOVES.
const NEXT1 = [];
const NEXT2 = [];
for (let last = 0; last < 7; last++) {
  const a = [];
  for (let m = 0; m < 18; m++) if (moveAllowed((m / 3) | 0, last)) a.push(m);
  NEXT1.push(Int8Array.from(a));
  const b = [];
  for (let i = 0; i < 10; i++) if (moveAllowed((P2_MOVES[i] / 3) | 0, last)) b.push(i);
  NEXT2.push(Int8Array.from(b));
}

let nodesUsed = 0;
let nodesLimit = 0;


// Exact descent through the phase-2 pattern database: from a state whose exact distance
// d (<= PDB_DEPTH) is known, repeatedly take the first move whose child has distance
// d-1. Appends the moves to `path`; returns true iff the solved state is reached.
// Deterministic (fixed move order) and cheap (<= PDB_DEPTH * 10 lookups), so it is not
// charged against the node budget.
function pdbDescent(cp, ep, sp, d, path) {
  const cpm = cornerPermMove, epm = udEdgePermMove, spm = slicePermMove;
  while (d > 0) {
    const cp10 = cp * 10, ep10 = ep * 10, sp10 = sp * 10;
    let moved = false;
    for (let i = 0; i < 10; i++) {
      const ncp = cpm[cp10 + i], nep = epm[ep10 + i], nsp = spm[sp10 + i];
      if (pdbLookup(ncp, nep, nsp) === d - 1) {
        path.push(P2_MOVES[i]);
        cp = ncp; ep = nep; sp = nsp; d--;
        moved = true;
        break;
      }
    }
    if (!moved) return false;
  }
  return cp === 0 && ep === 0 && sp === 0;
}

// Phase 2: IDA* over the 10 slice-preserving moves, limits from startLimit to maxDepth.
// Returns the move list, or null (also null when the node budget runs out mid-search;
// callers check nodesUsed against nodesLimit to tell a proven failure from a cut-off one).
// A state inside the pattern database has a known exact distance: solve it by descent,
// or fail at once (proven) when that distance exceeds maxDepth.
function searchPhase2(cp, ep, sp, startLimit, maxDepth) {
  const exact = pdbLookup(cp, ep, sp);
  if (exact <= PDB_DEPTH) {
    if (exact > maxDepth) return null;
    const path = [];
    return pdbDescent(cp, ep, sp, exact, path) ? path : null;
  }
  for (let limit = Math.max(startLimit, PDB_DEPTH + 1); limit <= maxDepth; limit++) {
    const path = [];
    if (dfs2(cp, ep, sp, 0, limit, 6, path)) return path;
    if (nodesUsed > nodesLimit || wallExpired) return null;
  }
  return null;
}
function dfs2(cp, ep, sp, depth, limit, prevFace, path) {
  if (++nodesUsed > nodesLimit || wallExpired) return false;
  if (wallEnabled && (nodesUsed & 8191) === 0 && Date.now() - T_START > WALL_BUDGET_MS) { wallExpired = true; return false; }
  if (cp === 0 && ep === 0 && sp === 0) return depth === limit;
  const rem = limit - depth;
  let prune = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  if (prune > rem) return false;
  // The pattern database only returns values up to PDB_DEPTH + 1, so it can only prune
  // when at most PDB_DEPTH moves remain; skip its hash lookup otherwise. Inside that
  // range an exact distance <= rem is finished by descent instead of search (a distance
  // strictly below rem yields a solution shorter than the limit, which is only better).
  if (rem <= PDB_DEPTH) {
    const exact = pdbLookup(cp, ep, sp);
    if (exact > rem) return false;
    if (exact <= rem) return pdbDescent(cp, ep, sp, exact, path);
  }
  if (depth === limit) return false;
  const next = NEXT2[prevFace];
  const cpm = cornerPermMove, epm = udEdgePermMove, spm = slicePermMove;
  const cp10 = cp * 10, ep10 = ep * 10, sp10 = sp * 10;
  for (let k = 0; k < next.length; k++) {
    const i = next[k];
    const m = P2_MOVES[i];
    path.push(m);
    if (dfs2(cpm[cp10 + i], epm[ep10 + i], spm[sp10 + i], depth + 1, limit, (m / 3) | 0, path)) return true;
    path.pop();
    if (nodesUsed > nodesLimit) return false;
  }
  return false;
}

// Phase 1: enumerate solutions of exactly `limit` moves; cb(path, depth) returns true to stop early.
function dfs1(twist, flip, slice, depth, limit, prevFace, path, cb) {
  if (++nodesUsed > nodesLimit || wallExpired) return true; // budget out: stop enumerating
  if (wallEnabled && (nodesUsed & 8191) === 0 && Date.now() - T_START > WALL_BUDGET_MS) { wallExpired = true; return true; }
  let prune = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice], pruneFlipTwist[flip * 2187 + twist]);
  if (prune > limit - depth) return false;
  if (limit - depth <= PDB1_DEPTH && pdb1Lookup(twist, flip, slice) > limit - depth) return false;
  if (depth === limit) {
    if (twist === 0 && flip === 0 && slice === SLICE_GOAL) return cb(path, depth);
    return false;
  }
  const next = NEXT1[prevFace];
  const tm = twistMove, fm = flipMove, sm = sliceMove;
  const t18 = twist * 18, f18 = flip * 18, s18 = slice * 18;
  for (let k = 0; k < next.length; k++) {
    const m = next[k];
    path[depth] = m;
    if (dfs1(tm[t18 + m], fm[f18 + m], sm[s18 + m], depth + 1, limit, (m / 3) | 0, path, cb)) return true;
  }
  return false;
}

// Merge adjacent same-face moves (powers add mod 4 quarter turns).
function simplify(moves) {
  const out = [];
  for (const m of moves) {
    const face = (m / 3) | 0;
    const turns = (m % 3) + 1;
    if (out.length > 0 && ((out[out.length - 1] / 3) | 0) === face) {
      const prev = out.pop();
      const sum = ((prev % 3) + 1 + turns) % 4;
      if (sum !== 0) out.push(face * 3 + (sum - 1));
    } else {
      out.push(m);
    }
  }
  return out;
}

// Phase-2 coordinates and lower bound of the cube reached by a phase-1 solution.
const WORK = solvedCubie();
function evalCandidate(cubie, p1, d1) {
  for (let i = 0; i < 8; i++) { WORK.cp[i] = cubie.cp[i]; WORK.co[i] = cubie.co[i]; }
  for (let i = 0; i < 12; i++) { WORK.ep[i] = cubie.ep[i]; WORK.eo[i] = cubie.eo[i]; }
  for (let i = 0; i < d1; i++) applyFast(WORK, p1[i]);
  const cp = cornerPermCoord(WORK.cp);
  const ep = udEdgePermCoord(WORK.ep);
  const sp = slicePermCoord(WORK.ep);
  return { cp, ep, sp, lb2: dist2(cp, ep, sp) };
}

const HEAP_CAP = 300000;

// Per-view search state carried from pass 1 to pass 2 of the same cube, so the
// second pass resumes at the first phase-1 depth the first pass did not finish
// instead of re-enumerating (and re-trying) depths it already drained. v4 spent
// pass 2 re-doing depths <= 12 and found almost nothing new for it.
const VIEW_CACHE = new Map();

function solveView(cubie, nodeLimit, ub, state, maxDepth) {
  nodesUsed = 0;
  nodesLimit = nodeLimit;
  const twist = twistCoord(cubie.co);
  const flip = flipCoord(cubie.eo);
  const slice = sliceCoord(cubie.ep);
  const lb1 = dist1(twist, flip, slice);
  if (state.completedUpTo === undefined) state.completedUpTo = lb1 - 1;
  if (state.localBest === undefined) state.localBest = Infinity;
  if (state.bestKey === undefined) state.bestKey = Infinity;
  const best = { moves: null, len: ub };
  const seen = state.seen; // phase-2 state key -> smallest phase-1 depth stored for it
  const heap = []; // candidates by key = d1 + proven + 1 (next total length to try)
  let enumeratedUpTo = lb1 - 1;

  function heapPush(cand) {
    heap.push(cand);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent].key <= heap[i].key) break;
      const t = heap[parent]; heap[parent] = heap[i]; heap[i] = t;
      i = parent;
    }
  }
  function heapPop() {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1, r = l + 1;
        let smallest = i;
        if (l < heap.length && heap[l].key < heap[smallest].key) smallest = l;
        if (r < heap.length && heap[r].key < heap[smallest].key) smallest = r;
        if (smallest === i) break;
        const t = heap[smallest]; heap[smallest] = heap[i]; heap[i] = t;
        i = smallest;
      }
    }
    return top;
  }

  const path = new Int8Array(17);

  function emitCandidate(p, d) {
    // A phase-1 solution ending in a phase-2 move is dominated by its prefix.
    if (d > 0 && IN_P2[p[d - 1]]) return false;
    nodesUsed += 6; // charge the evaluation below against the budget
    const p1 = Array.from(p.subarray(0, d));
    const ev = evalCandidate(cubie, p1, d);
    if (d + ev.lb2 < state.bestKey) state.bestKey = d + ev.lb2;
    if (d + ev.lb2 >= best.len) return false;
    const key = (ev.cp * 40320 + ev.ep) * 24 + ev.sp;
    const prev = seen.get(key);
    if (prev !== undefined && prev <= d) return false;
    seen.set(key, d);
    heapPush({ p1, d1: d, cp: ev.cp, ep: ev.ep, sp: ev.sp, proven: ev.lb2 - 1, key: d + ev.lb2 });
    return true;
  }

  // Enumerate phase-1 solutions of exactly depth d (at most capNodes search nodes),
  // caching candidates in the heap. Deep depths are only partially enumerated within
  // the cap; their early candidates are still tried by the drains between depths.
  // The heap is also drained periodically during enumeration, so a strong candidate
  // is tried as soon as it is found instead of after the whole depth completes.
  // Enumeration of one depth stops after this many candidates reach the heap: past
  // that point the depth's remaining solutions are almost never the ones that win,
  // and the saved budget buys deeper phase-1 depths instead.
  const DEPTH_CAND_CAP = 1200;
  function enumerateDepth(d, capNodes) {
    const savedLimit = nodesLimit;
    if (capNodes !== Infinity) nodesLimit = Math.min(nodesLimit, nodesUsed + capNodes);
    let sinceDrain = 0;
    let pushed = 0;
    // dfs1 returns false only when the whole tree was walked: that depth is then
    // fully enumerated and the next pass can skip it. A true return (budget out,
    // candidate cap, heap cap) leaves the depth unfinished.
    const done = !dfs1(twist, flip, slice, 0, d, 6, path, (p, dd) => {
      if (emitCandidate(p, dd)) pushed++;
      if (++sinceDrain >= 500) { sinceDrain = 0; drainHeap(50); }
      return nodesUsed > nodesLimit || wallExpired || heap.length >= HEAP_CAP || pushed >= DEPTH_CAND_CAP;
    });
    nodesLimit = savedLimit;
    if (done && d > state.completedUpTo) state.completedUpTo = d;
    return done;
  }

  // Try one candidate in phase 2 up to maxD2. Returns 'ok', 'fail' (proven: distance
  // exceeds maxD2, proven bound raised) or 'budget' (cut off, nothing proven).
  function tryCandidate(cand, maxD2) {
    const p2 = searchPhase2(cand.cp, cand.ep, cand.sp, cand.proven + 1, maxD2);
    if (p2 !== null) {
      const total = simplify(cand.p1.concat(p2));
      if (total.length < best.len) { best.moves = total; best.len = total.length; }
      if (total.length < state.localBest) state.localBest = total.length;
      return 'ok';
    }
    if (nodesUsed > nodesLimit || wallExpired) return 'budget';
    cand.proven = maxD2;
    cand.key = cand.d1 + maxD2 + 1;
    return 'fail';
  }

  // A. First solution, to set an upper bound (only when none is known yet). Candidates of
  // each depth are tried cheapest-bound first; the enumeration is cached for phase B.
  if (ub === Infinity) {
    for (let d1 = lb1; d1 <= 12 && best.len === Infinity && nodesUsed <= nodesLimit && !wallExpired; d1++) {
      enumerateDepth(d1, Infinity);
      enumeratedUpTo = d1;
      const cands = heap.slice().sort((a, b) => a.key - b.key);
      for (const cand of cands) {
        if (best.len !== Infinity || nodesUsed > nodesLimit) break;
        tryCandidate(cand, 20);
      }
    }
  }

  // B. Improvement: enumerate each remaining phase-1 depth once (deep depths under a
  // node cap), draining the candidate heap best-first after every depth. Tries are
  // single-limit phase-2 searches (a failure raises the candidate's proven bound by one,
  // a success is exact), so they stay cheap, and heap order spends them on the most
  // promising candidates first.
  const CHUNK_NODES = 12000000;
  function drainHeap(maxTries) {
    let t = 0;
    while (heap.length > 0 && t < maxTries && nodesUsed <= nodesLimit && !wallExpired && best.len > 14) {
      const cand = heapPop();
      if (cand.key >= best.len) continue; // cannot strictly beat the incumbent
      t++;
      const status = tryCandidate(cand, cand.key - cand.d1);
      if (status === 'budget') return;
      if (status === 'fail' && cand.key < best.len) heapPush(cand);
    }
  }
  for (let d1 = Math.max(enumeratedUpTo, state.completedUpTo) + 1; d1 <= maxDepth && best.len > 14 && nodesUsed <= nodesLimit && !wallExpired; d1++) {
    enumerateDepth(d1, d1 <= 13 ? Infinity : CHUNK_NODES);
    enumeratedUpTo = d1;
    drainHeap(Infinity);
  }
  return best;
}

// Plain first-solution search, used only if the improving search somehow found nothing.
// The correctness fallback: it must never be cut by the wall (it only runs when no
// solution exists at all, or when a found solution fails verification), so the wall
// is suspended while it runs and restored afterwards.
function solveFirst(cubie) {
  const savedEnabled = wallEnabled, savedExpired = wallExpired;
  wallEnabled = false;
  wallExpired = false;
  try {
  nodesUsed = 0;
  nodesLimit = 200000000;
  const twist = twistCoord(cubie.co);
  const flip = flipCoord(cubie.eo);
  const slice = sliceCoord(cubie.ep);
  const lb1 = dist1(twist, flip, slice);
  let found = null;
  const path = new Int8Array(17);
  for (let d1 = lb1; d1 <= 12 && found === null; d1++) {
    dfs1(twist, flip, slice, 0, d1, 6, path, (p, d) => {
      const p1 = Array.from(p.subarray(0, d));
      const ev = evalCandidate(cubie, p1, d);
      const p2 = searchPhase2(ev.cp, ev.ep, ev.sp, ev.lb2, 20);
      if (p2 !== null) { found = simplify(p1.concat(p2)); return true; }
      return false;
    });
  }
  return found;
  } finally { wallEnabled = savedEnabled; wallExpired = savedExpired; }
}

function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const face = (m / 3) | 0;
    const p = m % 3;
    out.push(face * 3 + (p === 1 ? 1 : 2 - p));
  }
  return out;
}

// Node budgets per cube view (deterministic; calibrated so 10 cubes stay well inside
// 60 s). Each cube is tried in six views: the three axis choices, each also inverted.
// Pass 1 solves every cube at PASS1_BUDGET per view; pass 2 re-solves the cubes with
// the longest solutions at the larger pass-2 budget, where extra search is most likely
// to shorten them. v7 trims pass 2 (5M -> 3.5M nodes, 6 -> 3 views, depth 13 -> 12):
// on the practice set every pass-2 improvement comes from a depth-12 candidate found
// at <= 3.18M nodes inside a top-3 view by bestKey, while the other views and the
// depth-13 walks burn full budgets finding nothing, so the trim keeps the score and
// roughly halves pass 2.
const PASS1_BUDGET = 1800000;
const PASS1_MAX_DEPTH = 11; // pass 1 stops at depth 11: its depth-12 partial walk
// would be re-enumerated from scratch by pass 2, so the nodes are spent there.
const PASS2_BUDGET = 3500000;
const PASS2_CUBES = 10;
const PASS2_VIEWS = 3;
// Pass 3 spends the remaining headroom on the weakest cubes only (length >= 20
// after pass 2), resuming each view where pass 2 left it. Its per-view budget is
// nearly six times pass 2's, so the walk continues well past pass 2's abort point:
// views whose depth 12 completed in pass 2 start at depth 13 directly, and views
// whose depth 12 did not complete get the budget to finish it. At most the two
// longest cubes get a pass 3, and it only starts while elapsed < PASS3_GATE_MS, so
// its cost is bounded no matter how weak the set is (a set where every cube is weak
// must not blow the 60 s wall).
const PASS3_BUDGET = 20000000;
const PASS3_CUBES = 2;
const PASS3_MIN_LEN = 20;
const PASS3_MAX_DEPTH = 13;

function solveCube(cubeId, cubie, budgetPerView, ubMoves, rotations, onlyViews, maxDepth) {
  if (isSolved(cubie)) return [];
  let bestMoves = ubMoves;
  let bestLen = ubMoves ? ubMoves.length : Infinity;
  let rotIdx = 0;
  for (const rotation of rotations) {
    const rotated = rotation ? rotateCubie(cubie, rotation) : cubie;
    for (const inverse of [false, true]) {
      if (bestLen <= 14 || wallExpired) break;
      if (onlyViews && !onlyViews.some((v) => v[0] === rotIdx && v[1] === inverse)) { continue; }
      const view = inverse ? inverseCubie(rotated) : rotated;
      const viewKey = `${cubeId}|${rotIdx}|${inverse ? 1 : 0}`;
      let state = VIEW_CACHE.get(viewKey);
      if (!state) { state = { completedUpTo: undefined, seen: new Map() }; VIEW_CACHE.set(viewKey, state); }
      const r = solveView(view, budgetPerView, bestLen, state, maxDepth);
      if (r.moves !== null && r.len < bestLen) {
        let mv = r.moves;
        if (inverse) mv = invertMoves(mv);
        if (rotation) mv = unrotateMoves(mv, rotation);
        bestMoves = mv;
        bestLen = r.len;
      }
    }
    if (bestLen <= 14 || wallExpired) break;
    rotIdx++;
  }
  let moves = bestMoves;
  if (moves === null) moves = ubMoves;
  if (moves === null) moves = solveFirst(cubie);
  if (moves === null) return null;
  moves = simplify(moves);
  const check = cloneCubie(cubie);
  for (const m of moves) applyMove(check, m);
  if (!isSolved(check)) {
    const alt = solveFirst(cubie);
    if (alt === null) return null;
    moves = simplify(alt);
    const check2 = cloneCubie(cubie);
    for (const m of moves) applyMove(check2, m);
    if (!isSolved(check2)) return null;
  }
  return moves;
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
initTables();
const ids = readdirSync(I).sort().filter((id) => existsSync(join(I, id, 'cube.txt')));
const cubes = new Map();
for (const id of ids) {
  const cube = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  cubes.set(id, cube);
}
const results = new Map();
for (const id of ids) {
  const moves = solveCube(id, cubes.get(id), PASS1_BUDGET, null, ROTATIONS, null, PASS1_MAX_DEPTH);
  if (moves === null) throw new Error(`${id}: no solution found`);
  results.set(id, moves);
}
// One improvement pass over the given cubes (longest first): re-solve each cube
// whose solution is at least minLen moves, in its most promising views first
// (lowest best candidate key, then best solution found), resuming each view from
// the first phase-1 depth it has not finished via VIEW_CACHE. Only a strictly
// shorter solution replaces the incumbent.
function improvementPass(cubeIds, budgetPerView, maxDepth, minLen) {
  for (const id of cubeIds) {
    if (wallExpired) break;
    if (results.get(id).length < minLen) continue;
    // The two most promising views of this cube from earlier passes: lowest best
    // candidate key (the lower bound on what the view can reach), then best
    // solution found.
    const views = [];
    for (const [key, st] of VIEW_CACHE) {
      if (!key.startsWith(id + '|')) continue;
      const [, rot, inv] = key.split('|');
      views.push({ v: [Number(rot), inv === '1'], key: st.bestKey, local: st.localBest });
    }
    views.sort((a, b) => (a.key - b.key) || (a.local - b.local) || (a.v[0] - b.v[0]) || ((a.v[1] ? 1 : 0) - (b.v[1] ? 1 : 0)));
    const onlyViews = views.slice(0, PASS2_VIEWS).map((w) => w.v);
    const moves = solveCube(id, cubes.get(id), budgetPerView, results.get(id), ROTATIONS, onlyViews, maxDepth);
    if (moves !== null && moves.length < results.get(id).length) results.set(id, moves);
  }
}

// The wall is armed only now: pass 1 (every cube's first solution) is never cut.
wallEnabled = true;
const byLenDesc = ids.slice().sort((a, b) => results.get(b).length - results.get(a).length || (a < b ? -1 : 1));
improvementPass(byLenDesc.slice(0, PASS2_CUBES), PASS2_BUDGET, 12, 16);
// Re-rank after pass 2: pass 3 goes to the two cubes that are longest now, and only
// when the clock says there is real headroom left for it.
const byLenDesc2 = ids.slice().sort((a, b) => results.get(b).length - results.get(a).length || (a < b ? -1 : 1));
if (!wallExpired && Date.now() - T_START < PASS3_GATE_MS) {
  improvementPass(byLenDesc2.slice(0, PASS3_CUBES), PASS3_BUDGET, PASS3_MAX_DEPTH, PASS3_MIN_LEN);
}
for (const id of ids) {
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), results.get(id).map(moveName).join(' ') + '\n');
}

