// Escalating an overdue trim. A trim normally runs only when the agent asks for it at a safe point
// (the request file). An agent can stop doing that step: seen on a goal-loop orchestrator running on
// this kit's design, which stopped reading the status file and kept working through about 20 merges
// while its log grew from 78 MiB to about 650 MiB against a 400 MiB threshold; nothing escalated,
// and the operator found out only because the editor became slow. So while trim_due stays true:
//
//   after trim.nudgeAfterMinutes   the watcher sends the session a message asking for the trim at
//                                  its next safe point, again at most every trim.nudgeEveryMinutes;
//   after trim.notifyAfterMinutes  the operator gets a desktop notification (repeated as often);
//   at trim.forceAtMiB             the watcher trims without a request, after checking for itself
//                                  that it is safe (watch.mjs, forcedTrim); if a check fails it
//                                  notifies instead.
//
// When trim_due first became true, and when the last nudge and notifications went out, are kept in
// <stateDir>/trim-due-<instanceName>.json, so a watcher restart does not reset the clock.
import fs from 'node:fs';
import path from 'node:path';
import { descendants } from './proc.mjs';
import { mib, readJson, writeJsonAtomic } from './util.mjs';

const MiB = 1048576;
const rel = (cfg, p) => path.relative(cfg.repoFolder, p).replace(/\\/g, '/');
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const hours = (min) => `${Math.round((min / 60) * 10) / 10} h`;

/** The log size at which the watcher trims without a request; 0 = never. */
export function forceAtMiB(cfg) {
  return cfg.trim.forceAtMiB === null ? 2 * cfg.trim.thresholdMiB : cfg.trim.forceAtMiB;
}

/** One sentence with the log's size, threshold and trim_due, for the end of every continue. */
export function trimStatusLine(cfg, sizeBytes) {
  const due = sizeBytes >= cfg.trim.thresholdMiB * MiB;
  return `Session log: ${mib(sizeBytes)} MiB, trim threshold ${cfg.trim.thresholdMiB} MiB, trim_due: ${due}.` +
    (due ? ` Start no new background work; at your next safe point write the handoff addendum and ${rel(cfg, cfg.files.request)}, then stop.` : '');
}

/** `text` with the trim status appended; unchanged when the size is unknown. */
export function withTrimStatus(cfg, text, sizeBytes) {
  return Number.isFinite(sizeBytes) ? `${text} ${trimStatusLine(cfg, sizeBytes)}` : text;
}

/** The nudge sent while a trim is overdue. */
export function nudgeText(cfg, status, overdueMinutes) {
  return `Trim due (${status.size_mib} MiB, threshold ${cfg.trim.thresholdMiB} MiB, due for ${hours(overdueMinutes)}): ` +
    `at your next safe point, write the handoff addendum to ${rel(cfg, cfg.files.handoff)} and the request file ${rel(cfg, cfg.files.request)}, then stop (end your turn). ` +
    'Until then, start no new background or overlapped work, so that a safe point comes. If you are in the middle of a step, finish it first; this message is from the copilot-forever watcher.' +
    (forceAtMiB(cfg) ? ` At ${forceAtMiB(cfg)} MiB the watcher trims without a request once the session is idle.` : '');
}

const isConsoleHost = (e) => /^conhost(\.exe)?$/i.test(e?.name ?? '');

/**
 * Why the processes under the host are not quiet, from two process-table snapshots taken
 * watch.idleRecheckSeconds apart; [] when they are. The host itself and the chain from it down to
 * the session's runtime are the host's own; conhost.exe (paired with every Windows console process)
 * is ignored. Every other process under the host counts as work when it started or exited between
 * the snapshots, used more than `cpuSeconds` of CPU between them, or its CPU time is unknown.
 * Another Copilot runtime under the host (a subagent's, or another session's, which a host restart
 * would also stop) always counts.
 *
 * Long-lived idle processes pass: a real Windows host showed a conhost.exe under every runtime, MCP
 * servers (cmd.exe -> dotnet.exe / node.exe) under the runtime, and idle shells and helpers under the
 * host's server process at all times, so "no child processes at all" would never be true.
 * @param {Map<number, any>} before
 * @param {Map<number, any>} after
 * @param {{ hostPid: number, runtimePid: number, cpuSeconds: number, seconds?: number }} o
 * @returns {string[]}
 */
