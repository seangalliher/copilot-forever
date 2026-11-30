// Escalating an overdue trim (src/escalate.mjs) and the forced trim's own checks (forcedTrim in
// src/watch.mjs), with injected send/notify, process tables and host listings (no host needed).
// The e2e test covers the forced trim against the fake host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS, resolveConfig, validate } from '../src/config.mjs';
import {
  busyProcesses, compactionSummaryHead, forceAtMiB, forcedContinueText, forcedHandoffNote, maybeEscalate, nudgeText, trimStatusLine, withTrimStatus,
} from '../src/escalate.mjs';
import { cpuTimeSeconds, executablePath, processTable } from '../src/proc.mjs';
import { forcedTrim, pendingText } from '../src/watch.mjs';
import { fixtureEvents, logger, makeSession, rm, SID, tmpDir } from './helpers.mjs';

const root = tmpDir('cf-escalate-');
after(() => rm(root));
const MIN = 60000;
const T0 = Date.parse('2026-11-28T00:00:00Z');

function setup(name, trim = {}) {
  const cfg = resolveConfig({ repoFolder: path.join(root, name, 'repo'), stateDir: path.join(root, name, 'state'), trim: { thresholdMiB: 400, ...trim } }, root);
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const sent = [], notes = [], forced = [];
  let ok = true;
  /** @type {{ state: string, reason?: string }} */
  let forceResult = { state: 'refused', reason: 'the session is not idle (the host lists the session as active)' };
  const io = {
    send: async (text) => { sent.push(text); return ok ? { ok: true, detail: 'working' } : { ok: false, detail: 'the chat is busy (status 8); not sending' }; },
    notify: async (title, body) => { notes.push({ title, body }); },
    forceTrim: async (overdue) => { forced.push(overdue); return forceResult; },
  };
  const status = (mibs) => ({ session_id: SID, size_mib: mibs, threshold_mib: 400, trim_due: mibs >= 400 });
  const run = (mibs, now, extra = {}) => maybeEscalate(cfg, extra.log ?? logger(), { ...io, status: status(mibs), now, ...extra });
  const state = () => JSON.parse(fs.readFileSync(cfg.trimDueStateFile, 'utf8'));
  return { cfg, sent, notes, forced, io, run, state, busy: () => { ok = false; }, free: () => { ok = true; }, forceWill: (r) => { forceResult = r; } };
}

test('trimStatusLine and withTrimStatus state size, threshold and trim_due', () => {
  const cfg = resolveConfig({ repoFolder: '/r', trim: { thresholdMiB: 400 } }, '/cfg');
  assert.equal(trimStatusLine(cfg, 100 * 1048576), 'Session log: 100 MiB, trim threshold 400 MiB, trim_due: false.');
  assert.match(trimStatusLine(cfg, 650.2 * 1048576), /^Session log: 650\.2 MiB, trim threshold 400 MiB, trim_due: true\. Start no new background work; at your next safe point write the handoff addendum and logs\/trim-request\.json, then stop\.$/);
  assert.equal(withTrimStatus(cfg, 'Continue.', 0), 'Continue. Session log: 0 MiB, trim threshold 400 MiB, trim_due: false.');
  assert.equal(withTrimStatus(cfg, 'Continue.', NaN), 'Continue.', 'size unknown: unchanged');
});

