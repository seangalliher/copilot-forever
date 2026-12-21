// Loads copilot-forever.config.json, fills defaults, resolves paths and validates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, readJson, resolvePath, Refusal } from './util.mjs';

export const CONFIG_NAME = 'copilot-forever.config.json';

export const DEFAULTS = Object.freeze({
  // Folder the long-lived session works in (its `cwd`). Required.
  repoFolder: null,
  // The custom agent file, relative to repoFolder. Used to check and to pick the agent on continue.
  agentFile: '.github/agents/orchestrator.agent.md',
  // Name used for scheduled tasks / units / launch agents. Change it to run more than one instance.
  instanceName: 'copilot-forever',
  // Where Copilot keeps session-state/. Respects COPILOT_HOME when set.
  copilotHome: process.env.COPILOT_HOME || '~/.copilot',
  // This kit's own folder: token, logs, lock.
  stateDir: '~/.copilot-forever',
  host: {
    // The VS Code CLI: a command name on PATH, or an array [executable, ...leadingArgs].
    codeCommand: 'code',
    port: 47801,
    // Connection token file. Created with owner-only permissions if missing.
    tokenFile: null, // default: <stateDir>/token.txt
    startTimeoutSeconds: 180,
    // Extra environment variable names to pass to the host besides the built-in allowlist.
    passEnv: [],
    // 'auto': start through the installed OS service if `install` ran, else spawn directly.
    // 'direct': always spawn directly.
    startVia: 'auto',
  },
  trim: {
    thresholdMiB: 400,
    archiveDir: null, // default: <copilotHome>/session-archive
    // Escalation of an overdue trim (src/escalate.mjs). When trim_due has been true this long, the
    // watcher sends the session a message asking for the trim at its next safe point. 0 = off.
    nudgeAfterMinutes: 120,
    // ... and again at most this often while it stays due.
    nudgeEveryMinutes: 60,
    // When trim_due has been true this long, a desktop notification (repeated this often). 0 = off.
    notifyAfterMinutes: 720,
    // Forced trim: at this log size the watcher trims without a request, but only after checking for
    // itself that the session is idle and nothing runs under the host. null = 2 x thresholdMiB; 0 = off.
    forceAtMiB: null,
    // A forced trim needs the log quiet this long (and at least watch.quietSeconds).
    forceQuietMinutes: 20,
    // A process under the host that uses more CPU than this between the two idle checks is working.
    forceCpuSeconds: 2,
  },
  watch: {
    intervalMinutes: 10,
    quietSeconds: 120,
    idleRecheckSeconds: 90,
    runtimeExitTimeoutSeconds: 60,
    continueDelaySeconds: 20,
    continueTries: 3,
    continueRetrySeconds: 30,
    continueTimeoutSeconds: 180,
    // Notify when the host still lists the session as running although its last turn ended and
    // the log has been quiet this long (a stale host status blocks trims and resumes). 0 = off.
    staleHostMinutes: 30,
    // After a trim whose continue could not be delivered, later runs retry it this many times
    // (one round of continueTries per run), then notify once.
    pendingContinueMaxTries: 6,
    // A continue the host accepts has not necessarily started work: after each one, the log is read
    // this long for the turn's first outcome (work started, or a session.error). 0 = check once.
    turnOutcomeSeconds: 90,
    // When the turn failed because the restarted host has no Copilot sign-in yet, the continue stays
    // owed and is retried this many runs (about a day at 10-minute runs): it lasts until someone
    // opens VS Code, which reconnects to the host and passes the sign-in.
    pendingContinueAuthMaxTries: 144,
    // The first continue after a host restart (a trim's, or a pending one): the session loads its
    // log first, which on a large log can take minutes (seen: the turn started 3 min 13 s after the
    // send). The first try waits this long instead of continueTimeoutSeconds.
    firstTurnTimeoutSeconds: 480,
    // Warn when one watcher run takes longer than this, with its slowest steps: while a run lasts,
    // the scheduler skips the next ones, trims included. 0 = off.
    slowRunSeconds: 600,
  },
  // Files the agent reads and writes, relative to repoFolder.
  files: {
    status: 'logs/session-log-status.json',
    request: 'logs/trim-request.json',
    history: 'logs/trim-history',
    handoff: 'logs/agent-handoff.md',
    // The agent writes this before a deliberate stop other than a trim (stop resume, src/stop.mjs).
    stopMarker: 'logs/agent-stop.json',
    // Markers are moved here once the session works again after the stop they record.
    stopHistory: 'logs/stop-history',
  },
  continueText:
    'Continue. Your session log was just trimmed to its latest compaction after you stopped for a log trim. ' +
    'Resume from the latest addendum in {handoff}.',
  // Network resume: continue the agent when its last turn died on a network error and the model
  // API answers again. See src/resume.mjs.
  resume: {
    enabled: true,
    quietMinutes: 15,
    retryMinutes: 20,
    maxTries: 3,
    maxPerDay: 8, // continues across all errors in 24 hours
    apiHost: null, // default: the host in the error message, else api.githubcopilot.com
    apiPort: 443,
    probeTimeoutSeconds: 5,
    text:
      'Continue. Your last turn failed on a network error at {time} and the connection is back. ' +
      'Check where you were (git state, running work, the latest addendum in {handoff}) before resuming.',
  },
  // Stall resume: continue the agent when its last turn launched background work and ended to
  // wait for it, but no completion notification ever woke it. See src/resume.mjs.
  stall: {
    enabled: true,
    quietMinutes: 20, // or the longest Start-Sleep in that turn plus 5 minutes, if longer
    maxTries: 2, // continues per stall
    maxPerDay: 24, // continues across all stalls in 24 hours
    text:
      'Continue. You ended your turn at {time} waiting on background work ({work}), and nothing woke you: ' +
      'the completion notification was not delivered. Check the output of that work now. For anything still running, ' +
      'wait in the foreground (a sync wait or a read with a timeout) instead of ending the turn.',
  },
  // Cost check: during a run, the watcher reads the session log (at most every checkEveryMinutes)
  // and warns once per role when one subagent role other than the builder takes more than
  // maxRoleSharePct of the agents' time, after at least minAgentMinutes of it. The warning also
  // goes into the status file (cost_warning), where the agent reads it. 0 = off.
  budget: {
    maxRoleSharePct: 40,
    minAgentMinutes: 60,
    checkEveryMinutes: 30,
  },
  // Stop resume: continue the agent when it ended the session (task_complete) and neither a trim
  // request, an owed continue, a recent trim nor the stop marker (files.stopMarker) explains it.
  // With a marker for that stop, it stays stopped and you are notified once. See src/stop.mjs.
  stop: {
    enabled: true,
    quietMinutes: 15, // after the stop, and the log quiet this long
    retryMinutes: 20, // between tries
    maxTries: 2, // continues per stop
    maxPerDay: 6, // continues across all stops in 24 hours
    text:
      'Continue. You ended the session with task_complete at {time}, with no trim request and no stop marker ({marker}). ' +
      'Finishing an item is not a stop. If you stopped deliberately for a reason your instructions allow (a decision, ' +
      'credential or access only a person can give, an external blocker you cannot work around, or nothing left to do), ' +
      'write {marker} with stopped_at (ISO 8601 UTC, ending in Z), reason and needs, then stop again: the watcher then ' +
      'leaves you stopped and tells the operator. Otherwise pick up the next item and carry on.',
  },
  // Restart resume: the host's runtime restarted (an update, a crash) while a turn was running, so no
  // live runtime holds the session any more and its tool call's result will never arrive. Once the
  // log has been quiet this long, one continue saying so. See src/stop.mjs.
  restart: {
    enabled: true,
    quietMinutes: 5,
    maxTries: 3, // continues per lost turn
    text:
      "Continue. The agent host's runtime restarted while your turn was running (your last event was at {time}; " +
      'runtime PID {pids} is gone), so the tool call in progress was lost and its result will never arrive. ' +
      'Check git state and the output of any work that was running, rerun what was lost if it is still needed, and carry on.',
  },
  notify: true,
  // Refuse to trim when `copilot --version` reports a major version other than these.
  copilot: {
    supportedMajors: [1],
    // Known events.jsonl header schema versions (session.start data.version).
    knownLogVersions: [1],
    // The model the session should run on, e.g. 'claude-sonnet-5.5'. The watcher notifies once per
    // model change of the main session (session.model_change in the log; subagents ignored) away
    // from it. null = notify on every change of the main session's model.
    expectedModel: null,
  },
});

