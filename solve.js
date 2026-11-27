// Fast drop-in for makefun-diff 1.0.0: the same patch, computed with a
// typed-array Myers trace instead of one heap object per search step.
//
// The rule, in prose: cut each text into lines after every "\n" (a "\r" is
// part of its line; a last line without "\n" is a line too). Keep the longest
// common prefix of lines, then the longest common suffix of what is left.
// Between them run Myers's greedy search: for d = 0, 1, 2, ... edits and each
// diagonal k = x - y from -d to d in steps of 2, the furthest point a path of
// d edits reaches on k is one old line past the furthest (d-1)-point on
// diagonal k - 1 (a deletion) or one new line past the furthest (d-1)-point
// on diagonal k + 1 (an insertion), whichever lies further into the old
// text, the deletion when both reach the same point; a move past the end of
// either text is no candidate, no edge diagonal is pruned, and from that
// point the path follows every run of lines equal in both as far as it goes.
// The first path to reach the ends of both texts is the edit script.
// The patch is written from that script with 3 kept lines of context around
// each change run, runs at most 6 kept lines apart sharing a hunk, deletions
// before insertions in each run, and a "%" line after a line that ends its
// text with no newline. Identical texts are the first line alone.
//
// This module keeps the search's V table in one flat Int32Array (one row per
// d, row d holding the furthest old-line count reached on each diagonal) and
// walks it back to rebuild the script, so no per-step object is ever made.
// Lines are interned to integer ids once per case, so every comparison in
// the search is an integer comparison on typed arrays.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Op codes used while rebuilding the edit script. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx < 0) {
      if (start < text.length) lines.push(text.slice(start));
      return lines;
    }
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
}

/** Intern a text's lines to integer ids, shared with the other text's map so equal lines share an id. */
function intern(lines, ids) {
  const out = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    out[i] = id;
  }
  return out;
}

/**
 * Flat V trace: row d starts at (d * (d + 1)) / 2 and holds d + 1 entries,
 * entry j the furthest old-line count reached on diagonal k = 2j - d, or -1
 * where no path of d edits reaches that diagonal. Grows as the search
 * deepens and is reused across cases; only rows the current case wrote are
 * ever read back.
 */
let trace = new Int32Array(1 << 20);
function traceRoom(n) {
  if (trace.length >= n) return;
  let size = trace.length;
  while (size < n) size *= 2;
  const next = new Int32Array(size);
  next.set(trace);
  trace = next;
}

/** The runs of the edit script of a into b, two Int32Arrays of line ids: [{ kind, count }], in order. */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  // d = 0: the snake from the first lines.
  let x = 0;
  const lim0 = Math.min(N, M);
  while (x < lim0 && a[x] === b[x]) x++;
  trace[0] = x;
  if (x >= N && x >= M) return rebuild(0, 0, a, b);
  for (let d = 1; d <= N + M; d++) {
    traceRoom(((d + 1) * (d + 2)) >> 1);
    const T = trace;
    const off = (d * (d + 1)) >> 1;
    const prevOff = ((d - 1) * d) >> 1;
    // prev[j - 1] carried from the previous j, so each previous-row entry is read once.
    let rmPrev = -1;
    for (let j = 0; j <= d; j++) {
      const k = 2 * j - d;
      // The (d-1)-points on the neighbouring diagonals: k - 1 sits at j - 1
      // of the previous row (carried), k + 1 at j.
      const rm = rmPrev;
      const ad = j < d ? T[prevOff + j] : -1;
      rmPrev = ad;
      // A deletion needs an old line left; an insertion needs a new one.
      const canRm = rm >= 0 && rm < N;
      const canAd = ad >= 0 && ad - k - 1 < M;
      if (!canRm && !canAd) {
        T[off + j] = -1;
        continue;
      }
      // Further into the old text wins; the deletion wins a tie.
      let v;
      if (canAd && (!canRm || ad > rm + 1)) v = ad;
      else v = rm + 1;
      // The snake: every run of lines equal in both, as far as it goes.
      // Along a diagonal y = x - k, so the snake ends at min(N, M + k).
      let xx = v;
      const lim = N < M + k ? N : M + k;
      while (xx < lim && a[xx] === b[xx - k]) xx++;
      T[off + j] = xx;
      if (xx >= N && xx - k >= M) return rebuild(d, k, a, b);
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/** Rebuild the edit script from the trace, walking back from (d, k). */
function rebuild(dEnd, kEnd, a, b) {
  const N = a.length;
  const M = b.length;
  // [kind, count] pairs in reverse order.
  const ops = [];
  let k = kEnd;
  let x = trace[((dEnd * (dEnd + 1)) >> 1) + ((kEnd + dEnd) >> 1)];
  for (let d = dEnd; d > 0; d--) {
    const prevOff = ((d - 1) * d) >> 1;
    const j = (k + d) >> 1;
    const rm = j > 0 ? trace[prevOff + j - 1] : -1;
    const ad = j < d ? trace[prevOff + j] : -1;
    const canRm = rm >= 0 && rm < N;
    const canAd = ad >= 0 && ad - k - 1 < M;
    const ins = canAd && (!canRm || ad > rm + 1);
    // The edit's own step first, then the snake that followed it.
    const xPrev = ins ? ad : rm + 1;
    const snake = x - xPrev;
    if (snake > 0) ops.push([KEEP, snake]);
    ops.push([ins ? INSERT : DELETE, 1]);
    x = ins ? ad : rm;
    k = ins ? k + 1 : k - 1;
  }
  // The opening snake of d = 0.
  if (x > 0) ops.push([KEEP, x]);
  ops.reverse();
  const runs = [];
  for (let i = 0; i < ops.length; i++) {
    const kind = ops[i][0];
    const count = ops[i][1];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line, bare) {
  return bare ? `${op}${line}\n%\n` : `${op}${line}`;
}

/** make.fun's own patch of input.old into input.new. */
function diffPatch(oldText, newText) {
  const a = tokenize(oldText);
  const b = tokenize(newText);
  const n = a.length;
  const m = b.length;
  // Intern once, shared across both texts, so the search compares ids.
  const ids = new Map();
  const ia = intern(a, ids);
  const ib = intern(b, ids);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ia[prefix] === ib[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ia[n - 1 - suffix] === ib[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = editRuns(ia.subarray(prefix, n - suffix), ib.subarray(prefix, m - suffix));
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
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
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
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
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  // Only each text's last line can end without a newline.
  const bareOld = n > 0 && !a[n - 1].endsWith('\n');
  const bareNew = m > 0 && !b[m - 1].endsWith('\n');
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at], at === n - 1 && bareOld));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i], c.o + i === n - 1 && bareOld));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i], c.p + i === m - 1 && bareNew));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at], at === n - 1 && bareOld));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
