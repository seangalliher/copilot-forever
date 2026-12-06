// Stop resume, restart resume, the orphaned-session lookup and the clean-shutdown trim check, on
// synthetic logs with injected send/notify/outcome (no host needed).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS, resolveConfig, validate } from '../src/config.mjs';
import { cleanShutdownAfterRequest, findOrphanedSession } from '../src/session.mjs';
import { isWork, maybeRestartResume, maybeStopResume, readStopMarker, resolveMarkerStop, restartCandidate, stopCandidate, workedSince } from '../src/stop.mjs';
import { parseUtc } from '../src/util.mjs';
import { maybePendingContinue, recordPendingContinue } from '../src/watch.mjs';
import { keepAliveConfig, safePointSnippet } from '../src/goal-loop.mjs';
import { continueTurnLines, logger, rm, ROOT, SID, tmpDir } from './helpers.mjs';

const root = tmpDir('cf-stop-');
after(() => rm(root));

const T0 = Date.parse('2026-11-26T10:14:00.000Z');
const MIN = 60000;
let n = 0;
/** An event at T0 + min minutes. */
const ev = (type, min, data = {}) => ({ type, data, id: `e${++n}`, timestamp: new Date(T0 + min * MIN).toISOString(), parentId: null });
/** A working turn that ends the session with task_complete at T0, then the runtime unloading it (as seen 2026-11-26). */
const stopped = () => [
  ev('user.message', -5), ev('assistant.turn_start', -5), ev('assistant.message', -4),
  ev('tool.execution_start', -1, { toolName: 'task_complete' }), ev('tool.execution_complete', -0.5),
  ev('session.task_complete', 0), ev('assistant.turn_end', 0.01),
  ev('hook.start', 0.5, { hookType: 'sessionEnd', input: { reason: 'user_exit' } }), ev('hook.end', 0.5, { hookType: 'sessionEnd' }),
  ev('session.shutdown', 0.6),
];
const at = (min) => T0 + min * MIN;

// ---- the decision from the log ----------------------------------------------------------------

test('parseUtc reads a time with no zone as UTC, and keeps an explicit zone', () => {
  assert.equal(parseUtc('2026-11-27T10:45:00'), Date.parse('2026-11-27T10:45:00Z'));
  assert.equal(parseUtc('2026-11-27 10:45:00'), Date.parse('2026-11-27T10:45:00Z'));
  assert.equal(parseUtc('2026-11-27T10:45:00Z'), Date.parse('2026-11-27T10:45:00Z'));
  assert.equal(parseUtc('2026-11-27T12:45:00+02:00'), Date.parse('2026-11-27T10:45:00Z'));
  assert.ok(Number.isNaN(parseUtc('soon')));
  assert.ok(Number.isNaN(parseUtc(undefined)));
});

test('stopCandidate: an unexplained stop is resumed once quiet; the runtime unloading it is not work', () => {
  const events = stopped();
  const c = stopCandidate(events, { now: at(16) });
  assert.equal(c.reason, null);
  assert.equal(c.since, T0);
  assert.equal(c.key, events[5].id);
  assert.match(stopCandidate(events, { now: at(10) }).reason, /stopped only 10 of 15 min ago/);
  // A message arriving (its userPromptSubmitted hook) or a new turn: the stop is over.
  assert.match(stopCandidate([...events, ev('hook.start', 1, { hookType: 'userPromptSubmitted' })], { now: at(16) }).reason, /does not end with task_complete/);
  assert.match(stopCandidate([...events, ev('assistant.turn_start', 1)], { now: at(16) }).reason, /does not end with task_complete/);
  // A turn that ended without task_complete is stall resume's business.
  assert.match(stopCandidate(events.slice(0, 3).concat(ev('assistant.turn_end', -3)), { now: at(16) }).reason, /does not end with task_complete/);
  assert.equal(stopCandidate([], {}).key, null);
});

test('stopCandidate: a trim request, an owed continue or a trim archived around the stop explains it', () => {
  const events = stopped();
  assert.match(stopCandidate(events, { now: at(16), requested: true }).reason, /trim is requested/);
  assert.match(stopCandidate(events, { now: at(16), pendingOwed: true }).reason, /continue is owed/);
  assert.match(stopCandidate(events, { now: at(16), trimRequestTimes: [at(-1)] }).reason, /for a log trim/);
  assert.equal(stopCandidate(events, { now: at(16), trimRequestTimes: [at(-45)] }).reason, null, 'an older trim does not explain it');
});

