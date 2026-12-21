// Network resume: a turn that dies on a network error (DNS, connection refused or reset, a
// timeout, a 5xx from the model API) leaves the session idle until someone types again. When the
// session's last turn ended in such an error, the session has been quiet for a while and the
// model API answers again, the watcher sends a continue over the Agent Host Protocol.
//
// Never after auth, quota, rate-limit, policy, cancel or unrecognised errors: those need a person.
// At most `maxTries` continues per error, `retryMinutes` apart, and `maxPerDay` across all errors
// (so an API that accepts connections but fails every turn can't cause an endless loop); then
// one notification.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { tailEvents } from './logtail.mjs';
import { notIdleReason } from './session.mjs';
import { exists, readJson, writeJsonAtomic } from './util.mjs';

export const NETWORK_PATTERN = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|dns error|\(Connect\)|timed out|socket hang up|network is unreachable|\b50[0234]\b|Bad Gateway|Service Unavailable|Gateway Timeout/i;
export const EXCLUDE_PATTERN = /\b401\b|\b403\b|\b429\b|unauthori[sz]ed|forbidden|rate.?limit|quota|billing|content.?(filter|policy)|policy violation|cancel|abort/i;

// A missing Copilot sign-in on the agent host. Seen as "No GitHub OAuth token or Copilot HMAC key
// provided" (2026-11-14), and on a real machine with the same design as a session.error of type
// authentication, code no_account, "This session is not signed in": after an automatic trim
// restarted the host, every resume hit it, it was taken for an unrecognised error, and the lanes sat
// idle for a day with nobody told. The message is matched, and so are the type and code fields where
// the event carries them (code or errorCode). The type alone is not enough: an expired token can
// also be typed `authentication`, and it keeps the ordinary error path.
export const AUTH_MISSING = /No GitHub OAuth token|Copilot HMAC key|not signed in to GitHub|no Copilot token|This session is not signed in/i;
const AUTH_CODES = new Set(['no_account']);

/** Whether a session.error's data says the host has no Copilot sign-in. */
export function isAuthMissing(data) {
  if (!data || typeof data !== 'object') return false;
  if (AUTH_MISSING.test(String(data.message ?? ''))) return true;
  return [data.code, data.errorCode].some((v) => AUTH_CODES.has(String(v ?? '').toLowerCase()));
}

/** What to do about a missing sign-in, for every notification that reports one. */
export function authAdvice(cfg) {
  const hours = Math.round((cfg.watch.pendingContinueAuthMaxTries * cfg.watch.intervalMinutes) / 60);
  return `The agent host has no Copilot sign-in ("This session is not signed in" or similar). Open VS Code and check that you are signed in to GitHub Copilot there: VS Code reconnects to the host and passes your sign-in. The watcher then sends the pending continue by itself; it retries every ${cfg.watch.intervalMinutes} minutes for up to ${hours} h.`;
}

// Event types that mean the session worked after the error (bookkeeping events don't count).
const WORK_TYPES = new Set(['assistant.turn_start', 'user.message', 'assistant.message', 'tool.execution_start']);

/** @returns {'network' | 'excluded' | 'unknown'} */
export function classifyError(message) {
  const m = String(message ?? '');
  if (EXCLUDE_PATTERN.test(m)) return 'excluded';
  return NETWORK_PATTERN.test(m) ? 'network' : 'unknown';
}

/** The last events of a log, bounded per line (src/logtail.mjs). */
export { tailEvents };

/**
 * Whether the log alone warrants a resume.
 * @returns {{ error: any, reason: string | null, quiet?: boolean, auth?: boolean }} reason null = resume;
 *   quiet = a reason that will change on its own (not worth logging every run); auth = a missing sign-in
 */
