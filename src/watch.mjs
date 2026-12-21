// One watcher run (the scheduler runs it every few minutes).
//
// Every run:  retries a continue an earlier trim could not deliver (pending continue), then finds
//             the long-lived session on the standalone host and writes the status file
//             (session id, AHP session URI, log size, trim_due).
// Resume run: when no trim is requested and the last turn died on a network error, sends a
//             continue once the model API answers again; and when the last turn ended waiting on
//             background work whose completion never woke it (src/resume.mjs, stall resume); and
//             when the agent ended the session with no trim request or stop marker to explain it
//             (src/stop.mjs, stop resume).
// Orphaned:   when no live runtime holds the session the status file names (the host's runtime
//             restarted, or unloaded the session after it stopped), it is never trimmed, except after
//             a clean shutdown that followed its trim request; it is resumed if its turn was lost
//             (src/stop.mjs, restart resume), and network, stall and stop resume still apply.
// Trim run:   only when the agent has written the request file at a safe point and stopped.
//             If the session is idle on two checks apart, it stops the host, trims the log
//             (archiving the full log first), restarts the host, sends the continue message over
//             the Agent Host Protocol and notifies.
// Overdue:    while trim_due stays true with no request, nudges the agent, then notifies you, and
//             past trim.forceAtMiB trims without a request once its own checks find the session
//             idle and nothing working under the host (src/escalate.mjs, forcedTrim below).
// Every continue the watcher sends ends with the log's size, threshold and trim_due.
// --dry-run:  every check runs; nothing is written, stopped, trimmed, started or sent.
import fs from 'node:fs';
import path from 'node:path';
import { chatBackgroundWork, continueSession, connect, findSessionUri } from './ahp.mjs';
import { continueMessage } from './config.mjs';
import { busyProcesses, compactionSummaryHead, forcedContinueText, forcedHandoffNote, logSize, maybeEscalate, withTrimStatus } from './escalate.mjs';
import { agentPs, activeRepoSessions, findStandaloneHost, foreignPortHolder, portHeldText, readToken, startHost, stopHost } from './host.mjs';
import { readEvent, scanBack, tailEvents } from './logtail.mjs';
import { notify } from './notify.mjs';
import { analyze, readSessionEvents, sessionFiles } from './report.mjs';
import { authAdvice, isAuthMissing, maybeResume, maybeStallResume, workLabels } from './resume.mjs';
import { isListening, onRun, pidAlive, processTable } from './proc.mjs';
import { checkSchema, readEvents } from './schema.mjs';
import { checkVersions, cleanShutdownAfterRequest, findOrphanedSession, findSession, lastModelChange, notIdleReason, readFirstEvent, sharedSessions, staleHostStatus } from './session.mjs';
import { maybeRestartResume, maybeStopResume, workedSince } from './stop.mjs';
import { findCut, trimSession } from './trim.mjs';
import { exists, mib, nowIso, readJson, samePath, sleep, stampUtc, vscodeFileUri, writeJsonAtomic } from './util.mjs';

/** Take the single-run lock; returns a release function, or null if another live run holds it. */
export function takeLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { try { fs.unlinkSync(file); } catch { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = Number(fs.readFileSync(file, 'utf8').trim());
      if (pidAlive(holder) && holder !== process.pid) return null;
      fs.unlinkSync(file); // stale
    }
  }
  return null;
}

/**
 * Notify once per stale episode (keyed by the log's mtime) when the host still lists the session
 * as running although its last turn ended long ago. A stale status blocks trims and resumes, and
 * the watcher never overrides the host, so a person may have to clear it (Stop in the chat).
 * Seen on a real host: a requested trim waited over 2 hours on one.
 * Not while the chat has live background work (backgroundWork: the host's list, src/ahp.mjs): seen
 * on a real machine with the same design, the agent ended its turn on purpose to wait on a long test
 * gate in a background shell, the notice fired, and its advice (press Stop) would have killed the
 * gate. When the list cannot be read, the notice still goes out and says to check for such work first.
 * @param {any} cfg @param {any} log
 * @param {{ hostInfo: any, session: any, dryRun?: boolean, requested?: boolean, notify: (title: string, body: string) => Promise<any>,
 *   now?: number, backgroundWork?: () => Promise<any[] | null> }} o
 */
export async function maybeNotifyStale(cfg, log, { hostInfo, session, dryRun = false, requested = false, notify: send, now = Date.now(), backgroundWork = undefined }) {
  const stale = staleHostStatus(cfg, hostInfo, session, now);
  if (!stale) return { state: 'ok' };
  const key = new Date(stale.logMtimeMs).toISOString();
  try { if (readJson(cfg.staleStateFile).log_mtime === key) return { state: 'already-notified', ...stale }; } catch { /* none yet */ }
  const work = backgroundWork ? await backgroundWork() : null;
  if (work?.length) {
    log.info(`stale host check: the host lists the session as running and its last turn ended ${stale.quietMinutes} min ago, but background work is live (${workLabels(work)}); the agent is waiting on it, not stuck`);
    return { state: 'background-work', work, ...stale };
  }
  log.warn(`stale host status: the host lists the session as running, but its last turn ended and the log has been quiet ${stale.quietMinutes} min`);
  if (dryRun) return { state: 'would-notify', ...stale };
  writeJsonAtomic(cfg.staleStateFile, { log_mtime: key, notified_at: nowIso() });
  const checked = Array.isArray(work) ? 'The host lists no background work for the chat. ' : 'The watcher could not check for background work. ';
  await send('Agent host status stuck?', `The host still lists the session as running, but its last turn ended ${stale.quietMinutes} min ago. ${requested ? 'A requested log trim is waiting on it. ' : ''}${checked}An agent can end its turn on purpose to wait on background work (a long test run in a background shell, a background subagent), and Stop would end that work. Open the chat and check first: only if it shows as running with no question, background shell, subagent or other work pending, press Stop.`);
  return { state: 'notified', ...stale };
}

/**
 * Notify once per model change when the main session's model changed (lastModelChange), away from
 * copilot.expectedModel when it is set. Seen on a real machine with the same design: a
 * content-policy refusal made Copilot fall back to an older model by itself, and nothing noticed.
 * The watcher changes nothing about the session. A change older than 24 hours is not reported (the
 * first run after an install, say).
 * @param {any} cfg @param {any} log
 * @param {{ session: { dir: string }, dryRun?: boolean, notify: (title: string, body: string) => Promise<any>, now?: number }} o
 */
export async function maybeNotifyModelChange(cfg, log, { session, dryRun = false, notify: send, now = Date.now() }) {
  // A busy session writes thousands of events between two runs: scan back for the last real change,
  // parsing only model-change lines, so a large log costs no memory.
  const ch = scanBack(path.join(session.dir, 'events.jsonl'), 256 * 1048576, (fd, r, type) => (type === 'session.model_change' ? (lastModelChange([readEvent(fd, r)]) ?? undefined) : undefined)) ?? null;
  if (!ch) return { state: 'none' };
  const expected = cfg.copilot.expectedModel;
  if (expected && ch.to === expected) return { state: 'expected', change: ch };
  if (now - ch.atMs > 24 * 3600000) return { state: 'old', change: ch };
  const key = ch.id ?? `${ch.atMs}:${ch.to}`;
  try { if (readJson(cfg.modelStateFile).key === key) return { state: 'already-notified', change: ch }; } catch { /* none yet */ }
  const at = new Date(ch.atMs).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  log.warn(`model change: the session's model changed from ${ch.from} to ${ch.to} at ${at}${ch.source ? ` (source ${ch.source})` : ''}${expected ? `; expected ${expected}` : ''}`);
  if (dryRun) return { state: 'would-notify', change: ch };
  writeJsonAtomic(cfg.modelStateFile, { key, notified_at: nowIso() });
  await send('Agent model changed', `The session's model changed from ${ch.from} to ${ch.to} at ${at}${expected ? ` (expected: ${expected})` : ''}. Copilot can fall back to another model by itself, after a content-policy refusal for instance. The watcher changed nothing; if you did not make this change, pick the model again in the chat.`);
  return { state: 'notified', change: ch };
}

