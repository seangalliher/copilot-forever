// Four incidents from a real machine running the same design, one section each: a sign-in lost
// after a host restart ("This session is not signed in"), a stale-host notice while the agent waited
// on background work, the host's port held by a dead host's inherited socket, and a silent model
// fallback. Unit checks with injected io, and the watcher end to end against the fakes.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chatBackgroundWork } from '../src/ahp.mjs';
import { DEFAULTS, resolveConfig, validate } from '../src/config.mjs';
import { foreignPortHolder, portHeldText, startHost } from '../src/host.mjs';
import { killTree, parseNetstatListeners, parseSsListeners, pidAlive } from '../src/proc.mjs';
import { isAuthMissing, maybeResume, maybeStallResume, resumeCandidate } from '../src/resume.mjs';
import { lastModelChange } from '../src/session.mjs';
import { vscodeFileUri } from '../src/util.mjs';
import { classifyTurn, maybeNotifyModelChange, maybeNotifyPortHeld, maybeNotifyStale, maybePendingContinue, recordPendingContinue } from '../src/watch.mjs';
import { startFakeAhp } from './fake-ahp-server.mjs';
import { BIN, continueTurnLines, FAKE_CODE, freePort, logger, makeSession, rm, SID, tmpDir } from './helpers.mjs';

const root = tmpDir('cf-incidents-');

/** A config, state folder and session log under root/name; events written oldest first. */
function setup(name, events = [], over = {}) {
  const dir = path.join(root, name, 'session-state', SID);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e) + '\n').join(''));
  const cfg = resolveConfig({ repoFolder: path.join(root, name, 'repo'), stateDir: path.join(root, name, 'state'), watch: { turnOutcomeSeconds: 0 }, ...over }, root);
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const sent = [], notes = [], owed = [];
  const o = {
    hostInfo: { sessions: [] }, session: { id: SID, dir }, ahpSession: 'ahp-session:/x',
    send: async (t) => { sent.push(t); return { ok: true, detail: 'working' }; },
    notify: async (title, body) => { notes.push({ title, body }); },
    owe: (x) => { owed.push(x); recordPendingContinue(cfg, logger(), { ahpSession: 'ahp-session:/x', sessionDir: dir, trimmedAt: x.at, reason: 'auth', kind: x.kind, text: x.text }); },
  };
  return { cfg, dir, file, o, sent, notes, owed };
}
const at = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const NO_ACCOUNT = { errorType: 'authentication', code: 'no_account', message: 'This session is not signed in' };

// ---- 1. sign-in lost after a host restart --------------------------------------------------------

test('a missing sign-in is recognised by message, type or code; other errors are not', () => {
  assert.ok(isAuthMissing(NO_ACCOUNT));
  assert.ok(isAuthMissing({ message: 'Execution failed: This session is not signed in' }), 'message alone');
  assert.ok(!isAuthMissing({ errorType: 'authentication', message: 'something new' }), 'the type alone is not enough');
  assert.ok(!isAuthMissing({ errorType: 'authentication', statusCode: 401, message: '401 Unauthorized: token expired' }), 'an expired token keeps the ordinary path');
  assert.ok(isAuthMissing({ errorType: 'error', errorCode: 'NO_ACCOUNT' }), 'code alone, any case');
  assert.ok(isAuthMissing({ message: 'No GitHub OAuth token or Copilot HMAC key provided' }), 'the 2026-11-14 shape still matches');
  // A real expired-credentials error (seen in logs): a 401 of type authorization. Not this case.
  assert.ok(!isAuthMissing({ errorType: 'authorization', statusCode: 401, message: 'Authorization error. Your credentials may be expired or invalid.' }));
  assert.ok(!isAuthMissing({ errorType: 'query', message: 'getaddrinfo ENOTFOUND api.githubcopilot.com' }));
  assert.ok(!isAuthMissing(undefined));
  const t0 = Date.now() - 5000;
  assert.equal(classifyTurn(continueTurnLines('no_account', t0).trim().split('\n'), t0)?.outcome, 'auth');
});