export function resumeCandidate(events, { now = Date.now(), quietMinutes = 15 } = {}) {
  let i = events.length - 1;
  while (i >= 0 && events[i].type !== 'session.error') i--;
  if (i < 0) return { error: null, reason: 'no error in the log tail', quiet: true };
  const error = events[i];
  if (events.slice(i + 1).some((e) => WORK_TYPES.has(e.type))) return { error, reason: 'the session has worked since the error', quiet: true };
  if (isAuthMissing(error.data)) return { error, reason: 'the host has no Copilot sign-in (the pending continue retries once you sign in)', auth: true };
  const kind = classifyError(error.data?.message);
  if (kind === 'excluded') return { error, reason: 'not a network error (auth, quota, rate limit, policy or cancel)' };
  if (kind === 'unknown') return { error, reason: 'not a recognised network error' };
  const age = (now - Date.parse(error.timestamp)) / 60000;
  if (!(age >= quietMinutes)) return { error, reason: `the error is only ${Math.max(0, Math.round(age))} min old`, quiet: true };
  return { error, reason: null };
}

/** The model API's host:port: from the config, else from the error text, else api.githubcopilot.com. */
export function apiTarget(cfg, message) {
  const fromMsg = /https:\/\/([^/\s:)]+)/.exec(String(message ?? ''))?.[1];
  return { host: cfg.resume.apiHost ?? fromMsg ?? 'api.githubcopilot.com', port: cfg.resume.apiPort };
}

/** Resolve and open a TCP connection; null when it connects, else why not. */
export function probe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (why) => { s.destroy(); resolve(why); };
    s.setTimeout(timeoutMs, () => done(`${host}:${port} did not answer in ${timeoutMs / 1000} s`));
    s.once('connect', () => done(null));
    s.once('error', (/** @type {any} */ e) => done(`${host}:${port} is not reachable (${e.code ?? e.message})`));
  });
}

/** When the error happened, as 'YYYY-MM-DD HH:MMZ'. */
export const errorTime = (error) => new Date(error.timestamp).toISOString().slice(0, 16).replace('T', ' ') + 'Z';

/** The continue owed after a turn failed for a missing sign-in (sent once the sign-in is back). */
export function authResumeText(cfg, error) {
  const rel = path.relative(cfg.repoFolder, cfg.files.handoff).replace(/\\/g, '/');
  return `Continue. Your last turn failed at ${errorTime(error)} because the agent host had no Copilot sign-in, and the sign-in is back. Check where you were (git state, running work, the latest addendum in ${rel}) before resuming.`;
}

export function resumeText(cfg, error) {
  const at = errorTime(error);
  const rel = path.relative(cfg.repoFolder, cfg.files.handoff).replace(/\\/g, '/');
  return cfg.resume.text.replaceAll('{time}', at).replaceAll('{handoff}', rel);
}