export function busyProcesses(before, after, { hostPid, runtimePid, cpuSeconds, seconds = 0 }) {
  const own = new Set([hostPid]);
  for (let p = runtimePid, i = 0; p && p !== hostPid && i < 32; i++) {
    own.add(p);
    p = after.get(p)?.ppid ?? before.get(p)?.ppid;
  }
  const work = (t) => {
    const m = new Map();
    for (const pid of descendants(t, hostPid)) {
      const e = t.get(pid);
      if (own.has(pid) || isConsoleHost(e)) continue;
      m.set(pid, { pid, ...e });
    }
    return m;
  };
  const a = work(before);
  const b = work(after);
  const label = (e) => `${e.name || e.exe || 'process'} (pid ${e.pid})`;
  const out = [];
  const gone = new Set(a.keys());
  for (const [pid, e] of b) {
    const was = a.get(pid);
    const same = was && sameStart(was.start, e.start);
    if (same) gone.delete(pid);
    if (/copilot/i.test(e.name || e.exe || '')) out.push(`another Copilot runtime ${label(e)} runs under the host`);
    else if (!same) out.push(`${label(e)} started under the host during the idle check`);
    else {
      const used = e.cpu - was.cpu;
      if (!Number.isFinite(used)) out.push(`the CPU time of ${label(e)} is unknown`);
      else if (used > cpuSeconds) out.push(`${label(e)} used ${Math.round(used * 10) / 10} s of CPU${seconds ? ` in ${seconds} s` : ''}`);
    }
  }
  for (const pid of gone) out.push(`${label(a.get(pid))} exited during the idle check`);
  return out;
}

/**
 * Whether two snapshots' start times are one process's. On macOS and Linux the start time is the
 * snapshot's clock minus `ps -o etime` (whole seconds), so it moves by up to about a second between
 * snapshots of the same process; matching exactly made every process look like one that exited and
 * another that started, and a forced trim could never pass there. A PID reused within this slack
 * is not told apart; reuse that fast is not expected.
 */
export const START_SLACK_MS = 3000;
function sameStart(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return !Number.isFinite(a) && !Number.isFinite(b);
  return Math.abs(a - b) <= START_SLACK_MS;
}

/** The first lines of the summary of the compaction a trim cuts at, or ''. */
export function compactionSummaryHead(events, cut, { maxLines = 15, maxChars = 2000 } = {}) {
  const done = events.slice(cut).find((e) => e.type === 'session.compaction_complete' && e.data?.success === true);
  const text = String(done?.data?.summaryContent ?? '').trim();
  if (!text) return '';
  let head = text.split(/\r?\n/).slice(0, maxLines).join('\n');
  if (head.length > maxChars) head = head.slice(0, maxChars) + ' …';
  return head;
}

/** The handoff addendum the watcher appends before a forced trim's continue. */
export function forcedHandoffNote(cfg, { at, sizeBytes, overdueMinutes, summary }) {
  const quote = summary ? summary.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n') : '> (the compaction recorded no summary text)';
  return [
    '',
    `## ${at}: forced log trim (written by the copilot-forever watcher, not by you)`,
    '',
    `The watcher trimmed the session log without a trim request: it was ${mib(sizeBytes)} MiB (forced trim at ${forceAtMiB(cfg)} MiB, threshold ${cfg.trim.thresholdMiB} MiB), and a trim had been due for ${hours(overdueMinutes)} without one.`,
    `Before trimming it checked for itself: the session idle on two checks ${cfg.watch.idleRecheckSeconds} s apart, the log quiet for ${Math.max(cfg.trim.forceQuietMinutes, Math.ceil(cfg.watch.quietSeconds / 60))} min, the last turn ended, no process under the host starting, exiting or using CPU in between, no other runtime with the session open, and a successful compaction to cut at.`,
    'Anything still running in the session (a background agent waiting on the model, a watchdog sleep) was stopped with the host.',
    '',
    'Your own latest addendum is the one above this. Your context resumes from your latest compaction, whose summary began:',
    '',
    quote,
    '',
    'Next step: check git state and anything you had started (branches, PRs, background work, watchdogs), restart what was stopped, then resume from your own latest addendum.',
    '',
  ].join('\n');
}

