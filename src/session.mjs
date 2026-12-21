// Finding the long-lived session on disk, telling whether it is idle, and version checks.
import fs from 'node:fs';
import path from 'node:path';
import { lineHead, scanBack, tailEvents } from './logtail.mjs';
import { isDescendant, run } from './proc.mjs';
import { activeRepoSessions } from './host.mjs';
import { parseUtc, readJson, samePath } from './util.mjs';

/** The `cwd:` of a session's workspace.yaml, or null. */
export function workspaceCwd(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'); } catch { return null; }
  const m = /^cwd:[ \t]*(.+?)[ \t]*$/m.exec(text);
  if (!m) return null;
  let v = m[1];
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.startsWith('"') ? JSON.parse(v) : v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

/**
 * The long-lived session: a session-state folder whose workspace cwd is the repo and whose live
 * inuse.<pid>.lock PID runs under the standalone host. The largest log wins if several match.
 * @returns {{ id: string, dir: string, runtimePid: number, size: number } | null}
 */
export function findSession({ sessionStateDir, repoFolder }, hostPid, table) {
  let dirs = [];
  try { dirs = fs.readdirSync(sessionStateDir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return null; }
  const found = [];
  for (const d of dirs) {
    const dir = path.join(sessionStateDir, d.name);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const m = /^inuse\.(\d+)\.lock$/.exec(n);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!table.has(pid) || !isDescendant(table, pid, hostPid)) continue;
      const cwd = workspaceCwd(dir);
      if (!cwd || !samePath(cwd, repoFolder)) continue;
      let size = 0;
      try { size = fs.statSync(path.join(dir, 'events.jsonl')).size; } catch { continue; }
      found.push({ id: d.name, dir, runtimePid: pid, size });
    }
  }
  found.sort((a, b) => b.size - a.size);
  return found[0] ?? null;
}

/**
 * The session the status file names, when no live runtime holds it: an orphaned session. Seen on a
 * real host (2026-11-15): an update restarted the host's runtime while the agent was inside a tool
 * call. The host kept listening, but the session's lock still named the dead runtime and the new
 * runtime had not loaded the session, so findSession found nothing and no resume ran. The same
 * happens, harmlessly, when the runtime unloads the session after it ends with task_complete.
 * A lock is live when its process exists and started before the lock was written (a later start is
 * a reused PID); a session with a live lock anywhere, in this host or not, is not orphaned. A log
 * quiet for over maxQuietHours is not looked at (the status file then names an abandoned session).
 * An orphaned session is never trimmed (unless cleanShutdownAfterRequest), only resumed.
 * @param {{ files: { status: string }, sessionStateDir: string, repoFolder: string }} cfg
 * @param {Map<number, any>} table process table (src/proc.mjs)
 * @returns {{ id: string, dir: string, runtimePid: null, size: number, orphaned: true, deadPids: number[] } | null}
 */
export function findOrphanedSession(cfg, table, { now = Date.now(), maxQuietHours = 24 } = {}) {
  let id;
  try { id = readJson(cfg.files.status)?.session_id; } catch { return null; }
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) return null;
  const dir = path.join(cfg.sessionStateDir, id);
  let st;
  try { st = fs.statSync(path.join(dir, 'events.jsonl')); } catch { return null; }
  if (now - st.mtimeMs > maxQuietHours * 3600000) return null;
  const cwd = workspaceCwd(dir);
  if (!cwd || !samePath(cwd, cfg.repoFolder)) return null;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const deadPids = [];
  for (const n of names) {
    const m = /^inuse\.(\d+)\.lock$/.exec(n);
    if (!m) continue;
    const pid = Number(m[1]);
    const proc = table.get(pid);
    let written = 0;
    try { written = fs.statSync(path.join(dir, n)).mtimeMs; } catch { continue; }
    // Live (or its start time unknown): not orphaned. Same 5 s tolerance as sharedSessions.
    if (proc && !(proc.start > written + 5000)) return null;
    deadPids.push(pid);
  }
  return { id, dir, runtimePid: null, size: st.size, orphaned: true, deadPids };
}

/**
 * Whether an orphaned session may be trimmed: after the agent requests a trim it stops, the host
 * may unload the session (session.shutdown) and its runtime exit, so no live runtime holds it. Seen
 * on a real host (2026-11-20): every run refused that trim for 2.5 h. A log whose last event is a
 * session.shutdown written at or after the request's requested_at is loaded nowhere, so it is safe.
 * @param {{ id: string, dir: string }} session @param {any} request the parsed request file
 */
