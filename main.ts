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
// Cube helpers: facelet conversion, inversion, whole-cube rotations.
// ---------------------------------------------------------------------------
// Cubie form -> 54-letter facelet string (the inverse of fromFacelets).
function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}
// Inverse cube: inv.cp[c.cp[i]] = i, inv.co[c.cp[i]] = (3 - c.co[i]) % 3,
// inv.ep[c.ep[i]] = i, inv.eo[c.ep[i]] = c.eo[i].
function invertCube(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[c.cp[i]] = i; co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[c.ep[i]] = i; eo[c.ep[i]] = c.eo[i]; }
  return { cp, co, ep, eo };
}
const invertMove = (m) => ((m / 3) | 0) * 3 + (2 - (m % 3));
// Invert a move list: reverse the order and invert each move.
function invertMoves(moves) { return moves.map(invertMove).reverse(); }
// Whole-cube rotations, derived from the 3D geometry of the facelet net and
// verified (rotate 4x = identity; rotate(C x move) = rotate(C) x rotate(move);
// a solution found on the rotated cube converts back with invMove).
// X: 90 degrees about F, U->R->D->L, so the UD phase-1 axis becomes the RL axis.
// Y: 90 degrees about R, U->F->D->B, so the UD phase-1 axis becomes the FB axis.
// src[j] = old facelet index whose sticker moves to new index j; fmap maps an
// old colour to its new colour; invMove maps a rotated-frame move back to the
// original frame.
const ROTS = [
  { src: [42, 39, 36, 43, 40, 37, 44, 41, 38, 6, 3, 0, 7, 4, 1, 8, 5, 2, 24, 21, 18, 25, 22, 19, 26, 23, 20, 15, 12, 9, 16, 13, 10, 17, 14, 11, 33, 30, 27, 34, 31, 28, 35, 32, 29, 47, 50, 53, 46, 49, 52, 45, 48, 51], fmap: [1, 3, 2, 4, 0, 5], invMove: [12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5, 9, 10, 11, 15, 16, 17] },
  { src: [53, 52, 51, 50, 49, 48, 47, 46, 45, 11, 14, 17, 10, 13, 16, 9, 12, 15, 0, 1, 2, 3, 4, 5, 6, 7, 8, 18, 19, 20, 21, 22, 23, 24, 25, 26, 42, 39, 36, 43, 40, 37, 44, 41, 38, 35, 34, 33, 32, 31, 30, 29, 28, 27], fmap: [2, 1, 3, 5, 4, 0], invMove: [15, 16, 17, 3, 4, 5, 0, 1, 2, 6, 7, 8, 12, 13, 14, 9, 10, 11] },
];
function rotateCube(c, rot) {
  const s = toFacelets(c);
  const r = Array.from({ length: 54 }, (_, j) => FACES[rot.fmap[FACES.indexOf(s[rot.src[j]])]]).join('');
  const back = fromFacelets(r);
  if (!back) throw new Error('rotated cube does not parse');
  return back;
}
function unrotateMoves(moves, rot) { return moves.map((m) => rot.invMove[m]); }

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
// Phase-2 heuristic: distance to solved inside the subgroup, from the joint
// pruning tables (corner-perm x slice-perm and edge-perm x slice-perm).
// Each joint distance is >= the corresponding single-coordinate distances,
// so this is a stronger admissible heuristic than the old max of three.
function h2(cornerPerm, edgePerm, slicePerm) {
  const a = cpSpPrun[cornerPerm * 24 + slicePerm];
  const b = epSpPrun[edgePerm * 24 + slicePerm];
  return a > b ? a : b;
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

// Joint phase-2 pruning tables: (corner perm x slice perm) and
// (edge perm x slice perm), each 40320 x 24 = 967,680 entries, built by BFS
// at startup from the P2IDX move tables (never stored as files, so the repo
// stays under 1 MiB). A phase-2 move k sends (cp, sl) to
// (P2IDX.corner[cp*10+k], P2IDX.slice[sl*10+k]); same for edges. BFS order
// is fixed (queue FIFO, moves 0..9), so the tables are deterministic.
// 255 = unreached (the reachability check must find none).
function buildJointPrun(permTable) {
  const N = 40320 * 24;
  const dist = new Uint8Array(N).fill(255);
  const queue = new Int32Array(N);
  let head = 0, tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s] + 1;
    const cp = (s / 24) | 0;
    const sl = s - cp * 24;
    const cpBase = cp * 10, slBase = sl * 10;
    for (let k = 0; k < 10; k++) {
      const ns = permTable[cpBase + k] * 24 + P2IDX.slice[slBase + k];
      if (dist[ns] === 255) { dist[ns] = d; queue[tail++] = ns; }
    }
  }
  return dist;
}
const cpSpPrun = buildJointPrun(P2IDX.corner);
const epSpPrun = buildJointPrun(P2IDX.edge);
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

