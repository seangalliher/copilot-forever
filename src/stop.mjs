// Stop resume and restart resume: two ways a long-lived session goes idle that network and stall
// resume (src/resume.mjs) deliberately leave alone.
//
// Stop resume. The agent's instructions allow only a few deliberate stops, but it can still end the
// session with task_complete right after finishing an item. Seen on a real host (2026-11-26): it
// stopped at 10:14Z with no trim request and sat idle until 18:23Z, because every resume treats
// task_complete as deliberate. So a deliberate stop other than a trim now leaves a marker
// (files.stopMarker: stopped_at, reason, needs), as a trim leaves its request. When the log's last
// act is task_complete and nothing has worked since, and neither a trim request, an owed continue,
// a trim request archived around the stop nor a marker for that stop explains it, the watcher sends
// one continue after stop.quietMinutes that restates the rule. A stop it was right to make costs one
// turn: the agent writes the marker and stops again. With a marker, the session is left stopped and
// the operator is notified once; the marker moves to files.stopHistory once the session works again.
// The runtime unloads a session by itself about 30 s after task_complete (sessionEnd with reason
// user_exit, then session.shutdown), so those events do not mean anyone left.
//
// Restart resume. When the host's runtime restarts during a turn (an update, a crash), no live
// runtime holds the session any more (session.mjs, findOrphanedSession) and the tool call in progress
// is lost. When the last turn never ended and the log has been quiet restart.quietMinutes, one
// continue saying so; restart.maxTries per lost turn.
//
// Either continue may meet a host with no Copilot sign-in yet. It is then handed to the pending
// continue (src/watch.mjs), which retries every run for about a day and clears itself if the session
// works again in the meantime.
import fs from 'node:fs';
import path from 'node:path';
import { activeRepoSessions } from './host.mjs';
import { tailEvents } from './logtail.mjs';
import { exists, parseUtc, readJson, stampUtc, writeJsonAtomic } from './util.mjs';

const MiB = 1048576;

// Events that may follow task_complete without counting as work: the runtime's own bookkeeping,
// including its unload (sessionEnd hook, session.shutdown) and reload (session.resume, subagent.selected).
export const STOP_TRAILING = new Set(['assistant.turn_end', 'hook.start', 'hook.end', 'session.usage_checkpoint', 'session.usage_record', 'session.shutdown', 'session.resume', 'subagent.selected', 'tool.execution_complete']);
const WORK = new Set(['assistant.turn_start', 'assistant.message', 'tool.execution_start', 'user.message']);

/** A real turn, not runtime bookkeeping. A userPromptSubmitted hook (a message arriving) counts. */
export const isWork = (e) => WORK.has(e?.type) || (e?.type === 'hook.start' && e.data?.hookType === 'userPromptSubmitted');
const ts = (e) => { const t = Date.parse(e?.timestamp); return Number.isFinite(t) ? t : null; };
const minutes = (ms) => Math.round(ms / 60000);
export const utcMinute = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';

/** Every event in the log's last `bytes`, oldest first (bounded per line, src/logtail.mjs). */
export const logEvents = (file, bytes = 4 * MiB) => tailEvents(file, { maxEvents: Number.MAX_SAFE_INTEGER, maxScanBytes: bytes });

/** True when the log shows a real turn after sinceMs. */
export function workedSince(file, sinceMs) {
  let events;
  try { events = logEvents(file); } catch { return false; }
  return events.some((e) => (ts(e) ?? -Infinity) > sinceMs && isWork(e));
}

// ---- stop marker ------------------------------------------------------------------------------

/**
 * The stop marker: its time (stopped_at read as UTC even without a Z, else the file's write time)
 * and contents. null when there is none.
 * @returns {{ atMs: number, marker: { reason?: string, needs?: string, [k: string]: any } } | null}
 */
export function readStopMarker(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  let marker;
  try { marker = readJson(file); } catch { marker = null; }
  if (!marker || typeof marker !== 'object') marker = { reason: '(unreadable marker)' };
  const at = parseUtc(marker.stopped_at);
  return { atMs: Number.isFinite(at) ? at : st.mtimeMs, marker };
}