/**
 * Notify once per holder when the host's port is held by something that is not the host
 * (foreignPortHolder, src/host.mjs). held: already looked up, or undefined to look it up here.
 * The holder is never killed.
 * @param {any} cfg @param {any} log
 * @param {{ held?: any, dryRun?: boolean, notify: (title: string, body: string) => Promise<any> }} o
 */
export async function maybeNotifyPortHeld(cfg, log, { held = undefined, dryRun = false, notify: send }) {
  const h = held === undefined ? await foreignPortHolder(cfg, { noHostIsForeign: true }).catch(() => null) : held;
  if (!h) return { state: 'ok' };
  const text = portHeldText(cfg, h);
  const key = `${h.pid}:${h.alive}`;
  try { if (readJson(cfg.portHeldStateFile).key === key) return { state: 'already-notified', held: h }; } catch { /* none yet */ }
  log.error(text);
  if (dryRun) return { state: 'would-notify', held: h };
  writeJsonAtomic(cfg.portHeldStateFile, { key, notified_at: nowIso() });
  await send('Agent host port held by another process', `${text[0].toUpperCase()}${text.slice(1)}`);
  return { state: 'notified', held: h };
}

export function statusObject(cfg, session, ahpSession, sizeBytes) {
  const size = mib(sizeBytes);
  const rel = (p) => path.relative(cfg.repoFolder, p).replace(/\\/g, '/');
  return {
    session_id: session.id,
    ahp_session: ahpSession ?? null,
    size_mib: size,
    threshold_mib: cfg.trim.thresholdMiB,
    trim_due: sizeBytes >= cfg.trim.thresholdMiB * 1048576,
    checked_at: nowIso(),
    how_to_request: `At a safe point with nothing running: write the handoff addendum to ${rel(cfg.files.handoff)}, write ${rel(cfg.files.request)}, then stop (end your turn).`,
  };
}

function readRequest(cfg, log) {
  if (!exists(cfg.files.request)) return null;
  try {
    const r = readJson(cfg.files.request);
    return r && typeof r === 'object' ? r : {};
  } catch (e) {
    log.warn(`request file ${cfg.files.request} is not valid JSON (${e.message}); treating it as a request anyway`);
    return {};
  }
}

/**
 * @param {object} cfg resolved config
 * @param {import('./log.mjs').Logger} log
 * @param {{ dryRun?: boolean, force?: boolean }} opts force: trim on request even if versions are untested
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
/**
 * Notify once per episode when a session is open both in this host and in another runtime (see
 * `sharedSessions`). The watcher changes nothing about it; a trim of such a session is refused.
 */
export async function maybeNotifyShared(cfg, log, { shared, dryRun = false, notify: send }) {
  if (!shared.length) return { state: 'ok' };
  const key = shared.map((s) => `${s.id}:${[...s.here, ...s.elsewhere].sort((a, b) => a - b).join(',')}`).sort().join(';');
  try { if (readJson(cfg.sharedStateFile).key === key) return { state: 'already-notified', shared }; } catch { /* none yet */ }
  const where = (s) => `runtime ${s.elsewhere.join(', ')}${s.elsewhereHosts?.length ? ` under ${s.elsewhereHosts.join(', ')}` : ''}`;
  const lines = shared.map((s) => `session ${s.id} (${s.cwd ?? 'unknown folder'}): runtime ${s.here.join(', ')} under this host, ${where(s)} elsewhere`);
  log.warn(`session open in two runtimes: ${lines.join('; ')}`);
  if (dryRun) return { state: 'would-notify', shared };
  writeJsonAtomic(cfg.sharedStateFile, { key, notified_at: nowIso() });
  await send('Session open in two hosts', `${sharedAdvice(cfg, shared[0], where(shared[0]))}${shared.length > 1 ? ` (${shared.length - 1} more such sessions in the log.)` : ''}`);
  return { state: 'notified', shared };
}

/**
 * Which copy to close. This repository's session belongs to this host, so the other copy is the
 * mistake; another folder's session belongs to its own host, so the copy in this host is.
 */
export function sharedAdvice(cfg, s, where) {
  const risk = 'Two runtimes writing one log can lose work, and trims of it are refused.';
  if (!s.cwd) {
    return `Session ${s.id} (folder unknown) is open in this host (localhost:${cfg.host.port}) and in ${where}. ${risk} Find which chat you opened by mistake and stop any turn in it; check before restarting either host.`;
  }
  if (samePath(s.cwd, cfg.repoFolder)) {
    return `Your session ${s.id} is also open in ${where}. ${risk} Close that copy: stop any turn in its chat, then restart that host.`;
  }
  return `Session ${s.id} (${s.cwd ?? 'another folder'}) is open in this host (localhost:${cfg.host.port}) and in ${where}. ${risk} The copy in this host is probably the mistake: stop any turn in its chat, then restart this host (copilot-forever host stop, then host start) while your own session is idle.`;
}

export async function watchOnce(cfg, log, { dryRun = false, force = false } = {}) {
  const release = dryRun ? () => {} : takeLock(cfg.lockFile);
  if (!release) {
    log.info('another watcher run is in progress; skipping');
    return { state: 'locked' };
  }
  const timer = runTimer();
  // Every helper this run starts is hidden (windowsHide: no console window, also under Task
  // Scheduler on the operator's desktop); what ran is logged once at the end instead.
  const helpers = [];
  const stopRecording = onRun((h) => helpers.push(h));
  try {
    return await watchInner(cfg, log, { dryRun, force, timer });
  } finally {
    stopRecording();
    if (helpers.length) log.info(`helpers this run (all hidden, no console window): ${helperSummary(helpers)}`);
    const slow = timer.slow(cfg.watch.slowRunSeconds);
    if (slow) log.warn(slow);
    release();
  }
}

/** Times a run's steps. mark(name) ends the step in progress and starts `name`. */
export function runTimer(now = () => Date.now()) {
  const t0 = now();
  const steps = [];
  let cur = { name: 'start', at: t0 };
  return {
    mark(name) {
      const t = now();
      steps.push({ name: cur.name, ms: t - cur.at });
      cur = { name, at: t };
    },
    /** A warning when the run took longer than limitSeconds (0 = never), naming its slowest steps. */
    slow(limitSeconds) {
      const t = now();
      const total = (t - t0) / 1000;
      if (!limitSeconds || total <= limitSeconds) return null;
      const all = [...steps, { name: cur.name, ms: t - cur.at }].filter((x) => x.ms >= 1000).sort((a, b) => b.ms - a.ms).slice(0, 4);
      return `this run took ${Math.round(total)} s, over watch.slowRunSeconds (${limitSeconds} s); while a run lasts, the scheduler skips the next ones, trims included. Slowest steps: ${all.map((x) => `${x.name} ${Math.round(x.ms / 1000)} s`).join(', ') || 'none over 1 s'}`;
    },
  };
}