test('resolveMarkerStop: a marker belongs to the last stop before it with no work between, else the next stop', () => {
  const events = stopped();
  const tc = 5;
  assert.deepEqual(resolveMarkerStop(events, at(3)), { index: tc, stale: false }, 'marked after the fact');
  assert.deepEqual(resolveMarkerStop(events, at(-2)), { index: tc, stale: false }, 'marked just before stopping');
  // Work after the first stop, then a second stop: a marker written after that work belongs to the second.
  const two = [...events, ev('user.message', 5), ev('assistant.turn_start', 5), ev('session.task_complete', 9), ev('assistant.turn_end', 9)];
  assert.deepEqual(resolveMarkerStop(two, at(6)), { index: two.length - 2, stale: false });
  assert.deepEqual(resolveMarkerStop(events, at(-60)), { index: -1, stale: true }, 'older than the log read');
  assert.equal(resolveMarkerStop(events.slice(0, 3), at(-3)).index, -1, 'a stop not made yet');
});

test('stopCandidate: a marker for this stop keeps it stopped; one for an earlier stop is archived', () => {
  const events = stopped();
  const c = stopCandidate(events, { now: at(16), markerMs: at(2) });
  assert.equal(c.marker, true);
  assert.match(c.reason, /recorded in the stop marker/);
  assert.equal(c.archiveMarker, false);
  // The session worked after the marked stop and stopped again: archive it, and the new stop is unexplained.
  const later = [...events, ev('user.message', 30), ev('assistant.turn_start', 30), ev('session.task_complete', 40), ev('assistant.turn_end', 40)];
  const d = stopCandidate(later, { now: at(60), markerMs: at(2) });
  assert.equal(d.archiveMarker, true);
  assert.equal(d.marker, false);
  assert.equal(d.reason, null);
  // A stale marker is archived once the log shows any work.
  assert.equal(stopCandidate(events, { now: at(16), markerMs: at(-600) }).archiveMarker, true);
});

test('isWork and workedSince: turns and messages count, runtime bookkeeping does not', () => {
  assert.equal(isWork({ type: 'session.shutdown' }), false);
  assert.equal(isWork({ type: 'hook.start', data: { hookType: 'sessionEnd' } }), false);
  assert.equal(isWork({ type: 'hook.start', data: { hookType: 'userPromptSubmitted' } }), true);
  assert.equal(isWork({ type: 'user.message' }), true);
  const s = makeLog('worked', stopped());
  assert.equal(workedSince(s.file, at(1)), false, 'the unload after the stop is not work');
  fs.appendFileSync(s.file, JSON.stringify(ev('assistant.turn_start', 20)) + '\n');
  assert.equal(workedSince(s.file, at(1)), true);
  assert.equal(workedSince(path.join(s.dir, 'missing.jsonl'), 0), false);
});

test('restartCandidate: a turn that never ended, quiet 5 min, with no error', () => {
  const lost = [ev('user.message', -10), ev('assistant.turn_start', -10), ev('tool.execution_start', -9, { toolName: 'powershell' })];
  assert.equal(restartCandidate(lost, { now: at(-3) }).reason, null);
  assert.equal(restartCandidate(lost, { now: at(-3) }).since, at(-9));
  assert.match(restartCandidate(lost, { now: at(-7) }).reason, /quiet for only 2 of 5 min/);
  assert.match(restartCandidate([...lost, ev('assistant.turn_end', -8)], { now: at(0) }).reason, /last turn ended/);
  assert.match(restartCandidate([...lost, ev('session.error', -8, { message: 'dns error' })], { now: at(0) }).reason, /network resume decides/);
  assert.equal(restartCandidate([], {}).key, null);
});

// ---- the orphaned-session lookup and the clean-shutdown check ----------------------------------