/**
 * Which stop a marker written at markerMs belongs to, as an index into events (-1: a stop not made
 * yet). The last task_complete at or before it with no work in between (marked after the fact);
 * otherwise the first task_complete after it (the agent marking the stop it is about to make).
 * stale: the marker is older than every event read.
 * @returns {{ index: number, stale: boolean }}
 */
export function resolveMarkerStop(events, markerMs) {
  const first = ts(events[0]);
  if (events.length && first !== null && markerMs < first) return { index: -1, stale: true };
  let k = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const t = ts(events[i]);
    if (events[i].type === 'session.task_complete' && t !== null && t <= markerMs) { k = i; break; }
  }
  if (k >= 0) {
    let workBetween = false;
    for (let i = k + 1; i < events.length; i++) {
      const t = ts(events[i]);
      if (t !== null && t > markerMs) break;
      if (isWork(events[i])) { workBetween = true; break; }
    }
    if (!workBetween) return { index: k, stale: false };
  }
  const after = events.findIndex((e) => e.type === 'session.task_complete' && (ts(e) ?? -Infinity) > markerMs);
  return { index: after, stale: false };
}

/**
 * Whether the log alone warrants a stop resume. reason null = resume; marker = the marker records
 * this stop; archiveMarker = the session has worked since the stop the marker records.
 * @param {any[]} events
 * @param {{ now?: number, quietMinutes?: number, markerMs?: number | null, requested?: boolean, pendingOwed?: boolean, trimRequestTimes?: number[] }} [o]
 * @returns {{ key: string | null, since?: number | null, reason: string | null, marker?: boolean, archiveMarker: boolean }}
 */
export function stopCandidate(events, { now = Date.now(), quietMinutes = 15, markerMs = null, requested = false, pendingOwed = false, trimRequestTimes = [] } = {}) {
  if (!events.length) return { key: null, reason: 'empty log', archiveMarker: false };
  let idx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'session.task_complete') { idx = i; break; }
    if (!STOP_TRAILING.has(events[i].type) || isWork(events[i])) break;
  }
  let markerStop = -1;
  let archiveMarker = false;
  if (markerMs !== null) {
    const ms = resolveMarkerStop(events, markerMs);
    if (ms.stale) archiveMarker = events.some(isWork);
    else if (ms.index >= 0) {
      markerStop = ms.index;
      archiveMarker = events.slice(ms.index + 1).some(isWork);
    }
  }
  if (idx < 0) return { key: events.at(-1).id ?? null, reason: 'the log does not end with task_complete', archiveMarker };
  const tc = events[idx];
  const since = ts(tc);
  const r = { key: tc.id ?? tc.timestamp ?? null, since, archiveMarker, marker: false, reason: null };
  if (since === null) return { ...r, reason: 'task_complete has no timestamp' };
  if (requested) return { ...r, reason: 'a trim is requested' };
  if (pendingOwed) return { ...r, reason: 'a continue is owed (the pending continue decides)' };
  if (trimRequestTimes.some((t) => t <= since + 5 * 60000 && t >= since - 30 * 60000)) return { ...r, reason: 'the stop was for a log trim' };
  if (markerStop === idx) return { ...r, marker: true, reason: 'the stop is recorded in the stop marker' };
  const age = now - since;
  if (age < quietMinutes * 60000) return { ...r, reason: `stopped only ${Math.max(0, Math.floor(age / 60000))} of ${quietMinutes} min ago` };
  return r;
}