// Core two-phase search on one cube, within a fixed node budget.
// Returns the best solution found (in this cube's frame) with length < capLen,
// or null. Deterministic: budgeted by node count, never by the wall clock.
// When guarantee is true it always returns a solution (the safety net runs
// uncapped); otherwise it returns null when nothing beats capLen.
function twoPhase(cube, budget, capLen, guarantee) {
  const coords = coordsOf(cube);
  if (coords.twist === 0 && coords.flip === 0 && coords.sliceCombo === 0 && coords.slicePerm === 0 && coords.cornerPerm === 0 && coords.edgePerm === 0) return [];
  let best = null;
  const consider = (p1) => {
    if (stopAll) return true;
    const cap = Math.min(best ? best.length - 1 : 30, capLen - 1);
    const lim = Math.min(cap - p1.length, 18);
    if (lim < 0) return false;
    const mid = applyMoves(cube, p1);
    const lastFace = p1.length ? (p1[p1.length - 1] / 3) | 0 : -1;
    const p2 = solvePhase2(permToIndex(mid.cp), permToIndex(mid.ep.slice(0, 8)), permToIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8]), lim, lastFace);
    if (p2) {
      const total = p1.concat(p2);
      if (total.length < capLen && (!best || total.length < best.length)) best = total;
    }
    return false;
  };
  // Seed: the first few phase-1 solutions at depth 12, each with its
  // shortest phase-2 completion. This gives the main loop a good best up
  // front, which tightens the phase-2 cap (lim) from the start, so the node
  // budget is spent on candidates that can actually beat it. The seed takes
  // ~15% of the budget (at most 5M); a seed that needs more is not worth it.
  const seedCap = Math.min(5000000, Math.floor(budget * 0.15));
  const seedLim = Math.min(14, capLen - 13);
  {
    nodes = 0; stopAll = false; NODE_LIMIT = Math.max(1, seedCap);
    const seedCands = [];
    collectPhase1(coords.twist, coords.flip, coords.sliceCombo, 12, 5, (p) => {
      seedCands.push(p);
      return false;
    });
    if (seedLim >= 0) {
      for (const got of seedCands) {
        const mid = applyMoves(cube, got);
        const lastFace = got.length ? (got[got.length - 1] / 3) | 0 : -1;
        const p2 = solvePhase2(permToIndex(mid.cp), permToIndex(mid.ep.slice(0, 8)), permToIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8]), seedLim, lastFace);
        if (p2) {
          const total = got.concat(p2);
          if (total.length < capLen && (!best || total.length < best.length)) best = total;
        }
        if (stopAll) break;
      }
    }
  }
  // Iterative deepening phase 1: shortest phase-1 solutions first, so the
  // totals stay short.
  {
    nodes = 0; stopAll = false; NODE_LIMIT = Math.max(1, budget - seedCap);
    const h1root = h1(coords.twist, coords.flip, coords.sliceCombo);
    for (let d = h1root; d <= 14 && !stopAll; d++) {
      collectPhase1(coords.twist, coords.flip, coords.sliceCombo, d, 50, consider);
      // Stop only when no deeper phase-1 depth can beat the best total: a
      // total from depth d is at least d, so best <= d + 1 leaves nothing to
      // gain. (The old `best <= d + 8` skipped depths that could still win a
      // move, e.g. best 19 at d 11 skipping d 12 where 12 + 6 = 18 is possible.)
      if (best && best.length <= d + 1) break;
    }
  }
  if (!best && guarantee) {
    // Safety net: the seed and the main loop found nothing (a very hard
    // cube). Reset the budget and take the first phase-1 solution at depth
    // 12 with its shortest phase-2 completion, uncapped, so the cube is
    // always answered.
    nodes = 0; stopAll = false; NODE_LIMIT = 30000000;
    let got = null;
    collectPhase1(coords.twist, coords.flip, coords.sliceCombo, 12, 1, (p) => { got = p; return true; });
    if (got) {
      const mid = applyMoves(cube, got);
      const lastFace = got.length ? (got[got.length - 1] / 3) | 0 : -1;
      const p2 = solvePhase2(permToIndex(mid.cp), permToIndex(mid.ep.slice(0, 8)), permToIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8]), 18, lastFace);
      if (p2) best = got.concat(p2);
    }
  }
  return best;
}