test('network resume: a last turn that failed for a missing sign-in owes a continue to the pending continue and notifies once', async () => {
  const err = { type: 'session.error', data: NO_ACCOUNT, id: 'auth-1', timestamp: at(60000) };
  const x = setup('auth-owe', [{ type: 'assistant.turn_start', data: {}, id: 'e1', timestamp: at(70000) }, err]);
  assert.equal(resumeCandidate([err]).auth, true);
  assert.equal((await maybeResume(x.cfg, logger(), { ...x.o, dryRun: true })).state, 'would-owe');
  assert.equal(x.owed.length + x.notes.length + x.sent.length, 0, 'a dry run does nothing');
  const r = await maybeResume(x.cfg, logger(), x.o);
  assert.equal(r.state, 'auth-owed');
  assert.equal(x.sent.length, 0, 'no continue sent into a host without a sign-in');
  assert.equal(x.owed.length, 1);
  assert.equal(x.owed[0].kind, 'auth');
  assert.match(x.owed[0].text, /^Continue\. Your last turn failed at .* because the agent host had no Copilot sign-in/);
  assert.equal(x.notes.length, 1);
  assert.equal(x.notes[0].title, 'Agent stopped: Copilot sign-in missing');
  assert.match(x.notes[0].body, /signed in to GitHub Copilot.*pending continue by itself/);
  const p = JSON.parse(fs.readFileSync(x.cfg.pendingContinueFile, 'utf8'));
  assert.equal(p.kind, 'auth');
  assert.equal(p.reason, 'auth', 'gets the sign-in retry budget');
  // The pending continue's own retries fail the same way and write new errors: no second owe or notice.
  fs.appendFileSync(x.file, JSON.stringify({ ...err, id: 'auth-2', timestamp: at(1000) }) + '\n');
  assert.equal((await maybeResume(x.cfg, logger(), x.o)).state, 'pending');
  fs.rmSync(x.cfg.pendingContinueFile);
  assert.equal((await maybeResume(x.cfg, logger(), x.o)).state, 'auth-owed', 'a new error once nothing is owed: owed again');
  assert.equal(x.notes.length, 2);
  fs.rmSync(x.cfg.pendingContinueFile);
  const again = await maybeResume(x.cfg, logger(), x.o);
  assert.equal(again.state, 'auth-owed');
  assert.equal(again.owed, undefined, 'the same error is not owed twice');
  assert.equal(x.notes.length, 2);
});

test('pending continue of kind auth: sent once the sign-in is back, then cleared', async () => {
  const x = setup('auth-pending', [{ type: 'session.error', data: NO_ACCOUNT, id: 'a1', timestamp: at(60000) }]);
  recordPendingContinue(x.cfg, logger(), { ahpSession: 'ahp-session:/x', sessionDir: x.dir, trimmedAt: '2026-12-19 08:00Z', reason: 'auth', kind: 'auth', text: 'Continue. auth text' });
  const texts = [];
  const r = await maybePendingContinue(x.cfg, logger(), {
    listening: async () => true,
    send: async (_u, t) => { texts.push(t); fs.appendFileSync(x.file, continueTurnLines('working', Date.now(), 11)); return { ok: true, detail: 'working' }; },
    notify: x.o.notify,
  });
  assert.equal(r.state, 'resumed');
  assert.deepEqual(texts, ['Continue. auth text']);
  assert.equal(x.notes[0].title, 'Agent resumed after a sign-in error');
  assert.ok(!fs.existsSync(x.cfg.pendingContinueFile));
});

// ---- 2. stale host status while background work runs -------------------------------------------

/** A session the host lists as running whose last turn ended an hour ago (the stale shape). */
function staleSetup(name) {
  const repo = path.join(root, name, 'repo');
  const x = setup(name, [
    { type: 'assistant.turn_start', data: {}, id: 'e1', timestamp: at(3700000) },
    { type: 'tool.execution_start', data: { toolName: 'powershell', arguments: { mode: 'async', shellId: 'gate', description: 'Test gate', command: 'python scripts/run_test_gate.py' } }, id: 'e2', timestamp: at(3650000) },
    { type: 'assistant.turn_end', data: {}, id: 'e3', timestamp: at(3600000) },
  ], { watch: { staleHostMinutes: 30, quietSeconds: 0, turnOutcomeSeconds: 0 } });
  const t = Date.now() / 1000 - 3600;
  fs.utimesSync(x.file, t, t);
  x.o.hostInfo = { host: {}, sessions: [{ workingDirectories: [vscodeFileUri(repo)], resource: 'ahp-session:/x' }] };
  return x;
}
const GATE = [{ id: 'shell-gate', kind: 'shell', label: 'Test gate', startedAt: at(3650000), command: 'python scripts/run_test_gate.py' }];