/** requested_at of the trim requests archived recently (a stop right after one was the trim's). */
function recentTrimRequests(cfg, now) {
  let names = [];
  try { names = fs.readdirSync(cfg.files.history).filter((n) => /^trim-request-.*\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const f = path.join(cfg.files.history, n);
    try {
      if (now - fs.statSync(f).mtimeMs > 2 * 86400000) continue;
      const t = parseUtc(readJson(f)?.requested_at);
      if (Number.isFinite(t)) out.push(t);
    } catch { /* unreadable: skip */ }
  }
  return out;
}

function archiveStopMarker(cfg) {
  fs.mkdirSync(cfg.files.stopHistory, { recursive: true });
  const base = path.basename(cfg.files.stopMarker).replace(/\.json$/i, '');
  try { fs.renameSync(cfg.files.stopMarker, path.join(cfg.files.stopHistory, `${base}-${stampUtc()}.json`)); } catch { /* already gone */ }
}

const rel = (cfg, p) => path.relative(cfg.repoFolder, p).replace(/\\/g, '/');

export function stopText(cfg, sinceMs) {
  return cfg.stop.text.replaceAll('{time}', utcMinute(sinceMs)).replaceAll('{marker}', rel(cfg, cfg.files.stopMarker));
}

/**
 * @typedef {{ hostInfo: any, session: { id: string, dir: string, deadPids?: number[] }, ahpSession: string | null, dryRun?: boolean, now?: number,
 *   send: (text: string) => Promise<{ ok: boolean, detail: string }>,
 *   notify: (title: string, body: string) => Promise<unknown>,
 *   outcome: (sinceMs: number) => Promise<{ outcome: string, detail: string }>,
 *   owe: (o: { kind: 'stop' | 'restart', text: string, at: string }) => unknown }} ResumeIo
 * outcome reads the first outcome of the turn the continue started; owe records the continue as
 * owed to the pending continue (after a missing sign-in).
 */

/**
 * One stop-resume check, run by the watcher when no trim is requested (after network and stall).
 * @param {any} cfg @param {import('./log.mjs').Logger} log @param {ResumeIo} io
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
export async function maybeStopResume(cfg, log, io) {
  const { session, ahpSession, dryRun = false, now = Date.now(), send, notify } = io;
  const s = cfg.stop;
  if (!s.enabled) return { state: 'off' };
  const file = path.join(session.dir, 'events.jsonl');
  let events = logEvents(file);
  const m = readStopMarker(cfg.files.stopMarker);
  // 4 MiB can be minutes of log (one event can be megabytes); an older marker is resolved against
  // up to 64 MiB before it counts as stale.
  const first = ts(events[0]);
  if (m && first !== null && m.atMs < first) events = logEvents(file, 64 * MiB);
  const c = stopCandidate(events, {
    now, quietMinutes: s.quietMinutes, markerMs: m?.atMs ?? null,
    requested: exists(cfg.files.request), pendingOwed: exists(cfg.pendingContinueFile),
    trimRequestTimes: recentTrimRequests(cfg, now),
  });
  if (c.archiveMarker) {
    log.info(`stop resume: the session has worked since the stop its marker records; ${dryRun ? 'would move' : 'moving'} ${rel(cfg, cfg.files.stopMarker)} to ${rel(cfg, cfg.files.stopHistory)}`);
    if (!dryRun) archiveStopMarker(cfg);
  }
  if (!c.key) return { state: 'none', reason: c.reason };

  let st = null;
  try { st = readJson(cfg.stopStateFile); } catch { /* none yet */ }
  const recent = (Array.isArray(st?.recent) ? st.recent : []).filter((t) => now - Date.parse(t) < 86400000);
  if (!st || st.key !== c.key) st = { key: c.key, tries: 0, gave_up: false, marker_notified: false };
  st.recent = recent;
  const save = () => { if (!dryRun) writeJsonAtomic(cfg.stopStateFile, st); };

  if (c.marker) {
    if (st.marker_notified) return { state: 'marker' };
    const why = String(m?.marker.reason ?? '(no reason given)');
    const needs = m?.marker.needs ? ` Needs: ${String(m.marker.needs)}.` : '';
    log.info(`stop resume: not resuming; the agent recorded its stop: ${why}`);
    if (dryRun) return { state: 'marker', reason: why };
    st.marker_notified = true;
    save();
    await notify('Agent stopped for you', `${why}${needs} (${rel(cfg, cfg.files.stopMarker)}). Answer in the chat to resume it.`);
    return { state: 'marker', reason: why };
  }
  if (c.reason) return { state: 'none', reason: c.reason };
  if (st.gave_up) return { state: 'gave-up' };
  let quiet = Infinity;
  try { quiet = (now - fs.statSync(file).mtimeMs) / 60000; } catch { /* checked below */ }
  if (quiet < s.quietMinutes) return { state: 'wait', reason: `the log was written ${minutes(quiet * 60000)} min ago` };
  if (st.last_try && (now - Date.parse(st.last_try)) / 60000 < s.retryMinutes) return { state: 'wait', reason: 'retry interval' };
  if (st.tries >= s.maxTries || st.recent.length >= s.maxPerDay) {
    const why = st.tries >= s.maxTries ? `${st.tries} tries for this stop` : `${st.recent.length} stop resumes in 24 hours`;
    log.warn(`stop resume: gave up after ${why}; a person is needed`);
    st.gave_up = true;
    save();
    if (!dryRun) await notify('Agent stopped with no reason recorded', `It ended its session and automatic continues gave up after ${why}. Open the chat and check its last message. See ${cfg.logFile}.`);
    return { state: 'gave-up' };
  }
  if (!ahpSession) { log.warn('stop resume: no AHP session URI known; cannot send continue'); return { state: 'no-ahp' }; }

  const at = utcMinute(/** @type {number} */ (c.since));
  const text = stopText(cfg, /** @type {number} */ (c.since));
  st.tries += 1;
  st.last_try = new Date(now).toISOString();
  st.recent.push(st.last_try);
  if (dryRun) {
    log.info(`stop resume: would send continue (try ${st.tries}), stopped at ${at}`);
    return { state: 'would-resume', text };
  }
  save();
  const sentAt = Date.now();
  const res = await send(text);
  const turn = res.ok ? await io.outcome(sentAt) : null;
  log.info(`stop resume try ${st.tries}: ${res.ok ? `ok, turn outcome: ${turn?.outcome}` : 'failed'}: ${res.detail}`);
  if (res.ok && turn?.outcome === 'working') {
    await notify('Agent resumed after an unexplained stop', `It ended its session at ${at} with no reason recorded; the watcher sent a continue and it is working. No action needed.`);
    return { state: 'resumed', tries: st.tries };
  }
  if (res.ok && turn?.outcome === 'auth') {
    // The failed turn writes session.error, so the log no longer ends with task_complete and this
    // check will not see the stop again: the pending continue owes it from here.
    io.owe({ kind: 'stop', text, at });
    st.gave_up = true;
    save();
    await notify('Agent not resumed: Copilot sign-in missing', `It stopped with no reason recorded, and the continue failed because the agent host has no Copilot sign-in. Open VS Code; the watcher retries every ${cfg.watch.intervalMinutes} minutes.`);
    return { state: 'resumed', tries: st.tries, owed: true };
  }
  if (!res.ok && st.tries < s.maxTries) {
    // Refused (a busy chat) or not seen to start. If it was delivered, its message moves the log off
    // task_complete and this stop is done; if not, a later run tries again.
    log.info('stop resume: the continue could not be sent; will try again');
    return { state: 'resume-failed', tries: st.tries };
  }
  // An error, no sign of work, or the last try not sent: nothing here retries, so ask once.
  const what = !res.ok ? 'could not be sent' : turn?.outcome === 'error' ? `failed with an error (${turn.detail})` : 'showed no work in time';
  log.warn(`stop resume: the continue ${what}; a person is needed`);
  st.gave_up = true;
  save();
  await notify('Agent stopped with no reason recorded', `It ended its session at ${at}, and the watcher's continue ${what}. Open the chat and check it. See ${cfg.logFile}.`);
  return { state: res.ok ? 'resumed' : 'resume-failed', tries: st.tries, gaveUp: true };
}