function orphanSetup(name, { cwd = null, statusId = SID, events = stopped() } = {}) {
  const base = path.join(root, name);
  const repo = path.join(base, 'repo');
  const cfg = resolveConfig({ repoFolder: repo, stateDir: path.join(base, 'state'), copilotHome: path.join(base, 'copilot') }, base);
  const dir = path.join(cfg.sessionStateDir, SID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${SID}\ncwd: ${JSON.stringify(cwd ?? repo)}\n`);
  fs.mkdirSync(path.dirname(cfg.files.status), { recursive: true });
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  if (statusId) fs.writeFileSync(cfg.files.status, JSON.stringify({ session_id: statusId, ahp_session: 'ahp-session:/x' }));
  const lock = (pid, mtimeMs = Date.now() - 3600000) => {
    const f = path.join(dir, `inuse.${pid}.lock`);
    fs.writeFileSync(f, '');
    fs.utimesSync(f, mtimeMs / 1000, mtimeMs / 1000);
  };
  return { cfg, dir, file: path.join(dir, 'events.jsonl'), lock };
}

test('findOrphanedSession: no live runtime holds the status file session', () => {
  const s = orphanSetup('orphan');
  const now = Date.now();
  s.lock(4242, now - 3600000);
  // The lock's process is gone.
  let o = findOrphanedSession(s.cfg, new Map(), { now });
  assert.ok(o);
  assert.equal(o.id, SID);
  assert.equal(o.orphaned, true);
  assert.equal(o.runtimePid, null);
  assert.deepEqual(o.deadPids, [4242]);
  // Its PID now belongs to a process started after the lock was written: reused, still orphaned.
  o = findOrphanedSession(s.cfg, new Map([[4242, { ppid: 1, exe: 'x', start: now - 60000 }]]), { now });
  assert.deepEqual(o?.deadPids, [4242]);
  // A process that started before the lock holds it: not orphaned.
  assert.equal(findOrphanedSession(s.cfg, new Map([[4242, { ppid: 1, exe: 'x', start: now - 7200000 }]]), { now }), null);
  // Unknown start time: treated as live.
  assert.equal(findOrphanedSession(s.cfg, new Map([[4242, { ppid: 1, exe: 'x', start: NaN }]]), { now }), null);
});

test('findOrphanedSession: no lock at all is orphaned (unloaded); other folders, old logs and no status are not', () => {
  const s = orphanSetup('unloaded');
  assert.deepEqual(findOrphanedSession(s.cfg, new Map())?.deadPids, []);
  assert.equal(findOrphanedSession(orphanSetup('elsewhere', { cwd: path.join(root, 'other') }).cfg, new Map()), null);
  assert.equal(findOrphanedSession(orphanSetup('nostatus', { statusId: null }).cfg, new Map()), null);
  assert.equal(findOrphanedSession(orphanSetup('badid', { statusId: '../x' }).cfg, new Map()), null);
  const old = orphanSetup('old');
  const t = (Date.now() - 25 * 3600000) / 1000;
  fs.utimesSync(old.file, t, t);
  assert.equal(findOrphanedSession(old.cfg, new Map()), null, 'quiet for over a day');
});

test('cleanShutdownAfterRequest: only a log ending in session.shutdown written after the request', () => {
  const s = orphanSetup('clean');
  const session = { id: SID, dir: s.dir };
  assert.equal(cleanShutdownAfterRequest(session, { requested_at: new Date(at(-1)).toISOString(), session_id: SID }), true);
  assert.equal(cleanShutdownAfterRequest(session, { requested_at: new Date(at(-1)).toISOString().replace('Z', '') }), true, 'no zone: read as UTC');
  assert.equal(cleanShutdownAfterRequest(session, { requested_at: new Date(at(5)).toISOString() }), false, 'shutdown before the request');
  assert.equal(cleanShutdownAfterRequest(session, { requested_at: new Date(at(-1)).toISOString(), session_id: 'other' }), false);
  assert.equal(cleanShutdownAfterRequest(session, {}), false);
  assert.equal(cleanShutdownAfterRequest(session, null), false);
  const busy = orphanSetup('notshut', { events: stopped().slice(0, 7) });
  assert.equal(cleanShutdownAfterRequest({ id: SID, dir: busy.dir }, { requested_at: new Date(at(-1)).toISOString() }), false, 'last event is not a shutdown');
  // A shutdown event megabytes long (as on a real host) is read by its ends.
  const big = orphanSetup('bigshut', { events: [...stopped().slice(0, 9), { ...ev('session.shutdown', 0.6), data: { blob: 'x'.repeat(200000) } }] });
  assert.equal(cleanShutdownAfterRequest({ id: SID, dir: big.dir }, { requested_at: new Date(at(-1)).toISOString() }), true);
});

// ---- one watcher check, end to end --------------------------------------------------------------

function makeLog(name, events) {
  const s = orphanSetup(name, { events });
  const old = at(1) / 1000;
  fs.utimesSync(s.file, old, old);
  return s;
}

/** A stop-resume / restart-resume io with recorded sends, notes and owed continues. */
function io(s, { ok = true, outcome = 'working' } = {}) {
  const sent = [], notes = [], owed = [];
  return {
    sent, notes, owed,
    o: {
      hostInfo: { sessions: [] }, session: { id: SID, dir: s.dir, deadPids: [4242] }, ahpSession: 'ahp-session:/x',
      send: async (t) => { sent.push(t); return ok ? { ok: true, detail: 'working' } : { ok: false, detail: 'busy' }; },
      notify: async (title) => { notes.push(title); },
      outcome: async () => ({ outcome, detail: outcome }),
      owe: (x) => { owed.push(x); },
    },
  };
}

test('maybeStopResume: one continue that restates the rule, then the state keeps it from repeating early', async () => {
  const s = makeLog('stop-send', stopped());
  const x = io(s);
  const r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) });
  assert.equal(r.state, 'resumed');
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /^Continue\. You ended the session with task_complete at 2026-11-26 10:14Z, with no trim request and no stop marker \(logs\/agent-stop\.json\)\./);
  assert.deepEqual(x.notes, ['Agent resumed after an unexplained stop']);
  const st = JSON.parse(fs.readFileSync(s.cfg.stopStateFile, 'utf8'));
  assert.equal(st.tries, 1);
  assert.equal(st.recent.length, 1);
  // The same stop again within retryMinutes: wait.
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(20) })).state, 'wait');
});

test('maybeStopResume: a refused continue is retried after retryMinutes, then a person is asked once', async () => {
  const s = makeLog('stop-refused', stopped());
  const x = io(s, { ok: false });
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).state, 'resume-failed');
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(30) })).state, 'wait');
  const last = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(37) });
  assert.equal(last.gaveUp, true, 'the second (last) try failed too');
  assert.equal(x.sent.length, 2);
  assert.deepEqual(x.notes, ['Agent stopped with no reason recorded']);
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(80) })).state, 'gave-up');
});

test('maybeStopResume: at most maxPerDay continues across stops', async () => {
  const s = makeLog('stop-day', stopped());
  s.cfg.stop.maxPerDay = 1;
  const x = io(s);
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).state, 'resumed');
  // A new unexplained stop later the same day.
  fs.appendFileSync(s.file, [ev('user.message', 20), ev('assistant.turn_start', 20), ev('session.task_complete', 30), ev('assistant.turn_end', 30)].map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.utimesSync(s.file, at(31) / 1000, at(31) / 1000);
  const r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(60) });
  assert.equal(r.state, 'gave-up');
  assert.equal(x.sent.length, 1);
  assert.match(x.notes.at(-1), /no reason recorded/);
});

test('maybeStopResume: with a marker, no continue, one notice, and the marker is archived once the session works', async () => {
  const s = makeLog('stop-marker', stopped());
  fs.writeFileSync(s.cfg.files.stopMarker, JSON.stringify({ stopped_at: '2026-11-26T10:15:00', reason: 'needs a product decision', needs: 'pick A or B' }));
  assert.equal(readStopMarker(s.cfg.files.stopMarker)?.atMs, at(1), 'stopped_at with no zone is UTC');
  const x = io(s);
  let r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(30) });
  assert.equal(r.state, 'marker');
  assert.deepEqual(x.notes, ['Agent stopped for you']);
  assert.equal(x.sent.length, 0);
  r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(40) });
  assert.equal(r.state, 'marker');
  assert.equal(x.notes.length, 1, 'notified once per stop');
  // The operator answers; the session works and stops again (with no marker for the new stop).
  fs.appendFileSync(s.file, [ev('user.message', 60), ev('assistant.turn_start', 60), ev('session.task_complete', 70), ev('assistant.turn_end', 70)].map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.utimesSync(s.file, at(71) / 1000, at(71) / 1000);
  r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(90) });
  assert.ok(!fs.existsSync(s.cfg.files.stopMarker), 'moved away');
  assert.equal(fs.readdirSync(s.cfg.files.stopHistory).filter((f) => /^agent-stop-.*\.json$/.test(f)).length, 1);
  assert.equal(r.state, 'resumed', 'the new stop is unexplained');
});

test('maybeStopResume: an unreadable marker still explains the stop; dry run writes and moves nothing', async () => {
  const s = makeLog('stop-dry', stopped());
  fs.writeFileSync(s.cfg.files.stopMarker, 'not json');
  fs.utimesSync(s.cfg.files.stopMarker, at(2) / 1000, at(2) / 1000);
  const x = io(s);
  const r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(30), dryRun: true });
  assert.equal(r.state, 'marker');
  assert.equal(r.reason, '(unreadable marker)');
  assert.equal(x.notes.length, 0);
  assert.ok(!fs.existsSync(s.cfg.stopStateFile));
  fs.rmSync(s.cfg.files.stopMarker);
  const d = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(30), dryRun: true });
  assert.equal(d.state, 'would-resume');
  assert.equal(x.sent.length, 0);
  assert.ok(!fs.existsSync(s.cfg.stopStateFile));
});

test('maybeStopResume: a missing sign-in hands the continue to the pending continue', async () => {
  const s = makeLog('stop-auth', stopped());
  const x = io(s, { outcome: 'auth' });
  const r = await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) });
  assert.equal(r.owed, true);
  assert.equal(x.owed.length, 1);
  assert.equal(x.owed[0].kind, 'stop');
  assert.match(x.owed[0].text, /^Continue\. You ended the session/);
  assert.deepEqual(x.notes, ['Agent not resumed: Copilot sign-in missing']);
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(60) })).state, 'gave-up', 'not retried here');
});

test('maybeStopResume: off, or a trim request or owed continue, sends nothing', async () => {
  const s = makeLog('stop-explained', stopped());
  const x = io(s);
  fs.writeFileSync(s.cfg.files.request, '{}');
  assert.match((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).reason, /trim is requested/);
  fs.rmSync(s.cfg.files.request);
  fs.writeFileSync(s.cfg.pendingContinueFile, '{}');
  assert.match((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).reason, /continue is owed/);
  fs.rmSync(s.cfg.pendingContinueFile);
  fs.mkdirSync(s.cfg.files.history, { recursive: true });
  fs.writeFileSync(path.join(s.cfg.files.history, 'trim-request-20261126T101300Z.json'), JSON.stringify({ requested_at: '2026-11-26T10:13:00Z' }));
  assert.match((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).reason, /for a log trim/);
  s.cfg.stop.enabled = false;
  assert.equal((await maybeStopResume(s.cfg, logger(), { ...x.o, now: at(16) })).state, 'off');
  assert.equal(x.sent.length, 0);
});

test('maybeRestartResume: one continue naming the lost turn; three tries, then a person', async () => {
  const lost = [ev('user.message', -10), ev('assistant.turn_start', -10), ev('tool.execution_start', -9, { toolName: 'powershell' })];
  const s = makeLog('restart', lost);
  const x = io(s, { ok: false });
  for (let i = 1; i <= 3; i++) assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0) })).state, 'resume-failed');
  assert.match(x.sent[0], /^Continue\. The agent host's runtime restarted while your turn was running \(your last event was at 2026-11-26 10:05Z; runtime PID 4242 is gone\)/);
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0) })).state, 'gave-up');
  assert.deepEqual(x.notes, ['Agent idle after a host restart: resume needed']);
  assert.equal(x.sent.length, 3);
});

test('maybeRestartResume: resumed; a missing sign-in is owed; an active host, an owed continue or an ended turn sends nothing', async () => {
  const lost = [ev('user.message', -10), ev('assistant.turn_start', -10), ev('tool.execution_start', -9, { toolName: 'powershell' })];
  let s = makeLog('restart-ok', lost);
  let x = io(s);
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0) })).state, 'resumed');
  assert.deepEqual(x.notes, ['Agent resumed after a host restart']);
  s = makeLog('restart-auth', lost);
  x = io(s, { outcome: 'auth' });
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0) })).owed, true);
  assert.equal(x.owed[0].kind, 'restart');
  s = makeLog('restart-wait', lost);
  x = io(s);
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0), hostInfo: { sessions: [{ workingDirectories: [s.cfg.repoFolder], resource: 'ahp-session:/x' }] } })).state, 'wait');
  fs.writeFileSync(s.cfg.pendingContinueFile, '{}');
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(0) })).state, 'pending');
  s = makeLog('restart-ended', stopped());
  x = io(s);
  assert.equal((await maybeRestartResume(s.cfg, logger(), { ...x.o, now: at(30) })).state, 'none');
  assert.equal(x.sent.length, 0);
});

// ---- the owed continue after a stop or restart resume -------------------------------------------

test('pending continue of kind stop: sends its own text; the runtime unloading the session does not clear it, a real turn does', async () => {
  const s = makeLog('pending-stop', stopped());
  recordPendingContinue(s.cfg, logger(), { ahpSession: 'ahp-session:/x', sessionDir: s.dir, trimmedAt: '2026-11-26 10:14Z', reason: 'auth', kind: 'stop', text: 'Continue. You ended the session with task_complete at X.' });
  const p = JSON.parse(fs.readFileSync(s.cfg.pendingContinueFile, 'utf8'));
  assert.equal(p.kind, 'stop');
  assert.ok(p.since);
  // The runtime reloads and unloads the session: writes, but no work.
  fs.appendFileSync(s.file, continueTurnLines('unknown', Date.now() + 1000));
  const sent = [], notes = [];
  const pio = {
    listening: async () => true,
    send: async (uri, text) => { sent.push(text); return { ok: true, detail: 'working' }; },
    notify: async (title) => { notes.push(title); },
    outcome: async () => ({ outcome: 'working', detail: 'x' }),
  };
  const r = await maybePendingContinue(s.cfg, logger(), pio);
  assert.equal(r.state, 'resumed');
  assert.deepEqual(sent, ['Continue. You ended the session with task_complete at X.']);
  assert.deepEqual(notes, ['Agent resumed after an unexplained stop']);
  // Owed again, then the session works by hand: cleared without sending.
  recordPendingContinue(s.cfg, logger(), { ahpSession: 'ahp-session:/x', sessionDir: s.dir, trimmedAt: 'T', reason: 'auth', kind: 'restart', text: 'Continue. R.' });
  fs.appendFileSync(s.file, JSON.stringify({ type: 'user.message', data: {}, id: 'hand', timestamp: new Date(Date.now() + 5000).toISOString() }) + '\n');
  assert.equal((await maybePendingContinue(s.cfg, logger(), pio)).state, 'cleared');
  assert.equal(sent.length, 1);
});

// ---- config and instructions ---------------------------------------------------------------------

test('instructions: the snippet and the goal-loop Orchestrator name the stop marker', () => {
  const snippet = safePointSnippet();
  assert.match(snippet, /## Deliberate stops: write the stop marker/);
  assert.match(snippet, /write `\.goal-loop\/agent-stop\.json`/);
  assert.doesNotMatch(snippet, /\{\{stopMarker\}\}/);
  assert.match(snippet, /"Continue\. You ended the session with task_complete"/, 'explains the stop-resume message');
  const ka = keepAliveConfig({}, '/some/repo');
  assert.equal(ka.files.stopMarker, '.goal-loop/agent-stop.json');
  const orch = fs.readFileSync(path.join(ROOT, 'templates', 'goal-loop', 'agents', 'orchestrator.agent.md'), 'utf8');
  assert.match(orch, /## Stopping[\s\S]*Before every deliberate stop other than a log trim, write the handoff and then `\.goal-loop\/agent-stop\.json`/);
});

test('config: stop and restart defaults, paths and validation', () => {
  assert.equal(DEFAULTS.stop.quietMinutes, 15);
  assert.equal(DEFAULTS.stop.maxPerDay, 6);
  assert.equal(DEFAULTS.restart.quietMinutes, 5);
  assert.equal(DEFAULTS.restart.maxTries, 3);
  const cfg = resolveConfig({ repoFolder: '/r' }, '/cfg');
  assert.equal(path.basename(cfg.files.stopMarker), 'agent-stop.json');
  assert.match(cfg.stopStateFile, /stop-copilot-forever\.json$/);
  assert.match(cfg.restartStateFile, /restart-copilot-forever\.json$/);
  const bad = { ...structuredClone(DEFAULTS), repoFolder: '/r', stop: { ...DEFAULTS.stop, maxPerDay: 0, enabled: 'yes' }, restart: { ...DEFAULTS.restart, maxTries: 0, text: ' ' }, files: { ...DEFAULTS.files, stopMarker: '' } };
  const p = validate(bad);
  for (const k of ['stop.maxPerDay', 'stop.enabled', 'restart.maxTries', 'restart.text', 'files.stopMarker']) assert.ok(p.some((x) => x.includes(k)), k);
});
