// Process and port helpers, cross-platform.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { isWindows, sleep, sys32 } from './util.mjs';

/**
 * Options for every child process this kit starts: always windowsHide, so no console window
 * appears on Windows (the scheduled watcher runs on the operator's desktop, and a visible window per
 * helper was seen there with the same design). Exported for tests.
 * @template {Record<string, any>} T @param {T} o @returns {T & { windowsHide: true }}
 */
export function childOptions(o) {
  return { ...o, windowsHide: /** @type {true} */ (true) };
}

/** @type {Set<(h: { label: string, code: number|null, ms: number, hidden: boolean }) => void>} */
const runListeners = new Set();

/** Call fn after each `run` finishes (the watcher logs what it ran). Returns a function that stops it. */
export function onRun(fn) {
  runListeners.add(fn);
  return () => { runListeners.delete(fn); };
}

/** A short, secret-free name for a helper: the program and up to two short plain arguments. */
export function helperLabel(cmd, args) {
  const prog = String(cmd).split(/[\\/]/).pop();
  const plain = args.filter((a) => /^[\w.:-]{1,24}$/.test(a) && !a.startsWith('-') && !/^\d+$/.test(a)).slice(0, 2);
  return [prog, ...plain].join(' ');
}

/**
 * Run a command and collect its output. Never throws for a non-zero exit.
 * On Windows a `.cmd`/`.bat` file (e.g. VS Code's `code.cmd`) runs through cmd.exe.
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {{ timeoutMs?: number, env?: NodeJS.ProcessEnv, cwd?: string, input?: string }} [opts]
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, error?: Error}>}
 */
export function run(cmd, args = [], { timeoutMs = 60000, env = undefined, cwd = undefined, input = undefined } = {}) {
  const [file, fileArgs, opts] = winWrap(cmd, args);
  const options = childOptions({ timeout: timeoutMs, env, cwd, maxBuffer: 64 * 1048576, ...opts });
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = execFile(file, fileArgs, options,
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        for (const fn of runListeners) fn({ label: helperLabel(cmd, args), code, ms: Date.now() - t0, hidden: options.windowsHide === true });
        resolve({ code, stdout: String(stdout), stderr: String(stderr), error: error && code === null ? error : undefined });
      });
    if (input !== undefined) child.stdin.end(input);
  });
}

const cmdQuote = (a) => (/^[\w./:\\=@%+,-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`);

/** On Windows, find `code` → `code.cmd` and wrap batch files in cmd.exe; elsewhere pass through. */
export function winWrap(cmd, args) {
  if (!isWindows) return [cmd, args, {}];
  const resolved = whichSync(cmd) ?? cmd;
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const line = [resolved, ...args].map(cmdQuote).join(' ');
    return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
  }
  return [resolved, args, {}];
}

/** Locate an executable on PATH (with PATHEXT on Windows). Returns null if not found. */
export function whichSync(cmd) {
  if (cmd.includes('/') || cmd.includes('\\')) return fs.existsSync(cmd) ? cmd : null;
  const dirs = (process.env.PATH || process.env.Path || '').split(isWindows ? ';' : ':').filter(Boolean);
  // On Windows only PATHEXT names are runnable (npm also installs an extensionless sh script).
  const exts = isWindows && !/\.[a-z0-9]+$/i.test(cmd) ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = `${d}${isWindows ? '\\' : '/'}${cmd}${e}`;
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* next */ }
    }
  }
  return null;
}

/** True if a process with this PID exists. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Seconds in a `ps -o etime` value: `[[dd-]hh:]mm:ss`. NaN if it does not parse. */
export function etimeSeconds(v) {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(String(v));
  if (!m) return NaN;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

/** Seconds in a `ps -o time` value: `[dd-][hh:]mm:ss[.ff]` (Linux and macOS). NaN if it does not parse. */
export function cpuTimeSeconds(v) {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(String(v));
  if (!m) return NaN;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

const baseName = (p) => String(p ?? '').split(/[\\/]/).pop() ?? '';

/**
 * A process's executable on macOS and Linux. On Linux `ps -o comm` is the main thread's name, which
 * a program can change: Node 24 calls its main thread "MainThread" (seen in CI), so a busy `node`
 * was reported as "MainThread". The /proc/<pid>/exe link names the executable itself; `comm` stays
 * the fallback (another user's process, or no /proc). On macOS `comm` is already the executable's path.
 * @param {number} pid @param {string} comm @param {string} [platform]
 */
export function executablePath(pid, comm, platform = process.platform) {
  if (platform !== 'linux') return comm;
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
  } catch {
    return comm;
  }
}

/**
 * Snapshot of all processes: Map pid -> { ppid, exe, name, start, cpu }. `start` is the start
 * time in ms (NaN if unknown); `exe` may be empty, e.g. for another user's process; `name` is the
 * executable's file name; `cpu` is the CPU time used so far, in seconds (NaN if unknown).
 * Windows: one CIM query through PowerShell. macOS/Linux: `ps`.
 */
export async function processTable() {
  const table = new Map();
  if (isWindows) {
    const ps = 'Get-CimInstance Win32_Process | ForEach-Object { "{0}`t{1}`t{2}`t{3}`t{4}`t{5}" -f $_.ProcessId, $_.ParentProcessId, $_.ExecutablePath, $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") }), $_.Name, ([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime) }';
    const r = await run(sys32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', ps], { timeoutMs: 60000 });
    for (const line of r.stdout.split(/\r?\n/)) {
      const [pid, ppid, exe, start, name, cpu] = line.split('\t');
      if (!/^\d+$/.test(pid ?? '')) continue;
      // KernelModeTime and UserModeTime are in 100 ns units.
      table.set(Number(pid), { ppid: Number(ppid), exe: exe || '', name: name || baseName(exe), start: start ? Date.parse(start) : NaN, cpu: /^\d+$/.test(cpu ?? '') ? Number(cpu) / 1e7 : NaN });
    }
  } else {
    const now = Date.now();
    const r = await run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'etime=', '-o', 'time=', '-o', 'comm='], { timeoutMs: 30000 });
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const exe = executablePath(Number(m[1]), m[5].trim());
      table.set(Number(m[1]), { ppid: Number(m[2]), exe, name: baseName(exe), start: now - etimeSeconds(m[3]) * 1000, cpu: cpuTimeSeconds(m[4]) });
    }
  }
  return table;
}

