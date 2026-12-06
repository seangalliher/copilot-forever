// End-to-end: the CLI against a fake setup (fake `code` CLI, fake host process tree, fake AHP
// server, synthetic session log). Covers host start, watcher dry-run, a status run, a full
// trim cycle (stop host, trim, restart host, continue over AHP), and an overdue trim's nudge and
// forced trim.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { killTree, pidAlive } from '../src/proc.mjs';
import { vscodeFileUri } from '../src/util.mjs';
import { BIN, FAKE_CODE, freePort, makeSession, rm, SID, tmpDir } from './helpers.mjs';

let root, repo, cfgFile, stateFile, sessionDir, eventsFile, port;
const AHP = 'ahp-session:/22222222-2222-4222-8222-222222222222';

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args, '--config', cfgFile], {
      env: { ...process.env, CF_TEST_LEAK: 'must-not-reach-the-host', CLAUDECODE: '1' },
      timeout: 240000, windowsHide: true,
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const ageLog = () => { const t = Date.now() / 1000 - 600; fs.utimesSync(eventsFile, t, t); };

before(async () => {
  root = tmpDir('cf-e2e-');
  repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.github', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github', 'agents', 'orchestrator.agent.md'), '# agent\nlogs/trim-request.json\n');
  const copilotHome = path.join(root, 'copilot');
  ({ dir: sessionDir, file: eventsFile } = makeSession(copilotHome, 'basic.jsonl', { cwd: repo }));
  port = await freePort();
  stateFile = path.join(root, 'fake-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ port, sessionDir, ahpSession: AHP, repoUri: vscodeFileUri(repo) }));
  cfgFile = path.join(root, 'copilot-forever.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    repoFolder: repo,
    copilotHome,
    stateDir: path.join(root, 'state'),
    host: { codeCommand: [process.execPath, FAKE_CODE, '--state', stateFile], port, startVia: 'direct', startTimeoutSeconds: 30 },
    trim: { thresholdMiB: 0.001 },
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
  rm(root);
});

test('host start: spawns the host with a clean environment and an owner-only token, banner masked', async () => {
  const r = await cli('host', 'start');
  assert.equal(r.code, 0, r.out);
  const s = state();
  assert.ok(pidAlive(s.hostPid), 'fake host running');
  const token = fs.readFileSync(path.join(root, 'state', 'token.txt'), 'utf8').trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'state', 'token.txt')).mode & 0o777, 0o600);
  const envKeys = JSON.parse(fs.readFileSync(path.join(root, `host-env-${s.hostPid}.json`), 'utf8'));
  assert.ok(!envKeys.includes('CF_TEST_LEAK'), 'caller variables do not reach the host');
  assert.ok(!envKeys.includes('CLAUDECODE'));
  const hostLog = fs.readFileSync(path.join(root, 'state', 'logs', 'host-copilot-forever.log'), 'utf8');
  assert.match(hostLog, /tkn=\*+/);
  assert.ok(!hostLog.includes(token), 'token masked in host.log');
  assert.ok(!r.out.includes(token));
  const again = await cli('host', 'start');
  assert.match(again.out, /already listening/);
});

test('watch --dry-run reports the trim it would do and changes nothing', async () => {
  ageLog();
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.mkdirSync(path.dirname(reqFile), { recursive: true });
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
  const before = fs.readFileSync(eventsFile, 'utf8');
  const hostPid = state().hostPid;
  const r = await cli('watch', '--dry-run');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\[dry-run\] status would be: .*"trim_due":true/);
  assert.match(r.out, /would trim 00000000-0000-4000-8000-000000000001: 17 -> 9 events/);
  assert.match(r.out, new RegExp(`would stop host ${hostPid}, trim ${SID}, restart the host, send continue to ${AHP.replace(/[/]/g, '\\/')}`));
  assert.equal(fs.readFileSync(eventsFile, 'utf8'), before);
  assert.ok(fs.existsSync(reqFile), 'request left in place');
  assert.ok(!fs.existsSync(path.join(repo, 'logs', 'session-log-status.json')), 'no status written');
  assert.ok(pidAlive(hostPid), 'host untouched');
  assert.ok(!fs.existsSync(path.join(root, 'state', 'logs', 'copilot-forever.log')) ||
    !fs.readFileSync(path.join(root, 'state', 'logs', 'copilot-forever.log'), 'utf8').includes('dry-run'), 'dry-run writes no log file');
  fs.unlinkSync(reqFile);
});