/** "code agent ps x2 (3.1 s), powershell.exe x3 (5.0 s)" */
export function helperSummary(helpers) {
  const by = new Map();
  for (const h of helpers) {
    const e = by.get(h.label) ?? { n: 0, ms: 0, failed: 0 };
    e.n += 1;
    e.ms += h.ms;
    if (h.code !== 0) e.failed += 1;
    by.set(h.label, e);
  }
  return [...by].map(([label, e]) => `${label} x${e.n} (${(e.ms / 1000).toFixed(1)} s${e.failed ? `, ${e.failed} failed` : ''})`).join(', ');
}

async function watchInner(cfg, log, { dryRun, force, timer = runTimer() }) {
  // ---- every run: the trim request first, then the status file --------------------------------
  // The request is read before anything slow, and again before each slow check below, so a run that
  // started just before the agent asked still trims (or leaves the trim to the next run quickly).
  let request = readRequest(cfg, log);
  if (request) log.info('trim request found');
  timer.mark('host listing');
  let hosts;
  try {
    hosts = await agentPs(cfg);
  } catch (e) {
    log.warn(e.message);
    hosts = [];
  }
  let hostInfo = findStandaloneHost(hosts, cfg.host.port);
  if (!hostInfo) {
    if (request) log.info(`trim requested but no standalone host on port ${cfg.host.port} is running; nothing done`);
    else if (dryRun) log.info(`no standalone host on port ${cfg.host.port}`);
    // No host, yet the port listens: something else may hold it, and then the host cannot start.
    let port = { state: 'not-listening' };
    if (await isListening(cfg.host.port)) {
      try {
        port = await maybeNotifyPortHeld(cfg, log, { dryRun, notify: (title, body) => notify(cfg, log, title, body) });
      } catch (e) {
        log.warn(`port holder check failed: ${e.message}`);
        port = { state: 'error' };
      }
    }
    return { state: 'no-host', port };
  }
  const hostPid = Number(hostInfo.host.pid);
  // Before the session lookup: after a host restart the trimmed session holds no runtime lock until
  // a message loads it, so findSession finds nothing until the owed continue goes through.
  timer.mark('pending continue');
  let pending;
  try {
    pending = await maybePendingContinue(cfg, log, {
      dryRun,
      listening: () => isListening(cfg.host.port),
      // The host restarted since the trim, so this may be the session's first turn on it.
      send: (uri, text, sessionDir) => sendContinue(cfg, log, uri, text, { sessionDir, firstTurn: true }),
      notify: (title, body) => notify(cfg, log, title, body),
    });
  } catch (e) {
    log.warn(`pending continue check failed: ${e.message}`);
    pending = { state: 'error' };
  }
  timer.mark('session lookup');
  const table = await processTable();
  let shared;
  try {
    shared = await maybeNotifyShared(cfg, log, { shared: sharedSessions(cfg, hostPid, table, hosts), dryRun, notify: (title, body) => notify(cfg, log, title, body) });
  } catch (e) {
    log.warn(`shared session check failed: ${e.message}`);
    shared = { state: 'error' };
  }
  /** @type {any} */
  let session = findSession(cfg, hostPid, table);
  if (!session) session = findOrphanedSession(cfg, table);
  if (!session) {
    if (request || dryRun) log.info(`no session for ${cfg.repoFolder} runs under host ${hostPid}${request ? '; trim requested but nothing done' : ''}`);
    return { state: 'no-session', hostPid, shared, pending };
  }
  const dead = () => (session.deadPids?.length ? session.deadPids.join(', ') : 'none left a lock');

  // The AHP session URI differs from the Copilot session id. Taken from the host's active listing
  // while the agent works, else carried over from the last status file, else asked over AHP.
  const active = activeRepoSessions(hostInfo, cfg.repoFolder);
  let ahpSession = active.length === 1 ? active[0].resource : null;
  if (!ahpSession) {
    try {
      const prev = readJson(cfg.files.status);
      if (prev.session_id === session.id) ahpSession = prev.ahp_session;
    } catch { /* no status yet */ }
  }
  if (!ahpSession) {
    try {
      const { client } = await connect({ port: cfg.host.port, token: readToken(cfg) });
      ahpSession = await findSessionUri(client, cfg.repoFolder);
      await client.shutdown();
    } catch (e) {
      log.warn(`could not look up the AHP session URI: ${e.message}`);
    }
  }
  let cost;
  try {
    cost = await maybeCostWarning(cfg, log, { session, dryRun, notify: (title, body) => notify(cfg, log, title, body) });
  } catch (e) {
    log.warn(`cost check failed: ${e.message}`);
    cost = { state: 'error', warning: null };
  }
  const st = statusObject(cfg, session, ahpSession, session.size);
  st.cost_warning = cost.warning ?? null;
  if (dryRun) log.info(`status would be: ${JSON.stringify(st)}`);
  else writeJsonAtomic(cfg.files.status, st);
  // The chat's live background work as the host lists it, or null when it cannot be read.
  const backgroundWork = async () => {
    if (!ahpSession) return null;
    try {
      return await chatBackgroundWork({ port: cfg.host.port, token: readToken(cfg), sessionUri: ahpSession });
    } catch (e) {
      log.warn(`could not read the chat's background work: ${e.message}`);
      return null;
    }
  };
  let stale;
  try {
    stale = await maybeNotifyStale(cfg, log, { hostInfo, session, dryRun, requested: !!request, notify: (title, body) => notify(cfg, log, title, body), backgroundWork });
  } catch (e) {
    log.warn(`stale host check failed: ${e.message}`);
    stale = { state: 'error' };
  }
  let model;
  try {
    model = await maybeNotifyModelChange(cfg, log, { session, dryRun, notify: (title, body) => notify(cfg, log, title, body) });
  } catch (e) {
    log.warn(`model change check failed: ${e.message}`);
    model = { state: 'error' };
  }
  // A request written while this run worked: trim now rather than spend the run on other checks.
  const requestedNow = () => {
    if (request) return true;
    request = readRequest(cfg, log);
    if (request) log.info('trim request found during this run; going to the trim now');
    return !!request;
  };
  const io = {
    hostInfo, session, ahpSession, dryRun, backgroundWork,
    send: (text) => sendContinue(cfg, log, ahpSession, text, { sessionDir: session.dir }),
    notify: (title, body) => notify(cfg, log, title, body),
    outcome: (sinceMs) => checkTurn(cfg, log, session.dir, sinceMs),
    owe: ({ kind, text, at }) => recordPendingContinue(cfg, log, { ahpSession, sessionDir: session.dir, trimmedAt: at, reason: 'auth', kind, text }),
  };
  const SENT = ['resumed', 'resume-failed', 'would-resume'];

  // ---- orphaned session: no live runtime holds it ---------------------------------------------
  const cleanShutdown = session.orphaned && request && cleanShutdownAfterRequest(session, request);
  if (cleanShutdown) log.info(`session ${session.id} shut down cleanly after its trim request (no runtime holds it); trimming`);
  if (session.orphaned && !cleanShutdown) {
    if (request) log.info(`trim requested, but session ${session.id} has no live runtime (dead: ${dead()}); not trimming`);
    else log.info(`orphaned session: ${session.id} has no live runtime (dead: ${dead()})`);
    timer.mark('restart resume check');
    // The new runtime loads the session on this message, so its first turn may take minutes.
    const restart = await maybeRestartResume(cfg, log, { ...io, send: (text) => sendContinue(cfg, log, /** @type {string} */ (ahpSession), text, { sessionDir: session.dir, firstTurn: true }) });
    if (SENT.includes(restart.state) || requestedNow()) return { state: 'orphaned', status: st, restart, stale, shared, pending };
    timer.mark('network resume check');
    const resume = await maybeResume(cfg, log, io);
    timer.mark('stall resume check');
    const stall = SENT.includes(resume.state) ? { state: 'skipped' } : await maybeStallResume(cfg, log, io);
    timer.mark('stop resume check');
    const stop = SENT.includes(resume.state) || SENT.includes(stall.state) ? { state: 'skipped' } : await stopCheck(cfg, log, io);
    return { state: 'orphaned', status: st, restart, resume, stall, stop, stale, shared, pending, model };
  }

  checks: if (!requestedNow()) {
    timer.mark('network resume check');
    const resume = await maybeResume(cfg, log, io);
    if (!SENT.includes(resume.state) && requestedNow()) break checks;
    timer.mark('stall resume check');
    // A network resume this run already sent a continue (or is waiting on one); check stalls next run.
    const stall = SENT.includes(resume.state) ? { state: 'skipped' } : await maybeStallResume(cfg, log, io);
    if (!SENT.includes(stall.state) && requestedNow()) break checks;
    timer.mark('stop resume check');
    const stop = SENT.includes(resume.state) || SENT.includes(stall.state) ? { state: 'skipped' } : await stopCheck(cfg, log, io);
    if (!SENT.includes(stop.state) && requestedNow()) break checks;
    timer.mark('overdue trim check');
    let escalate;
    try {
      escalate = await maybeEscalate(cfg, log, {
        status: st, sizeBytes: session.size, dryRun,
        sentThisRun: [resume, stall, stop].some((x) => SENT.includes(x.state)),
        // One try per run: a nudge to a busy chat is refused, and the next run tries again.
        send: (text) => (ahpSession ? sendContinue(cfg, log, ahpSession, text, { tries: 1 }) : Promise.resolve({ ok: false, detail: 'no AHP session URI known' })),
        notify: (title, body) => notify(cfg, log, title, body),
        forceTrim: (overdue) => forcedTrim(cfg, log, { hosts, hostInfo, hostPid, session, ahpSession, status: st, dryRun, force, pending, overdue }),
      });
    } catch (e) {
      log.warn(`overdue trim check failed: ${e.message}`);
      escalate = { state: 'error' };
    }
    if (escalate.force?.state === 'trimmed') return { ...escalate.force.result, escalate, stale, shared };
    return { state: 'status', status: st, resume, stall, stop, stale, shared, pending, escalate, cost, model };
  }

  // ---- trim run ------------------------------------------------------------------------------
  timer.mark('trim');
  log.info(`trim requested for ${session.id} (${st.size_mib} MiB, runtime ${session.runtimePid}, host ${hostPid})`);
  if (request.session_id && request.session_id !== session.id) {
    log.warn(`the request names session ${request.session_id}, but the running session is ${session.id}; not trimming`);
    await notify(cfg, log, 'copilot-forever: trim request mismatch', `The request names ${request.session_id}; the running session is ${session.id}. Nothing done.`, { dryRun });
    if (!dryRun) archiveRequest(cfg, 'mismatch');
    return { state: 'request-mismatch' };
  }

  let why = notIdleReason(cfg, hostInfo, session);
  if (!why) {
    if (!dryRun) await sleep(cfg.watch.idleRecheckSeconds * 1000);
    try { hostInfo = findStandaloneHost(await agentPs(cfg), cfg.host.port) ?? hostInfo; } catch { /* keep the first listing */ }
    why = notIdleReason(cfg, hostInfo, session);
  }
  if (why) {
    log.info(`not idle yet (${why}); will check again next run`);
    return { state: 'not-idle', why, stale, shared };
  }

  // Safety, before anything is stopped: versions, log layout, and a usable cut point.
  const { refusal } = await trimRefusal(cfg, log, { session, hostPid, hosts, force });
  if (refusal) {
    log.error(`refusing to trim: ${refusal}`);
    if (dryRun) {
      log.info('would archive the request, send a continue saying the trim did not happen, and notify');
      return { state: 'would-refuse', refusal };
    }
    archiveRequest(cfg, 'refused');
    const r = ahpSession ? await sendContinue(cfg, log, ahpSession, `${continueMessage(cfg)} Note: the log trim did NOT happen (${refusal}); nothing was changed.`, { sessionDir: session.dir }) : { ok: false, detail: 'no AHP session URI known' };
    await notify(cfg, log, 'copilot-forever: trim refused', `${refusal}. Nothing was stopped or changed. ${r.ok ? 'The agent was told to continue.' : `Send it "continue" yourself (${r.detail}).`}`);
    return { state: 'refused', refusal, resumed: r.ok };
  }

  if (dryRun) {
    trimSession({ ...trimArgs(cfg, session.id), dryRun: true, allowLocked: true, log });
    log.info(`would stop host ${hostPid}, trim ${session.id}, restart the host, send continue to ${ahpSession ?? '(unknown AHP session)'} and notify`);
    return { state: 'would-trim', status: st };
  }
  return performTrim(cfg, log, { hostPid, session, ahpSession, pending });
}

