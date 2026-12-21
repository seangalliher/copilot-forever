#!/usr/bin/env node
// goal-loop gate: runs this repository's full test command on a committed, clean tree and writes
// a receipt that binds the result to the commit. Self-contained (Node >= 18, git), no dependencies.
//
//   node .goal-loop/gate.mjs --label <batch>             run the gate, write .goal-loop/receipts/<batch>.json
//   node .goal-loop/gate.mjs --verify <batch>            exit 0 only if that receipt passed for the current HEAD
//                                                         and the tree is still clean
//   node .goal-loop/gate.mjs --verify <batch> --base <ref>
//                                                         also fail if <ref> (e.g. origin/main, after git fetch)
//                                                         is not contained in HEAD: the base moved since the gate
//   options: --config <file> (default .goal-loop/config.json)  --dry-run  --allow-untracked
//
// Evidence: the receipt also records the host (available memory at the start, the end and its lowest
// 15-second sample; the commit charge on Windows and Linux; CPUs), the worker count, and how this run compares with earlier passing runs. The gate prints a
// warning when a run is much slower than usual, ran with fewer workers than usual, or started with
// little memory. A warning never fails the gate; it is evidence for the standing orders.
// Optional gate.workers { max, memoryPerWorkerMB, reserveMB } sizes the worker count to the memory
// available at the start; `{workers}` in gate.command and the GATE_WORKERS variable carry it.
//
// Exit codes: 0 pass, 1 tests failed, 2 usage/config error, 3 refused (dirty tree, no commit),
//             4 verify failed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const flag = (n) => args.includes(n);
const out = (m) => console.log(`gate: ${m}`);
const fail = (code, m) => { console.error(`gate: ${m}`); process.exit(code); };