test('watch without a request writes the status file only', async () => {
  const r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  const st = JSON.parse(fs.readFileSync(path.join(repo, 'logs', 'session-log-status.json'), 'utf8'));
  assert.equal(st.session_id, SID);
  assert.equal(st.ahp_session, AHP, 'AHP session URI found over AHP listSessions');
  assert.equal(st.trim_due, true);
});

test('watch refuses while the session is busy, then trims at the safe point and resumes the agent', async () => {
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));

  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), activeSessions: [{ workingDirectories: [vscodeFileUri(repo)], resource: AHP }] }));
  let r = await cli('watch');
  assert.match(r.out, /not idle yet \(the host lists the session as active\)/);
  assert.ok(fs.existsSync(reqFile));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), activeSessions: [] }));

  ageLog();
  const oldHost = state().hostPid;
  const oldRuntime = state().runtimePid;
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /stopping host/);
  assert.match(r.out, /archived full log/);
  assert.match(r.out, /continue try 1: ok/);
  assert.ok(!pidAlive(oldHost) && !pidAlive(oldRuntime), 'old host tree stopped');
  const s = state();
  assert.equal(s.starts, 2, r.out);
  assert.ok(pidAlive(s.hostPid), 'host restarted');

  const kept = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(kept.map((e) => e.id), ['e001', 'e002', 'e003', 'e012', 'e013', 'e014', 'e015', 'e016', 'e017']);
  const archived = fs.readdirSync(path.join(root, 'copilot', 'session-archive', SID));
  assert.equal(archived.length, 1);
  assert.ok(!fs.existsSync(reqFile), 'request moved');
  assert.equal(fs.readdirSync(path.join(repo, 'logs', 'trim-history')).filter((n) => /^trim-request-\d{8}T\d{6}Z\.json$/.test(n)).length, 1);
  const st = JSON.parse(fs.readFileSync(path.join(repo, 'logs', 'session-log-status.json'), 'utf8'));
  assert.ok(st.size_mib < 0.01);

  const turns = fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(turns.length, 1);
  assert.match(turns[0].message.text, /^Continue\. .*logs\/agent-handoff\.md/);
  assert.match(turns[0].message.text, / Session log: [\d.]+ MiB, trim threshold 0\.001 MiB, trim_due: (true|false)\./, 'the continue carries the trim status');
  assert.equal(turns[0].message.agent.uri, 'file:///repo/.github/agents/orchestrator.agent.md', 'agent reused from the last user message');

  const log = fs.readFileSync(path.join(root, 'state', 'logs', 'copilot-forever.log'), 'utf8');
  const token = fs.readFileSync(path.join(root, 'state', 'token.txt'), 'utf8').trim();
  assert.ok(!log.includes(token), 'token never logged');
});

test('a request for a session also open in another runtime is refused without stopping the host', async () => {
  // Another runtime, not under the host, running the same executable as the fake runtime (node).
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true });
  const otherLock = path.join(sessionDir, `inuse.${other.pid}.lock`);
  try {
    fs.writeFileSync(otherLock, String(other.pid));
    ageLog();
    const reqFile = path.join(repo, 'logs', 'trim-request.json');
    fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
    const before = fs.readFileSync(eventsFile, 'utf8');
    const hostPid = state().hostPid;
    const doc = await cli('doctor');
    assert.match(doc.out, new RegExp(`session ${SID} .* is open in this host .* and in another runtime \\(${other.pid}\\)`));
    const r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /session open in two runtimes/);
    assert.match(r.out, new RegExp(`refusing to trim: the session is also open in another runtime \\(pid ${other.pid}\\)`));
    assert.ok(pidAlive(hostPid), 'host not stopped');
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), before, 'log untouched');
    assert.ok(!fs.existsSync(reqFile), 'request archived');
    const turns = fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n');
    assert.match(JSON.parse(turns[turns.length - 1]).message.text, /did NOT happen \(the session is also open in another runtime/);
  } finally {
    other.kill();
    fs.rmSync(otherLock, { force: true });
  }
});