test('the nudge is sent once per interval after nudgeAfterMinutes, and a refused one is retried next run', async () => {
  const s = setup('nudge', { nudgeAfterMinutes: 120, nudgeEveryMinutes: 60, notifyAfterMinutes: 0, forceAtMiB: 0 });
  assert.equal((await s.run(650, T0)).nudge, 'not-yet');
  assert.equal(s.state().due_since, '2026-11-28T00:00:00Z');
  assert.equal((await s.run(650, T0 + 119 * MIN)).nudge, 'not-yet');
  assert.equal(s.sent.length, 0);

  assert.equal((await s.run(650, T0 + 120 * MIN)).nudge, 'sent');
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /^Trim due \(650 MiB, threshold 400 MiB, due for 2 h\): at your next safe point, write the handoff addendum to logs\/agent-handoff\.md and the request file logs\/trim-request\.json, then stop/);
  assert.match(s.sent[0], /start no new background or overlapped work/);
  assert.equal((await s.run(650, T0 + 130 * MIN)).nudge, 'wait');
  assert.equal((await s.run(650, T0 + 179 * MIN)).nudge, 'wait');
  assert.equal(s.sent.length, 1, 'once per interval');

  s.busy();
  assert.equal((await s.run(650, T0 + 180 * MIN)).nudge, 'failed');
  assert.equal(s.state().nudges, 1, 'a refused nudge does not count');
  s.free();
  assert.equal((await s.run(650, T0 + 190 * MIN)).nudge, 'sent', 'retried on the next run');
  assert.equal(s.state().nudges, 2);
  assert.equal(s.state().last_nudge, new Date(T0 + 190 * MIN).toISOString().replace('.000Z', 'Z'));
  assert.equal(s.notes.length, 0);
});

test('the operator is notified at notifyAfterMinutes, then at most that often, and the clock survives restarts', async () => {
  const s = setup('notify', { nudgeAfterMinutes: 120, nudgeEveryMinutes: 60, notifyAfterMinutes: 720 });
  await s.run(500, T0);
  // A watcher restart: the state is read from disk, so the trim stays due since T0.
  assert.equal((await s.run(500, T0 + 719 * MIN)).notify, 'not-yet');
  assert.equal(s.notes.length, 0);
  const r = await s.run(500, T0 + 720 * MIN);
  assert.equal(r.notify, 'notified');
  assert.equal(r.overdueMinutes, 720);
  assert.equal(s.notes.length, 1);
  assert.equal(s.notes[0].title, 'Agent log trim overdue (500 MiB)');
  assert.match(s.notes[0].body, /a trim has been due for 12 h\. The agent was nudged 1 time and has not requested it\. The watcher trims without a request at 800 MiB/);
  assert.equal((await s.run(500, T0 + 1000 * MIN)).notify, 'wait');
  assert.equal((await s.run(500, T0 + 1440 * MIN)).notify, 'notified');
  assert.equal(s.notes.length, 2);
  assert.equal(s.forced.length, 0, 'below the forced-trim size');
});

test('a trim no longer due clears the record, and a new episode starts its own clock', async () => {
  const s = setup('clear', { nudgeAfterMinutes: 10 });
  await s.run(450, T0);
  assert.ok(fs.existsSync(s.cfg.trimDueStateFile));
  assert.equal((await s.run(1, T0 + 60 * MIN)).state, 'not-due');
  assert.ok(!fs.existsSync(s.cfg.trimDueStateFile));
  assert.equal((await s.run(450, T0 + 120 * MIN)).nudge, 'not-yet', 'the new episode is not overdue yet');
  assert.equal(s.state().due_since, new Date(T0 + 120 * MIN).toISOString().replace('.000Z', 'Z'));
});

test('a continue already sent this run (network or stall resume) holds back the nudge and the forced trim', async () => {
  const s = setup('sent', { nudgeAfterMinutes: 10 });
  await s.run(900, T0, { sentThisRun: true });
  const r = await s.run(900, T0 + 60 * MIN, { sentThisRun: true });
  assert.equal(r.nudge, 'skipped');
  assert.equal(r.force, 'skipped');
  assert.equal(s.sent.length + s.forced.length, 0);
});

