// Rubik's cube solver: Herbert Kociemba's two-phase algorithm, written from scratch.
// Reads /input/<id>/cube.txt (54-letter facelet strings) and writes
// /output/<id>/solution.txt for each instance. One run answers the whole set.
// The search is budgeted by node count, never by the wall clock, so two runs
// write the same bytes. Lookup tables (generated at build time by the author's
// own generator from the cube's geometry) live beside this file.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const FACES = 'URFDLB';
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------------------
// Lookup tables (binary, little-endian).
// ---------------------------------------------------------------------------
function loadU16(name, count) {
  const u8 = Uint8Array.from(readFileSync(join(HERE, name)));
  return new Uint16Array(u8.buffer, 0, count);
}
function loadU8(name, count) {
  return Uint8Array.from(readFileSync(join(HERE, name))).slice(0, count);
}
const twistMove = loadU16('twistMove.bin', 2187 * 18);
const flipMove = loadU16('flipMove.bin', 2048 * 18);
const sliceComboMove = loadU16('sliceComboMove.bin', 495 * 18);
const twistPrun = loadU8('twistPrun.bin', 2187);
const flipPrun = loadU8('flipPrun.bin', 2048);
const sliceComboPrun = loadU8('sliceComboPrun.bin', 495);
const slicePermPrun = loadU8('slicePermPrun.bin', 24);
const cornerPrun = loadU8('cornerPrun.bin', 40320);
const edgePrun = loadU8('edgePrun.bin', 40320);
const p2moves = loadU8('p2moves.bin', 160); // 10 phase-2 moves x (8 corner + 8 edge) bytes
const { CORNER_FACELET, EDGE_FACELET, CORNER_COLOR, EDGE_COLOR } = JSON.parse(readFileSync(join(HERE, 'cubie.json'), 'utf8'));

// Phase-2 moves (the only turns that stay inside the phase-2 subgroup):
// U U2 U' D D2 D' R2 L2 F2 B2, as move numbers.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = P2.map((m) => (m / 3) | 0);
// Opposite-face pairs, for the canonical move-order pruning (U<->D, R<->L, F<->B).
const OPP = [3, 4, 5, 0, 1, 2];