function merge(base, over) {
  if (over === undefined) return base;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

/** Where to look for the config file, in order. */
export function configCandidates(explicit) {
  if (explicit) return [path.resolve(expandHome(explicit))];
  const list = [];
  if (process.env.COPILOT_FOREVER_CONFIG) list.push(path.resolve(expandHome(process.env.COPILOT_FOREVER_CONFIG)));
  list.push(path.resolve(CONFIG_NAME));
  list.push(path.join(os.homedir(), '.copilot-forever', 'config.json'));
  return list;
}

export function findConfig(explicit) {
  const c = configCandidates(explicit);
  const hit = c.find((p) => fs.existsSync(p));
  if (!hit) {
    throw new Refusal(
      `no config file found (looked in: ${c.join(', ')}). Run \`copilot-forever init --repo <folder>\` or pass --config.`,
      2,
    );
  }
  return hit;
}

const isPosInt = (v) => Number.isInteger(v) && v >= 0;

/** Validate a merged config; returns a list of problems (empty = fine). */
export function validate(cfg) {
  const p = [];
  if (!cfg.repoFolder || typeof cfg.repoFolder !== 'string') p.push('repoFolder is required');
  if (!Number.isInteger(cfg.host.port) || cfg.host.port < 1024 || cfg.host.port > 65535) p.push('host.port must be an integer 1024-65535');
  const cc = cfg.host.codeCommand;
  if (!(typeof cc === 'string' && cc) && !(Array.isArray(cc) && cc.length && cc.every((x) => typeof x === 'string'))) {
    p.push('host.codeCommand must be a command name or a non-empty array of strings');
  }
  if (!['auto', 'direct'].includes(cfg.host.startVia)) p.push("host.startVia must be 'auto' or 'direct'");
  if (!Array.isArray(cfg.host.passEnv)) p.push('host.passEnv must be an array of names');
  const t = cfg.trim;
  if (typeof t.thresholdMiB !== 'number' || t.thresholdMiB <= 0) p.push('trim.thresholdMiB must be a positive number');
  for (const k of ['nudgeAfterMinutes', 'nudgeEveryMinutes', 'notifyAfterMinutes', 'forceQuietMinutes']) if (!isPosInt(t[k])) p.push(`trim.${k} must be a non-negative integer`);
  if (t.nudgeEveryMinutes < 1) p.push('trim.nudgeEveryMinutes must be at least 1');
  if (t.forceAtMiB !== null && (typeof t.forceAtMiB !== 'number' || t.forceAtMiB < 0)) p.push('trim.forceAtMiB must be null (2 x thresholdMiB), 0 (off) or a size in MiB');
  else if (t.forceAtMiB && t.forceAtMiB < t.thresholdMiB) p.push('trim.forceAtMiB must be at least trim.thresholdMiB');
  if (typeof t.forceCpuSeconds !== 'number' || !(t.forceCpuSeconds > 0)) p.push('trim.forceCpuSeconds must be a positive number');
  for (const [k, v] of Object.entries(cfg.watch)) if (!isPosInt(v)) p.push(`watch.${k} must be a non-negative integer`);
  if (cfg.watch.intervalMinutes < 1) p.push('watch.intervalMinutes must be at least 1');
  if (cfg.watch.continueTries < 1) p.push('watch.continueTries must be at least 1');
  if (cfg.watch.pendingContinueMaxTries < 1) p.push('watch.pendingContinueMaxTries must be at least 1');
  if (cfg.watch.pendingContinueAuthMaxTries < 1) p.push('watch.pendingContinueAuthMaxTries must be at least 1');
  for (const k of ['status', 'request', 'history', 'handoff', 'stopMarker', 'stopHistory']) if (typeof cfg.files[k] !== 'string' || !cfg.files[k]) p.push(`files.${k} must be a path`);
  if (typeof cfg.continueText !== 'string' || !cfg.continueText.trim()) p.push('continueText must be non-empty');
  const r = cfg.resume;
  if (typeof r.enabled !== 'boolean') p.push('resume.enabled must be true or false');
  for (const k of ['quietMinutes', 'retryMinutes', 'maxTries', 'maxPerDay', 'probeTimeoutSeconds']) if (!isPosInt(r[k])) p.push(`resume.${k} must be a non-negative integer`);
  if (r.maxTries < 1) p.push('resume.maxTries must be at least 1');
  if (r.maxPerDay < 1) p.push('resume.maxPerDay must be at least 1');
  if (r.probeTimeoutSeconds < 1) p.push('resume.probeTimeoutSeconds must be at least 1');
  if (!Number.isInteger(r.apiPort) || r.apiPort < 1 || r.apiPort > 65535) p.push('resume.apiPort must be an integer 1-65535');
  if (r.apiHost !== null && (typeof r.apiHost !== 'string' || !r.apiHost)) p.push('resume.apiHost must be a host name or null');
  if (typeof r.text !== 'string' || !r.text.trim()) p.push('resume.text must be non-empty');
  const s = cfg.stall;
  if (typeof s.enabled !== 'boolean') p.push('stall.enabled must be true or false');
  for (const k of ['quietMinutes', 'maxTries', 'maxPerDay']) if (!isPosInt(s[k]) || s[k] < 1) p.push(`stall.${k} must be a positive integer`);
  if (typeof s.text !== 'string' || !s.text.trim()) p.push('stall.text must be non-empty');
  for (const k of ['maxRoleSharePct', 'minAgentMinutes', 'checkEveryMinutes']) if (!isPosInt(cfg.budget?.[k])) p.push(`budget.${k} must be a non-negative integer`);
  if (cfg.budget?.maxRoleSharePct > 100) p.push('budget.maxRoleSharePct must be 100 or less (0 = off)');
  const sp = cfg.stop;
  if (typeof sp.enabled !== 'boolean') p.push('stop.enabled must be true or false');
  for (const k of ['quietMinutes', 'retryMinutes', 'maxTries', 'maxPerDay']) if (!isPosInt(sp[k]) || sp[k] < 1) p.push(`stop.${k} must be a positive integer`);
  if (typeof sp.text !== 'string' || !sp.text.trim()) p.push('stop.text must be non-empty');
  const rs = cfg.restart;
  if (typeof rs.enabled !== 'boolean') p.push('restart.enabled must be true or false');
  for (const k of ['quietMinutes', 'maxTries']) if (!isPosInt(rs[k]) || rs[k] < 1) p.push(`restart.${k} must be a positive integer`);
  if (typeof rs.text !== 'string' || !rs.text.trim()) p.push('restart.text must be non-empty');
  const em = cfg.copilot.expectedModel;
  if (em !== null && (typeof em !== 'string' || !em.trim())) p.push('copilot.expectedModel must be a model id or null');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cfg.instanceName)) p.push('instanceName may use letters, digits, . _ - (max 64)');
  return p;
}