test('past forceAtMiB the forced trim is tried every run; a refusal notifies once per notify period and the nudges go on', async () => {
  const s = setup('force', { nudgeAfterMinutes: 120, notifyAfterMinutes: 720 });
  assert.equal(forceAtMiB(s.cfg), 800, 'default: twice the threshold');
  await s.run(799, T0);
  assert.equal(s.forced.length, 0);
  let r = await s.run(800, T0 + 10 * MIN);
  assert.equal(s.forced.length, 1);
  assert.equal(r.force.state, 'refused');
  assert.equal(s.notes.length, 1);
  assert.equal(s.notes[0].title, 'Agent log at 800 MiB: forced trim not done');
  assert.match(s.notes[0].body, /did not trim it: the session is not idle \(the host lists the session as active\)\. It checks again every run/);
  await s.run(810, T0 + 20 * MIN);
  assert.equal(s.forced.length, 2, 'tried again');
  assert.equal(s.notes.length, 1, 'not notified again within the period');
  r = await s.run(820, T0 + 130 * MIN);
  assert.equal(r.nudge, 'sent', 'nudged although the forced trim was refused');

  s.forceWill({ state: 'trimmed' });
  r = await s.run(830, T0 + 140 * MIN);
  assert.equal(r.state, 'forced');
  assert.ok(!fs.existsSync(s.cfg.trimDueStateFile), 'a forced trim ends the episode');

  const off = setup('force-off', { forceAtMiB: 0 });
  await off.run(5000, T0);
  assert.equal((await off.run(5000, T0 + 60 * MIN)).force, 'off');
  assert.equal(off.forced.length, 0);
});

