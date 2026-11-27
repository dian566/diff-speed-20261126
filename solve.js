// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// It returns exactly the patch makefun-diff returns for every input: the same
// lines, the same Myers search (common prefix, then common suffix, then the
// greedy search that keeps, on each diagonal, the path furthest into the old
// text and takes the deletion when a deletion and an insertion reach one
// point), and the same hunks. Only the work is different:
//
//   - every line is interned to a small integer once, so the search compares
//     integers instead of strings;
//   - the search keeps its V arrays in Int32Arrays and stores one row per
//     depth (the trace), so backtracking the exact script needs no second
//     pass and no per-step object;
//   - the two arrays carry a sentinel past their end (a different one each),
//     so the snake needs no bounds test: it stops exactly where the texts
//     end or the lines differ;
//   - only the diagonal k = N - M can reach both ends, so the finish test is
//     a single comparison instead of one per diagonal.
//
// Nothing is cached between calls: run() answers each case alone.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A diagonal no path reaches at some depth. */
const NEG = -1000000000;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Push a run onto segments emitted backwards, merging with its neighbour when the kind matches. */
function pushSeg(segs, kind, count) {
  const last = segs[segs.length - 1];
  if (last !== undefined && last.kind === kind) last.count += count;
  else segs.push({ kind, count });
}

/**
 * The edit runs of the middle slices a[0..N) into b[0..M), as [{ kind, count }]
 * in order. a and b are Int32Arrays whose entry past the end is a sentinel
 * (-1 and -2): the snake stops there exactly as it stops at a differing line.
 */
function editRuns(a, b, N, M) {
  const kEnd = N - M;
  const trace = [];
  // Depth 0: the snake from the first lines, diagonal 0.
  let prev = new Int32Array(1);
  let x = 0;
  while (a[x] === b[x]) x++;
  prev[0] = x;
  trace.push(prev);
  let D = 0;
  let found = x === N && x === M;
  // Depth d: for each diagonal, the furthest point a path of d edits reaches,
  // from the (d - 1) row's diagonals beside it, the deletion when both reach
  // one point, then the snake over every line equal in both.
  for (let d = 1; !found && d <= N + M; d++) {
    const cur = new Int32Array(2 * d + 1);
    const idxEnd = kEnd + d;
    for (let idx = 0; idx <= 2 * d; idx++) {
      const k = idx - d;
      const prevDel = idx >= 2 ? prev[idx - 2] : NEG;
      const prevIns = idx <= 2 * d - 2 ? prev[idx] : NEG;
      const canDel = prevDel !== NEG && prevDel < N;
      const canIns = prevIns !== NEG && prevIns - (k + 1) < M;
      let nx;
      if (canDel && canIns) nx = prevDel + 1 >= prevIns ? prevDel + 1 : prevIns;
      else if (canDel) nx = prevDel + 1;
      else if (canIns) nx = prevIns;
      else {
        cur[idx] = NEG;
        continue;
      }
      let y = nx - k;
      while (a[nx] === b[y]) {
        nx++;
        y++;
      }
      cur[idx] = nx;
      if (idx === idxEnd && nx === N) {
        found = true;
        D = d;
        prev = cur;
        trace.push(cur);
        break;
      }
    }
    if (!found) {
      prev = cur;
      trace.push(cur);
    }
  }
  if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack the exact script from the trace: at each depth the same
  // comparison on the row below decides whether the step was a deletion or
  // an insertion, and the lines between that step and the stored point are
  // the snake, all kept.
  const segs = [];
  let cx = N;
  let cy = M;
  let ck = kEnd;
  for (let d = D; d >= 1; d--) {
    const rowPrev = trace[d - 1];
    const delIdx = ck - 1 + (d - 1);
    const insIdx = ck + 1 + (d - 1);
    const prevDel = Math.abs(ck - 1) <= d - 1 ? rowPrev[delIdx] : NEG;
    const prevIns = Math.abs(ck + 1) <= d - 1 ? rowPrev[insIdx] : NEG;
    const canDel = prevDel !== NEG && prevDel < N;
    const canIns = prevIns !== NEG && prevIns - (ck + 1) < M;
    const isDel = canDel && canIns ? prevDel + 1 >= prevIns : canDel;
    const xe = isDel ? prevDel + 1 : prevIns;
    const keep = cx - xe;
    if (keep > 0) pushSeg(segs, KEEP, keep);
    pushSeg(segs, isDel ? DELETE : INSERT, 1);
    if (isDel) {
      cx = prevDel;
      cy = prevDel - (ck - 1);
      ck = ck - 1;
    } else {
      cx = prevIns;
      cy = prevIns - (ck + 1);
      ck = ck + 1;
    }
  }
  if (cx > 0) pushSeg(segs, KEEP, cx);
  segs.reverse();
  return segs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // Intern every line to an integer both texts share, so the search compares
  // integers; the two arrays end in a sentinel each, distinct from each other
  // and from every real id.
  const ids = new Map();
  const A = new Int32Array(n + 1);
  const B = new Int32Array(m + 1);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) {
      id = nextId++;
      ids.set(a[i], id);
    }
    A[i] = id;
  }
  for (let j = 0; j < m; j++) {
    let id = ids.get(b[j]);
    if (id === undefined) {
      id = nextId++;
      ids.set(b[j], id);
    }
    B[j] = id;
  }
  A[n] = -1;
  B[m] = -2;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  const amid = new Int32Array(N + 1);
  const bmid = new Int32Array(M + 1);
  amid.set(A.subarray(prefix, prefix + N));
  bmid.set(B.subarray(prefix, prefix + M));
  amid[N] = -1;
  bmid[M] = -2;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(amid, bmid, N, M));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