test('stale host status: no notice while the host lists live background work; a softened one otherwise', async () => {
  const x = staleSetup('stale-bg');
  const io = { hostInfo: x.o.hostInfo, session: x.o.session, notify: x.o.notify };
  const r = await maybeNotifyStale(x.cfg, logger(), { ...io, backgroundWork: async () => GATE });
  assert.equal(r.state, 'background-work');
  assert.equal(x.notes.length, 0, 'waiting on a test gate is not stuck');
  assert.ok(!fs.existsSync(x.cfg.staleStateFile), 'not recorded: once the work ends, a stale status is still reported');

  const none = await maybeNotifyStale(x.cfg, logger(), { ...io, backgroundWork: async () => [] });
  assert.equal(none.state, 'notified');
  assert.match(x.notes[0].body, /lists no background work/);
  assert.match(x.notes[0].body, /check first: only if .* no question, background shell, subagent or other work pending, press Stop/);
  assert.doesNotMatch(x.notes[0].body, /^[^.]*press Stop/, 'Stop is never the first advice');

  const y = staleSetup('stale-unknown');
  assert.equal((await maybeNotifyStale(y.cfg, logger(), { hostInfo: y.o.hostInfo, session: y.o.session, notify: y.o.notify, backgroundWork: async () => null })).state, 'notified');
  assert.match(y.notes[0].body, /could not check for background work/);
});

test('stall resume waits while the host lists live background work', async () => {
  const x = staleSetup('stall-bg');
  x.o.hostInfo = { sessions: [] };
  const r = await maybeStallResume(x.cfg, logger(), { ...x.o, backgroundWork: async () => GATE });
  assert.equal(r.state, 'wait');
  assert.match(r.reason, /live background work: Test gate \(shell\)/);
  assert.equal(x.sent.length, 0);
  assert.equal((await maybeStallResume(x.cfg, logger(), { ...x.o, backgroundWork: async () => [] })).state, 'resumed', 'none listed: the stall resume goes ahead');
});

test('chatBackgroundWork reads backgroundWork from the chat snapshot; null when the host does not report it', async () => {
  const token = 'tok-bg';
  const withWork = await startFakeAhp({ token, chat: { backgroundWork: GATE } });
  const without = await startFakeAhp({ token });
  try {
    assert.deepEqual(await chatBackgroundWork({ port: withWork.port, token, sessionUri: withWork.sessionUri }), GATE);
    assert.equal(await chatBackgroundWork({ port: without.port, token, sessionUri: without.sessionUri }), null);
    await assert.rejects(chatBackgroundWork({ port: without.port, token, sessionUri: 'not-a-uri' }), /not an AHP session URI/);
  } finally {
    await withWork.close();
    await without.close();
  }
});

// ---- 3. the host's port held by a dead process ---------------------------------------------------

test('port owners are parsed from netstat (any language) and ss', () => {
  const netstat = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100',
    '  TCP    127.0.0.1:47801        0.0.0.0:0              ABHÖREN         4242',
    '  TCP    127.0.0.1:47801        127.0.0.1:50000        ESTABLISHED     4242',
    '  TCP    127.0.0.1:50000        127.0.0.1:47801        ESTABLISHED     777',
    '  TCP    [::1]:47801            [::]:0                 LISTENING       4242',
    '  TCP    127.0.0.1:478010       0.0.0.0:0              LISTENING       9',
    '  UDP    0.0.0.0:47801          *:*                                    55',
  ].join('\r\n');
  assert.deepEqual(parseNetstatListeners(netstat, 47801), [4242]);
  assert.deepEqual(parseNetstatListeners(netstat, 1), []);
  assert.deepEqual(parseSsListeners('LISTEN 0 511 127.0.0.1:47801 0.0.0.0:* users:(("node",pid=3131,fd=21))'), [3131]);
});