// ---- restart resume -----------------------------------------------------------------------------

/**
 * Whether the log of an orphaned session warrants a restart resume: its last turn never ended, did
 * not hit an error (network resume decides those), and the log has been quiet quietMinutes.
 * @returns {{ key: string | null, since?: number | null, reason: string | null }}
 */
export function restartCandidate(events, { now = Date.now(), quietMinutes = 5 } = {}) {
  const last = events.at(-1);
  if (!last) return { key: null, reason: 'empty log' };
  const lastIdx = (type) => { for (let i = events.length - 1; i >= 0; i--) if (events[i].type === type) return i; return -1; };
  const start = lastIdx('assistant.turn_start');
  const end = lastIdx('assistant.turn_end');
  const r = { key: last.id ?? last.timestamp ?? null, since: ts(last), reason: null };
  if (start < 0 || end > start) return { ...r, reason: 'the last turn ended (stall and stop resume decide)' };
  if (lastIdx('session.error') > start) return { ...r, reason: 'the last turn hit an error (network resume decides)' };
  if (r.since === null) return { ...r, reason: 'the last event has no timestamp' };
  const age = now - r.since;
  if (age < quietMinutes * 60000) return { ...r, reason: `quiet for only ${Math.max(0, Math.floor(age / 60000))} of ${quietMinutes} min` };
  return r;
}

