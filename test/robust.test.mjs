// Findings from a real trim (issue #1, 2026-11-30): helpers must run hidden and be logged; a late
// first turn after a restart is a late start, not a failure; huge log lines must not make a run
// slow; and a slow run is logged. The e2e test covers a request written during a run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { resolveConfig } from '../src/config.mjs';
import { tailEvents } from '../src/logtail.mjs';
import { childOptions, helperLabel, onRun, run } from '../src/proc.mjs';
import { stallCandidate } from '../src/resume.mjs';
import { lastTurnAsked, lastTurnEvent } from '../src/session.mjs';
import { classifyTurn, helperSummary, logAdvancedSince, runTimer, sendContinue } from '../src/watch.mjs';
import { logger, rm, ROOT, tmpDir } from './helpers.mjs';

const root = tmpDir('cf-robust-');
after(() => rm(root));

// ---- 1. hidden helpers -------------------------------------------------------------------------

test('every child process the kit starts is hidden: childOptions, and no spawn call in src without it', () => {
  assert.equal(childOptions({ cwd: '/x' }).windowsHide, true);
  assert.equal(childOptions({ windowsHide: false }).windowsHide, true, 'cannot be turned off');
  const offenders = [];
  for (const name of fs.readdirSync(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(path.join(ROOT, 'src', name), 'utf8');
    // Only these are used from node:child_process (no exec, execSync or fork).
    for (const imp of text.matchAll(/import \{([^}]*)\} from 'node:child_process'/g)) {
      for (const n of imp[1].split(',').map((x) => x.trim())) assert.ok(['spawn', 'spawnSync', 'execFile'].includes(n), `${name} imports ${n} from node:child_process`);
    }
    for (const m of text.matchAll(/(?<![.\w])(spawn|spawnSync|execFile)\(/g)) {
      const call = text.slice(m.index, m.index + 400);
      // run() passes its options through childOptions above the call.
      if (/^execFile\(file, fileArgs, options/.test(call) || /windowsHide: true|childOptions\(/.test(call)) continue;
      offenders.push(`${name}: ${call.split('\n')[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('run reports each helper as hidden, with a short secret-free label; the watcher logs a summary', async () => {
  const seen = [];
  const stop = onRun((h) => seen.push(h));
  try {
    await run(process.execPath, ['-e', 'process.exit(0)']);
    await run(process.execPath, ['-e', 'process.exit(3)']);
  } finally {
    stop();
  }
  await run(process.execPath, ['-e', '0']);
  assert.equal(seen.length, 2, 'stopped recording');
  assert.ok(seen.every((h) => h.hidden === true));
  assert.deepEqual(seen.map((h) => h.code), [0, 3]);
  assert.equal(helperLabel('C:\\Program Files\\VS Code\\bin\\code.cmd', ['agent', 'ps', '--json']), 'code.cmd agent ps');
  assert.equal(helperLabel('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { ... }']), 'powershell.exe');
  assert.equal(helperLabel('node', ['/very/long/path/to/fake-code.mjs', '--state', '/tmp/x/state.json', 'agent', 'ps']), 'node agent ps');
  assert.equal(helperLabel('code', ['agent', 'host', '--connection-token-file', '/home/u/.copilot-forever/token.txt']), 'code agent host');
  assert.equal(helperSummary([{ label: 'code agent ps', ms: 1500, code: 0 }, { label: 'code agent ps', ms: 1600, code: 1 }, { label: 'powershell.exe', ms: 900, code: 0 }]),
    'code agent ps x2 (3.1 s, 1 failed), powershell.exe x1 (0.9 s)');
});

// ---- 2. a late first turn after a restart ------------------------------------------------------

function contSetup(name) {
  const dir = path.join(root, name, 'session');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant.turn_end', data: {}, id: 'old', timestamp: '2026-11-30T02:20:00.000Z', parentId: null }) + '\n');
  const tokenFile = path.join(root, name, 'token.txt');
  fs.writeFileSync(tokenFile, 'test-only-token');
  const cfg = resolveConfig({ repoFolder: path.join(root, name, 'repo'), stateDir: path.join(root, name, 'state'), host: { tokenFile },
    watch: { continueTries: 2, continueRetrySeconds: 0, continueTimeoutSeconds: 180, firstTurnTimeoutSeconds: 480 } }, root);
  return { cfg, dir, file };
}
const timedOut = (o) => ({ ok: false, detail: `the agent did not start working within ${o.timeoutMs / 1000} s` });

test('a first turn after a restart waits firstTurnTimeoutSeconds on its first try, then the usual time', async () => {
  const { cfg } = contSetup('first-turn');
  const waits = [];
  const r = await sendContinue(cfg, logger(), 'ahp-session:/x', 'Continue.', { firstTurn: true, send: async (o) => { waits.push(o.timeoutMs); return timedOut(o); } });
  assert.equal(r.ok, false);
  assert.deepEqual(waits, [480000, 180000]);
  waits.length = 0;
  await sendContinue(cfg, logger(), 'ahp-session:/x', 'Continue.', { send: async (o) => { waits.push(o.timeoutMs); return timedOut(o); } });
  assert.deepEqual(waits, [180000, 180000], 'other continues: the usual time');
});

test('a try that times out while the session log advanced after the send is a late start, with its delay', async () => {
  const { cfg, dir, file } = contSetup('late');
  const sent = [];
  const log = logger();
  const r = await sendContinue(cfg, log, 'ahp-session:/x', 'Continue.', {
    sessionDir: dir, firstTurn: true,
    send: async (o) => {
      sent.push(o.text);
      // The agent starts 193 s after the send (as seen: 02:29:29Z sent, 02:32:42Z started).
      fs.appendFileSync(file, JSON.stringify({ type: 'assistant.message', data: { content: 'Resuming.' }, id: 'late-1', timestamp: new Date(Date.now() + 193000).toISOString(), parentId: null }) + '\n');
      return timedOut(o);
    },
  });
  assert.equal(r.ok, true);
  assert.equal(sent.length, 1, 'no second turn sent');
  assert.match(r.detail, /^the agent started late: the session log advanced 19[0-9] s after the send \(assistant\.message\), though no turn action arrived within 480 s$/);
  assert.match(log.lines.join('\n'), /continue try 1: ok: the agent started late/);
  assert.match(sent[0], /^Continue\. Session log: /, 'the trim status is still appended');
});

test('logAdvancedSince: events after the send, else a grown log, else nothing; the turn check reads parsed events', () => {
  const { file } = contSetup('advanced');
  const size = fs.statSync(file).size;
  const t = Date.parse('2026-11-30T02:29:29Z');
  assert.equal(logAdvancedSince(file, t, size), null);
  fs.appendFileSync(file, JSON.stringify({ type: 'session.resume', data: {}, id: 'r1', timestamp: '2026-11-30T02:29:35Z', parentId: null }) + '\n');
  assert.deepEqual(logAdvancedSince(file, t, size), { delaySeconds: 6, what: 'session.resume' });
  fs.appendFileSync(file, JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'shell' }, id: 'w1', timestamp: '2026-11-30T02:32:42Z', parentId: null }) + '\n');
  assert.deepEqual(logAdvancedSince(file, t, size), { delaySeconds: 193, what: 'tool.execution_start' }, 'work is preferred');
  assert.equal(classifyTurn([{ type: 'assistant.message', timestamp: '2026-11-30T02:32:42Z' }], t)?.outcome, 'working');
});

// ---- 3. huge log lines and slow runs ---------------------------------------------------------

test('a tail with huge lines stays fast and keeps type, id and timestamp of each event', () => {
  const file = path.join(root, 'huge.jsonl');
  const fd = fs.openSync(file, 'w');
  const small = (type, n, data = {}) => JSON.stringify({ type, data, id: `e${n}`, timestamp: new Date(Date.UTC(2026, 10, 30, 2, 0, n)).toISOString(), parentId: n > 1 ? `e${n - 1}` : null }) + '\n';
  const big = 'x'.repeat(6 * 1048576);
  fs.writeSync(fd, small('session.start', 1, { version: 1 }));
  let n = 2;
  for (let i = 0; i < 6; i++) {
    fs.writeSync(fd, small('assistant.turn_start', n++));
    fs.writeSync(fd, small('tool.execution_start', n++, { toolName: 'shell', arguments: { mode: 'sync', command: 'npm test' } }));
    fs.writeSync(fd, JSON.stringify({ type: 'tool.execution_complete', data: { result: big }, id: `e${n}`, timestamp: new Date(Date.UTC(2026, 10, 30, 2, 0, n++)).toISOString(), parentId: 'x' }) + '\n');
    fs.writeSync(fd, small('assistant.turn_end', n++));
  }
  // The newest events: a background launch, the turn's end, then a huge message after it.
  fs.writeSync(fd, small('assistant.turn_start', n++));
  fs.writeSync(fd, small('tool.execution_start', n++, { toolName: 'task', arguments: { mode: 'background', description: 'consult' } }));
  fs.writeSync(fd, small('assistant.turn_end', n++));
  fs.writeSync(fd, JSON.stringify({ type: 'assistant.message', data: { content: big }, id: 'last', timestamp: '2026-11-30T03:00:00.000Z', parentId: `e${n - 1}` }) + '\n');
  fs.closeSync(fd);
  assert.ok(fs.statSync(file).size > 40 * 1048576);

  const t0 = Date.now();
  const events = tailEvents(file);
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `tailEvents took ${ms} ms`);
  assert.equal(events.length, n, 'every event, the huge ones as stubs');
  const last = events.at(-1);
  assert.deepEqual({ type: last.type, id: last.id, timestamp: last.timestamp, parentId: last.parentId, data: last.data }, { type: 'assistant.message', id: 'last', timestamp: '2026-11-30T03:00:00.000Z', parentId: `e${n - 1}`, data: {} });
  assert.ok(last.truncated > 6 * 1048576);
  assert.equal(events.filter((e) => e.truncated).length, 7);
  assert.equal(events.at(-3).data.arguments.mode, 'background', 'small events are parsed whole');

  const t1 = Date.now();
  assert.equal(lastTurnEvent(file), 'assistant.turn_end');
  assert.equal(lastTurnAsked(file), false);
  const c = stallCandidate(events, { now: Date.parse('2026-11-30T04:00:00Z'), quietMinutes: 20 });
  assert.equal(c.reason, null);
  assert.deepEqual(c.work, ['consult']);
  assert.ok(Date.now() - t1 < 3000, 'the idle checks stay fast too');

  assert.equal(tailEvents(file, { maxScanBytes: 3 * 1048576 }).length, 0, 'a line cut by the scan limit is not returned');
});

test('runTimer: a run over slowRunSeconds is logged with its slowest steps; 0 turns it off', () => {
  let t = 0;
  const timer = runTimer(() => t);
  timer.mark('host listing');
  t += 2000;
  timer.mark('stall resume check');
  t += 730000;
  timer.mark('overdue trim check');
  t += 500;
  assert.match(timer.slow(600), /^this run took 733 s, over watch\.slowRunSeconds \(600 s\); while a run lasts, the scheduler skips the next ones, trims included\. Slowest steps: stall resume check 730 s, host listing 2 s$/);
  assert.equal(timer.slow(0), null);
  assert.equal(timer.slow(1000), null);
});