export function cleanShutdownAfterRequest(session, request) {
  if (!request || !request.requested_at) return false;
  if (request.session_id && request.session_id !== session.id) return false;
  let last;
  try { last = tailEvents(path.join(session.dir, 'events.jsonl'), { maxEvents: 1 }).at(-1); } catch { return false; }
  if (last?.type !== 'session.shutdown') return false;
  const at = Date.parse(last.timestamp);
  const asked = parseUtc(request.requested_at);
  return Number.isFinite(at) && Number.isFinite(asked) && at >= asked;
}

const baseName = (p) => String(p ?? '').split(/[\\/]/).pop().toLowerCase();

/**
 * Sessions open in this host and in another runtime at once: a session-state folder holding
 * inuse.<pid>.lock files of two or more live processes, at least one of them under this host.
 * A lock counts only if its process started before the lock was written (a runtime writes its lock
 * after it starts), so a stale lock whose PID was reused later does not count. The other holders
 * must also run the same, known executable as this host's holder. Two runtimes then write one log,
 * and a trim would replace a file the other runtime still has open. Seen on a real machine: the
 * Agents window opened another repository's session through this kit's host (localhost:47811)
 * while that session's own host (localhost:47801) kept running it.
 * `hosts` (from `code agent ps`) names the host each other holder runs under, where known.
 * @returns {{ id: string, dir: string, cwd: string|null, here: number[], elsewhere: number[], elsewhereHosts: string[] }[]}
 */