export function restartText(cfg, sinceMs, deadPids = []) {
  const pids = deadPids.length ? deadPids.join(', ') : '(none left a lock)';
  return cfg.restart.text.replaceAll('{time}', utcMinute(sinceMs)).replaceAll('{pids}', pids);
}

/**
 * One restart-resume check, for an orphaned session only. Send with the first-turn timeout: the new
 * runtime loads the session on this message.
 * @param {any} cfg @param {import('./log.mjs').Logger} log @param {ResumeIo} io
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
export async function maybeRestartResume(cfg, log, io) {
  const { hostInfo, session, ahpSession, dryRun = false, now = Date.now(), send, notify } = io;
  const s = cfg.restart;
  if (!s.enabled) return { state: 'off' };
  if (exists(cfg.pendingContinueFile)) { log.info('restart resume: a continue is owed; the pending continue decides'); return { state: 'pending' }; }
  const c = restartCandidate(tailEvents(path.join(session.dir, 'events.jsonl'), { maxEvents: 200 }), { now, quietMinutes: s.quietMinutes });
  if (c.reason) { log.info(`restart resume: not resuming (${c.reason})`); return { state: 'none', reason: c.reason }; }
  if (activeRepoSessions(hostInfo, cfg.repoFolder).length) { log.info('restart resume: the host lists the session as active; waiting'); return { state: 'wait', reason: 'active' }; }
  if (!ahpSession) { log.warn('restart resume: no AHP session URI known; cannot send continue'); return { state: 'no-ahp' }; }

  let st = null;
  try { st = readJson(cfg.restartStateFile); } catch { /* none yet */ }
  if (!st || st.key !== c.key) st = { key: c.key, tries: 0, gave_up: false };
  const save = () => { if (!dryRun) writeJsonAtomic(cfg.restartStateFile, st); };
  if (st.gave_up) return { state: 'gave-up' };
  if (st.tries >= s.maxTries) {
    log.warn(`restart resume: gave up after ${st.tries} tries; a person is needed`);
    st.gave_up = true;
    save();
    if (!dryRun) await notify('Agent idle after a host restart: resume needed', `The automatic continue was tried ${st.tries} times. Open the session and send: continue. See ${cfg.logFile}.`);
    return { state: 'gave-up' };
  }
  const at = utcMinute(/** @type {number} */ (c.since));
  const text = restartText(cfg, /** @type {number} */ (c.since), session.deadPids ?? []);
  st.tries += 1;
  st.last_try = new Date(now).toISOString();
  if (dryRun) {
    log.info(`restart resume: would send continue (try ${st.tries}), last event ${at}, dead runtime ${session.deadPids?.join(', ') || 'none'}`);
    return { state: 'would-resume', text };
  }
  save();
  const sentAt = Date.now();
  const res = await send(text);
  const turn = res.ok ? await io.outcome(sentAt) : null;
  log.info(`restart resume try ${st.tries}: ${res.ok ? `ok, turn outcome: ${turn?.outcome}` : 'failed'}: ${res.detail}`);
  if (res.ok && turn?.outcome === 'auth') {
    // The continue loaded the session into the new runtime, so it holds a live lock from now on and
    // this check will not run again: the pending continue owes it from here.
    io.owe({ kind: 'restart', text, at });
    st.gave_up = true;
    save();
    await notify('Agent not resumed: Copilot sign-in missing', `The agent host restarted and has no Copilot sign-in yet. Open VS Code (it reconnects to the host and passes your sign-in); the watcher retries every ${cfg.watch.intervalMinutes} minutes.`);
    return { state: 'resumed', tries: st.tries, owed: true };
  }
  if (res.ok) await notify('Agent resumed after a host restart', `Its turn was lost when the runtime restarted (last event ${at}). No action needed.`);
  return { state: res.ok ? 'resumed' : 'resume-failed', tries: st.tries };
}