test('a request with nothing safe to trim is refused without stopping the host, and the agent is resumed', async () => {
  fs.writeFileSync(eventsFile, fs.readFileSync(path.join(path.dirname(BIN), '..', 'test', 'fixtures', 'failed-only.jsonl'), 'utf8'));
  ageLog();
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, '{}');
  const hostPid = state().hostPid;
  const r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /refusing to trim: no successful completed compaction/);
  assert.ok(pidAlive(hostPid), 'host not stopped');
  assert.ok(!fs.existsSync(reqFile));
  assert.ok(fs.readdirSync(path.join(repo, 'logs', 'trim-history')).some((n) => n.endsWith('-refused.json')));
  const turns = fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n');
  assert.match(JSON.parse(turns[turns.length - 1]).message.text, /did NOT happen/);
});

test('a continue that fails after a trim is recorded, and a later run with no session found delivers it', async () => {
  fs.writeFileSync(eventsFile, fs.readFileSync(path.join(path.dirname(BIN), '..', 'test', 'fixtures', 'basic.jsonl'), 'utf8'));
  ageLog();
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
  const pendingFile = path.join(root, 'state', 'pending-continue-copilot-forever.json');
  // The restarted host refuses every turn, so the trim run's continue fails.
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), ahpBehavior: 'reject' }));
  const sentBefore = fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n').length;
  let r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /archived full log/);
  assert.match(r.out, /continue try 2: failed/);
  assert.match(r.out, /recorded it in .*pending-continue-copilot-forever\.json/);
  const p = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  assert.equal(p.ahp_session, AHP);
  assert.equal(p.tries, 0);

  // A fresh host that accepts turns, whose runtime holds no session lock: no session is found.
  await cli('host', 'stop');
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), ahpBehavior: 'respond' }));
  await cli('host', 'start');
  for (const n of fs.readdirSync(sessionDir)) if (/^inuse\.\d+\.lock$/.test(n)) fs.rmSync(path.join(sessionDir, n));
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /pending continue try 1: ok/);
  assert.ok(!fs.existsSync(pendingFile), 'cleared after delivery');
  const turns = fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(turns.length > sentBefore);
  assert.match(turns.at(-1).message.text, /^Continue\. Your session log was trimmed at .*only went through now/);
  assert.match(turns.at(-1).message.text, / Session log: [\d.]+ MiB, trim threshold 0\.001 MiB, trim_due: (true|false)\./, 'the pending continue carries the trim status');
});

test('a continue the host accepts but whose turn fails for a missing sign-in is still owed, and retried until it starts work', async () => {
  // A fresh host whose runtime holds the session lock again (the test above removed it).
  await cli('host', 'stop');
  await cli('host', 'start');
  fs.writeFileSync(eventsFile, fs.readFileSync(path.join(path.dirname(BIN), '..', 'test', 'fixtures', 'basic.jsonl'), 'utf8'));
  ageLog();
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
  const pendingFile = path.join(root, 'state', 'pending-continue-copilot-forever.json');
  // The restarted host accepts the turn, then logs the real 2026-11-14 shape ending in the sign-in error.
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), ahpBehavior: 'respond', turnEvents: 'auth' }));
  let r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /archived full log/);
  assert.match(r.out, /continue try 1: ok/);
  assert.match(r.out, /continue turn outcome: auth \(Execution failed: InvalidArg, No GitHub OAuth token/);
  assert.match(r.out, /notify: Agent log trimmed \([^)]*\) but not resumed: Copilot sign-in missing — .*Open VS Code/);
  assert.doesNotMatch(r.out, /trimmed and resumed/);
  let p = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  assert.equal(p.reason, 'auth');
  assert.equal(p.tries, 0);
  assert.equal(p.log_mtime_ms, fs.statSync(eventsFile).mtimeMs, 'stored after the failed turn wrote');

  // Still no sign-in on the next run: owed, no second notice.
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /pending continue try 1: ok/);
  assert.match(r.out, /the turn failed because the host has no Copilot sign-in/);
  assert.doesNotMatch(r.out, /notify:/);
  p = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  assert.equal(p.tries, 1);

  // VS Code reconnected: the next try starts work and clears it.
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: 'working' }));
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /pending continue try 2: ok/);
  assert.match(r.out, /continue turn outcome: working/);
  assert.match(r.out, /notify: Agent resumed after its log trim/);
  assert.ok(!fs.existsSync(pendingFile));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: null }));
});