export function sharedSessions({ sessionStateDir }, hostPid, table, hosts = []) {
  let dirs = [];
  try { dirs = fs.readdirSync(sessionStateDir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  const out = [];
  for (const d of dirs) {
    const dir = path.join(sessionStateDir, d.name);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    const pids = new Set();
    for (const n of names) {
      const m = /^inuse\.(\d+)\.lock$/.exec(n);
      if (!m) continue;
      const pid = Number(m[1]);
      const proc = table.get(pid);
      if (!proc) continue;
      let written;
      try { written = fs.statSync(path.join(dir, n)).mtimeMs; } catch { continue; }
      if (proc.start > written + 5000) continue; // started after the lock was written: a reused PID
      pids.add(pid);
    }
    if (pids.size < 2) continue;
    const here = [...pids].filter((pid) => isDescendant(table, pid, hostPid));
    if (!here.length) continue;
    const exe = baseName(table.get(here[0]).exe);
    if (!exe) continue;
    const elsewhere = [...pids].filter((pid) => !here.includes(pid) && baseName(table.get(pid).exe) === exe);
    if (!elsewhere.length) continue;
    const elsewhereHosts = [...new Set(elsewhere.flatMap((pid) => hosts
      .filter((h) => Number(h?.host?.pid) > 0 && isDescendant(table, pid, Number(h.host.pid)))
      .map((h) => String(h.host.address))))];
    out.push({ id: d.name, dir, cwd: workspaceCwd(dir), here, elsewhere, elsewhereHosts });
  }
  return out;
}

/**
 * The type of the last assistant.turn_start or assistant.turn_end in a log, or null. Reads only the
 * first bytes of each line, newest first, at most maxBytes back (src/logtail.mjs).
 */
export function lastTurnEvent(file, maxBytes = 64 * 1048576) {
  return scanBack(file, maxBytes, (_fd, _r, type) => (type === 'assistant.turn_end' || type === 'assistant.turn_start' ? type : undefined)) ?? null;
}

/**
 * Why the session is not idle, or null if it is: not active on the host, log quiet for
 * `quietSeconds`, and the last turn ended.
 */
export function notIdleReason(cfg, hostInfo, session, now = Date.now()) {
  if (activeRepoSessions(hostInfo, cfg.repoFolder).length) return 'the host lists the session as active';
  const file = path.join(session.dir, 'events.jsonl');
  const age = (now - fs.statSync(file).mtimeMs) / 1000;
  if (age < cfg.watch.quietSeconds) return `the log was written ${Math.round(age)} s ago`;
  const last = lastTurnEvent(file);
  if (last !== 'assistant.turn_end') return last ? 'the last turn has not ended' : 'no turn found in the log';
  return null;
}

/**
 * A stale host status: the host lists the session as active, yet the log's last turn ended and
 * the log has been quiet for `watch.staleHostMinutes`. Returns `{ quietMinutes, logMtimeMs }`, or
 * null. During a tool call the last turn event is `assistant.turn_start` (a turn ends only after
 * its tools complete), so a long command never looks stale.
 */
export function staleHostStatus(cfg, hostInfo, session, now = Date.now()) {
  const limit = cfg.watch.staleHostMinutes;
  if (!limit || !activeRepoSessions(hostInfo, cfg.repoFolder).length) return null;
  const file = path.join(session.dir, 'events.jsonl');
  const logMtimeMs = fs.statSync(file).mtimeMs;
  const quietMinutes = (now - logMtimeMs) / 60000;
  if (quietMinutes < limit) return null;
  if (lastTurnEvent(file) !== 'assistant.turn_end') return null;
  // A turn whose last tool call is ask_user waits on an answer; Stop would abort it. A question
  // asked in plain text (then task_complete) is not detected; the notice text leaves that to you.
  if (lastTurnAsked(file)) return null;
  return { quietMinutes: Math.floor(quietMinutes), logMtimeMs };
}

/** Whether the last turn (from its `assistant.turn_start` to the end of the log) called `ask_user`. */
export function lastTurnAsked(file, maxBytes = 4 * 1048576) {
  return scanBack(file, maxBytes, (fd, r, type) => {
    if (type === 'assistant.turn_start') return false;
    if (type === 'tool.execution_start' && /"toolName"\s*:\s*"ask_user"/.test(lineHead(fd, r))) return true;
    return undefined;
  }) ?? false;
}

/**
 * The main session's last real model change in `events`: a session.model_change whose data names
 * both newModel and previousModel, and they differ. Seen in real logs: a subagent's model change
 * carries a top-level agentId (source "agent") and is skipped, as are the startup resolution (no
 * previousModel) and changes of only the reasoning effort (newModel equal to previousModel).
 * Assistant messages carry their own model per message (subagents included); they are not read.
 * @returns {{ id: string | null, atMs: number, from: string, to: string, source: string | null } | null}
 */
export function lastModelChange(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type !== 'session.model_change' || e.agentId) continue;
    const d = e.data ?? {};
    if (typeof d.newModel !== 'string' || typeof d.previousModel !== 'string' || !d.newModel || d.newModel === d.previousModel) continue;
    const atMs = Date.parse(e.timestamp);
    if (!Number.isFinite(atMs)) continue;
    return { id: e.id ?? null, atMs, from: d.previousModel, to: d.newModel, source: typeof d.source === 'string' ? d.source : null };
  }
  return null;
}

const semver = (s) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s ?? ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), text: m[0] } : null;
};

/**
 * Copilot version checks: the `copilot` CLI on PATH (if installed) and the runtime version the
 * session's log header records. A major version outside `supportedMajors` is a problem.
 */
/** @param {any} cfg @param {{ sessionStartEvent?: any }} [opts] */
export async function checkVersions(cfg, { sessionStartEvent = undefined } = {}) {
  const problems = [];
  const notes = [];
  const majors = cfg.copilot.supportedMajors;
  const r = await run('copilot', ['--version'], { timeoutMs: 30000 });
  const cli = r.code === 0 ? semver(r.stdout) : null;
  if (!cli) notes.push('Copilot CLI not found on PATH (VS Code-only setups are fine; the log check still applies)');
  else if (!majors.includes(cli.major)) problems.push(`Copilot CLI ${cli.text} is an untested major version (tested: ${majors.join(', ')}.x)`);
  else notes.push(`Copilot CLI ${cli.text}`);
  const rtText = sessionStartEvent?.data?.copilotVersion;
  const rt = semver(rtText);
  if (rt && rt.text !== '0.0.0') {
    if (!majors.includes(rt.major)) problems.push(`the session's Copilot runtime ${rtText} is an untested major version`);
    else notes.push(`session runtime ${rtText}`);
  }
  return { cli: cli?.text ?? null, runtime: rtText ?? null, problems, notes };
}

/** Read only the first line (session.start) of a log. */
export function readFirstEvent(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString('utf8').split('\n')[0];
    return JSON.parse(line);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