test('dry run: prints every decision and writes, sends and notifies nothing', async () => {
  const s = setup('dry', { nudgeAfterMinutes: 120, notifyAfterMinutes: 720 });
  fs.writeFileSync(s.cfg.trimDueStateFile, JSON.stringify({ session_id: SID, due_since: '2026-11-27T00:00:00Z', nudges: 0, last_nudge: null, notified_at: null, force_notified_at: null }));
  const before = fs.readFileSync(s.cfg.trimDueStateFile, 'utf8');
  const log = logger();
  const r = await s.run(900, T0, { dryRun: true, log });
  assert.equal(r.nudge, 'would-send');
  assert.equal(r.notify, 'would-notify');
  const text = log.lines.join('\n');
  assert.match(text, /trim due for 1440 min \(900 MiB, threshold 400 MiB\)/);
  assert.match(text, /forced trim: not trimming \(the session is not idle/);
  assert.match(text, /forced trim: would notify that it did not trim/);
  assert.match(text, /nudge: would send nudge 1: Trim due \(900 MiB/);
  assert.match(text, /notify: would tell you the trim has been due for 24 h/);
  assert.equal(s.sent.length + s.notes.length, 0);
  assert.equal(fs.readFileSync(s.cfg.trimDueStateFile, 'utf8'), before, 'state untouched');

  const fresh = setup('dry-fresh');
  const log2 = logger();
  await fresh.run(450, T0, { dryRun: true, log: log2 });
  assert.ok(!fs.existsSync(fresh.cfg.trimDueStateFile), 'no state written');
  assert.match(log2.lines.join('\n'), /would record it as due since 2026-11-28T00:00:00Z[\s\S]*forced trim: not yet \(450 of 800 MiB\)[\s\S]*nudge: not yet \(due for 0 of 120 min\)/);
});

// ---- the forced trim's process check ---------------------------------------------------------------

test('processes are named after their executable, not a renamed main thread', async () => {
  assert.equal(executablePath(1, 'MainThread', 'darwin'), 'MainThread', 'macOS: comm is the executable path already');
  assert.equal(executablePath(2 ** 30, 'MainThread', 'linux'), 'MainThread', 'no /proc entry: comm');
  // A real snapshot names this test's own node process "node" (on Linux, Node 24's comm is "MainThread").
  const me = (await processTable()).get(process.pid);
  assert.match(me.name, /^node(\.exe)?$/i);
});

test('cpuTimeSeconds reads ps -o time on Linux and macOS', () => {
  assert.equal(cpuTimeSeconds('00:00:01'), 1);
  assert.equal(cpuTimeSeconds('1-02:03:04'), 93784);
  assert.equal(cpuTimeSeconds('3:05.50'), 185.5);
  assert.ok(Number.isNaN(cpuTimeSeconds('-')));
});

/** A Windows-like host tree as seen on a real machine: host -> server -> runtime, with idle helpers. */
function tree(over = {}) {
  const t = new Map([
    [10, { ppid: 1, name: 'code-tunnel.exe', start: 1, cpu: 50 }],
    [11, { ppid: 10, name: 'node.exe', start: 2, cpu: 300 }], // the host's server: its own
    [20, { ppid: 11, name: 'copilot-runtime.exe', start: 3, cpu: 900 }], // the session's runtime
    [21, { ppid: 20, name: 'conhost.exe', start: 3, cpu: 1 }],
    [22, { ppid: 20, name: 'cmd.exe', start: 4, cpu: 0.1 }], // an MCP server
    [23, { ppid: 22, name: 'dotnet.exe', start: 4, cpu: 12 }],
    [30, { ppid: 11, name: 'pwsh.exe', start: 5, cpu: 2 }], // an idle shell
    [99, { ppid: 1, name: 'unrelated.exe', start: 1, cpu: 0 }],
  ]);
  for (const [pid, e] of Object.entries(over)) {
    if (e === null) t.delete(Number(pid));
    else t.set(Number(pid), { ...t.get(Number(pid)), ...e });
  }
  return t;
}
const busy = (b, a) => busyProcesses(b, a, { hostPid: 10, runtimePid: 20, cpuSeconds: 2, seconds: 90 });

test('busyProcesses: long-lived idle processes under the host pass; the host and its runtime chain are its own', () => {
  assert.deepEqual(busy(tree(), tree({ 11: { cpu: 400 }, 20: { cpu: 960 }, 21: { cpu: 9 }, 23: { cpu: 13.5 }, 99: { cpu: 500 } })), []);
});

test('busyProcesses: a working, new, exited or unmeasured process under the host, or another runtime, is work', () => {
  assert.deepEqual(busy(tree(), tree({ 30: { cpu: 14 } })), ['pwsh.exe (pid 30) used 12 s of CPU in 90 s']);
  assert.deepEqual(busy(tree(), tree({ 31: { ppid: 30, name: 'node.exe', start: 9, cpu: 0 } })), ['node.exe (pid 31) started under the host during the idle check']);
  assert.deepEqual(busy(tree({ 31: { ppid: 30, name: 'node.exe', start: 9, cpu: 0 } }), tree()), ['node.exe (pid 31) exited during the idle check']);
  assert.deepEqual(busy(tree(), tree({ 30: { start: 5 + 60000 } })), ['pwsh.exe (pid 30) started under the host during the idle check', 'pwsh.exe (pid 30) exited during the idle check'], 'a reused pid is another process');
  // macOS and Linux derive the start from ps etime, so it moves by up to a second between snapshots.
  assert.deepEqual(busy(tree({ 30: { start: 1_000_000 } }), tree({ 30: { start: 1_000_000 + 1400 } })), [], 'start-time jitter is the same process');
  assert.deepEqual(busy(tree({ 30: { start: NaN } }), tree({ 30: { start: NaN } })), [], 'an unknown start on both sides is the same process');
  assert.deepEqual(busy(tree(), tree({ 30: { cpu: NaN } })), ['the CPU time of pwsh.exe (pid 30) is unknown']);
  const sub = { 40: { ppid: 20, name: 'copilot-runtime.exe', start: 3, cpu: 1 } };
  assert.deepEqual(busy(tree(sub), tree(sub)), ['another Copilot runtime copilot-runtime.exe (pid 40) runs under the host']);
});

// ---- forcedTrim with injected host listings and process tables ---------------------------------------

function forcedSetup(name, { quietMinutes = 30 } = {}) {
  const repo = path.join(root, name, 'repo');
  const copilotHome = path.join(root, name, 'copilot');
  const { dir, file } = makeSession(copilotHome, 'basic.jsonl', { cwd: repo });
  const old = Date.now() / 1000 - quietMinutes * 60;
  fs.utimesSync(file, old, old);
  const cfg = resolveConfig({ repoFolder: repo, copilotHome, stateDir: path.join(root, name, 'state'), trim: { thresholdMiB: 0.001 }, watch: { quietSeconds: 120, idleRecheckSeconds: 90 } }, root);
  const hostInfo = { host: { type: 'standalone', pid: 10, address: `localhost:${cfg.host.port}` }, sessions: [] };
  const session = { id: SID, dir, runtimePid: 20, size: fs.statSync(file).size };
  const waits = [];
  return {
    cfg, file, session, waits,
    c: (tables, extra = {}) => {
      let i = 0;
      return {
        hosts: [hostInfo], hostInfo, hostPid: 10, session, ahpSession: 'ahp-session:/x', status: { size_mib: 0.002 }, overdue: 600,
        table: async () => tables[Math.min(i++, tables.length - 1)], ps: async () => [hostInfo], wait: async (ms) => { waits.push(ms); }, ...extra,
      };
    },
  };
}

test('forcedTrim refuses while a process under the host works, and changes nothing', async () => {
  const f = forcedSetup('forced-busy');
  const before = fs.readFileSync(f.file, 'utf8');
  const r = await forcedTrim(f.cfg, logger(), f.c([tree(), tree({ 31: { ppid: 30, name: 'node.exe', start: 9, cpu: 40 } })]));
  assert.equal(r.state, 'refused');
  assert.match(/** @type {any} */ (r).reason, /^something is working under the host: node\.exe \(pid 31\) started under the host during the idle check$/);
  assert.deepEqual(f.waits, [90000], 'waited idleRecheckSeconds between the checks');
  const r2 = await forcedTrim(f.cfg, logger(), f.c([tree(), tree({ 23: { cpu: 30 } })]));
  assert.match(/** @type {any} */ (r2).reason, /dotnet\.exe \(pid 23\) used 18 s of CPU in 90 s/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
});

test('forcedTrim refuses a session that is not idle long enough, or active on the host', async () => {
  const f = forcedSetup('forced-quiet', { quietMinutes: 5 });
  const r = await forcedTrim(f.cfg, logger(), f.c([tree()]));
  assert.match(/** @type {any} */ (r).reason, /^the session is not idle \(the log was written 5 min ago and a forced trim needs 20 min of quiet\)$/);
  assert.equal(f.waits.length, 0);
  const g = forcedSetup('forced-active');
  const active = { host: { type: 'standalone', pid: 10, address: `localhost:${g.cfg.host.port}` }, sessions: [{ workingDirectories: [g.cfg.repoFolder] }] };
  const r2 = await forcedTrim(g.cfg, logger(), g.c([tree()], { ps: async () => [active] }));
  assert.match(/** @type {any} */ (r2).reason, /^the session is not idle on the second check \(the host lists the session as active\)$/);
  const r3 = await forcedTrim(g.cfg, logger(), g.c([tree()], { ps: async () => [] }));
  assert.equal(/** @type {any} */ (r3).reason, 'the host changed during the idle check');
});

test('forcedTrim with every check passing: a dry run reports the trim it would do and changes nothing', async () => {
  const f = forcedSetup('forced-dry');
  const before = fs.readFileSync(f.file, 'utf8');
  const log = logger();
  const r = await forcedTrim(f.cfg, log, f.c([tree(), tree({ 23: { cpu: 13 } })], { dryRun: true }));
  assert.equal(r.state, 'would-trim');
  const text = log.lines.join('\n');
  assert.match(text, /forced trim of 00000000-0000-4000-8000-000000000001: 0\.002 MiB, trim due for 10 h with no request; every check passed/);
  assert.match(text, /would trim 00000000-0000-4000-8000-000000000001: 17 -> 9 events/);
  assert.match(text, /forced trim: would stop host 10, trim .*, append a handoff note to .*agent-handoff\.md, restart the host, send the forced-trim continue/);
  assert.equal(f.waits.length, 0, 'a dry run does not wait');
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.ok(!fs.existsSync(f.cfg.files.handoff), 'no handoff note');
});

test('the forced-trim handoff note quotes the compaction summary, and the continue says the trim was forced', () => {
  const cfg = resolveConfig({ repoFolder: '/r' }, '/cfg');
  const events = fixtureEvents('basic.jsonl');
  const cut = events.findIndex((e) => e.type === 'session.compaction_start');
  assert.equal(compactionSummaryHead(events, cut), 'summary of earlier work');
  const long = [{ type: 'session.compaction_complete', data: { success: true, summaryContent: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') } }];
  assert.equal(compactionSummaryHead(long, 0).split('\n').length, 15);
  const note = forcedHandoffNote(cfg, { at: '2026-11-29T03:00:00Z', sizeBytes: 900 * 1048576, overdueMinutes: 1500, summary: 'did A\ndid B' });
  assert.match(note, /^\n## 2026-11-29T03:00:00Z: forced log trim \(written by the copilot-forever watcher, not by you\)/);
  assert.match(note, /it was 900 MiB \(forced trim at 800 MiB, threshold 400 MiB\), and a trim had been due for 25 h/);
  assert.match(note, /\n> did A\n> did B\n/);
  assert.match(note, /Your own latest addendum is the one above this/);
  assert.match(forcedContinueText(cfg, 1500), /^Continue\. Your session log passed 800 MiB with a trim due for 25 h and no request, so the watcher trimmed it itself \(a forced trim\).*Re-read logs\/agent-handoff\.md: its last addendum is the watcher's note/);
  assert.match(pendingText(cfg, '2026-11-29T03:00:00Z', true), /^Continue\. The watcher force-trimmed your session log at 2026-11-29T03:00:00Z/);
  assert.match(nudgeText(cfg, { size_mib: 450 }, 125), /due for 2\.1 h\).*At 800 MiB the watcher trims without a request once the session is idle\.$/);
});

test('config: the escalation keys have defaults and are validated', () => {
  assert.equal(DEFAULTS.trim.nudgeAfterMinutes, 120);
  assert.equal(DEFAULTS.trim.nudgeEveryMinutes, 60);
  assert.equal(DEFAULTS.trim.notifyAfterMinutes, 720);
  assert.equal(DEFAULTS.trim.forceAtMiB, null);
  const bad = (trim) => validate({ ...structuredClone(DEFAULTS), repoFolder: '/r', trim: { ...DEFAULTS.trim, ...trim } });
  assert.deepEqual(bad({}), []);
  assert.deepEqual(bad({ forceAtMiB: 0 }), []);
  assert.ok(bad({ nudgeEveryMinutes: 0 }).some((x) => x.includes('nudgeEveryMinutes')));
  assert.ok(bad({ nudgeAfterMinutes: -1 }).some((x) => x.includes('nudgeAfterMinutes')));
  assert.ok(bad({ forceAtMiB: 300 }).some((x) => x.includes('at least trim.thresholdMiB')));
  assert.ok(bad({ forceAtMiB: 'big' }).some((x) => x.includes('forceAtMiB')));
  assert.ok(bad({ forceCpuSeconds: 0 }).some((x) => x.includes('forceCpuSeconds')));
  const example = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'copilot-forever.config.example.json'), 'utf8'));
  for (const k of Object.keys(DEFAULTS.trim)) assert.ok(k in example.trim, `example config lists trim.${k}`);
});