function git(...a) {
  const r = spawnSync('git', a, { encoding: 'utf8' });
  if (r.status !== 0) fail(3, `git ${a.join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  return r.stdout.trim();
}

const root = (() => {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) fail(3, 'not inside a git repository');
  return r.stdout.trim();
})();
const cfgFile = path.resolve(root, opt('--config') ?? '.goal-loop/config.json');
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
} catch (e) {
  fail(2, `cannot read ${cfgFile}: ${e.message}`);
}
const command = cfg?.gate?.command;
if (typeof command !== 'string' || !command.trim()) fail(2, `gate.command is not set in ${cfgFile}`);
const timeoutMin = Number(cfg.gate.timeoutMinutes ?? 30);
const receiptsDir = path.join(root, '.goal-loop', 'receipts');
const workersCfg = cfg.gate.workers;
if (workersCfg !== undefined) {
  const bad = typeof workersCfg !== 'object' || workersCfg === null || Array.isArray(workersCfg)
    || ['max', 'memoryPerWorkerMB', 'reserveMB'].some((k) => workersCfg[k] !== undefined && !(Number.isInteger(workersCfg[k]) && workersCfg[k] >= (k === 'reserveMB' ? 0 : 1)));
  if (bad) fail(2, `gate.workers in ${cfgFile} must be an object whose max and memoryPerWorkerMB are positive integers and reserveMB a non-negative integer`);
}
if (command.includes('{workers}') && workersCfg === undefined) fail(2, `gate.command uses {workers} but gate.workers is not set in ${cfgFile}`);

const label = opt('--label') ?? opt('--verify');
if (!label || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(label)) fail(2, 'usage: --label <name> | --verify <name>  (letters, digits, . _ -)');
const receiptFile = path.join(receiptsDir, `${label}.json`);

/** Tracked or untracked changes that are not ignored. The gate refuses them. */
function dirtyEntries() {
  const s = git('status', '--porcelain', `--untracked-files=${flag('--allow-untracked') ? 'no' : 'normal'}`);
  return s ? s.split('\n').filter((l) => !l.slice(3).startsWith('.goal-loop/receipts/')) : [];
}

function headState() {
  const commit = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
  if (commit.status !== 0) fail(3, 'refusing: the repository has no commit yet');
  return { commit: commit.stdout.trim(), tree: git('rev-parse', 'HEAD^{tree}'), branch: git('rev-parse', '--abbrev-ref', 'HEAD') };
}

// ---- host evidence ------------------------------------------------------------------------
const MB = 1024 * 1024;
const SLOWER = 1.5; // a run this many times the median of earlier passing runs gets a warning

/** Commit charge as a percentage of the commit limit, or null where it cannot be read cheaply. */
function commitPercent() {
  try {
    if (process.platform === 'linux') {
      const m = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(m)?.[1]);
      const used = kb('Committed_AS');
      const limit = kb('CommitLimit');
      return used > 0 && limit > 0 ? Math.round((used / limit) * 1000) / 10 : null;
    }
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // Win32_OperatingSystem's FreeVirtualMemorySize comes back empty on some builds; the memory
      // performance counters give the commit charge and the commit limit directly.
      const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', '$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory; "$($m.CommittedBytes) $($m.CommitLimit)"'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      const [used, limit] = (r.stdout ?? '').trim().split(/\s+/).map(Number);
      return used > 0 && limit > 0 && used <= limit ? Math.round((used / limit) * 1000) / 10 : null;
    }
  } catch { /* evidence is best effort */ }
  return null;
}

const cpuCount = () => os.availableParallelism?.() ?? os.cpus().length;
const availableMemMB = () => Math.round(os.freemem() / MB);
// On macOS, os.freemem() counts only free pages, not inactive or purgeable ones, so it reads far
// below what is really available: it is recorded, but it neither sizes workers nor warns.
const memoryIsReliable = process.platform !== 'darwin';

function hostSnapshot() {
  return { at: new Date().toISOString(), availableMemMB: availableMemMB(), commitPercent: commitPercent() };
}

/** Workers for this run from the memory available now, or null when gate.workers is not set. */
function pickWorkers(availableMB) {
  if (workersCfg === undefined) return null;
  const max = workersCfg.max ?? cpuCount();
  if (!memoryIsReliable) return max;
  const per = workersCfg.memoryPerWorkerMB ?? 1024;
  const reserve = workersCfg.reserveMB ?? 2048;
  return Math.max(1, Math.min(max, Math.floor((availableMB - reserve) / per)));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** This run against the last 10 passing receipts of the same command, or null with fewer than 3. */
function trendAgainstEarlier(durationSeconds) {
  let earlier = [];
  try {
    for (const f of fs.readdirSync(receiptsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(receiptsDir, f), 'utf8'));
        if (r.result === 'pass' && r.command === command && Number.isFinite(r.durationSeconds) && typeof r.finishedAt === 'string') earlier.push(r);
      } catch { /* not a receipt */ }
    }
  } catch { return null; }
  earlier = earlier.sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1)).slice(0, 10);
  if (earlier.length < 3) return null;
  const medianSeconds = median(earlier.map((r) => r.durationSeconds));
  const workers = earlier.map((r) => r.workers).filter(Number.isFinite);
  const ratio = medianSeconds > 0 ? durationSeconds / medianSeconds : null;
  return {
    runs: earlier.length,
    medianSeconds,
    ratio: ratio === null ? null : Math.round(ratio * 100) / 100,
    slower: ratio !== null && ratio >= SLOWER,
    medianWorkers: workers.length ? median(workers) : null,
  };
}

// ---- verify -------------------------------------------------------------------------------
if (opt('--verify')) {
  let r;
  try { r = JSON.parse(fs.readFileSync(receiptFile, 'utf8')); } catch { fail(4, `verify failed: no receipt ${path.relative(root, receiptFile)}`); }
  const h = headState();
  const dirty = dirtyEntries();
  const problems = [];
  if (r.result !== 'pass') problems.push(`the receipt's result is ${r.result}`);
  if (r.commit !== h.commit) problems.push(`the receipt is for ${r.commit.slice(0, 12)}, HEAD is ${h.commit.slice(0, 12)}`);
  if (r.tree !== h.tree) problems.push('the tree differs from the gated tree');
  if (r.command !== command) problems.push('gate.command changed since the gate ran');
  if (dirty.length) problems.push(`the working tree is not clean (${dirty.length} entries)`);
  const base = opt('--base');
  if (flag('--base')) {
    if (!base || base.startsWith('-')) fail(2, 'usage: --base <ref>, for example --base origin/main');
    const resolved = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { encoding: 'utf8' });
    if (resolved.status !== 0) fail(2, `--base ${base} is not a commit in this repository (run git fetch first?)`);
    const contained = spawnSync('git', ['merge-base', '--is-ancestor', resolved.stdout.trim(), h.commit], { encoding: 'utf8' });
    if (contained.status === 1) problems.push(`the base moved: ${base} (${resolved.stdout.trim().slice(0, 12)}) is not contained in HEAD; merge it and gate again`);
    else if (contained.status !== 0) fail(2, `git merge-base failed: ${(contained.stderr || '').trim()}`);
  }
  if (problems.length) fail(4, `verify failed: ${problems.join('; ')}`);
  out(`verify ok: ${label} passed for ${h.commit.slice(0, 12)} (${r.tests ?? 'test count unknown'}, ${r.durationSeconds} s)`);
  process.exit(0);
}

// ---- run ----------------------------------------------------------------------------------
const h = headState();
const dirty = dirtyEntries();
if (dirty.length) {
  fail(3, `refusing: the tree differs from HEAD; commit or stash first (the gate tests the committed tree):\n  ${dirty.slice(0, 20).join('\n  ')}`);
}
const memAtStart = availableMemMB();
const workers = pickWorkers(memAtStart);
const commandRun = workers === null ? command : command.replaceAll('{workers}', String(workers));
const workersNote = workers === null ? '' : ` with ${workers} workers (${memAtStart} MB available)`;
if (flag('--dry-run')) {
  out(`would run \`${commandRun}\`${workersNote} on ${h.commit.slice(0, 12)} (${h.branch}) and write ${path.relative(root, receiptFile)}`);
  process.exit(0);
}