// ---- an overdue trim: nudge, dry run, forced trim ----------------------------------------------

/** Run `fn` with the config patched (trim, watch and resume keys merged), then restore it. */
async function withConfig(patch, fn) {
  const saved = fs.readFileSync(cfgFile, 'utf8');
  const c = JSON.parse(saved);
  fs.writeFileSync(cfgFile, JSON.stringify({ ...c, trim: { ...c.trim, ...patch.trim }, watch: { ...c.watch, ...patch.watch }, resume: { ...c.resume, ...patch.resume } }, null, 2));
  try { return await fn(); } finally { fs.writeFileSync(cfgFile, saved); }
}
const dueFile = () => path.join(root, 'state', 'trim-due-copilot-forever.json');
const writeDue = (hoursAgo, extra = {}) => fs.writeFileSync(dueFile(), JSON.stringify({
  session_id: SID, due_since: new Date(Date.now() - hoursAgo * 3600000).toISOString(), nudges: 0, last_nudge: null, notified_at: null, force_notified_at: null, ...extra,
}));
const received = () => fs.readFileSync(path.join(root, 'received.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 100)); return fn(); };

test('an overdue trim: the watcher nudges the agent over AHP once per interval and notifies you', async () => {
  await withConfig({ trim: { forceAtMiB: 0, nudgeAfterMinutes: 120, nudgeEveryMinutes: 60, notifyAfterMinutes: 720 } }, async () => {
    writeDue(13);
    ageLog();
    const sentBefore = received().length;
    let r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /trim due for 780 min/);
    assert.match(r.out, /nudge 1: sent: agent is working/);
    assert.match(r.out, /notify: Agent log trim overdue \([\d.]+ MiB\) — .*due for 13 h\. The agent was nudged 1 time and has not requested it\. Forced trims are off/);
    const turns = received();
    assert.equal(turns.length, sentBefore + 1);
    assert.match(turns.at(-1).message.text, /^Trim due \([\d.]+ MiB, threshold 0\.001 MiB, due for 13 h\): at your next safe point, write the handoff addendum to logs\/agent-handoff\.md and the request file logs\/trim-request\.json, then stop/);
    const due = JSON.parse(fs.readFileSync(dueFile(), 'utf8'));
    assert.equal(due.nudges, 1);
    assert.ok(due.notified_at);

    r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /nudge 2|notify: Agent log trim overdue/, 'once per interval');
    assert.equal(received().length, sentBefore + 1);
  });
});

test('a network resume continue carries the trim status too', async () => {
  // The model API's reachability probe goes to the fake host's own port, which is listening.
  await withConfig({ trim: { forceAtMiB: 0, nudgeAfterMinutes: 0, notifyAfterMinutes: 0 }, resume: { apiHost: '127.0.0.1', apiPort: port, quietMinutes: 15 } }, async () => {
    const at = new Date(Date.now() - 20 * 60000).toISOString();
    fs.appendFileSync(eventsFile, JSON.stringify({ type: 'session.error', data: { errorType: 'error', message: 'getaddrinfo ENOTFOUND api.githubcopilot.com' }, id: 'net-err-1', timestamp: at, parentId: null }) + '\n');
    const old = Date.now() / 1000 - 20 * 60;
    fs.utimesSync(eventsFile, old, old);
    const sentBefore = received().length;
    const r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /network resume try 1: ok/);
    assert.equal(received().length, sentBefore + 1);
    const text = received().at(-1).message.text;
    assert.match(text, /^Continue\. Your last turn failed on a network error at /);
    assert.match(text, / Session log: [\d.]+ MiB, trim threshold 0\.001 MiB, trim_due: true\. Start no new background work/);
  });
});