/** The continue after a forced trim. */
export function forcedContinueText(cfg, overdueMinutes) {
  return `Continue. Your session log passed ${forceAtMiB(cfg)} MiB with a trim due for ${hours(overdueMinutes)} and no request, so the watcher trimmed it itself (a forced trim) after checking that the session was idle. ` +
    `Anything that was still running was stopped with the host. Re-read ${rel(cfg, cfg.files.handoff)}: its last addendum is the watcher's note on the forced trim, and yours is above it. ` +
    'Check git state and any work you had started before you resume.';
}

/**
 * One escalation check, run by the watcher on every run with no trim request.
 * @param {any} cfg
 * @param {import('./log.mjs').Logger} log
 * @param {{ status: { session_id: string, size_mib: number, trim_due: boolean }, sizeBytes?: number,
 *   dryRun?: boolean, now?: number, sentThisRun?: boolean,
 *   send: (text: string) => Promise<{ ok: boolean, detail: string }>,
 *   notify: (title: string, body: string) => Promise<unknown>,
 *   forceTrim: (overdueMinutes: number) => Promise<{ state: string, reason?: string }> }} io
 *   sentThisRun: a network or stall resume already sent a continue this run (the session is
 *   working again), so no nudge or forced trim this run. forceTrim runs the checks and the trim.
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
export async function maybeEscalate(cfg, log, io) {
  const { status, sizeBytes = status.size_mib * MiB, dryRun = false, now = Date.now(), sentThisRun = false, send, notify, forceTrim } = io;
  const t = cfg.trim;
  const file = cfg.trimDueStateFile;
  let s = null;
  try { s = readJson(file); } catch { /* none yet */ }
  const save = () => { if (!dryRun) writeJsonAtomic(file, s); };

  if (!status.trim_due) {
    if (s) {
      log.info(`trim no longer due (${status.size_mib} MiB); ${dryRun ? 'would clear' : 'clearing'} the overdue-trim record`);
      if (!dryRun) fs.rmSync(file, { force: true });
    }
    return { state: 'not-due' };
  }
  if (!s || s.session_id !== status.session_id || !Number.isFinite(Date.parse(s.due_since))) {
    s = { session_id: status.session_id, due_since: iso(now), nudges: 0, last_nudge: null, notified_at: null, force_notified_at: null };
    log.info(`trim due: ${status.size_mib} MiB >= ${t.thresholdMiB} MiB; ${dryRun ? 'would record' : 'recording'} it as due since ${s.due_since}`);
    save();
  }
  const overdue = (now - Date.parse(s.due_since)) / 60000;
  const since = (at) => (at ? (now - Date.parse(at)) / 60000 : Infinity);
  const out = { state: 'due', overdueMinutes: Math.floor(overdue), nudge: 'not-yet', notify: 'not-yet', force: /** @type {any} */ ('off') };
  log.info(`trim due for ${Math.floor(overdue)} min (${status.size_mib} MiB, threshold ${t.thresholdMiB} MiB); nudges so far: ${s.nudges}`);

  // ---- forced trim: last resort, checked by the watcher itself
  const forceAt = forceAtMiB(cfg);
  let refusal = null;
  if (forceAt > 0) {
    if (sizeBytes < forceAt * MiB) {
      out.force = 'below';
      if (dryRun) log.info(`forced trim: not yet (${status.size_mib} of ${forceAt} MiB)`);
    } else if (sentThisRun) {
      out.force = 'skipped';
      log.info('forced trim: a continue was sent this run; checking again next run');
    } else {
      const f = await forceTrim(overdue);
      out.force = f;
      if (f.state === 'trimmed' || f.state === 'would-trim') {
        if (f.state === 'trimmed') fs.rmSync(file, { force: true });
        return { ...out, state: 'forced' };
      }
      refusal = f.reason ?? f.state;
      log.warn(`forced trim: not trimming (${refusal})`);
      // Once per episode, then at most every notifyAfterMinutes (when set).
      if (!s.force_notified_at || (t.notifyAfterMinutes > 0 && since(s.force_notified_at) >= t.notifyAfterMinutes)) {
        if (dryRun) log.info('forced trim: would notify that it did not trim');
        else {
          s.force_notified_at = iso(now);
          save();
          await notify(`Agent log at ${status.size_mib} MiB: forced trim not done`,
            `The log passed the forced-trim size (${forceAt} MiB; threshold ${t.thresholdMiB} MiB) and a trim has been due for ${hours(overdue)} with no request. The watcher did not trim it: ${refusal}. It checks again every run. ` +
            'Open the chat and ask the agent to stop at its next safe point for a log trim, or stop what keeps it busy.');
        }
      }
    }
  }

  // ---- nudge the agent
  if (t.nudgeAfterMinutes > 0) {
    if (overdue < t.nudgeAfterMinutes) {
      if (dryRun) log.info(`nudge: not yet (due for ${Math.floor(overdue)} of ${t.nudgeAfterMinutes} min)`);
    } else if (sentThisRun) {
      out.nudge = 'skipped';
      log.info('nudge: a continue was sent this run; nudging next run');
    } else if (since(s.last_nudge) < t.nudgeEveryMinutes) {
      out.nudge = 'wait';
      if (dryRun) log.info(`nudge: last one ${Math.floor(since(s.last_nudge))} min ago; next after ${t.nudgeEveryMinutes} min`);
    } else {
      const text = nudgeText(cfg, status, overdue);
      if (dryRun) {
        out.nudge = 'would-send';
        log.info(`nudge: would send nudge ${s.nudges + 1}: ${text}`);
      } else {
        const r = await send(text);
        log.info(`nudge ${s.nudges + 1}: ${r.ok ? 'sent' : 'not delivered'}: ${r.detail}${r.ok ? '' : '; trying again next run'}`);
        out.nudge = r.ok ? 'sent' : 'failed';
        if (r.ok) {
          s.nudges += 1;
          s.last_nudge = iso(now);
          save();
        }
      }
    }
  }

  // ---- tell the operator
  if (t.notifyAfterMinutes > 0 && overdue >= t.notifyAfterMinutes) {
    if (since(s.notified_at) < t.notifyAfterMinutes) out.notify = 'wait';
    else if (dryRun) {
      out.notify = 'would-notify';
      log.info(`notify: would tell you the trim has been due for ${hours(overdue)}`);
    } else {
      out.notify = 'notified';
      log.warn(`a trim has been due for ${hours(overdue)} and the agent has not requested it; notifying`);
      s.notified_at = iso(now);
      save();
      const forced = forceAt > 0
        ? (refusal ? ` A forced trim was not done: ${refusal}.` : ` The watcher trims without a request at ${forceAt} MiB, once the session is idle.`)
        : ' Forced trims are off (trim.forceAtMiB 0).';
      await notify(`Agent log trim overdue (${status.size_mib} MiB)`,
        `The session log is ${status.size_mib} MiB (threshold ${t.thresholdMiB} MiB) and a trim has been due for ${hours(overdue)}. The agent was nudged ${s.nudges} time${s.nudges === 1 ? '' : 's'} and has not requested it.${forced} ` +
        'Open the chat and ask it to stop at its next safe point for a log trim.');
    }
  }
  return out;
}

/** Bytes in a session's events.jsonl right now, or NaN. */
export function logSize(sessionDir) {
  try { return fs.statSync(path.join(sessionDir, 'events.jsonl')).size; } catch { return NaN; }
}