/** Stop resume, with a failure logged rather than ending the run. */
async function stopCheck(cfg, log, io) {
  try {
    return await maybeStopResume(cfg, log, io);
  } catch (e) {
    log.warn(`stop resume check failed: ${e.message}`);
    return { state: 'error' };
  }
}

/**
 * The checks every trim runs before anything is stopped: no other runtime has the session open, a
 * tested Copilot version (unless force), a known log layout, and a successful compaction to cut at.
 * The log is parsed whole; only the head of the cut's compaction summary is kept from it.
 * @param {any} cfg @param {any} log
 * @param {{ session: any, hostPid: number, hosts: any[], force: boolean, table?: Map<number, any> }} o
 * @returns {Promise<{ refusal: string | null, summary?: string }>}
 */
async function trimRefusal(cfg, log, { session, hostPid, hosts, force, table = undefined }) {
  const logFile = path.join(session.dir, 'events.jsonl');
  const ver = await checkVersions(cfg, { sessionStartEvent: readFirstEvent(logFile) });
  for (const n of ver.notes) log.info(n);
  const other = sharedSessions(cfg, hostPid, table ?? await processTable(), hosts).find((x) => x.id === session.id);
  if (other) {
    return { refusal: `the session is also open in another runtime (pid ${other.elsewhere.join(', ')}${other.elsewhereHosts.length ? ` under ${other.elsewhereHosts.join(', ')}` : ''}), which still has its log open; close that copy, then request the trim again` };
  }
  if (ver.problems.length && !force) {
    return { refusal: `untested Copilot version: ${ver.problems.join('; ')} (run \`copilot-forever trim <id> --force\` by hand to accept the risk)` };
  }
  try {
    const { events } = readEvents(logFile);
    const problems = checkSchema(events, { sessionId: session.id, knownVersions: cfg.copilot.knownLogVersions });
    if (problems.length) return { refusal: `unknown log layout: ${problems.join('; ')}` };
    const { cut, reason } = findCut(events);
    if (cut === null) return { refusal: reason };
    return { refusal: null, summary: compactionSummaryHead(events, cut) };
  } catch (e) {
    return { refusal: `cannot read the log: ${e.message}` };
  }
}