/**
 * One resume check, run by the watcher when no trim is requested.
 * A last turn that failed for a missing Copilot sign-in is not resumed here: the continue is handed
 * to the pending continue (owe, kind 'auth'), which retries it every run until the sign-in is back,
 * and you are notified once.
 * @param {any} cfg
 * @param {import('./log.mjs').Logger} log
 * @param {{ hostInfo: any, session: any, ahpSession: string | null, dryRun?: boolean, now?: number,
 *   send: (text: string) => Promise<{ ok: boolean, detail: string }>,
 *   notify: (title: string, body: string) => Promise<unknown>,
 *   owe?: (o: { kind: 'auth', text: string, at: string }) => unknown }} o
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
export async function maybeResume(cfg, log, { hostInfo, session, ahpSession, dryRun = false, now = Date.now(), send, notify, owe = undefined }) {
  const r = cfg.resume;
  if (!r.enabled) return { state: 'off' };
  const events = path.join(session.dir, 'events.jsonl');
  const c = resumeCandidate(tailEvents(events), { now, quietMinutes: r.quietMinutes });
  if (!c.error) return { state: 'none' };

  let st = null;
  try { st = readJson(cfg.resumeStateFile); } catch { /* none yet */ }
  const recent = (Array.isArray(st?.recent) ? st.recent : []).filter((t) => now - Date.parse(t) < 86400000);
  if (!st || st.error_id !== c.error.id) st = { error_id: c.error.id, tries: 0, last_try: null, gave_up: false, skip_logged: false };
  st.recent = recent;
  const save = () => { if (!dryRun) writeJsonAtomic(cfg.resumeStateFile, st); };

  if (c.auth) return authOwed(cfg, log, c.error, st, save, { dryRun, notify, owe, ahpSession });
  if (c.reason) {
    if (!c.quiet && !st.skip_logged) {
      log.info(`network resume: not resuming after error ${c.error.id}: ${c.reason}`);
      st.skip_logged = true;
      save();
    }
    return { state: 'skip', reason: c.reason };
  }
  if (st.gave_up) return { state: 'gave-up' };
  const quietMin = (now - fs.statSync(events).mtimeMs) / 60000;
  if (quietMin < r.quietMinutes) return { state: 'wait', reason: `the log was written ${Math.round(quietMin)} min ago` };
  // Not notIdleReason: a turn that dies on an error writes no assistant.turn_end, and the host keeps
  // listing the session as active, so that check never passes here (seen live: a DNS error left a
  // session idle 3.7 h with every run logging "waiting"). resumeCandidate already requires that
  // nothing happened after the error and the log is quiet; the continue itself is refused while
  // the chat has a turn in progress (src/ahp.mjs).
  if (st.last_try && (now - Date.parse(st.last_try)) / 60000 < r.retryMinutes) return { state: 'wait', reason: 'retry interval' };
  if (st.tries >= r.maxTries || st.recent.length >= r.maxPerDay) {
    const why = st.tries >= r.maxTries ? `${st.tries} tries for error ${c.error.id}` : `${st.recent.length} resumes in 24 hours`;
    log.warn(`network resume: gave up after ${why}; a person is needed`);
    st.gave_up = true;
    save();
    if (!dryRun) await notify('Agent stopped on a network error: resume needed', `Automatic continue gave up after ${why}. Open the session and send: continue. See ${cfg.logFile}.`);
    return { state: 'gave-up' };
  }
  const t = apiTarget(cfg, c.error.data?.message);
  const down = await probe(t.host, t.port, r.probeTimeoutSeconds * 1000);
  if (down) { log.info(`network resume: the model API is still down (${down}); will check again next run`); return { state: 'api-down', reason: down }; }
  if (!ahpSession) { log.warn('network resume: no AHP session URI known; cannot send continue'); return { state: 'no-ahp' }; }

  st.tries += 1;
  st.last_try = new Date(now).toISOString();
  st.recent.push(st.last_try);
  const text = resumeText(cfg, c.error);
  if (dryRun) {
    log.info(`network resume: would send continue (try ${st.tries}) after error ${c.error.id}`);
    return { state: 'would-resume', text };
  }
  save();
  const res = await send(text);
  log.info(`network resume try ${st.tries}: ${res.ok ? 'ok' : 'failed'}: ${res.detail}`);
  if (res.ok) await notify('Agent resumed after a network error', `It stopped at ${errorTime(c.error)}. No action needed.`);
  return { state: res.ok ? 'resumed' : 'resume-failed', tries: st.tries };
}

/**
 * A last turn that failed for a missing sign-in: once per error, owe its continue to the pending
 * continue and notify. Nothing while a continue is already owed: its own retries fail the same way
 * and write new errors, which must not restart its count.
 */
async function authOwed(cfg, log, error, st, save, { dryRun, notify, owe, ahpSession }) {
  if (exists(cfg.pendingContinueFile)) return { state: 'pending', reason: 'a continue is owed (the pending continue decides)' };
  if (st.auth_owed) return { state: 'auth-owed' };
  if (!ahpSession || !owe) {
    if (!st.skip_logged) { log.warn('network resume: the last turn failed for a missing Copilot sign-in, but no AHP session URI is known to owe a continue to'); st.skip_logged = true; save(); }
    return { state: 'skip', reason: 'missing sign-in, no AHP session URI' };
  }
  log.warn(`network resume: error ${error.id} says the agent host has no Copilot sign-in; ${dryRun ? 'would owe' : 'owing'} a continue to the pending continue and notifying`);
  if (dryRun) return { state: 'would-owe' };
  owe({ kind: 'auth', text: authResumeText(cfg, error), at: errorTime(error) });
  st.auth_owed = true;
  save();
  await notify('Agent stopped: Copilot sign-in missing', `Its last turn failed at ${errorTime(error)}. ${authAdvice(cfg)}`);
  return { state: 'auth-owed', owed: true };
}