/** True if `pid` is `ancestor` or one of its descendants (follows at most 32 parents). */
export function isDescendant(table, pid, ancestor) {
  let p = pid;
  for (let i = 0; i < 32 && p; i++) {
    if (p === ancestor) return true;
    const e = table.get(p);
    if (!e || e.ppid === p) return false;
    p = e.ppid;
  }
  return false;
}

/** All descendants of `pid`, deepest first. */
export function descendants(table, pid) {
  const kids = new Map();
  for (const [p, e] of table) {
    if (!kids.has(e.ppid)) kids.set(e.ppid, []);
    kids.get(e.ppid).push(p);
  }
  const out = [];
  const walk = (p, depth) => {
    if (depth > 32) return;
    for (const c of kids.get(p) ?? []) {
      if (c === p) continue;
      walk(c, depth + 1);
      out.push(c);
    }
  };
  walk(pid, 0);
  return out;
}

/** Kill a process and everything under it. Windows: taskkill /T /F. Unix: TERM, then KILL after 5 s. */
export async function killTree(pid) {
  if (!pidAlive(pid)) return true;
  if (isWindows) {
    await run(sys32('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { timeoutMs: 60000 });
  } else {
    const all = [...descendants(await processTable(), pid), pid];
    for (const p of all) {
      try { process.kill(p, 'SIGTERM'); } catch { /* gone */ }
    }
    for (let i = 0; i < 10 && all.some(pidAlive); i++) await sleep(500);
    for (const p of all) {
      if (pidAlive(p)) {
        try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }
  for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(250);
  return !pidAlive(pid);
}

/** True if something accepts TCP connections on localhost:port (IPv4 or IPv6 loopback). */
export async function isListening(port, timeoutMs = 1500) {
  const tryHost = (host) => new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  return (await tryHost('127.0.0.1')) || (await tryHost('::1'));
}

/** Start a detached background process whose output goes to `logFd`. Returns its PID. */
export function spawnDetached(cmd, args, { env, cwd, logFd }) {
  const [file, fileArgs, opts] = winWrap(cmd, args);
  const child = spawn(file, fileArgs, childOptions({
    detached: true,
    stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
    env,
    cwd,
    ...opts,
  }));
  child.unref();
  return child.pid;
}

/**
 * PIDs that own a listening TCP socket on `port`, from `netstat -ano` output (Windows). A listening
 * socket's remote address is 0.0.0.0:0 or [::]:0; matching on that instead of the state column
 * works whatever language Windows prints the state in.
 * @returns {number[]}
 */
export function parseNetstatListeners(text, port) {
  const pids = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (!m || !m[1].endsWith(`:${port}`) || !/^(0\.0\.0\.0:0|\[::\]:0|\*:\*)$/.test(m[2])) continue;
    pids.add(Number(m[3]));
  }
  return [...pids];
}

/** PIDs in `ss -ltnpH` output (Linux without lsof): users:(("node",pid=123,fd=21)). */
export function parseSsListeners(text) {
  return [...new Set([...String(text).matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))];
}

/**
 * The PID that owns the listening socket on localhost:`port`, or null when it cannot be told (no
 * listener, or no tool that shows owners). Windows: `netstat -ano`, which names the PID that opened
 * the socket even after that process died (a child that inherited the socket keeps it open).
 * macOS/Linux: `lsof`, else `ss`.
 * @returns {Promise<number | null>}
 */
export async function portOwner(port) {
  if (isWindows) {
    const r = await run(sys32('netstat.exe'), ['-ano'], { timeoutMs: 30000 });
    return parseNetstatListeners(r.stdout, port)[0] ?? null;
  }
  const l = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeoutMs: 30000 });
  const fromLsof = l.stdout.split('\n').map((x) => Number(x.trim())).find((n) => Number.isInteger(n) && n > 0);
  if (fromLsof) return fromLsof;
  const s = await run('ss', ['-ltnpH', `sport = :${port}`], { timeoutMs: 30000 });
  return parseSsListeners(s.stdout)[0] ?? null;
}