// ---------------------------------------------------------------------------
// Facelet string -> cubie form.
// ---------------------------------------------------------------------------
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Kociemba coordinates.
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function permToIndex(p) {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function binom(n, k) {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
function coordsOf(c) {
  let twist = 0;
  for (let i = 0; i < 7; i++) twist = twist * 3 + c.co[i];
  let flip = 0;
  for (let i = 0; i < 11; i++) flip = flip * 2 + c.eo[i];
  const pos = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let combo = 0;
  for (let k = 0; k < 4; k++) {
    const start = k === 0 ? 0 : pos[k - 1] + 1;
    for (let v = start; v < pos[k]; v++) combo += binom(11 - v, 3 - k);
  }
  // Combination index 0 is the solved set {8,9,10,11} (the lexicographic rank
  // gives it 494, so invert it).
  const sliceCombo = 494 - combo;
  // Permutation of the 4 slice edges at positions 8..11 (0 when home); only
  // meaningful once the slice edges are in the slice (sliceCombo 0).
  const slicePerm = sliceCombo === 0 ? permToIndex([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8]) : 0;
  const cornerPerm = permToIndex(c.cp);
  const edgePerm = permToIndex(c.ep.slice(0, 8));
  return { twist, flip, sliceCombo, slicePerm, cornerPerm, edgePerm };
}

// Phase-1 heuristic: distance to the phase-2 subgroup (slice edges in the
// slice, any order).
function h1(twist, flip, sliceCombo) {
  const a = twistPrun[twist], b = flipPrun[flip], c = sliceComboPrun[sliceCombo];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}
// Phase-2 heuristic: distance to solved inside the subgroup.
function h2(cornerPerm, edgePerm, slicePerm) {
  const a = cornerPrun[cornerPerm], b = edgePrun[edgePerm], c = slicePermPrun[slicePerm];
  const m = a > b ? a : b;
  return m > c ? m : c;
}

// ---------------------------------------------------------------------------
// Search. Budgeted by node count, never by the wall clock, so two runs agree.
// ---------------------------------------------------------------------------
const movesBin = loadU8('moves.bin', 720);
// Slice-edge permutation of each phase-2 move (positions 8..11, as 0..3).
const P2_SLICE = P2.map((m) => {
  const b = m * 40 + 16;
  return [movesBin[b + 8] - 8, movesBin[b + 9] - 8, movesBin[b + 10] - 8, movesBin[b + 11] - 8];
});
let nodes = 0;
let nodes1 = 0; // phase-1 nodes
let nodes2 = 0; // phase-2 nodes
let NODE_LIMIT = 30000000; // per cube; tuned on the practice set
let stopAll = false;
// Shared path buffers for the depth-first searches (avoids push/pop on a JS
// array at every node); solutions are copied out of them when found. Phase 1
// and phase 2 use separate buffers because phase 2 runs while phase 1's path
// is still live on the stack.
const PATH1 = new Uint8Array(32);
const PATH2 = new Uint8Array(32);

// Phase-2 permutation-index move tables, built once at startup so the
// phase-2 search updates indices by table lookup instead of recomputing the
// Lehmer code (permToIndex) at every node. corner/edge: 40320 x 10 moves;
// slice: 24 x 10 moves.
function buildP2IndexMoves() {
  const corner = new Uint16Array(40320 * 10);
  const edge = new Uint16Array(40320 * 10);
  const slice = new Uint8Array(24 * 10);
  const tmp = new Array(8);
  for (let idx = 0; idx < 40320; idx++) {
    // Decode idx to a permutation of 0..7.
    let x = idx;
    const used = new Array(8).fill(false);
    for (let i = 0; i < 8; i++) {
      const f = FACT[7 - i];
      let c = (x / f) | 0;
      x -= c * f;
      let v = -1;
      for (let u = 0; u < 8; u++) if (!used[u]) { if (c === 0) { v = u; break; } c--; }
      tmp[i] = v; used[v] = true;
    }
    for (let k = 0; k < 10; k++) {
      const off = k * 16;
      const ncp = new Array(8), nep = new Array(8);
      for (let t = 0; t < 8; t++) { ncp[t] = tmp[p2moves[off + t]]; nep[t] = tmp[p2moves[off + 8 + t]]; }
      corner[idx * 10 + k] = permToIndex(ncp);
      edge[idx * 10 + k] = permToIndex(nep);
    }
  }
  for (let idx = 0; idx < 24; idx++) {
    // Decode idx to a permutation of 0..3.
    let x = idx;
    const used = new Array(4).fill(false);
    const p = new Array(4);
    for (let i = 0; i < 4; i++) {
      const f = FACT[3 - i];
      let c = (x / f) | 0;
      x -= c * f;
      let v = -1;
      for (let u = 0; u < 4; u++) if (!used[u]) { if (c === 0) { v = u; break; } c--; }
      p[i] = v; used[v] = true;
    }
    for (let k = 0; k < 10; k++) {
      const np = new Array(4);
      for (let t = 0; t < 4; t++) np[t] = p[P2_SLICE[k][t]];
      slice[idx * 10 + k] = permToIndex(np);
    }
  }
  return { corner, edge, slice };
}
const P2IDX = buildP2IndexMoves();
function applyMoves(c, moves) {
  let cp = c.cp.slice(), co = c.co.slice(), ep = c.ep.slice(), eo = c.eo.slice();
  for (const m of moves) {
    const b = m * 40;
    const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
    for (let t = 0; t < 8; t++) { const f = movesBin[b + t]; ncp[t] = cp[f]; nco[t] = (co[f] + movesBin[b + 8 + t]) % 3; }
    for (let t = 0; t < 12; t++) { const f = movesBin[b + 16 + t]; nep[t] = ep[f]; neo[t] = (eo[f] + movesBin[b + 28 + t]) % 2; }
    cp = ncp; co = nco; ep = nep; eo = neo;
  }
  return { cp, co, ep, eo };
}

// Phase 2: depth-first search inside the subgroup. cpIdx/epIdx/slIdx are
// permutation indices (corners, UD edges, slice edges), updated by table
// lookup so no Lehmer code is recomputed per node.
function dfs2(cpIdx, epIdx, slIdx, depth, maxDepth, lastFace) {
  nodes++; nodes2++;
  if (nodes >= NODE_LIMIT) { stopAll = true; return false; }
  const h = h2(cpIdx, epIdx, slIdx);
  if (h === 0) return true;
  if (depth + h > maxDepth) return false;
  for (let k = 0; k < 10; k++) {
    const face = P2_FACE[k];
    if (face === lastFace) continue;
    if (lastFace >= 0 && OPP[face] === lastFace && face < lastFace) continue;
    PATH2[depth] = P2[k];
    if (dfs2(P2IDX.corner[cpIdx * 10 + k], P2IDX.edge[epIdx * 10 + k], P2IDX.slice[slIdx * 10 + k], depth + 1, maxDepth, face)) return true;
    if (stopAll) return false;
  }
  return false;
}

// Shortest phase-2 solution of length <= maxDepth, or null. lastFace is the
// face of the last phase-1 move: phase 2 must not start with the same face,
// or the two would merge into one move and the total would be overstated.
function solvePhase2(cpIdx, epIdx, slIdx, maxDepth, lastFace) {
  const h0 = h2(cpIdx, epIdx, slIdx);
  if (h0 === 0) return [];
  for (let d = h0; d <= maxDepth; d++) {
    if (dfs2(cpIdx, epIdx, slIdx, 0, d, lastFace)) return Array.from(PATH2.slice(0, d));
    if (stopAll) return null;
  }
  return null;
}

// Phase 1: depth-first search over (twist, flip, sliceCombo). Calls onSol with
// each solution found (as a move list); onSol returns true to stop the search.
function dfs1(twist, flip, sliceCombo, depth, maxDepth, lastFace, onSol) {
  nodes++; nodes1++;
  if (nodes >= NODE_LIMIT) { stopAll = true; return true; }
  // Inline h1: max of the three pruning values.
  let h = twistPrun[twist];
  const hb = flipPrun[flip]; if (hb > h) h = hb;
  const hc = sliceComboPrun[sliceCombo]; if (hc > h) h = hc;
  if (h === 0) return onSol(Array.from(PATH1.slice(0, depth)));
  if (depth + h > maxDepth) return false;
  const tBase = twist * 18, fBase = flip * 18, sBase = sliceCombo * 18;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (lastFace >= 0 && OPP[face] === lastFace && face < lastFace) continue;
    PATH1[depth] = m;
    if (dfs1(twistMove[tBase + m], flipMove[fBase + m], sliceComboMove[sBase + m], depth + 1, maxDepth, face, onSol)) return true;
    if (stopAll) return true;
  }
  return false;
}

// Collect up to `want` phase-1 solutions of length <= maxDepth, in DFS order.
// (No iterative deepening: proving that no shorter phase-1 solution exists is
// far more expensive than finding good solutions, and the total length is what
// the score counts.)
function collectPhase1(twist, flip, sliceCombo, maxDepth, want, onSol) {
  let count = 0;
  const wrapped = (p1) => {
    count++;
    return onSol(p1) || count >= want;
  };
  dfs1(twist, flip, sliceCombo, 0, maxDepth, -1, wrapped);
  return count;
}

// Solve one cube. Collects phase-1 solutions in DFS order and, for each, the
// shortest phase-2 completion, keeping the best total. Always returns a valid
// solution.
function solveCube(cube) {
  const coords = coordsOf(cube);
  if (process.env.DEBUG) console.error('coords', JSON.stringify(coords));
  if (coords.twist === 0 && coords.flip === 0 && coords.sliceCombo === 0 && coords.slicePerm === 0 && coords.cornerPerm === 0 && coords.edgePerm === 0) return [];
  let best = null;
  const consider = (p1) => {
    if (stopAll) return true;
    const cap = best ? best.length - 1 : 30;
    const lim = Math.min(cap - p1.length, 18);
    if (lim < 0) return false;
    const mid = applyMoves(cube, p1);
    const lastFace = p1.length ? (p1[p1.length - 1] / 3) | 0 : -1;
    const p2 = solvePhase2(permToIndex(mid.cp), permToIndex(mid.ep.slice(0, 8)), permToIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8]), lim, lastFace);
    if (p2) {
      const total = p1.concat(p2);
      if (!best || total.length < best.length) best = total;
    }
    return false;
  };
  // Iterative deepening phase 1: shortest phase-1 solutions first, so the
  // totals stay short.
  const h1root = h1(coords.twist, coords.flip, coords.sliceCombo);
  for (let d = h1root; d <= 12 && !stopAll; d++) {
    collectPhase1(coords.twist, coords.flip, coords.sliceCombo, d, 50, consider);
    if (process.env.DEBUG) console.error('depth', d, 'nodes', nodes, 'p1', nodes1, 'p2', nodes2, 'best', best ? best.length : null);
    // Stop once the total is already good: deeper phase-1 work rarely pays.
    if (best && best.length <= 18) break;
    if (best && best.length <= d + 8) break;
  }
  if (!best) {
    // Fallback: the minimal phase-1 depth is high, so iterative deepening
    // spent its budget proving shorter depths impossible. Reset the budget
    // and take the first phase-1 solution at depth 12 (solutions are
    // plentiful there) with its shortest phase-2 completion.
    nodes = 0; stopAll = false;
    let got = null;
    collectPhase1(coords.twist, coords.flip, coords.sliceCombo, 12, 1, (p) => { got = p; return true; });
    if (process.env.DEBUG) console.error('fallback nodes', nodes, 'got', got ? got.length : null);
    if (got) {
      const mid = applyMoves(cube, got);
      const lastFace = got.length ? (got[got.length - 1] / 3) | 0 : -1;
      const p2 = solvePhase2(permToIndex(mid.cp), permToIndex(mid.ep.slice(0, 8)), permToIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8]), 18, lastFace);
      if (p2) best = got.concat(p2);
    }
  }
  if (!best) throw new Error('no solution found (this should not happen)');
  return best;
}

// ---------------------------------------------------------------------------
// Main: one run answers every instance in the input directory.
// ---------------------------------------------------------------------------
function main() {
  const ids = readdirSync(INPUT).filter((d) => /^i\d{3}$/.test(d)).sort();
  for (const id of ids) {
    const s = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(s);
    if (!cube) throw new Error(id + '/cube.txt names no cube');
    nodes = 0;
    stopAll = false;
    const moves = solveCube(cube);
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}
main();
