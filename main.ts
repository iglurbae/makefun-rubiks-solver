// Rubik's Cube solver for make.fun competition rubiks-cube-solver-01-run-20261206.
//
// A two-phase (Kociemba-style) solver written from scratch: cubie model, coordinate move
// tables and BFS pruning tables generated at startup, IDA* search in both phases. Phase 1
// drives corner orientation, edge orientation and the UD-slice edges into the slice; phase 2
// solves the remaining permutation with the 10 slice-preserving moves. The search keeps
// improving on its first solution: it enumerates phase-1 solutions at increasing depths
// (each solved optimally in phase 2), tries the inverse cube as a second view, and keeps the
// shortest total. All budgets are node counts, never the clock, so two runs on the same set
// write the same bytes. Every solution is verified against the cubie model before it is
// written; a plain first-solution search is the fallback if improvement runs out of budget.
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
let twistMove, flipMove, sliceMove, cornerPermMove, udEdgePermMove, slicePermMove;
let pruneTwistSlice, pruneFlipSlice, pruneCornerSlice, pruneEdgeSlice;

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
  pruneCornerSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, cornerPermMove, slicePermMove);
  pruneEdgeSlice = buildPrune(40320, 24, 0, 0, P2_MOVES, udEdgePermMove, slicePermMove);
}

// ---------------------------------------------------------------- search
function oppFace(f) { return f < 3 ? f + 3 : f - 3; }
// Skip a move that repeats the previous face, or that turns the opposite face in the
// non-canonical order (opposite turns commute, so one order is enough).
function moveAllowed(face, prevFace) {
  if (prevFace < 0) return true;
  if (face === prevFace) return false;
  if (face === oppFace(prevFace) && face < prevFace) return false;
  return true;
}

const budget = { used: 0, limit: 0 };
function spend() { budget.used++; return budget.used <= budget.limit; }

// Phase 2: IDA* over the 10 slice-preserving moves. Returns move list or null.
function searchPhase2(cp, ep, sp, maxDepth) {
  const lb = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  for (let limit = lb; limit <= maxDepth; limit++) {
    const path = [];
    if (dfs2(cp, ep, sp, 0, limit, -1, path)) return path.slice();
    if (budget.used > budget.limit) return null;
  }
  return null;
}
function dfs2(cp, ep, sp, depth, limit, prevFace, path) {
  if (!spend()) return false;
  const prune = Math.max(pruneCornerSlice[cp * 24 + sp], pruneEdgeSlice[ep * 24 + sp]);
  if (prune > limit - depth) return false;
  if (depth === limit) return cp === 0 && ep === 0 && sp === 0;
  for (let i = 0; i < 10; i++) {
    const m = P2_MOVES[i];
    const face = (m / 3) | 0;
    if (!moveAllowed(face, prevFace)) continue;
    path.push(m);
    if (dfs2(cornerPermMove[cp * 10 + i], udEdgePermMove[ep * 10 + i], slicePermMove[sp * 10 + i], depth + 1, limit, face, path)) return true;
    path.pop();
    if (budget.used > budget.limit) return false;
  }
  return false;
}

// Phase 1: enumerate solutions of exactly `limit` moves; cb(moves) returns true to stop early.
function searchPhase1(twist, flip, slice, limit, cb) {
  const path = [];
  return dfs1(twist, flip, slice, 0, limit, -1, path, cb);
}
function dfs1(twist, flip, slice, depth, limit, prevFace, path, cb) {
  if (!spend()) return true; // budget out: stop enumerating
  const prune = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice]);
  if (prune > limit - depth) return false;
  if (depth === limit) {
    if (twist === 0 && flip === 0 && slice === SLICE_GOAL) return cb(path.slice());
    return false;
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (!moveAllowed(face, prevFace)) continue;
    path.push(m);
    const stop = dfs1(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depth + 1, limit, face, path, cb);
    path.pop();
    if (stop) return true;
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

function solveView(cubie, nodeLimit, best) {
  budget.used = 0;
  budget.limit = nodeLimit;
  const twist = twistCoord(cubie.co);
  const flip = flipCoord(cubie.eo);
  const slice = sliceCoord(cubie.ep);
  const lb1 = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice]);
  for (let d1 = lb1; d1 <= 12 && d1 < best.len; d1++) {
    searchPhase1(twist, flip, slice, d1, (p1) => {
      const mid = cloneCubie(cubie);
      for (const m of p1) applyMove(mid, m);
      const cp = cornerPermCoord(mid.cp);
      const ep = udEdgePermCoord(mid.ep);
      const sp = slicePermCoord(mid.ep);
      const maxD2 = best.len === Infinity ? 20 : best.len - d1;
      if (maxD2 < 0) return false;
      const p2 = searchPhase2(cp, ep, sp, maxD2);
      if (p2 !== null) {
        const total = simplify(p1.concat(p2));
        if (total.length < best.len) { best.moves = total; best.len = total.length; }
      }
      return best.len <= 14; // 14 or under scores full marks at any par (par >= 14)
    });
    if (best.len <= 14 || budget.used > budget.limit) break;
  }
  return best;
}

// Plain first-solution search, used only if the improving search somehow found nothing.
function solveFirst(cubie) {
  budget.used = 0;
  budget.limit = 200000000;
  const twist = twistCoord(cubie.co);
  const flip = flipCoord(cubie.eo);
  const slice = sliceCoord(cubie.ep);
  const lb1 = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice]);
  let found = null;
  for (let d1 = lb1; d1 <= 12 && found === null; d1++) {
    searchPhase1(twist, flip, slice, d1, (p1) => {
      const mid = cloneCubie(cubie);
      for (const m of p1) applyMove(mid, m);
      const p2 = searchPhase2(cornerPermCoord(mid.cp), udEdgePermCoord(mid.ep), slicePermCoord(mid.ep), 20);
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
const VIEW_BUDGET = 12000000;

function solveCube(cubie) {
  if (isSolved(cubie)) return [];
  const best = { moves: null, len: Infinity };
  solveView(cubie, VIEW_BUDGET, best);
  if (best.len > 14) {
    const invBest = { moves: null, len: best.len };
    solveView(inverseCubie(cubie), VIEW_BUDGET, invBest);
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