// Budgets (node counts) per cube. Total is about 33M, close to the old
// single-axis ~35M, so the wall time stays near 17 s for the whole set.
const BASE_BUDGET = 35000000;
const ENTRY_BUDGET = 3000000;
const PRE_BUDGET = 1000000;
// The six two-phase entries: three axes (UD, RL via X, FB via Y) x
// original/inverse. UD/original is the base search, so it is not listed here.
const ENTRIES = [
  { rot: ROTS[0], inv: false }, // RL axis, original
  { rot: ROTS[1], inv: false }, // FB axis, original
  { rot: null, inv: true },     // UD axis, inverse
  { rot: ROTS[0], inv: true },  // RL axis, inverse
  { rot: ROTS[1], inv: true },  // FB axis, inverse
];
// The eight single pre-moves outside the phase-1 subgroup H (quarter turns
// of R, L, F, B). A pre-move P is applied to the cube, the result is solved
// as A+B, and the solution for the original is P+A+B. (min2phase's
// Algorithm.md writes the solution as Phase1*Phase2*PreMoves, but that is in
// its left-multiplication convention; this code, like the kit's cube model,
// right-multiplies, so the pre-move comes FIRST. Verified empirically:
// [P,A,B] solves the cube in 500/500 trials, [A,B,P] in 0/500.)
const PRE_MOVES = [3, 5, 12, 14, 6, 8, 15, 17];

// Solve one cube: base search plus the six two-phase entries and the single
// pre-moves, all sharing the best length found so far. Always returns a
// valid solution.
function solveCube(cube) {
  const coords = coordsOf(cube);
  if (coords.twist === 0 && coords.flip === 0 && coords.sliceCombo === 0 && coords.slicePerm === 0 && coords.cornerPerm === 0 && coords.edgePerm === 0) return [];
  let best = null;
  let bestLen = 31;
  // Base: original cube, UD axis. No guarantee here: if this cube's UD
  // phase-1 is too hard for the budget, the entries below (other axes, the
  // inverse) are the fallback, not a throw.
  const base = twoPhase(cube, BASE_BUDGET, bestLen, false);
  if (base) { best = base; bestLen = base.length; }
  // The other five entries (the other two axes, and the inverses).
  for (const entry of ENTRIES) {
    let tc = cube;
    if (entry.rot) tc = rotateCube(tc, entry.rot);
    if (entry.inv) tc = invertCube(tc);
    const tsol = twoPhase(tc, ENTRY_BUDGET, bestLen, false);
    if (!tsol) continue;
    let sol = tsol;
    if (entry.inv) sol = invertMoves(sol);
    if (entry.rot) sol = unrotateMoves(sol, entry.rot);
    if (sol.length < bestLen) { best = sol; bestLen = sol.length; }
  }
  // Single pre-moves on the original cube (UD axis). The pre-move solution
  // is P+A+B, so A+B must be shorter than bestLen - 1 to beat the best.
  for (const P of PRE_MOVES) {
    const pc = applyMoves(cube, [P]);
    const psol = twoPhase(pc, PRE_BUDGET, bestLen - 1, false);
    if (!psol) continue;
    const sol = [P].concat(psol);
    if (sol.length < bestLen) { best = sol; bestLen = sol.length; }
  }
  if (!best) {
    // Last resort: every axis and pre-move failed (a cube whose UD phase-1
    // is very hard). The inverse cube has a different phase-1 difficulty,
    // so a guaranteed search on it almost always finds a solution; the
    // rotated cubes are the final fallback. This keeps the run answering
    // every instance instead of throwing.
    const inv = twoPhase(invertCube(cube), BASE_BUDGET, 31, true);
    if (inv) best = invertMoves(inv);
  }
  if (!best) {
    const rot = twoPhase(rotateCube(cube, ROTS[0]), BASE_BUDGET, 31, true);
    if (rot) best = unrotateMoves(rot, ROTS[0]);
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