/**
 * A forced trim: the log passed trim.forceAtMiB and a trim is overdue with no request. The watcher
 * checks for itself what the agent would otherwise vouch for, and trims only if all of it holds:
 * the session is idle on two checks watch.idleRecheckSeconds apart (not listed as active, last turn
 * ended, the log quiet for trim.forceQuietMinutes and at least watch.quietSeconds), no process under
 * the host starts, exits or uses CPU between the two checks (busyProcesses), and every requested-trim
 * safety check passes (trimRefusal). Then it trims as a requested trim does, appends a handoff note
 * to the handoff file, and its continue says the trim was forced. table, ps and wait can be injected
 * for tests.
 * @param {any} cfg @param {any} log
 * @param {{ hosts: any[], hostInfo: any, hostPid: number, session: any, ahpSession: string | null, status: any,
 *   dryRun?: boolean, force?: boolean, pending?: any, overdue: number,
 *   table?: () => Promise<Map<number, any>>, ps?: () => Promise<any[]>, wait?: (ms: number) => Promise<unknown> }} c
 * @returns {Promise<{ state: 'refused', reason: string } | { state: 'would-trim' } | { state: 'trimmed', result: any }>}
 */
export async function forcedTrim(cfg, log, c) {
  const { session, hostPid, dryRun = false } = c;
  const table = c.table ?? processTable;
  const ps = c.ps ?? (() => agentPs(cfg));
  const wait = c.wait ?? sleep;
  const logFile = path.join(session.dir, 'events.jsonl');
  const quietNeed = Math.max(cfg.watch.quietSeconds, cfg.trim.forceQuietMinutes * 60);
  /** @param {string} reason */
  const refused = (reason) => ({ state: /** @type {'refused'} */ ('refused'), reason });
  const idle = (info) => {
    const why = notIdleReason(cfg, info, session);
    if (why) return why;
    const age = (Date.now() - fs.statSync(logFile).mtimeMs) / 1000;
    if (age < quietNeed) return `the log was written ${Math.floor(age / 60)} min ago and a forced trim needs ${Math.ceil(quietNeed / 60)} min of quiet`;
    return null;
  };
  let why = idle(c.hostInfo);
  if (why) return refused(`the session is not idle (${why})`);
  const before = await table();
  const secs = cfg.watch.idleRecheckSeconds;
  if (dryRun) log.info('forced trim: dry run, so the second idle check follows at once (no CPU use can show up between the two)');
  else await wait(secs * 1000);
  let info;
  try {
    info = findStandaloneHost(await ps(), cfg.host.port);
  } catch (e) {
    return refused(`cannot list the host again (${e.message})`);
  }
  if (!info || Number(info.host.pid) !== hostPid) return refused('the host changed during the idle check');
  why = idle(info);
  if (why) return refused(`the session is not idle on the second check (${why})`);
  const after = await table();
  if (!after.has(session.runtimePid)) return refused('the session runtime exited during the idle check');
  const busy = busyProcesses(before, after, { hostPid, runtimePid: session.runtimePid, cpuSeconds: cfg.trim.forceCpuSeconds, seconds: dryRun ? 0 : secs });
  if (busy.length) return refused(`something is working under the host: ${busy.slice(0, 3).join('; ')}${busy.length > 3 ? ` (and ${busy.length - 3} more)` : ''}`);
  const { refusal, summary } = await trimRefusal(cfg, log, { session, hostPid, hosts: c.hosts, force: !!c.force, table: after });
  if (refusal) return refused(refusal);
  const hoursDue = Math.round((c.overdue / 60) * 10) / 10;
  log.warn(`forced trim of ${session.id}: ${c.status.size_mib} MiB, trim due for ${hoursDue} h with no request; every check passed`);
  if (dryRun) {
    trimSession({ ...trimArgs(cfg, session.id), dryRun: true, allowLocked: true, log });
    log.info(`forced trim: would stop host ${hostPid}, trim ${session.id}, append a handoff note to ${cfg.files.handoff}, restart the host, send the forced-trim continue to ${c.ahpSession ?? '(unknown AHP session)'} and notify`);
    return { state: 'would-trim' };
  }
  const result = await performTrim(cfg, log, { hostPid, session, ahpSession: c.ahpSession, pending: c.pending, forced: { overdue: c.overdue, summary: summary ?? '' } });
  return { state: 'trimmed', result };
}

/** Append text to the handoff file (created if missing). */
function appendHandoff(cfg, log, text) {
  try {
    fs.mkdirSync(path.dirname(cfg.files.handoff), { recursive: true });
    fs.appendFileSync(cfg.files.handoff, text);
    log.info(`appended the forced-trim note to ${cfg.files.handoff}`);
  } catch (e) {
    log.warn(`could not write the forced-trim note to ${cfg.files.handoff}: ${e.message}`);
  }
}

/**
 * Stop the host, trim, start the host, send the continue and notify. A requested trim's request
 * file is moved to the history; a forced trim (forced: { overdue, summary }) has none, and appends
 * its handoff note instead.
 * @param {any} cfg @param {any} log
 * @param {{ hostPid: number, session: any, ahpSession: string | null, pending: any, forced?: { overdue: number, summary: string } | null }} o
 */