test('watch --dry-run prints the forced-trim decisions and changes nothing', async () => {
  await withConfig({ trim: { forceAtMiB: 0.001, forceQuietMinutes: 0 } }, async () => {
    // A clean log again: the tests above appended their fake turns' lines twice (repeated ids).
    fs.writeFileSync(eventsFile, fs.readFileSync(path.join(path.dirname(BIN), '..', 'test', 'fixtures', 'basic.jsonl'), 'utf8'));
    writeDue(30);
    ageLog();
    const dueBefore = fs.readFileSync(dueFile(), 'utf8');
    const logBefore = fs.readFileSync(eventsFile, 'utf8');
    const sentBefore = received().length;
    const hostPid = state().hostPid;
    const r = await cli('watch', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\[dry-run\] trim due for 1800 min/);
    assert.match(r.out, /\[dry-run\] forced trim: dry run, so the second idle check follows at once/);
    assert.match(r.out, /\[dry-run\] WARN: forced trim of 00000000-0000-4000-8000-000000000001: [\d.]+ MiB, trim due for 30 h with no request; every check passed/);
    assert.match(r.out, /\[dry-run\] forced trim: would stop host \d+, trim .*, append a handoff note to .*agent-handoff\.md, restart the host, send the forced-trim continue/);
    assert.equal(fs.readFileSync(dueFile(), 'utf8'), dueBefore);
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), logBefore);
    assert.equal(received().length, sentBefore);
    assert.equal(state().hostPid, hostPid);
    assert.ok(pidAlive(hostPid));
  });
});

const forcedCfg = { trim: { forceAtMiB: 0.001, forceQuietMinutes: 0, forceCpuSeconds: 0.3, nudgeAfterMinutes: 0, notifyAfterMinutes: 0 }, watch: { idleRecheckSeconds: 2 } };

test('a forced trim refuses while a process under the host works, and notifies instead', async () => {
  try {
    await refuseWhileBusy();
  } finally {
    // Stop the busy child even when an assertion failed, so the next test sees an idle host.
    const workPid = state().workPid;
    fs.writeFileSync(stateFile, JSON.stringify({ ...state(), work: false }));
    assert.ok(await until(() => !workPid || !pidAlive(workPid)), 'the busy child stopped');
  }
});

async function refuseWhileBusy() {
  await withConfig(forcedCfg, async () => {
    writeDue(30);
    fs.writeFileSync(stateFile, JSON.stringify({ ...state(), work: true }));
    assert.ok(await until(() => { try { return pidAlive(state().workPid); } catch { return false; } }), 'the fake host started its busy child');
    ageLog();
    const logBefore = fs.readFileSync(eventsFile, 'utf8');
    const hostPid = state().hostPid;
    const r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /forced trim: not trimming \(something is working under the host: node(\.exe)? \(pid \d+\) used [\d.]+ s of CPU in 2 s/);
    assert.match(r.out, /notify: Agent log at [\d.]+ MiB: forced trim not done/);
    assert.doesNotMatch(r.out, /stopping host/);
    assert.equal(state().hostPid, hostPid);
    assert.ok(pidAlive(hostPid));
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), logBefore);
    // Only the busy child is named: the host's idle processes are the same across both checks.
    assert.doesNotMatch(r.out, /started under the host|exited during the idle check/);
  });
}

