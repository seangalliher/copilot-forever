// Bounded reads of the end of a session log. One event can be megabytes (a tool result, a long
// message), so reading "the last N events" whole can mean parsing hundreds of MiB. Seen on a real
// machine with the same design: a watcher run spent more than 12 minutes in the stall and network
// checks on a ~690 MB log, and the scheduler skipped every later run, including the one that would
// have trimmed, until it was stopped by hand.
//
// So lines are found by scanning backwards for newlines (no parsing), and each line is read only as
// far as needed: a line up to HEAD_BYTES is parsed whole; a longer one becomes a stub with its type
// (from its first bytes) and id, timestamp and parentId (from its last bytes), and `data: {}`. The
// checks that read data fields (tool names and arguments, error messages) look at small events.
import fs from 'node:fs';

const MiB = 1048576;
export const HEAD_BYTES = 64 * 1024;
const TYPE_BYTES = 512;
const END_BYTES = 2048;
const CHUNK = MiB;

/**
 * Byte ranges [start, end) of a file's lines, newest first (end excludes the newline). Scans at
 * most `maxScanBytes` back from the end; a line cut by that limit is not returned.
 * @param {number} fd @param {number} size
 * @returns {Generator<[number, number]>}
 */
export function* linesBackward(fd, size, maxScanBytes = 256 * MiB) {
  const floor = Math.max(0, size - maxScanBytes);
  const buf = Buffer.alloc(CHUNK);
  let end = size;
  let pos = size;
  while (pos > floor) {
    const len = Math.min(CHUNK, pos - floor);
    pos -= len;
    fs.readSync(fd, buf, 0, len, pos);
    let i = len;
    while (i > 0) {
      const nl = buf.lastIndexOf(10, i - 1);
      if (nl < 0) break;
      if (end > pos + nl + 1) yield [pos + nl + 1, end];
      end = pos + nl;
      i = nl;
    }
  }
  if (floor === 0 && end > 0) yield [0, end];
}

function readAt(fd, start, len) {
  const b = Buffer.alloc(len);
  const n = fs.readSync(fd, b, 0, len, start);
  return b.subarray(0, n).toString('utf8');
}

const lastMatch = (re, s) => { let m = null; for (const x of s.matchAll(re)) m = x; return m; };

/** The `type` of the line [start, end), from its first bytes only. */
export function lineType(fd, [start, end]) {
  return /"type"\s*:\s*"([^"\\]*)"/.exec(readAt(fd, start, Math.min(end - start, TYPE_BYTES)))?.[1] ?? null;
}

/** The first `n` bytes of a line as text. */
export const lineHead = (fd, [start, end], n = HEAD_BYTES) => readAt(fd, start, Math.min(end - start, n));

/** The event on the line [start, end): parsed when small, a stub when long; null if unreadable. */
export function readEvent(fd, [start, end]) {
  const len = end - start;
  if (len <= HEAD_BYTES) {
    const text = readAt(fd, start, len).trim();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }
  const type = lineType(fd, [start, end]);
  if (!type) return null;
  const tail = readAt(fd, end - END_BYTES, END_BYTES);
  const id = lastMatch(/"id"\s*:\s*"([^"\\]*)"/g, tail)?.[1];
  const timestamp = lastMatch(/"timestamp"\s*:\s*"([^"\\]*)"/g, tail)?.[1];
  const parent = lastMatch(/"parentId"\s*:\s*(null|"([^"\\]*)")/g, tail);
  return { type, data: {}, id, timestamp, parentId: parent ? (parent[1] === 'null' ? null : parent[2]) : undefined, truncated: len };
}

/**
 * The last events of a log, oldest first: at most `maxEvents`, scanning at most `maxScanBytes`.
 * A number as the second argument is maxScanBytes.
 * @param {string} file
 * @param {number | { maxEvents?: number, maxScanBytes?: number }} [o]
 */
export function tailEvents(file, o = {}) {
  const { maxEvents = 400, maxScanBytes = 256 * MiB } = typeof o === 'number' ? { maxScanBytes: o } : o;
  const fd = fs.openSync(file, 'r');
  try {
    const out = [];
    for (const r of linesBackward(fd, fs.fstatSync(fd).size, maxScanBytes)) {
      const e = readEvent(fd, r);
      if (e) out.push(e);
      if (out.length >= maxEvents) break;
    }
    return out.reverse();
  } finally {
    fs.closeSync(fd);
  }
}

/** Call fn(fd, range, type) for each line from the end until it returns something other than undefined. */
export function scanBack(file, maxScanBytes, fn) {
  const fd = fs.openSync(file, 'r');
  try {
    for (const r of linesBackward(fd, fs.fstatSync(fd).size, maxScanBytes)) {
      const v = fn(fd, r, lineType(fd, r));
      if (v !== undefined) return v;
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}