async function performTrim(cfg, log, { hostPid, session, ahpSession, pending, forced = null }) {
  const what = forced ? 'Agent log force-trimmed' : 'Agent log trimmed';
  await stopHost(cfg, hostPid, log, { runtimePid: session.runtimePid });

  let trim = null;
  let trimError = null;
  try {
    trim = trimSession({ ...trimArgs(cfg, session.id), log });
  } catch (e) {
    trimError = e.message;
    log.error(`trim FAILED: ${e.message}`);
  }

  log.info('starting host');
  let up = false;
  try {
    up = await startHost(cfg, log);
  } catch (e) {
    log.error(`host start failed: ${e.message}`);
  }
  // A port that listens is not a host that runs: a dead host's inherited socket can hold it.
  let held = null;
  if (!up) {
    held = await foreignPortHolder(cfg).catch(() => null);
    if (held) await maybeNotifyPortHeld(cfg, log, { held, notify: (title, body) => notify(cfg, log, title, body) });
    else up = await isListening(cfg.host.port);
  }

  if (!forced) archiveRequest(cfg, trim ? '' : 'failed');
  if (trim) {
    // Rewrite at once so the resumed agent never reads a stale trim_due = true.
    writeJsonAtomic(cfg.files.status, statusObject(cfg, session, ahpSession, trim.after));
    if (forced) appendHandoff(cfg, log, forcedHandoffNote(cfg, { at: nowIso(), sizeBytes: trim.before, overdueMinutes: forced.overdue, summary: forced.summary }));
  }

  let resumed = false;
  let lastDetail = '';
  /** @type {{ outcome: string, detail: string } | null} */
  let turn = null;
  if (up && ahpSession) {
    await sleep(cfg.watch.continueDelaySeconds * 1000);
    const text = forced
      ? (trim ? forcedContinueText(cfg, forced.overdue) : `Continue. The watcher stopped the session for a forced log trim, but the trim failed (${trimError}); the full log is intact. Anything that was running was stopped with the host: check git state and any work you had started, then resume.`)
      : (trim ? continueMessage(cfg) : `${continueMessage(cfg)} Note: the log trim failed (${trimError}); the full log is intact.`);
    const sentAt = Date.now();
    const r = await sendContinue(cfg, log, ahpSession, text, { sessionDir: session.dir, firstTurn: true });
    resumed = r.ok;
    lastDetail = r.detail;
    // Accepted is not working: the restarted host may have no Copilot sign-in yet.
    if (r.ok) {
      turn = await checkTurn(cfg, log, session.dir, sentAt);
      if (turn.outcome === 'auth') resumed = false;
    }
  } else if (up) {
    lastDetail = 'no AHP session URI known';
    log.warn(`${lastDetail}; cannot send continue`);
  }

  const sizes = trim ? `${mib(trim.before)} -> ${mib(trim.after)} MiB` : '';
  // A continue still owed after a successful trim: later runs retry it (maybePendingContinue).
  const authFail = turn?.outcome === 'auth';
  const owed = trim && !resumed && ahpSession
    ? recordPendingContinue(cfg, log, { ahpSession, sessionDir: session.dir, trimmedAt: nowIso(), reason: authFail ? 'auth' : 'not delivered', forced: !!forced })
    : null;
  const retry = `It will be retried on the next ${cfg.watch.pendingContinueMaxTries} watcher runs; to resume now, open the session and send: continue from the latest handoff addendum.`;
  if (trim && up && resumed && turn?.outcome === 'error') {
    await notify(cfg, log, `${what} (${sizes}): continue sent, but its turn failed`, `The host accepted the continue, but the turn ended with an error: ${turn.detail}. A network error is resumed automatically; otherwise open the session and send: continue from the latest handoff addendum.`);
  } else if (trim && up && resumed) {
    await notify(cfg, log, `${what} and resumed (${sizes})`, 'No action needed. The agent is working again.');
  } else if (owed && authFail) {
    await notify(cfg, log, `${what} (${sizes}) but not resumed: Copilot sign-in missing`, authAdvice(cfg));
  } else if (owed) {
    await notify(cfg, log, `${what} (${sizes}): continue pending`, `The automatic continue did not go through (${up ? lastDetail : held ? `port ${cfg.host.port} is held by process ${held.pid}, not the host` : 'the host is not listening'}). ${retry}`);
  } else if (trim && up) {
    await notify(cfg, log, `${what} (${sizes}): resume needed`, `The automatic continue failed (${lastDetail}). Open the session and send: continue from the latest handoff addendum.`);
  } else {
    await notify(cfg, log, forced ? 'Agent log forced trim needs attention' : 'Agent log trim needs attention', `Trim ok: ${!!trim}${trimError ? ` (${trimError})` : ''}. Host listening: ${up}. Resumed: ${resumed}. See ${cfg.logFile}. The session is intact either way.`);
  }
  return { state: 'trimmed', forced: !!forced, trim, trimError, up, resumed, pending, owed: !!owed, turn: turn?.outcome ?? null };
}

// ---- did the continue start work? -------------------------------------------------------------
// The host accepts a continue before the model is called. Seen on a real machine with the same
// design (2026-11-14): the continue after a 2 a.m. trim was accepted, and 11 s later the turn failed
// with "No GitHub OAuth token or Copilot HMAC key provided" because the restarted host had no Copilot
// sign-in yet (most likely no VS Code window had reconnected to it). The watcher reported "trimmed
// and resumed", network resume rightly skipped an auth error, and the agent sat idle for 12 hours.
// So after every accepted continue, the log is read for the turn's first outcome.

// A missing sign-in is matched on the message ("No GitHub OAuth token ...", "This session is not
// signed in") and on the error's type and code (authentication, no_account): src/resume.mjs.
export { AUTH_MISSING } from './resume.mjs';
const WORKING = new Set(['assistant.message', 'tool.execution_start', 'assistant.reasoning']);
/**
 * The turn's first outcome among log lines with a timestamp at or after sinceMs: 'working' (the
 * model answered or a tool started), 'auth' (a session.error saying the host has no Copilot
 * sign-in, by message, type or code: isAuthMissing), 'error' (any other session.error), or null
 * (neither yet).
 * @param {Array<string | any>} lines log lines, or events already parsed
 * @param {number} sinceMs
 * @returns {{ outcome: 'working'|'auth'|'error', detail: string } | null}
 */
export function classifyTurn(lines, sinceMs) {
  for (const line of lines) {
    let e = line;
    if (typeof line === 'string') {
      if (!line.trim()) continue;
      try { e = JSON.parse(line); } catch { continue; }
    }
    const t = Date.parse(e?.timestamp);
    if (!Number.isFinite(t) || t < sinceMs) continue;
    if (WORKING.has(e.type)) return { outcome: 'working', detail: e.type };
    if (e.type === 'session.error') {
      const msg = String(e.data?.message ?? '');
      return { outcome: isAuthMissing(e.data) ? 'auth' : 'error', detail: msg.slice(0, 200) || 'session.error' };
    }
  }
  return null;
}

/**
 * Poll the session log for the outcome of a turn sent at sinceMs, for up to timeoutMs. 'unknown'
 * when nothing decisive is logged in time (counted as resumed, as before this check existed). After
 * an auth failure it waits for the log to go quiet, so the failed turn's last writes are not later
 * mistaken for someone resuming the session by hand.
 * @returns {Promise<{ outcome: 'working'|'auth'|'error'|'unknown', detail: string }>}
 */