test('a forced trim with every check passing writes its handoff note, trims, restarts the host and says so in its continue', async () => {
  await withConfig(forcedCfg, async () => {
    writeDue(30);
    ageLog();
    const handoff = path.join(repo, 'logs', 'agent-handoff.md');
    fs.writeFileSync(handoff, '# Handoff\n\n## earlier: the agent\'s own addendum\n');
    const starts = state().starts;
    const oldHost = state().hostPid;
    const history = fs.readdirSync(path.join(repo, 'logs', 'trim-history')).length;
    const archives = fs.readdirSync(path.join(root, 'copilot', 'session-archive', SID)).length;
    const r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /WARN: forced trim of 00000000-0000-4000-8000-000000000001: .*every check passed/);
    assert.match(r.out, /stopping host/);
    assert.match(r.out, /archived full log/);
    assert.match(r.out, /appended the forced-trim note/);
    assert.match(r.out, /continue try 1: ok/);
    assert.match(r.out, /notify: Agent log force-trimmed and resumed/);
    assert.ok(!pidAlive(oldHost));
    assert.equal(state().starts, starts + 1);
    assert.ok(pidAlive(state().hostPid), 'host restarted');
    assert.equal(fs.readdirSync(path.join(root, 'copilot', 'session-archive', SID)).length, archives + 1);
    assert.equal(fs.readdirSync(path.join(repo, 'logs', 'trim-history')).length, history, 'no request to archive');
    assert.ok(!fs.existsSync(dueFile()), 'the overdue record is cleared');

    const note = fs.readFileSync(handoff, 'utf8');
    assert.match(note, /^# Handoff\n\n## earlier: the agent's own addendum\n\n## \d{4}-\d\d-\d\dT[\d:]+Z: forced log trim \(written by the copilot-forever watcher, not by you\)/);
    assert.match(note, /\n> summary of earlier work\n/);

    const text = received().at(-1).message.text;
    assert.match(text, /^Continue\. Your session log passed 0\.001 MiB with a trim due for 30 h and no request, so the watcher trimmed it itself \(a forced trim\)/);
    assert.match(text, /Re-read logs\/agent-handoff\.md: its last addendum is the watcher's note on the forced trim/);
    assert.match(text, / Session log: [\d.]+ MiB, trim threshold 0\.001 MiB, trim_due: (true|false)\./, 'the continue carries the trim status');
  });
});

test('a trim request written while a run works is trimmed by that run, and the run logs its hidden helpers', async () => {
  await withConfig({ trim: { forceAtMiB: 0, nudgeAfterMinutes: 0, notifyAfterMinutes: 0 } }, async () => {
    const reqFile = path.join(repo, 'logs', 'trim-request.json');
    assert.ok(!fs.existsSync(reqFile));
    ageLog();
    // The agent writes its request while the run is listing the host (before the slow checks).
    fs.writeFileSync(stateFile, JSON.stringify({ ...state(), writeOnPs: { file: reqFile, text: JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }) } }));
    const starts = state().starts;
    const r = await cli('watch');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /trim request found during this run; going to the trim now/);
    assert.doesNotMatch(r.out, /network resume|stall resume|trim due for/);
    assert.match(r.out, /trim requested for 00000000-0000-4000-8000-000000000001/);
    assert.match(r.out, /archived full log/);
    assert.equal(state().starts, starts + 1, 'host restarted by the trim');
    assert.ok(!fs.existsSync(reqFile), 'request archived');
    assert.match(r.out, /helpers this run \(all hidden, no console window\): .*node(\.exe)? agent ps x\d+ \([\d.]+ s\)/);
  });
});

// ---- no live runtime holds the session: clean shutdown, unexplained stop, stop marker ----------

/** The fixture log, then a turn that ends the session with task_complete minutesAgo ago and the runtime unloading it. */
function stoppedLog(minutesAgo) {
  const t = (m) => new Date(Date.now() - m * 60000).toISOString();
  const ev = (i, type, data, m) => JSON.stringify({ type, data, id: `stop-${minutesAgo}-${i}`, timestamp: t(m), parentId: null });
  const extra = [
    ev(1, 'user.message', { content: 'next' }, minutesAgo + 2), ev(2, 'assistant.turn_start', {}, minutesAgo + 2),
    ev(3, 'tool.execution_start', { toolName: 'task_complete', arguments: {} }, minutesAgo + 0.5),
    ev(4, 'session.task_complete', {}, minutesAgo), ev(5, 'assistant.turn_end', {}, minutesAgo),
    ev(6, 'hook.start', { hookType: 'sessionEnd' }, minutesAgo - 0.5), ev(7, 'session.shutdown', {}, minutesAgo - 0.6),
  ];
  fs.writeFileSync(eventsFile, fs.readFileSync(path.join(path.dirname(BIN), '..', 'test', 'fixtures', 'basic.jsonl'), 'utf8') + extra.join('\n') + '\n');
  const a = (Date.now() - (minutesAgo - 1) * 60000) / 1000;
  fs.utimesSync(eventsFile, a, a);
}
const dropLocks = () => { for (const n of fs.readdirSync(sessionDir)) if (/^inuse\.\d+\.lock$/.test(n)) fs.rmSync(path.join(sessionDir, n)); };

