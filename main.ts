// Rubik's Cube solver for make.fun competition rubiks-cube-solver-01-run-20261206.
//
// A two-phase (Kociemba-style) solver written from scratch: cubie model, coordinate move
// tables and BFS pruning tables generated at startup, IDA* search in both phases. Phase 1
// drives corner orientation, edge orientation and the UD-slice edges into the slice; phase 2
// solves the remaining permutation with the 10 slice-preserving moves.
//
// v2 search strategy (v1 spent most of its node budget enumerating phase-1 solutions at
// depth 12 and ran out of budget mid-depth, and it capped phase 1 at depth 12):
//   - a third phase-1 pruning table (flip x twist) joins twist x slice and flip x slice,
//     which roughly halves the phase-1 enumeration tree, so depths up to 12 now complete
//     inside the budget instead of dying mid-depth;
//   - phase-1 solutions ending in a phase-2 move are skipped (their prefix is already a
//     phase-1 solution, enumerated at a shallower depth);
//   - candidates up to depth 11 are collected, scored by their phase-2 lower bound (the
//     pruning tables), and solved in phase 2 in that order, each only up to the depth that
//     would strictly beat the incumbent, so promising candidates go first and the rest are
//     pruned by the bound;
//   - depths 13 to 16 are then enumerated with whatever budget remains: the shortest
//     solutions of shallow scrambles often enter the subgroup first at those depths, with
//     only a few phase-2 moves left, which a depth-12 cap can never reach.
// The inverse cube is tried as a second view. All budgets are node counts, never the clock,
// so two runs on the same set write the same bytes. Every solution is verified against the
// cubie model before it is written; a plain first-solution search is the fallback if
// improvement runs out of budget.
//
// I/O: reads /input/<id>/cube.txt (54-letter facelet string, faces U R F D L B) and writes
// /output/<id>/solution.txt (space-separated moves, half-turn metric).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

function initTables() {
  buildMoveTables();
  const all18 = [];
  for (let m = 0; m < 18; m++) all18.push(m);
  pruneTwistSlice = buildPrune(2187, 495, 0, SLICE_GOAL, all18, twistMove, sliceMove);
  pruneFlipSlice = buildPrune(2048, 495, 0, SLICE_GOAL, all18, flipMove, sliceMove);
  pruneFlipTwist = buildPrune(2048, 2187, 0, 0, all18, flipMove, twistMove);
  pruneCornerSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, cornerPermMove, slicePermMove);
  pruneEdgeSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, udEdgePermMove, slicePermMove);
}

// Phase-1 distance lower bound (max of the three projection tables).
function dist1(twist, flip, slice) {
  return Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice], pruneFlipTwist[flip * 2187 + twist]);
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

// Phase 2: IDA* over the 10 slice-preserving moves. Returns the move list or null.
function searchPhase2(cp, ep, sp, maxDepth) {
  const lb = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  for (let limit = lb; limit <= maxDepth; limit++) {
    const path = [];
    if (dfs2(cp, ep, sp, 0, limit, 6, path)) return path;
    if (nodesUsed > nodesLimit) return null;
  }
  return null;
}
function dfs2(cp, ep, sp, depth, limit, prevFace, path) {
  if (++nodesUsed > nodesLimit) return false;
  const prune = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  if (prune > limit - depth) return false;
  if (depth === limit) return cp === 0 && ep === 0 && sp === 0;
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
  if (++nodesUsed > nodesLimit) return true; // budget out: stop enumerating
  const prune = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice], pruneFlipTwist[flip * 2187 + twist]);
  if (prune > limit - depth) return false;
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
  const lb2 = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  return { cp, ep, sp, lb2 };
}