/**
 * Load and resolve the config. All paths in the result are absolute.
 * @param {string|undefined} explicit path from --config
 */
export function loadConfig(explicit) {
  const file = findConfig(explicit);
  let raw;
  try {
    raw = readJson(file);
  } catch (e) {
    throw new Refusal(`cannot parse ${file}: ${e.message}`, 2);
  }
  return resolveConfig(raw, path.dirname(file), file);
}

export function resolveConfig(raw, baseDir, file = null) {
  const cfg = merge(structuredClone(DEFAULTS), raw);
  const problems = validate(cfg);
  if (problems.length) throw new Refusal(`invalid config${file ? ` ${file}` : ''}:\n  - ${problems.join('\n  - ')}`, 2);

  cfg.configFile = file;
  cfg.repoFolder = resolvePath(cfg.repoFolder, baseDir);
  cfg.copilotHome = resolvePath(cfg.copilotHome, baseDir);
  cfg.stateDir = resolvePath(cfg.stateDir, baseDir);
  cfg.agentFile = resolvePath(cfg.agentFile, cfg.repoFolder);
  cfg.host.tokenFile = resolvePath(cfg.host.tokenFile ?? path.join(cfg.stateDir, 'token.txt'), baseDir);
  cfg.trim.archiveDir = resolvePath(cfg.trim.archiveDir ?? path.join(cfg.copilotHome, 'session-archive'), baseDir);
  for (const k of Object.keys(cfg.files)) cfg.files[k] = resolvePath(cfg.files[k], cfg.repoFolder);
  if (typeof cfg.host.codeCommand === 'string') cfg.host.codeCommand = [cfg.host.codeCommand];
  cfg.host.codeCommand = cfg.host.codeCommand.map((x, i) => (i === 0 ? expandHome(x) : x));
  cfg.sessionStateDir = path.join(cfg.copilotHome, 'session-state');
  cfg.logFile = path.join(cfg.stateDir, 'logs', 'copilot-forever.log');
  cfg.hostLogFile = path.join(cfg.stateDir, 'logs', `host-${cfg.instanceName}.log`);
  cfg.lockFile = path.join(cfg.stateDir, `watch-${cfg.instanceName}.lock`);
  cfg.resumeStateFile = path.join(cfg.stateDir, `resume-${cfg.instanceName}.json`);
  cfg.stallStateFile = path.join(cfg.stateDir, `stall-${cfg.instanceName}.json`);
  cfg.stopStateFile = path.join(cfg.stateDir, `stop-${cfg.instanceName}.json`);
  cfg.restartStateFile = path.join(cfg.stateDir, `restart-${cfg.instanceName}.json`);
  cfg.staleStateFile = path.join(cfg.stateDir, `stale-${cfg.instanceName}.json`);
  cfg.sharedStateFile = path.join(cfg.stateDir, `shared-${cfg.instanceName}.json`);
  cfg.modelStateFile = path.join(cfg.stateDir, `model-${cfg.instanceName}.json`);
  cfg.portHeldStateFile = path.join(cfg.stateDir, `port-held-${cfg.instanceName}.json`);
  cfg.pendingContinueFile = path.join(cfg.stateDir, `pending-continue-${cfg.instanceName}.json`);
  cfg.costStateFile = path.join(cfg.stateDir, `cost-${cfg.instanceName}.json`);
  cfg.trimDueStateFile = path.join(cfg.stateDir, `trim-due-${cfg.instanceName}.json`);
  cfg.installMarker = path.join(cfg.stateDir, `installed-${cfg.instanceName}.json`);
  return cfg;
}

/** The continue message with {handoff} replaced by the handoff file's path relative to the repo. */
export function continueMessage(cfg) {
  const rel = path.relative(cfg.repoFolder, cfg.files.handoff).replace(/\\/g, '/');
  return cfg.continueText.replaceAll('{handoff}', rel);
}

/** A starter config for `init`. */
export function starterConfig(repoFolder) {
  return {
    repoFolder,
    agentFile: DEFAULTS.agentFile,
    instanceName: DEFAULTS.instanceName,
    host: { codeCommand: 'code', port: DEFAULTS.host.port },
    trim: { thresholdMiB: DEFAULTS.trim.thresholdMiB },
    watch: { intervalMinutes: DEFAULTS.watch.intervalMinutes },
    files: { ...DEFAULTS.files },
    continueText: DEFAULTS.continueText,
  };
}