export async function turnOutcome(eventsFile, sinceMs, { timeoutMs = 90000, pollMs = 5000, quietMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = classifyTurn(recentEvents(eventsFile), sinceMs);
    if (r) {
      if (r.outcome === 'auth') await settle(eventsFile, quietMs);
      return r;
    }
    if (Date.now() >= deadline) return { outcome: 'unknown', detail: `no work or error logged within ${Math.round(timeoutMs / 1000)} s` };
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

/** The log's last events, bounded per line (one event can be megabytes), or [] if unreadable. */
function recentEvents(file) {
  try { return tailEvents(file, { maxEvents: 300, maxScanBytes: 64 * 1048576 }); } catch { return []; }
}

/**
 * Whether the session log advanced after a continue sent at sentAtMs: the first event logged at or
 * after it (preferring one that shows work), else a log that grew. Returns the delay in seconds, or
 * null when nothing was written.
 * @returns {{ delaySeconds: number, what: string } | null}
 */
export function logAdvancedSince(eventsFile, sentAtMs, sizeAtSend) {
  const after = recentEvents(eventsFile).filter((e) => Date.parse(e?.timestamp) >= sentAtMs);
  const first = after.find((e) => WORKING.has(e.type)) ?? after[0];
  const delay = (ms) => Math.max(0, Math.round((ms - sentAtMs) / 1000));
  if (first) return { delaySeconds: delay(Date.parse(first.timestamp)), what: first.type };
  try {
    const st = fs.statSync(eventsFile);
    if (st.size > sizeAtSend) return { delaySeconds: delay(st.mtimeMs), what: 'log write' };
  } catch { /* no log */ }
  return null;
}

/** Wait (at most a few quiet periods) until the file's mtime stops changing. */
async function settle(file, quietMs) {
  if (quietMs <= 0) return;
  let last = mtimeOf(file);
  for (let i = 0; i < 8; i++) {
    await sleep(quietMs);
    const m = mtimeOf(file);
    if (m === last) return;
    last = m;
  }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

/** The turn-outcome check with the configured timeout, logged. */
async function checkTurn(cfg, log, sessionDir, sinceMs) {
  const timeoutMs = cfg.watch.turnOutcomeSeconds * 1000;
  const r = await turnOutcome(path.join(sessionDir, 'events.jsonl'), sinceMs, { timeoutMs, pollMs: Math.min(5000, Math.max(250, timeoutMs / 4)) });
  const say = r.outcome === 'auth' ? log.warn : log.info;
  say.call(log, `continue turn outcome: ${r.outcome} (${r.detail})`);
  return r;
}

// ---- cost check ---------------------------------------------------------------------------------
// A run where one role quietly eats the budget only shows in the report afterwards (2026-11: the
// Architect took 7h46m of 10h14m of agent time, and nobody saw it until the run was over). So the
// watcher runs the report's role-share check during the run, at most every
// budget.checkEveryMinutes, notifies once per role, and puts the warning in the status file, which
// the agent reads at its safe points.

/**
 * @param {{ session: { id: string }, dryRun?: boolean, notify: (title: string, body: string) => Promise<any>, now?: number }} io
 * @returns {Promise<{ state: string, warning: string | null }>}
 */
export async function maybeCostWarning(cfg, log, io) {
  const { session, dryRun = false, notify: tell, now = Date.now() } = io;
  const b = cfg.budget;
  if (!b?.maxRoleSharePct) return { state: 'off', warning: null };
  let prev = {};
  try { prev = readJson(cfg.costStateFile) ?? {}; } catch { /* none yet */ }
  if (prev.session_id !== session.id) prev = { session_id: session.id, warned: [] };
  const due = !prev.checked_at || now - Date.parse(prev.checked_at) >= b.checkEveryMinutes * 60000;
  if (!due) return { state: 'not-due', warning: prev.warning ?? null };
  const { events } = await readSessionEvents(sessionFiles(cfg, session.id));
  const r = analyze(events, { maxRoleSharePct: b.maxRoleSharePct, minAgentMs: b.minAgentMinutes * 60000 });
  const warning = r.warnings.length ? r.warnings.map((w) => w.message).join('; ') : null;
  const fresh = r.warnings.filter((w) => !(prev.warned ?? []).includes(w.role));
  if (dryRun) {
    if (warning) log.info(`cost check: ${warning}`);
    return { state: fresh.length ? 'would-notify' : 'checked', warning };
  }
  writeJsonAtomic(cfg.costStateFile, { session_id: session.id, checked_at: new Date(now).toISOString(), warning, warned: [...new Set([...(prev.warned ?? []), ...fresh.map((w) => w.role)])] });
  if (!fresh.length) return { state: 'checked', warning };
  log.warn(`cost check: ${warning}`);
  await tell('Agent cost warning', `${fresh.map((w) => w.message).join('; ')}. The agent sees this in its status file. Run copilot-forever report for the breakdown by issue and task.`);
  return { state: 'notified', warning };
}

// ---- pending continue after a trim ------------------------------------------------------------
// A trim stops the session deliberately, so neither network nor stall resume applies to it, and
// after the host restarts the session holds no runtime lock until a message loads it. When the trim
// run cannot deliver its continue, it records one as owed, and every later run retries it before
// the session lookup. Seen on a real machine with the same design: the host check failed after a
// trim, no continue was sent, and the agent sat idle for 22 hours.

const logMtime = (sessionDir) => {
  try { return fs.statSync(path.join(sessionDir, 'events.jsonl')).mtimeMs; } catch { return null; }
};

/**
 * Record that a continue is still owed. kind 'trim' (the default): the trim's continue. kind 'stop'
 * or 'restart': a stop or restart resume whose turn failed for a missing sign-in, with its own text.
 * kind 'auth': a last turn that failed for a missing sign-in with no continue of the watcher's behind
 * it (src/resume.mjs, maybeResume), with its own text.
 * Every record is cleared only by a real turn after `since` (workedSince), not by any write: the
 * runtime writes to the log by itself as it unloads and reloads the session (session.resume,
 * sessionEnd, session.shutdown), and such writes used to clear a continue nothing had delivered.
 * log_mtime_ms is kept for records written before `since` existed, which keep the old test.
 * @param {any} cfg @param {any} log
 * @param {{ ahpSession: string, sessionDir: string, trimmedAt: string, reason?: string, forced?: boolean, kind?: 'trim' | 'stop' | 'restart' | 'auth', text?: string | null }} o
 */
export function recordPendingContinue(cfg, log, { ahpSession, sessionDir, trimmedAt, reason = 'not delivered', forced = false, kind = 'trim', text = null }) {
  /** @type {any} */
  const p = { ahp_session: ahpSession, session_dir: sessionDir, trimmed_at: trimmedAt, reason, forced, log_mtime_ms: logMtime(sessionDir), since: new Date().toISOString(), tries: 0, gave_up: false };
  if (kind !== 'trim') Object.assign(p, { kind, text, tries: 1 });
  writeJsonAtomic(cfg.pendingContinueFile, p);
  const why = reason === 'auth' ? 'failed because the host has no Copilot sign-in' : 'was not delivered';
  log.warn(`the continue after the ${PENDING_WHAT[kind] ?? 'trim'} ${why}; recorded it in ${cfg.pendingContinueFile} for the next runs`);
  return p;
}

const PENDING_WHAT = { trim: 'trim', stop: 'unexplained stop', restart: 'host restart', auth: 'sign-in error' };

export function pendingText(cfg, trimmedAt, forced = false) {
  const rel = path.relative(cfg.repoFolder, cfg.files.handoff).replace(/\\/g, '/');
  if (forced) return `Continue. The watcher force-trimmed your session log at ${trimmedAt} (no trim request; it checked first that the session was idle), and the automatic continue only went through now. Anything that was running was stopped with the host. Re-read ${rel}: its last addendum is the watcher's note on the forced trim, and yours is above it. Check git state and any work that was running before you act.`;
  return `Continue. Your session log was trimmed at ${trimmedAt} after you stopped for a log trim, and the automatic continue only went through now. Resume from the latest addendum in ${rel}, and check git state and any work that was running before you act.`;
}

/**
 * One retry of an owed continue (see recordPendingContinue). Clears it when the log shows the
 * session worked since (resumed by hand) or when the continue goes through and its turn did not
 * fail for a missing Copilot sign-in; after watch.pendingContinueMaxTries tries
 * (watch.pendingContinueAuthMaxTries when the reason is a missing sign-in), notifies once and
 * stops trying.
 * @param {{ dryRun?: boolean, listening: () => Promise<boolean>, send: (uri: string, text: string, sessionDir: string) => Promise<{ ok: boolean, detail: string }>, notify: (title: string, body: string) => Promise<any>, outcome?: (sessionDir: string, sinceMs: number) => Promise<{ outcome: string, detail: string }> }} io
 */
export async function maybePendingContinue(cfg, log, io) {
  const { dryRun = false, listening, send, notify: tell } = io;
  const outcome = io.outcome ?? ((dir, since) => checkTurn(cfg, log, dir, since));
  const file = cfg.pendingContinueFile;
  if (!exists(file)) return { state: 'none' };
  const drop = () => { if (!dryRun) fs.rmSync(file, { force: true }); };
  let p = null;
  try { p = readJson(file); } catch { /* handled below */ }
  if (!p || typeof p.ahp_session !== 'string' || typeof p.session_dir !== 'string') {
    log.warn(`pending continue: ${file} is unreadable; ${dryRun ? 'would remove' : 'removing'} it`);
    drop();
    return { state: 'unreadable' };
  }
  const kind = p.kind === 'stop' || p.kind === 'restart' || p.kind === 'auth' ? p.kind : 'trim';
  const what = PENDING_WHAT[kind];
  const sinceMs = Date.parse(p.since);
  const mtime = logMtime(p.session_dir);
  const byHand = Number.isFinite(sinceMs)
    ? workedSince(path.join(p.session_dir, 'events.jsonl'), sinceMs)
    : mtime !== null && mtime !== p.log_mtime_ms;
  if (byHand) {
    log.info(`pending continue: the session has worked since the continue after the ${what} at ${p.trimmed_at} was owed (resumed by hand); ${dryRun ? 'would clear' : 'clearing'} it`);
    drop();
    return { state: 'cleared' };
  }
  if (p.gave_up) return { state: 'gave-up' };
  if (!(await listening())) {
    log.info('pending continue: the host is not listening; will try again next run');
    return { state: 'host-down' };
  }
  // A missing sign-in can last until someone is back at the machine, so it gets more tries.
  const auth = p.reason === 'auth';
  const max = auth ? cfg.watch.pendingContinueAuthMaxTries : cfg.watch.pendingContinueMaxTries;
  const tries = Number(p.tries) || 0;
  if (tries >= max) {
    log.warn(`pending continue: gave up after ${tries} tries`);
    if (dryRun) return { state: 'would-give-up', tries };
    writeJsonAtomic(file, { ...p, gave_up: true });
    const why = auth ? 'each failed because the agent host has no Copilot sign-in. Open VS Code, then open the session and' : 'Open the session and';
    if (kind === 'trim') await tell('Agent log trimmed: resume needed', `The automatic continue after the ${p.trimmed_at} trim failed on ${tries} later tries; ${why} send: continue from the latest handoff addendum. See ${cfg.logFile}.`);
    else await tell('Agent not resumed: resume needed', `The automatic continue after the ${what} at ${p.trimmed_at} failed on ${tries} tries; ${why} send: continue. See ${cfg.logFile}.`);
    return { state: 'gave-up-now', tries };
  }
  if (dryRun) {
    log.info(`pending continue: would send continue (try ${tries + 1} of ${max}) to ${p.ahp_session}`);
    return { state: 'would-send', tries };
  }
  writeJsonAtomic(file, { ...p, tries: tries + 1, last_try: nowIso() });
  const sentAt = Date.now();
  const text = kind !== 'trim' && typeof p.text === 'string' && p.text ? p.text : pendingText(cfg, p.trimmed_at, p.forced === true);
  const r = await send(p.ahp_session, text, p.session_dir);
  log.info(`pending continue try ${tries + 1}: ${r.ok ? 'ok' : 'failed'}: ${r.detail}`);
  // A turn started from here is not a hand resume: work is counted only after the new `since`.
  const since = Number.isFinite(sinceMs) ? { since: new Date().toISOString() } : {};
  if (!r.ok) {
    // A failed attempt can still load the session and write to its log; that is not a hand resume.
    writeJsonAtomic(file, { ...p, tries: tries + 1, last_try: nowIso(), log_mtime_ms: logMtime(p.session_dir), ...since });
    return { state: 'failed', tries: tries + 1 };
  }
  const turn = await outcome(p.session_dir, sentAt);
  if (turn.outcome === 'auth') {
    // Taken, but the host still has no sign-in: still owed. The failed turn's own writes are not a hand resume.
    writeJsonAtomic(file, { ...p, reason: 'auth', tries: tries + 1, last_try: nowIso(), log_mtime_ms: logMtime(p.session_dir), ...since });
    log.warn('pending continue: the turn failed because the host has no Copilot sign-in; will try again next run');
    if (!auth) await tell('Agent log trimmed but not resumed: Copilot sign-in missing', authAdvice(cfg));
    return { state: 'auth', tries: tries + 1 };
  }
  fs.rmSync(file, { force: true });
  if (kind === 'trim') await tell('Agent resumed after its log trim', `The continue after the ${p.trimmed_at} trim went through on a later try. No action needed.`);
  else await tell(`Agent resumed after ${{ stop: 'an unexplained stop', restart: 'a host restart', auth: 'a sign-in error' }[kind]}`, 'The continue went through once the Copilot sign-in was back. No action needed.');
  return { state: 'resumed', tries: tries + 1 };
}

function archiveRequest(cfg, tag) {
  fs.mkdirSync(cfg.files.history, { recursive: true });
  const name = `trim-request-${stampUtc()}${tag ? `-${tag}` : ''}.json`;
  try { fs.renameSync(cfg.files.request, path.join(cfg.files.history, name)); } catch { /* already gone */ }
}

/**
 * Send a message to the session, with retries. With sessionDir, the log's trim status (size,
 * threshold, trim_due, measured now) is appended, so the agent sees it even if it skips the status
 * file. firstTurn: the session's first turn on a restarted host, which can take minutes to start
 * on a large log (seen: 3 min 13 s after a trim), so the first try waits
 * watch.firstTurnTimeoutSeconds. When a try times out, the session log is checked: if it advanced
 * after the send, the agent started late, and that counts as sent, with its delay. A later try sees
 * a turn that did start as a busy chat and sends nothing.
 * @param {any} cfg @param {any} log @param {string} ahpSession @param {string} text
 * @param {{ sessionDir?: string, tries?: number, firstTurn?: boolean, send?: (o: any) => Promise<{ ok: boolean, detail: string }> }} [o]
 */
export async function sendContinue(cfg, log, ahpSession, text, { sessionDir = undefined, tries = cfg.watch.continueTries, firstTurn = false, send = continueSession } = {}) {
  if (sessionDir) text = withTrimStatus(cfg, text, logSize(sessionDir));
  const eventsFile = sessionDir ? path.join(sessionDir, 'events.jsonl') : null;
  /** @type {{ ok: boolean, detail: string, lateSeconds?: number }} */
  let r = { ok: false, detail: '' };
  for (let t = 1; t <= tries; t++) {
    const waitS = firstTurn && t === 1 ? Math.max(cfg.watch.firstTurnTimeoutSeconds, cfg.watch.continueTimeoutSeconds) : cfg.watch.continueTimeoutSeconds;
    const sentAt = Date.now();
    const sizeAt = eventsFile ? logSize(sessionDir) : NaN;
    try {
      r = await send({
        port: cfg.host.port, token: readToken(cfg), sessionUri: ahpSession, text, log,
        timeoutMs: waitS * 1000,
        expectAgent: path.basename(cfg.agentFile), agentUri: vscodeFileUri(cfg.agentFile),
      });
    } catch (e) {
      r = { ok: false, detail: e.message };
    }
    if (!r.ok && eventsFile && /did not start working within/.test(r.detail)) {
      const late = logAdvancedSince(eventsFile, sentAt, sizeAt);
      if (late) r = { ok: true, detail: `the agent started late: the session log advanced ${late.delaySeconds} s after the send (${late.what}), though no turn action arrived within ${waitS} s`, lateSeconds: late.delaySeconds };
    }
    log.info(`continue try ${t}: ${r.ok ? 'ok' : 'failed'}: ${r.detail}`);
    if (r.ok) break;
    if (t < tries) await sleep(cfg.watch.continueRetrySeconds * 1000);
  }
  return r;
}

const trimArgs = (cfg, sessionId) => ({
  sessionStateDir: cfg.sessionStateDir,
  archiveDir: cfg.trim.archiveDir,
  sessionId,
  knownVersions: cfg.copilot.knownLogVersions,
});