function solveView(cubie, nodeLimit, ub) {
  nodesUsed = 0;
  nodesLimit = nodeLimit;
  const twist = twistCoord(cubie.co);
  const flip = flipCoord(cubie.eo);
  const slice = sliceCoord(cubie.ep);
  const lb1 = dist1(twist, flip, slice);
  const best = { moves: null, len: ub };
  const path = new Int8Array(17);
  const seen = new Map(); // phase-2 state key -> shortest phase-1 depth evaluated for it
  const cands = [];

  function addCand(p1, d1) {
    if (d1 > 0 && IN_P2[p1[d1 - 1]]) return;
    const ev = evalCandidate(cubie, p1, d1);
    const tot = d1 + ev.lb2;
    if (tot >= best.len) return;
    const key = (ev.cp * 40320 + ev.ep) * 24 + ev.sp;
    const prev = seen.get(key);
    if (prev !== undefined && prev <= d1) return;
    seen.set(key, d1);
    cands.push({ p1, d1, cp: ev.cp, ep: ev.ep, sp: ev.sp, tot });
  }
  function tryCandidate(p1, d1, ev) {
    const maxD2 = best.len === Infinity ? 20 : best.len - d1 - 1;
    if (maxD2 < 0) return;
    const p2 = searchPhase2(ev.cp, ev.ep, ev.sp, maxD2);
    if (p2 !== null) {
      const total = simplify(p1.concat(p2));
      if (total.length < best.len) { best.moves = total; best.len = total.length; }
    }
  }
  // Enumerate one phase-1 depth, trying each candidate in phase 2 at once.
  function enumerateDepth(d1) {
    dfs1(twist, flip, slice, 0, d1, 6, path, (p, d) => {
      if (d > 0 && IN_P2[p[d - 1]]) return false;
      const p1 = Array.from(p.subarray(0, d));
      const ev = evalCandidate(cubie, p1, d);
      if (d + ev.lb2 < best.len) {
        const key = (ev.cp * 40320 + ev.ep) * 24 + ev.sp;
        const prev = seen.get(key);
        if (prev === undefined || prev > d) {
          seen.set(key, d);
          tryCandidate(p1, d, ev);
        }
      }
      return best.len <= 14 || nodesUsed > nodesLimit;
    });
  }

  // A. First solution, to set an upper bound (only when none is known yet).
  if (ub === Infinity) {
    let foundFirst = false;
    for (let d1 = lb1; d1 <= 12 && !foundFirst && best.len > 14; d1++) {
      dfs1(twist, flip, slice, 0, d1, 6, path, (p, d) => {
        const p1 = Array.from(p.subarray(0, d));
        const ev = evalCandidate(cubie, p1, d);
        const before = best.len;
        tryCandidate(p1, d, ev);
        if (best.len < before) { foundFirst = true; return true; }
        return nodesUsed > nodesLimit;
      });
      if (nodesUsed > nodesLimit) break;
    }
  }

  // B. Collect candidates up to depth 11, then solve them cheapest-bound first.
  for (let d1 = lb1; d1 <= 11 && best.len > 14; d1++) {
    dfs1(twist, flip, slice, 0, d1, 6, path, (p, d) => {
      addCand(Array.from(p.subarray(0, d)), d);
      return nodesUsed > nodesLimit;
    });
    if (nodesUsed > nodesLimit) break;
  }
  cands.sort((a, b) => a.tot - b.tot);
  for (const cand of cands) {
    if (best.len <= 14 || nodesUsed > nodesLimit) break;
    if (cand.tot >= best.len) break;
    tryCandidate(cand.p1, cand.d1, cand);
  }

  // C. Depth 12, then deeper phase-1 depths with the remaining budget.
  for (let d1 = 12; d1 <= 16 && best.len > 14 && nodesUsed <= nodesLimit; d1++) {
    if (d1 < lb1) continue;
    enumerateDepth(d1);
  }
  return best;
}

// Plain first-solution search, used only if the improving search somehow found nothing.
function solveFirst(cubie) {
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
      const p2 = searchPhase2(ev.cp, ev.ep, ev.sp, 20);
      if (p2 !== null) { found = simplify(p1.concat(p2)); return true; }
      return false;
    });
  }
  return found;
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

// Node budget per cube view (deterministic; calibrated so 10 cubes stay well inside 60 s).
const VIEW_BUDGET = 14000000;

function solveCube(cubie) {
  if (isSolved(cubie)) return [];
  const best = solveView(cubie, VIEW_BUDGET, Infinity);
  if (best.len > 14) {
    const invBest = solveView(inverseCubie(cubie), VIEW_BUDGET, best.len);
    if (invBest.moves !== null && invBest.len < best.len) {
      best.moves = invertMoves(invBest.moves);
      best.len = invBest.len;
    }
  }
  let moves = best.moves;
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
for (const id of readdirSync(I).sort()) {
  if (!existsSync(join(I, id, 'cube.txt'))) continue;
  const cube = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube);
  if (moves === null) throw new Error(`${id}: no solution found`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