// ---- stall resume ---------------------------------------------------------------------------
// The agent launches background work (a shell with mode "async", a task with mode "background"),
// ends its turn to wait, and is normally woken by a system notification when that work finishes.
// If the notification is never delivered (seen on a standalone host after a network error: no
// notification arrived for the rest of the session), the session sits idle indefinitely. When the
// last working turn launched background work and the log has been quiet for `stall.quietMinutes`
// (or the longest Start-Sleep in that turn plus 5 minutes, if longer), the watcher sends a continue
// naming that work. Never after task_complete or ask_user (a deliberate stop) or when the log ends
// in an error (network resume decides). At most `stall.maxTries` per stall, `stall.maxPerDay` in all.

const STOP_TOOLS = new Set(['task_complete', 'ask_user']);
const BACKGROUND_MODES = new Set(['async', 'background']);

/**
 * Whether the log alone warrants a stall resume.
 * @returns {{ key: string | null, reason: string | null, work?: string[], quietMinutes?: number, since?: string, quiet?: boolean }}
 */
export function stallCandidate(events, { now = Date.now(), quietMinutes = 20 } = {}) {
  const last = events.at(-1);
  if (!last) return { key: null, reason: 'empty log', quiet: true };
  const key = last.id ?? last.timestamp;
  const lastIdx = (type, before = events.length - 1) => { for (let i = before; i >= 0; i--) if (events[i].type === type) return i; return -1; };
  const end = lastIdx('assistant.turn_end');
  const start = lastIdx('assistant.turn_start');
  if (end < 0 || start > end) return { key, reason: 'the last turn has not ended', quiet: true };
  if (lastIdx('session.error') > start) return { key, reason: 'the last turn ended in an error (network resume decides)', quiet: true };
  const tool = lastIdx('tool.execution_start');
  if (tool < 0) return { key, reason: 'no tool calls in the log tail', quiet: true };
  const from = lastIdx('assistant.turn_start', tool);
  const to = events.findIndex((e, i) => i > tool && e.type === 'assistant.turn_end');
  if (from < 0 || to < 0) return { key, reason: 'could not bound the last working turn', quiet: true };
  const calls = events.slice(from, to + 1).filter((e) => e.type === 'tool.execution_start');
  if (calls.some((e) => STOP_TOOLS.has(e.data?.toolName))) return { key, reason: 'the last working turn stopped deliberately (task_complete or ask_user)', quiet: true };
  const bg = calls.filter((e) => BACKGROUND_MODES.has(e.data?.arguments?.mode));
  if (!bg.length) return { key, reason: 'the last working turn launched no background work', quiet: true };
  const work = bg.map((e) => e.data.arguments.description || e.data.arguments.shellId || e.data.toolName);
  const sleepS = Math.max(0, ...bg.map((e) => Number(/Start-Sleep\s+(?:-Seconds\s+)?(\d+)|\bsleep\s+(\d+)/i.exec(String(e.data.arguments.command ?? ''))?.slice(1).find(Boolean) ?? 0)));
  const need = Math.max(quietMinutes, Math.ceil(sleepS / 60) + 5);
  const since = events[to].timestamp;
  const age = (now - Date.parse(last.timestamp)) / 60000;
  const r = { key, work, quietMinutes: need, since };
  if (!(age >= need)) return { ...r, reason: `quiet for only ${Math.max(0, Math.floor(age))} of ${need} min`, quiet: true };
  return { ...r, reason: null };
}