const hostStart = { ...hostSnapshot(), availableMemMB: memAtStart };
fs.mkdirSync(receiptsDir, { recursive: true });
if (fs.existsSync(receiptFile)) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  fs.renameSync(receiptFile, path.join(receiptsDir, `${label}.prev-${stamp}.json`));
}
const logFile = path.join(receiptsDir, `${label}.log`);
const log = fs.openSync(logFile, 'w');
const started = new Date();
out(`running \`${commandRun}\`${workersNote} on ${h.commit.slice(0, 12)} (${h.branch}); output: ${path.relative(root, logFile)}`);
let minAvailableMemMB = hostStart.availableMemMB;
const sampler = setInterval(() => { minAvailableMemMB = Math.min(minAvailableMemMB, availableMemMB()); }, 15000);
sampler.unref();

const hash = createHash('sha256');
let tail = '';
// On POSIX the command gets its own process group, so a timeout can stop everything it started.
const env = { ...process.env, CI: process.env.CI ?? 'true' };
if (workers !== null) env.GATE_WORKERS = String(workers);
const child = spawn(commandRun, { cwd: root, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env });
const onData = (d) => {
  if (done) return;
  fs.writeSync(log, d);
  hash.update(d);
  tail = (tail + d.toString('utf8')).slice(-4000);
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);

/** Stop the command and everything it started: killing only the shell can leave a test runner holding the output open. */
function killTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch { /* already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

let timedOut = false;
let done = false;
let exitCode = null;
let exitSignal = null;
child.on('exit', (code, signal) => { exitCode = code; exitSignal = signal; });
const timer = setTimeout(() => {
  timedOut = true;
  killTree();
  // If something still holds the output open, finish anyway rather than wait on it.
  setTimeout(() => finish(exitCode, exitSignal ?? 'SIGKILL'), 10000).unref();
}, timeoutMin * 60000);

child.on('close', (code, signal) => finish(code, signal));

function finish(code, signal) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  clearInterval(sampler);
  fs.closeSync(log);
  const finished = new Date();
  const hostEnd = hostSnapshot();
  minAvailableMemMB = Math.min(minAvailableMemMB, hostEnd.availableMemMB);
  const durationSeconds = Math.round((finished.getTime() - started.getTime()) / 1000);
  const after = dirtyEntries();
  const headAfter = git('rev-parse', 'HEAD');
  let result = code === 0 && !timedOut ? 'pass' : 'fail';
  const notes = [];
  if (timedOut) notes.push(`timed out after ${timeoutMin} min`);
  if (headAfter !== h.commit) { result = 'fail'; notes.push('HEAD moved while the gate ran'); }
  if (after.length) { result = 'fail'; notes.push(`the test command changed the tree (${after.slice(0, 5).join(', ')})`); }
  const tests = /(\d+)\s+(?:tests?\s+)?pass(?:ed|ing)?/i.exec(tail)?.[0] ?? null;
  const trend = trendAgainstEarlier(durationSeconds);
  const totalMemMB = Math.round(os.totalmem() / MB);
  const warnings = [];
  if (trend?.slower && durationSeconds >= 60) warnings.push(`slower than usual: ${durationSeconds} s against a median of ${trend.medianSeconds} s over the last ${trend.runs} passing runs`);
  if (workers !== null && Number.isFinite(trend?.medianWorkers) && workers < trend.medianWorkers) warnings.push(`fewer workers than usual: ${workers} against a median of ${trend.medianWorkers} (${memAtStart} MB available at the start)`);
  // Linux overcommits by default, so its commit charge can pass 100% at rest: only Windows warns on it.
  const commitHigh = process.platform === 'win32' && hostStart.commitPercent >= 90;
  if (commitHigh || (memoryIsReliable && hostStart.availableMemMB < totalMemMB * 0.1)) warnings.push(`host memory was low at the start: ${hostStart.availableMemMB} MB of ${totalMemMB} MB available${hostStart.commitPercent === null ? '' : `, commit charge ${hostStart.commitPercent}%`}`);
  const receipt = {
    label,
    result,
    commit: h.commit,
    tree: h.tree,
    branch: h.branch,
    command,
    ...(commandRun !== command ? { commandRun } : {}),
    workers,
    exitCode: code,
    signal: signal ?? null,
    tests,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationSeconds,
    outputSha256: hash.digest('hex'),
    log: path.relative(root, logFile).replace(/\\/g, '/'),
    notes,
    host: { platform: process.platform, release: os.release(), cpus: cpuCount(), totalMemMB, start: hostStart, end: hostEnd, minAvailableMemMB },
    trend,
    warnings,
    tail: tail.split('\n').slice(-25).join('\n'),
  };
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
  out(`${result.toUpperCase()}: exit ${code}${notes.length ? ` (${notes.join('; ')})` : ''}, ${receipt.durationSeconds} s${tests ? `, ${tests}` : ''}`);
  for (const w of warnings) out(`warning: ${w}`);
  if (warnings.length) out('warnings are evidence, not failures: see "When the loop itself slows down" in the standing orders');
  out(`receipt: ${path.relative(root, receiptFile)}`);
  process.exit(result === 'pass' ? 0 : 1);
}