test('a session the runtime unloaded after its trim request (clean shutdown) is trimmed', async () => {
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), ahpBehavior: 'respond', turnEvents: null }));
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date(Date.now() - 10 * 60000).toISOString(), session_id: SID }));
  stoppedLog(5);
  dropLocks();
  const r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /shut down cleanly after its trim request \(no runtime holds it\); trimming/);
  assert.match(r.out, /archived full log/);
  assert.match(r.out, /continue try 1: ok/);
  assert.ok(!fs.existsSync(reqFile), 'request moved');
});

test('a shutdown from before the trim request is not a clean shutdown: no trim, no runtime', async () => {
  stoppedLog(30);
  dropLocks();
  const reqFile = path.join(repo, 'logs', 'trim-request.json');
  fs.writeFileSync(reqFile, JSON.stringify({ requested_at: new Date().toISOString(), session_id: SID }));
  const before = fs.readFileSync(eventsFile, 'utf8');
  const r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /trim requested, but session .* has no live runtime \(dead: none left a lock\); not trimming/);
  assert.doesNotMatch(r.out, /stopping host/);
  assert.equal(fs.readFileSync(eventsFile, 'utf8'), before);
  fs.unlinkSync(reqFile);
});

test('an unexplained stop gets one continue that restates the rule; with a stop marker it is left stopped', async () => {
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: 'working' }));
  stoppedLog(20);
  dropLocks();
  const sentBefore = received().length;
  let r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /orphaned session: .* has no live runtime/);
  assert.match(r.out, /stop resume try 1: ok, turn outcome: working/);
  assert.match(r.out, /notify: Agent resumed after an unexplained stop/);
  assert.equal(received().length, sentBefore + 1);
  assert.match(received().at(-1).message.text, /^Continue\. You ended the session with task_complete at .* no stop marker \(logs\/agent-stop\.json\)\./);
  assert.match(received().at(-1).message.text, / Session log: [\d.]+ MiB/, 'carries the trim status');

  // The next stop is marked: no continue, one notice.
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: null }));
  stoppedLog(25);
  dropLocks();
  const marker = path.join(repo, 'logs', 'agent-stop.json');
  fs.writeFileSync(marker, JSON.stringify({ stopped_at: new Date(Date.now() - 24 * 60000).toISOString().replace('Z', ''), reason: 'needs a product decision', needs: 'choose A or B' }));
  r = await cli('watch');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /not resuming; the agent recorded its stop: needs a product decision/);
  assert.match(r.out, /notify: Agent stopped for you — needs a product decision Needs: choose A or B\./);
  assert.equal(received().length, sentBefore + 1, 'no continue');
  r = await cli('watch');
  assert.doesNotMatch(r.out, /notify:/, 'notified once');
  fs.rmSync(marker);
  fs.writeFileSync(stateFile, JSON.stringify({ ...state(), turnEvents: null }));
});

test('host status and host stop --dry-run find the host and leave it running', async () => {
  const s = state();
  const st = await cli('host', 'status');
  assert.equal(st.code, 0, st.out);
  assert.match(st.out, new RegExp(`standalone host pid ${s.hostPid} at localhost:${port}`));
  const dry = await cli('host', 'stop', '--dry-run');
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, new RegExp(`would stop host ${s.hostPid}`));
  assert.ok(pidAlive(s.hostPid), 'dry run stopped nothing');
});

test('host stop stops the host and its runtime', async () => {
  const s = state();
  const r = await cli('host', 'stop');
  assert.equal(r.code, 0, r.out);
  assert.ok(!pidAlive(s.hostPid));
  assert.ok(!pidAlive(s.runtimePid));
});

test('with no host: host status exits 1, host stop exits 0', async () => {
  const st = await cli('host', 'status');
  assert.equal(st.code, 1, st.out);
  assert.match(st.out, new RegExp(`no standalone host on port ${port}`));
  const sp = await cli('host', 'stop');
  assert.equal(sp.code, 0, sp.out);
  assert.match(sp.out, /no standalone host/);
});