test('foreignPortHolder: a dead owner, or a live one that is not the host, holds the port; the host does not; unknown keeps today\'s behaviour', async () => {
  const cfg = resolveConfig({ repoFolder: '/r', host: { port: 47801 } }, '/cfg');
  const table = new Map([
    [10, { ppid: 1, name: 'code.exe', exe: 'C:\\code.exe' }],
    [11, { ppid: 10, name: 'node.exe', exe: 'C:\\node.exe' }],
    // 4194301 is never a live pid (Windows pids are multiples of 4, and it is above Linux's pid_max).
    [20, { ppid: 4194301, name: 'pwsh.exe', exe: 'C:\\pwsh.exe' }],
    [12, { ppid: 11, name: 'python.exe', exe: 'C:\\python.exe' }],
    [30, { ppid: 1, name: 'other.exe', exe: 'C:\\other.exe' }],
  ]);
  const hosts = [{ host: { type: 'standalone', pid: 10, address: 'localhost:47801' }, sessions: [] }];
  const io = (owner, ps = async () => hosts) => ({ owner: async () => owner, table: async () => table, ps });
  const dead = await foreignPortHolder(cfg, io(4194301));
  assert.deepEqual(dead, { pid: 4194301, alive: false, name: null, heirs: [{ pid: 20, name: 'pwsh.exe' }] });
  assert.match(portHeldText(cfg, dead), /port 47801 is listening, but it is held by process 4194301, which has exited; .*\(still running with it as parent: 20 pwsh\.exe\)\. The agent host cannot start until the port is freed: end that process yourself \(the watcher does not kill it\)/);
  assert.equal(await foreignPortHolder(cfg, io(10)), null, 'the host itself');
  assert.equal(await foreignPortHolder(cfg, io(11)), null, 'a process under the host');
  assert.equal(await foreignPortHolder(cfg, io(12)), null, 'a grandchild of the host');
  assert.equal(await foreignPortHolder(cfg, { ...io(30), table: async () => new Map() }), null, 'an empty process table (the query failed) cannot tell');
  assert.equal(await foreignPortHolder(cfg, io(process.pid)), null, 'a live owner missing from the table: the table is incomplete');
  const other = await foreignPortHolder(cfg, io(30));
  assert.deepEqual(other, { pid: 30, alive: true, name: 'other.exe', heirs: [] });
  assert.match(portHeldText(cfg, other), /process 30 \(other\.exe\), which `code agent ps` does not list as this kit's host/);
  assert.equal(await foreignPortHolder(cfg, io(null)), null, 'no owner found');
  // ps lists no host on the port: host start cannot tell; the watcher's no-host path reports the holder.
  assert.equal(await foreignPortHolder(cfg, io(30, async () => [])), null, 'host start: no host listed is not proof');
  assert.deepEqual(await foreignPortHolder(cfg, { ...io(30, async () => []), noHostIsForeign: true }), { pid: 30, alive: true, name: 'other.exe', heirs: [] });
  assert.equal(await foreignPortHolder(cfg, io(30, async () => { throw new Error('agent ps failed'); })), null, 'cannot tell');
});

test('maybeNotifyPortHeld notifies once per holder and never kills it', async () => {
  const x = setup('port-held');
  const held = { pid: 999, alive: false, name: null, heirs: [] };
  assert.equal((await maybeNotifyPortHeld(x.cfg, logger(), { held, notify: x.o.notify, dryRun: true })).state, 'would-notify');
  assert.equal((await maybeNotifyPortHeld(x.cfg, logger(), { held, notify: x.o.notify })).state, 'notified');
  assert.equal((await maybeNotifyPortHeld(x.cfg, logger(), { held, notify: x.o.notify })).state, 'already-notified');
  assert.equal(x.notes.length, 1);
  assert.equal(x.notes[0].title, 'Agent host port held by another process');
  assert.match(x.notes[0].body, /^Port \d+ is listening, but it is held by process 999/);
  assert.equal((await maybeNotifyPortHeld(x.cfg, logger(), { held: null, notify: x.o.notify })).state, 'ok');
});

// ---- 4. silent model fallback --------------------------------------------------------------------

// Shapes from real logs: the main session's change (source sdk, previousModel), a subagent's (a
// top-level agentId, source agent), an effort-only change (same model) and the startup resolution.
const mc = (id, data, extra = {}, msAgo = 60000) => ({ type: 'session.model_change', data, id, timestamp: at(msAgo), parentId: null, ...extra });
const MAIN = mc('m1', { source: 'sdk', contextTier: 'long_context', newModel: 'gpt-older', previousModel: 'claude-sonnet-5.5', previousReasoningEffort: 'max', reasoningEffort: 'high' });
const SUB = mc('s1', { source: 'agent', contextTier: 'long_context', newModel: 'claude-haiku-5.5', reasoningEffort: 'max' }, { agentId: 'a3b96f60' }, 1000);
const SUB_PREV = mc('s2', { source: 'agent', newModel: 'claude-haiku-5.5', previousModel: 'claude-sonnet-5.5' }, { agentId: 'bf77e023' }, 900);
const EFFORT = mc('m2', { source: 'sdk', newModel: 'gpt-older', previousModel: 'gpt-older', previousReasoningEffort: 'high', reasoningEffort: 'max' }, {}, 800);
const STARTUP = mc('m0', { cause: 'initial_resolution', source: 'automatic', contextTier: null, newModel: 'auto', reasoningEffort: null }, {}, 120000);
const MSG = { type: 'assistant.message', data: { content: 'hi', model: 'claude-haiku-5.5' }, id: 'x1', timestamp: at(500) };

test('lastModelChange: only the main session\'s real model change counts', () => {
  assert.equal(lastModelChange([STARTUP, SUB, SUB_PREV, EFFORT, MSG]), null);
  const c = lastModelChange([STARTUP, MAIN, SUB, SUB_PREV, EFFORT, MSG]);
  assert.equal(c?.id, 'm1');
  assert.equal(c?.from, 'claude-sonnet-5.5');
  assert.equal(c?.to, 'gpt-older');
  assert.equal(c?.source, 'sdk');
});

test('model change: found behind thousands of later events (a busy stretch between two runs)', async () => {
  const busy = Array.from({ length: 3000 }, () => MSG);
  const x = setup('model-busy', [STARTUP, MAIN, ...busy]);
  assert.equal((await maybeNotifyModelChange(x.cfg, logger(), { session: x.o.session, notify: x.o.notify, dryRun: true })).state, 'would-notify');
});

test('model change: notifies once per change, naming both models and when; not for the expected model or an old change', async () => {
  const x = setup('model', [STARTUP, MAIN, SUB, SUB_PREV, EFFORT, MSG]);
  const io = { session: x.o.session, notify: x.o.notify };
  assert.equal((await maybeNotifyModelChange(x.cfg, logger(), { ...io, dryRun: true })).state, 'would-notify');
  assert.equal(x.notes.length, 0);
  assert.equal((await maybeNotifyModelChange(x.cfg, logger(), io)).state, 'notified');
  assert.equal(x.notes[0].title, 'Agent model changed');
  assert.match(x.notes[0].body, /^The session's model changed from claude-sonnet-5\.5 to gpt-older at \d{4}-\d\d-\d\d \d\d:\d\dZ\. .*The watcher changed nothing/);
  assert.equal((await maybeNotifyModelChange(x.cfg, logger(), io)).state, 'already-notified');
  assert.equal(x.notes.length, 1, 'once per change');
  // The model is changed back: a new change, so one more notice.
  fs.appendFileSync(x.file, JSON.stringify(mc('m3', { source: 'sdk', newModel: 'claude-sonnet-5.5', previousModel: 'gpt-older' }, {}, 100)) + '\n');
  assert.equal((await maybeNotifyModelChange(x.cfg, logger(), io)).state, 'notified');
  assert.equal(x.notes.length, 2);

  const e = setup('model-expected', [MAIN], { copilot: { expectedModel: 'gpt-older' } });
  assert.equal((await maybeNotifyModelChange(e.cfg, logger(), { session: e.o.session, notify: e.o.notify })).state, 'expected', 'a change to the expected model');
  const f = setup('model-away', [MAIN], { copilot: { expectedModel: 'claude-sonnet-5.5' } });
  assert.equal((await maybeNotifyModelChange(f.cfg, logger(), { session: f.o.session, notify: f.o.notify })).state, 'notified');
  assert.match(f.notes[0].body, /\(expected: claude-sonnet-5\.5\)/);
  const old = setup('model-old', [mc('m9', { source: 'sdk', newModel: 'b', previousModel: 'a' }, {}, 25 * 3600000)]);
  assert.equal((await maybeNotifyModelChange(old.cfg, logger(), { session: old.o.session, notify: old.o.notify })).state, 'old');
});

test('config: copilot.expectedModel is null by default and must be a model id', () => {
  assert.equal(DEFAULTS.copilot.expectedModel, null);
  const bad = { ...structuredClone(DEFAULTS), repoFolder: '/r', copilot: { ...DEFAULTS.copilot, expectedModel: '' } };
  assert.ok(validate(bad).some((x) => x.includes('copilot.expectedModel')));
});

// ---- end to end: the watcher against the fakes ---------------------------------------------------

let e2e, repo, cfgFile, stateFile, sessionDir, eventsFile, port;
const AHP = 'ahp-session:/33333333-3333-4333-8333-333333333333';

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args, '--config', cfgFile], { timeout: 240000, windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const ageLog = () => { const t = Date.now() / 1000 - 600; fs.utimesSync(eventsFile, t, t); };

before(async () => {
  e2e = path.join(root, 'e2e');
  repo = path.join(e2e, 'repo');
  fs.mkdirSync(path.join(repo, '.github', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github', 'agents', 'orchestrator.agent.md'), '# agent\n');
  const copilotHome = path.join(e2e, 'copilot');
  ({ dir: sessionDir, file: eventsFile } = makeSession(copilotHome, 'basic.jsonl', { cwd: repo }));
  port = await freePort();
  stateFile = path.join(e2e, 'fake-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ port, sessionDir, ahpSession: AHP, repoUri: vscodeFileUri(repo) }));
  cfgFile = path.join(e2e, 'copilot-forever.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    repoFolder: repo, copilotHome, stateDir: path.join(e2e, 'state'),
    host: { codeCommand: [process.execPath, FAKE_CODE, '--state', stateFile], port, startVia: 'direct', startTimeoutSeconds: 30 },
    trim: { thresholdMiB: 0.001, forceAtMiB: 0 }, // no forced-trim notices in these tests
    watch: { quietSeconds: 0, idleRecheckSeconds: 0, runtimeExitTimeoutSeconds: 10, continueDelaySeconds: 0, continueTries: 2, continueRetrySeconds: 1, continueTimeoutSeconds: 10, turnOutcomeSeconds: 2 },
    notify: false,
  }, null, 2));
});

after(async () => {
  try {
    const s = state();
    if (s.hostPid) await killTree(s.hostPid);
    if (s.runtimePid) await killTree(s.runtimePid);
  } catch { /* nothing started */ }
  rm(root); // after the fake host is gone: Windows refuses to delete a folder a process works in
});

test('e2e: a live process holds the port and no host is listed: host start keeps its old answer, the watcher notifies once, nothing is killed', async () => {
  // A plain listener on the host's port, not started by the fake host (no standalone host is listed).
  const squatter = spawn(process.execPath, ['-e', `require('net').createServer().listen(${port}, '127.0.0.1', () => console.log('up')); setInterval(() => {}, 1 << 30)`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    await new Promise((r) => squatter.stdout.once('data', r));
    const log = logger();
    const cfg = resolveConfig(JSON.parse(fs.readFileSync(cfgFile, 'utf8')), e2e);
    // `code agent ps` lists no host, which is not proof the holder is foreign: host start cannot tell.
    assert.equal(await startHost(cfg, log), true);
    assert.match(log.lines.join('\n'), /already listening/);
    assert.equal(state().starts, undefined, 'no host was spawned');

    let r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`notify: Agent host port held by another process — Port ${port} is listening, but it is held by process ${squatter.pid}`));
    r = await cli('watch');
    assert.doesNotMatch(r.out, /notify:/, 'once per holder');
    assert.ok(pidAlive(squatter.pid), 'the holder is never killed');
  } finally {
    await killTree(squatter.pid);
  }
});

test('e2e: a trim whose continue meets "This session is not signed in" is not done: owed, one notice, retried until a real turn', async () => {
  let r = await cli('host', 'start');
  assert.equal(r.code, 0, r.out);
  ageLog();
  fs.writeFileSync(path.join(repo, 'logs', 'trim-request.json'), JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
  const pendingFile = path.join(e2e, 'state', 'pending-continue-copilot-forever.json');
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: 'no_account' }));
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /archived full log/);
  assert.match(r.out, /continue turn outcome: auth \(This session is not signed in\)/);
  assert.match(r.out, /notify: Agent log trimmed \([^)]*\) but not resumed: Copilot sign-in missing — .*signed in to GitHub Copilot/);
  assert.doesNotMatch(r.out, /trimmed and resumed|continue sent, but its turn failed/);
  let p = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  assert.equal(p.reason, 'auth');

  // Still signed out: the pending continue retries; network resume leaves it to the pending continue.
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /the turn failed because the host has no Copilot sign-in/);
  assert.doesNotMatch(r.out, /notify:/, 'one notice per episode');
  p = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  assert.equal(p.tries, 1);
  assert.equal(p.kind, undefined, 'still the trim\'s continue');

  // Signed in again: the next try starts work and the trim is done.
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: 'working' }));
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /notify: Agent resumed after its log trim/);
  assert.ok(!fs.existsSync(pendingFile));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: null }));
});