export function stallText(cfg, c) {
  const at = new Date(c.since).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  return cfg.stall.text.replaceAll('{time}', at).replaceAll('{work}', c.work.slice(0, 4).join('; '));
}

/**
 * One stall check, run by the watcher when no trim is requested (after the network check).
 * Same options as maybeResume, plus backgroundWork: the chat's live background work as the host
 * lists it (src/ahp.mjs, chatBackgroundWork), or null when it cannot tell. While any is listed, the
 * agent is still waiting on work that will wake it, so no continue is sent.
 * @param {any} cfg @param {import('./log.mjs').Logger} log
 * @param {{ hostInfo: any, session: any, ahpSession: string | null, dryRun?: boolean, now?: number,
 *   send: (text: string) => Promise<{ ok: boolean, detail: string }>, notify: (title: string, body: string) => Promise<unknown>,
 *   backgroundWork?: () => Promise<any[] | null> }} io
 * @returns {Promise<{ state: string, [k: string]: any }>}
 */
export async function maybeStallResume(cfg, log, { hostInfo, session, ahpSession, dryRun = false, now = Date.now(), send, notify, backgroundWork = undefined }) {
  const s = cfg.stall;
  if (!s.enabled) return { state: 'off' };
  const c = stallCandidate(tailEvents(path.join(session.dir, 'events.jsonl')), { now, quietMinutes: s.quietMinutes });
  if (c.reason) return { state: 'none', reason: c.reason };

  let st = null;
  try { st = readJson(cfg.stallStateFile); } catch { /* none yet */ }
  const recent = (Array.isArray(st?.recent) ? st.recent : []).filter((t) => now - Date.parse(t) < 86400000);
  if (!st || st.key !== c.key) st = { key: c.key, tries: 0, gave_up: false };
  st.recent = recent;
  const save = () => { if (!dryRun) writeJsonAtomic(cfg.stallStateFile, st); };

  if (st.gave_up) return { state: 'gave-up' };
  const busy = notIdleReason(cfg, hostInfo, session, now);
  if (busy) { log.info(`stall resume: waiting (${busy})`); return { state: 'wait', reason: busy }; }
  if (st.tries >= s.maxTries || st.recent.length >= s.maxPerDay) {
    const why = st.tries >= s.maxTries ? `${st.tries} tries for this stall` : `${st.recent.length} stall resumes in 24 hours`;
    log.warn(`stall resume: gave up after ${why}; a person is needed`);
    st.gave_up = true;
    save();
    if (!dryRun) await notify('Agent idle: resume needed', `Automatic continue gave up after ${why}. Open the session and send: continue. See ${cfg.logFile}.`);
    return { state: 'gave-up' };
  }
  if (!ahpSession) { log.warn('stall resume: no AHP session URI known; cannot send continue'); return { state: 'no-ahp' }; }
  const live = backgroundWork ? await backgroundWork() : null;
  if (live?.length) {
    const what = workLabels(live);
    log.info(`stall resume: waiting (the host lists live background work: ${what})`);
    return { state: 'wait', reason: `live background work: ${what}` };
  }

  st.tries += 1;
  st.last_try = new Date(now).toISOString();
  st.recent.push(st.last_try);
  const text = stallText(cfg, c);
  if (dryRun) {
    log.info(`stall resume: would send continue (try ${st.tries}), idle since ${c.since}, waiting on: ${c.work.join('; ')}`);
    return { state: 'would-resume', text };
  }
  save();
  const res = await send(text);
  log.info(`stall resume try ${st.tries}: ${res.ok ? 'ok' : 'failed'}: ${res.detail}`);
  return { state: res.ok ? 'resumed' : 'resume-failed', tries: st.tries };
}

/** "label (shell), label (subagent)" for up to three background work entries. */
export function workLabels(work) {
  const shown = work.slice(0, 3).map((w) => `${w?.label || w?.command || w?.id || 'unnamed'}${w?.kind ? ` (${w.kind})` : ''}`);
  return `${shown.join(', ')}${work.length > 3 ? ` and ${work.length - 3} more` : ''}`;
}
