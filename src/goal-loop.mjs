// goal-loop bootstrap: render templates/goal-loop into a target repository and set up
// copilot-forever for it. Used by bootstrap.mjs and `copilot-forever goal-loop`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { NPX_REFUSAL } from './install.mjs';
import { run } from './proc.mjs';
import { BASE_TIER, detectProfile, PRESETS, PROFILES, presetPaths } from './rigor.mjs';
import { codeOnPathHint, exists, inNpxCache, Refusal, samePath } from './util.mjs';

export const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATES = path.join(KIT_ROOT, 'templates', 'goal-loop');
const EXAMPLE = path.join(TEMPLATES, 'goal-loop.config.example.json');
export const MERGE_POLICIES = ['human', 'agent-after-green'];
/** Reasoning effort levels Copilot accepts, plus 'inherit' (use the parent session's). */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'inherit'];
export const ROLES = ['orchestrator', 'architect', 'builder', 'reviewer', 'deepReviewer'];
const ROLE_TITLES = { orchestrator: 'Orchestrator', architect: 'Architect', builder: 'Builder', reviewer: 'Diff Reviewer', deepReviewer: 'Deep Reviewer' };

/** The agents' display names: the prefix plus the role, e.g. "Goal Builder". */
export function agentNames(cfg) {
  const prefix = cfg.agents?.namePrefix ?? '';
  return Object.fromEntries(ROLES.map((r) => [r, `${prefix}${ROLE_TITLES[r]}`]));
}

/** Model family from a model id: the vendor whose models share blind spots. */
export function modelFamily(id) {
  const m = String(id).toLowerCase().trim();
  if (/^(gpt|o\d|codex|chatgpt)/.test(m)) return 'openai';
  if (/^claude/.test(m)) return 'anthropic';
  if (/^gemini|^gemma/.test(m)) return 'google';
  if (/^grok/.test(m)) return 'xai';
  return m.split(/[-_.:/ ]/)[0];
}

function merge(base, over) {
  if (over === undefined) return base;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

export function defaultGoalLoopConfig() {
  return JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
}

/** A deep copy of obj without the dotted paths given. */
function without(obj, paths) {
  const out = structuredClone(obj ?? {});
  for (const dotted of paths) {
    const keys = dotted.split('.');
    const parent = keys.slice(0, -1).reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), out);
    if (parent && typeof parent === 'object') delete parent[keys.at(-1)];
  }
  return out;
}

/**
 * Merge a user config over the defaults and validate it. The rigor profile's preset sits between
 * the two: defaults, then the preset, then the user's values. rigor.profile "auto" (or none) takes
 * `detected` (setup detects it from the repository), else "service". `profile` (setup --profile)
 * switches the profile and resets every value a preset sets, so the new preset applies in full.
 * @param {any} [raw]
 * @param {{ allowSameFamily?: boolean, detected?: string, profile?: string }} [options]
 */
export function resolveGoalLoopConfig(raw = {}, { allowSameFamily = false, detected, profile: override } = {}) {
  const p = [];
  const asked = override ?? raw?.rigor?.profile ?? 'auto';
  let profile = asked === 'auto' ? (detected ?? 'service') : asked;
  if (!PROFILES.includes(profile)) {
    p.push(`rigor.profile must be one of auto, ${PROFILES.join(', ')}`);
    profile = 'service';
  }
  const cfg = merge(merge(defaultGoalLoopConfig(), PRESETS[profile]), override ? without(raw, presetPaths()) : raw);
  cfg.rigor = { ...cfg.rigor, profile };
  if (!Number.isInteger(cfg.rigor.escalateBaseAfter) || cfg.rigor.escalateBaseAfter < 1) p.push('rigor.escalateBaseAfter must be a positive integer');
  for (const role of ['orchestrator', 'architect', 'builder', 'reviewer']) {
    if (typeof cfg.models[role] !== 'string' || !cfg.models[role].trim()) p.push(`models.${role} must be a model id`);
  }
  if (!p.length && !allowSameFamily && modelFamily(cfg.models.reviewer) === modelFamily(cfg.models.builder)) {
    p.push(`models.reviewer (${cfg.models.reviewer}) is the same model family as models.builder (${cfg.models.builder}); a reviewer on the same family shares its blind spots`);
  }
  if (cfg.models.reviewerFallback && !allowSameFamily && modelFamily(cfg.models.reviewerFallback) === modelFamily(cfg.models.builder)) {
    p.push(`models.reviewerFallback (${cfg.models.reviewerFallback}) is the same model family as models.builder`);
  }
  for (const role of ROLES) {
    if (!EFFORT_LEVELS.includes(cfg.effort?.[role])) p.push(`effort.${role} must be one of ${EFFORT_LEVELS.join(', ')}`);
  }
  const prefix = cfg.agents?.namePrefix;
  if (typeof prefix !== 'string' || !/^[A-Za-z0-9 ._-]{0,30}$/.test(prefix)) p.push('agents.namePrefix must be up to 30 letters, digits, spaces, dots, dashes or underscores (it can be empty)');
  if (typeof cfg.gate.command !== 'string' || !cfg.gate.command.trim()) p.push('gate.command must be the repository\'s full test command');
  const gw = cfg.gate.workers;
  if (gw !== undefined) {
    if (typeof gw !== 'object' || gw === null || Array.isArray(gw) || ['max', 'memoryPerWorkerMB'].some((k) => gw[k] !== undefined && !(Number.isInteger(gw[k]) && gw[k] >= 1)) || (gw.reserveMB !== undefined && !(Number.isInteger(gw.reserveMB) && gw.reserveMB >= 0))) {
      p.push('gate.workers must be an object whose max and memoryPerWorkerMB are positive integers and reserveMB a non-negative integer');
    }
  } else if (typeof cfg.gate.command === 'string' && cfg.gate.command.includes('{workers}')) {
    p.push('gate.command uses {workers}, so gate.workers must be set');
  }
  for (const k of ['firstRoundMinutes', 'deltaRoundMinutes']) if (!Number.isInteger(cfg.review?.[k]) || cfg.review[k] < 1) p.push(`review.${k} must be a positive integer`);
  if (!Number.isInteger(cfg.commands?.timeoutMinutes) || cfg.commands.timeoutMinutes < 1) p.push('commands.timeoutMinutes must be a positive integer');
  const bp = cfg.buildPrompts;
  for (const k of ['maxPerRun', 'maxBytes', 'minutes']) if (!Number.isInteger(bp?.[k]) || bp[k] < 0) p.push(`buildPrompts.${k} must be a non-negative integer`);
  if (bp?.maxBytes > 16384) p.push('buildPrompts.maxBytes must be 16384 or less: a build prompt settles one open point, it does not specify the code');
  if (bp && (bp.maxBytes < 512 || bp.minutes < 1)) p.push('buildPrompts.maxBytes must be at least 512 and buildPrompts.minutes at least 1 (set maxPerRun to 0 to allow none)');
  const vis = cfg.visual;
  for (const k of ['buildCommand', 'serveCommand', 'url', 'setup']) if (typeof vis?.[k] !== 'string') p.push(`visual.${k} must be a string (it can be empty)`);
  if (vis?.serveCommand && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(vis.url ?? '')) p.push('visual.url must be a local http URL (http://localhost:<port>/...) when visual.serveCommand is set');
  if (!Number.isInteger(vis?.timeoutSeconds) || vis.timeoutSeconds < 10) p.push('visual.timeoutSeconds must be an integer of at least 10');
  for (const [k, v] of Object.entries(cfg.caps)) if (!Number.isInteger(v) || v < 1) p.push(`caps.${k} must be a positive integer`);
  if (cfg.caps.maxBatchSize > 3) p.push('caps.maxBatchSize must be 3 or less');
  if (cfg.caps.maxReviewRounds > 5) p.push('caps.maxReviewRounds must be 5 or less');
  if (!MERGE_POLICIES.includes(cfg.github.mergePolicy)) p.push(`github.mergePolicy must be one of ${MERGE_POLICIES.join(', ')}`);
  if (!/^[A-Za-z0-9._/-]+\/$/.test(cfg.github.branchPrefix)) p.push('github.branchPrefix must end with / (e.g. goal-loop/)');
  for (const k of ['queue', 'inProgress', 'needsHuman']) if (!cfg.github.labels?.[k]) p.push(`github.labels.${k} is required`);
  const r = cfg.ralph;
  for (const k of ['copilotCommand', 'ghCommand']) {
    if (typeof r[k] === 'string') r[k] = [r[k]];
    if (!Array.isArray(r[k]) || !r[k].length || !r[k].every((x) => typeof x === 'string' && x)) p.push(`ralph.${k} must be a command name or an array of strings`);
  }
  // 'Orchestrator' was the default before the agents had a name prefix: derive the name instead.
  if (r.agent === 'Orchestrator') r.agent = null;
  if (r.agent !== null && r.agent !== undefined && (typeof r.agent !== 'string' || !r.agent)) p.push("ralph.agent must be the Orchestrator agent's name, or left out");
  for (const k of ['maxIterations', 'stallLimit', 'iterationTimeoutMinutes']) if (!Number.isInteger(r[k]) || r[k] < 1) p.push(`ralph.${k} must be a positive integer`);
  for (const k of ['pauseSeconds', 'maxAiCreditsPerRun']) if (!Number.isInteger(r[k]) || r[k] < 0) p.push(`ralph.${k} must be a non-negative integer`);
  if (r.maxAiCreditsPerRun && r.maxAiCreditsPerRun < 30) p.push('ralph.maxAiCreditsPerRun must be 0 (no limit) or at least 30 (the Copilot CLI minimum)');
  for (const k of ['denyTools', 'extraArgs']) if (!Array.isArray(r[k]) || !r[k].every((x) => typeof x === 'string')) p.push(`ralph.${k} must be an array of strings`);
  if (p.length) throw new Refusal(`invalid goal-loop config:\n  - ${p.join('\n  - ')}`, 2);
  return cfg;
}

/**
 * The config as written to .goal-loop/config.json: every value a preset controls is left out where
 * it equals what the active profile gives, so the profile keeps applying (a hand-edited
 * rigor.profile, or a later kit release's preset). A value that differs is yours, and stays.
 */
export function configForFile(cfg) {
  const base = merge(defaultGoalLoopConfig(), PRESETS[cfg.rigor.profile]);
  const at = (o, keys) => keys.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
  const same = presetPaths().filter((p) => at(cfg, p.split('.')) === at(base, p.split('.')));
  const out = without(cfg, same);
  for (const top of new Set(same.map((p) => p.split('.')[0]))) if (out[top] && !Object.keys(out[top]).length) delete out[top];
  return out;
}

/** Replace {{a.b}} placeholders; unknown placeholders are an error. */
export function render(text, vars) {
  return text.replace(/\{\{([A-Za-z0-9_.]+)\}\}/g, (_m, key) => {
    const v = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), vars);
    if (v === undefined || v === null || (typeof v === 'object')) throw new Error(`template placeholder {{${key}}} has no value`);
    return String(v);
  });
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'repo';

/** The copilot-forever config for the target repo, stored at .goal-loop/copilot-forever.config.json. */
export function keepAliveConfig(cfg, repo) {
  return {
    repoFolder: '..',
    agentFile: '.github/agents/orchestrator.agent.md',
    instanceName: `copilot-forever-${slug(path.basename(repo))}`,
    host: { codeCommand: 'code', port: cfg.keepAlive?.port ?? 47801 },
    trim: { thresholdMiB: cfg.keepAlive?.thresholdMiB ?? 400 },
    files: {
      status: '.goal-loop/session-log-status.json',
      request: '.goal-loop/trim-request.json',
      history: '.goal-loop/trim-history',
      handoff: '.goal-loop/handoff.md',
      stopMarker: '.goal-loop/agent-stop.json',
      stopHistory: '.goal-loop/stop-history',
    },
    continueText: 'Continue. Your session log was just trimmed to its latest compaction after you stopped for a log trim. ' +
      'Check .goal-loop/STOP, then resume from the latest addendum in {handoff}.',
  };
}

/** copilot-forever's agent snippet with the goal-loop paths, for the Orchestrator. */
export function safePointSnippet() {
  return fs.readFileSync(path.join(KIT_ROOT, 'agent', 'snippet.md'), 'utf8')
    .replace(/^<!--[\s\S]*?-->\s*/, '')
    .replaceAll('{{status}}', '.goal-loop/session-log-status.json')
    .replaceAll('{{request}}', '.goal-loop/trim-request.json')
    .replaceAll('{{handoff}}', '.goal-loop/handoff.md')
    .replaceAll('{{stopMarker}}', '.goal-loop/agent-stop.json')
    .trim();
}

/** What each reviewer agent is for. The Orchestrator picks one for round 1 by the change's risk. */
const REVIEWER_SCOPE = {
  reviewer: 'You are the everyday reviewer: round 1 of an ordinary change, and every delta round.',
  deepReviewer: 'You are the deep reviewer, run at a higher reasoning effort for round 1 of a risky change: security or privacy, untrusted input, stored data (formats, migrations, deletion), an interface or contract other code or issues depend on, or CI and deploy configuration. Spend the extra effort on that risk.',
};

export const GITIGNORE = `# goal-loop: machine-local loop state (not part of the project)
handoff.md
PLAN.md
prompts/
receipts/
shots/
STOP
session-log-status.json
trim-request.json
trim-history/
agent-stop.json
stop-history/
PLAN.approved.json
ralph/
`;

/**
 * Everything bootstrap writes into the target repo.
 * @returns {Array<{ rel: string, content: string, alt?: string, note?: string, keep?: boolean, ownMarker?: string }>}
 */
export function plannedFiles(cfg, repo) {
  const names = agentNames(cfg);
  const vars = { ...cfg, labels: cfg.github.labels, names, rigorBase: BASE_TIER[cfg.rigor.profile], acceptanceMinutes: 2 * cfg.review.firstRoundMinutes, safePointSnippet: safePointSnippet() };
  const t = (p) => fs.readFileSync(path.join(TEMPLATES, p), 'utf8');
  // One reviewer template, two agents: the same model at two effort levels (effort is keyed by agent name).
  const reviewer = (self) => render(t('agents/diff-reviewer.agent.md'), { ...vars, self });
  return [
    { rel: '.github/agents/orchestrator.agent.md', content: render(t('agents/orchestrator.agent.md'), vars) },
    { rel: '.github/agents/architect.agent.md', content: render(t('agents/architect.agent.md'), vars) },
    { rel: '.github/agents/builder.agent.md', content: render(t('agents/builder.agent.md'), vars) },
    { rel: '.github/agents/diff-reviewer.agent.md', content: reviewer({ name: names.reviewer, scope: REVIEWER_SCOPE.reviewer }) },
    { rel: '.github/agents/deep-reviewer.agent.md', content: reviewer({ name: names.deepReviewer, scope: REVIEWER_SCOPE.deepReviewer }) },
    // An existing copilot-instructions.md is the project's own: never overwritten without --force.
    { rel: '.github/copilot-instructions.md', content: t('copilot-instructions.md'), alt: '.goal-loop/copilot-instructions.goal-loop.md',
      note: 'merge it into your existing .github/copilot-instructions.md', ownMarker: '# Standing orders' },
    { rel: '.goal-loop/config.json', content: JSON.stringify(configForFile(cfg), null, 2) + '\n' },
    { rel: '.goal-loop/gate.mjs', content: t('gate.mjs') },
    { rel: '.goal-loop/screenshots.mjs', content: t('screenshots.mjs') },
    { rel: '.goal-loop/handoff.md', content: t('handoff.md') },
    { rel: '.goal-loop/GOAL.md', content: t('GOAL.md'), keep: true },
    { rel: '.goal-loop/.gitignore', content: GITIGNORE },
    { rel: '.goal-loop/copilot-forever.config.json', content: JSON.stringify(keepAliveConfig(cfg, repo), null, 2) + '\n' },
  ];
}

/**
 * Write the planned files. Existing files are skipped unless force (GOAL.md is never overwritten;
 * an existing copilot-instructions.md gets the goal-loop version written beside it instead).
 */
export function writeFiles(repo, files, log, { dryRun = false, force = false } = {}) {
  const results = [];
  for (const f of files) {
    let rel = f.rel;
    const target = path.join(repo, rel);
    let action = 'create';
    if (exists(target)) {
      const current = fs.readFileSync(target, 'utf8');
      const ours = !f.ownMarker || current.startsWith(f.ownMarker);
      if (f.keep) action = 'keep';
      else if (current === f.content) action = 'unchanged';
      else if (f.alt && !ours) {
        rel = f.alt;
        action = exists(path.join(repo, rel)) && !force ? 'skip' : 'create';
      } else action = force ? 'overwrite' : 'skip';
    }
    const abs = path.join(repo, rel);
    if ((action === 'create' || action === 'overwrite') && !dryRun) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content);
    }
    const verb = dryRun && (action === 'create' || action === 'overwrite') ? `would ${action}` : action;
    log.info(`${verb.padEnd(15)} ${rel}${rel !== f.rel ? ` (${f.rel} exists: ${f.note})` : ''}${action === 'skip' ? ' (exists; --force to overwrite)' : ''}`);
    results.push({ rel, action });
  }
  return results;
}

/** Tools the loop needs; a missing required one is reported, not fatal. */
export async function checkPrerequisites(log) {
  const checks = [
    { name: 'node', cmd: process.execPath, args: ['--version'], required: true },
    { name: 'git', cmd: 'git', args: ['--version'], required: true, fix: 'install it from https://git-scm.com/downloads' },
    { name: 'gh (GitHub CLI)', cmd: 'gh', args: ['--version'], required: true, fix: 'install it from https://cli.github.com' },
    { name: 'gh logged in', cmd: 'gh', args: ['auth', 'status'], required: true, fix: 'run: gh auth login' },
    { name: 'code (VS Code CLI)', cmd: 'code', args: ['--version'], required: true, fix: codeOnPathHint() },
    { name: 'copilot (Copilot CLI)', cmd: 'copilot', args: ['--version'], required: false, fix: 'only Ralph mode needs it: https://github.com/github/copilot-cli' },
  ];
  const missing = [];
  for (const c of checks) {
    const r = await run(c.cmd, c.args, { timeoutMs: 30000 });
    const ok = r.code === 0;
    const line = (r.stdout || r.stderr).split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
    log.info(`${ok ? 'ok  ' : c.required ? 'MISS' : 'opt '} ${c.name}${ok ? `: ${line.slice(0, 60)}` : c.fix ? ` (to fix: ${c.fix})` : ''}`);
    if (!ok && c.required) missing.push(c.name);
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) missing.push(`node 22+ (this is ${process.versions.node}; install it from https://nodejs.org)`);
  return missing;
}

const AGENT_FILES = { architect: 'architect', builder: 'builder', reviewer: 'diff-reviewer', deepReviewer: 'deep-reviewer' };

/** The profile a rendered Orchestrator agent file names, or null (no file, or rendered before rigor profiles). */
export function renderedProfile(file) {
  try { return /This repository's profile is \*\*`([a-z]+)`\*\*/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null; } catch { return null; }
}

/**
 * Without --force, existing files are kept, so a changed config (a new profile, --config values,
 * keys a newer kit adds) would reach the log and Copilot's effort settings but not the repository.
 * Refuse instead. The config is compared as data, so line endings do not count. Agent files
 * rendered for another profile than the config names (a hand edit) are refused too.
 */
function refuseHalfAppliedProfile(repo, cfg, flag) {
  const file = path.join(repo, '.goal-loop', 'config.json');
  let onDisk;
  try { onDisk = exists(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined; } catch { onDisk = null; }
  if (onDisk !== undefined && !isDeepStrictEqual(onDisk, JSON.parse(JSON.stringify(configForFile(cfg))))) {
    throw new Refusal(`${flag ? `--profile ${flag}` : 'this setup'} would change the existing .goal-loop/config.json: add --force to apply it (your other settings stay)`, 2);
  }
  // An Orchestrator rendered before rigor profiles names none: that is a mismatch too.
  const orch = path.join(repo, '.github', 'agents', 'orchestrator.agent.md');
  const agents = renderedProfile(orch);
  if (exists(orch) && agents !== cfg.rigor.profile) {
    throw new Refusal(`the config's profile is ${cfg.rigor.profile}, but the agents in .github/agents were rendered for ${agents ?? 'no profile (an earlier kit)'}: add --force to re-render them`, 2);
  }
}

/** The `name:` in an agent file's frontmatter, or null (no file, no frontmatter, or no name). */
export function agentFileName(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return fm ? (/^name:[ \t]*"?([^"\r\n]*?)"?[ \t]*$/m.exec(fm[1])?.[1] || null) : null;
}

/**
 * The subagent roles whose agent file in the repo carries the configured name after writeFiles.
 * Copilot keys the effort setting by name, so an agent file kept with an older name (a rerun
 * without --force) would not pick up the setting: warn instead of writing it.
 */
export function effortRoles(repo, cfg, results, log) {
  const names = agentNames(cfg);
  const roles = [];
  for (const [role, base] of Object.entries(AGENT_FILES)) {
    const rel = `.github/agents/${base}.agent.md`;
    const action = results.find((r) => r.rel === rel)?.action;
    const written = action === 'create' || action === 'overwrite';
    const onDisk = written ? names[role] : agentFileName(path.join(repo, rel));
    if (onDisk === names[role]) roles.push(role);
    else log.warn(`${rel} ${onDisk ? `is named "${onDisk}"` : 'has no name in its frontmatter'}, not "${names[role]}": its effort setting would not apply. Run setup again with --force to re-render the agents.`);
  }
  return roles;
}

/** Copilot's user settings file (honours COPILOT_HOME). */
export function copilotSettingsFile(env = process.env) {
  return path.join(env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'settings.json');
}

/**
 * Set the subagents' reasoning effort in Copilot's user settings:
 * subagents.agents.<agent name>.effortLevel for the Architect, Builder, Diff Reviewer and Deep Reviewer.
 * The Orchestrator is the main session: its effort is the chat's model picker (persistent mode)
 * or --reasoning-effort (Ralph mode). Only the kit's own agent names are touched; the file as it
 * was before the kit first changed it is kept as settings.json.bak-copilot-forever. 'inherit'
 * removes the kit's entry. A file that is not valid JSON, or whose subagents setting is not an
 * object, is left alone with a warning.
 */
export function applyEffortSettings(cfg, log, { dryRun = false, file = copilotSettingsFile(), roles = ['architect', 'builder', 'reviewer', 'deepReviewer'] } = {}) {
  const names = agentNames(cfg);
  let text = '';
  let data = {};
  if (exists(file)) {
    text = fs.readFileSync(file, 'utf8');
    try {
      data = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) ?? {};
    } catch (e) {
      log.warn(`not changing ${file}: it is not valid JSON (${e.message}); set the effort with /subagents instead`);
      return { changed: false, file };
    }
  }
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(data)) data = {};
  if ((data.subagents !== undefined && !isObj(data.subagents)) || (data.subagents?.agents !== undefined && !isObj(data.subagents.agents))) {
    log.warn(`not changing ${file}: its "subagents" setting is not an object; set the effort with /subagents instead`);
    return { changed: false, file };
  }
  const agents = ((data.subagents ??= {}).agents ??= {});
  const changes = [];
  for (const role of roles) {
    const name = names[role];
    const want = cfg.effort[role];
    const have = agents[name]?.effortLevel;
    if (want === 'inherit') {
      if (have !== undefined) { delete agents[name].effortLevel; if (!Object.keys(agents[name]).length) delete agents[name]; changes.push(`${name}: inherit`); }
    } else if (have !== want) {
      agents[name] = { ...(agents[name] ?? {}), effortLevel: want };
      changes.push(`${name}: ${want}`);
    }
  }
  if (!roles.length) { log.info(`effort: no agent in this repository has its configured name; ${file} not changed`); return { changed: false, file }; }
  if (!changes.length) { log.info(`effort: ${file} already matches`); return { changed: false, file }; }
  log.info(`${dryRun ? 'would set' : 'set'} effort in ${file}: ${changes.join(', ')}`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep the user's own file from before the kit first changed it; later runs do not replace it.
    if (text && !exists(`${file}.bak-copilot-forever`)) fs.writeFileSync(`${file}.bak-copilot-forever`, text);
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  }
  return { changed: true, file, changes };
}

/**
 * Protect the repository's default branch on GitHub: every change goes through a pull request,
 * admins included. The agents push as you, so only an enforced rule stops one pushing to it.
 * Existing protection is left as it is. Returns 'protected', 'exists', 'would' (dry run) or 'failed'.
 * gh is the GitHub CLI command; tests pass a fake.
 * @param {string} repo
 * @param {any} log
 * @param {{ dryRun?: boolean, gh?: string[] }} [options]
 */
export async function protectDefaultBranch(repo, log, { dryRun = false, gh = ['gh'] } = {}) {
  const [cmd, ...lead] = gh;
  const ghRun = (args, input) => run(cmd, [...lead, ...args], { cwd: repo, timeoutMs: 60000, input });
  const why = (r) => (r.stderr || r.stdout).trim().split(/\r?\n/).pop() ?? '';
  const plan = (r) => (/upgrade|GitHub Pro/i.test(r.stdout + r.stderr) ? ' (GitHub offers branch protection on private repositories only on paid plans; a public repository has it free)' : '');
  const view = await ghRun(['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef']);
  if (view.code !== 0) {
    log.warn(`no GitHub repository found for ${repo} (${why(view)}); add a GitHub remote, push, and run protect again`);
    return 'failed';
  }
  const { nameWithOwner, defaultBranchRef } = JSON.parse(view.stdout);
  const branch = defaultBranchRef?.name;
  if (!branch) {
    log.warn(`${nameWithOwner} has no default branch yet; push a first commit and run protect again`);
    return 'failed';
  }
  const api = `repos/${nameWithOwner}/branches/${encodeURIComponent(branch)}/protection`;
  const now = await ghRun(['api', api]);
  if (now.code === 0) {
    log.info(`${nameWithOwner}: ${branch} is already protected; left as it is`);
    return 'exists';
  }
  if (!/Branch not protected/i.test(now.stdout + now.stderr)) {
    log.warn(`cannot read the protection of ${branch} in ${nameWithOwner}: ${why(now)}${plan(now)}`);
    return 'failed';
  }
  if (dryRun) {
    log.info(`would protect ${branch} in ${nameWithOwner}: pull requests required, admins included`);
    return 'would';
  }
  const rule = { required_status_checks: null, enforce_admins: true, required_pull_request_reviews: { required_approving_review_count: 0 }, restrictions: null };
  const put = await ghRun(['api', '-X', 'PUT', api, '--input', '-'], JSON.stringify(rule));
  if (put.code !== 0) {
    log.warn(`could not protect ${branch} in ${nameWithOwner}: ${why(put)}${plan(put)}`);
    return 'failed';
  }
  log.info(`protected ${branch} in ${nameWithOwner}: changes now need a pull request, admins included. Once CI runs, add its checks as required in the repository's branch settings.`);
  return 'protected';
}

/** The command that runs this kit: on PATH, through npx, or by its path in a clone. */
export function kitCommand({ linked, kitRoot = KIT_ROOT }) {
  if (inNpxCache(kitRoot)) return 'npx copilot-forever';
  return linked ? 'copilot-forever' : `node "${path.join(kitRoot, 'bin', 'copilot-forever.mjs')}"`;
}

export function nextSteps(repo, cfg, { cf, started = false }) {
  const names = agentNames(cfg);
  const conf = '--config .goal-loop/copilot-forever.config.json';
  const port = cfg.keepAlive?.port ?? 47801;
  // The schedule runs the kit from where it is installed, so it cannot run from the npx cache.
  const npx = cf.startsWith('npx ');
  const ka = npx ? 'copilot-forever' : cf;
  const keepAlive = started
    ? '    (done by --start: the watcher is scheduled and the standalone host is running)'
    : `${npx ? '      npm install -g copilot-forever     (the schedule needs an install that stays put)\n' : ''}`
      + `      ${ka} doctor ${conf}\n      ${ka} install ${conf}\n      ${ka} host start ${conf}`;
  return `
Next steps (in ${repo}):

 1. Write your goal in .goal-loop/GOAL.md (or paste it into the chat in step 6; ${names.orchestrator} saves it there).
 2. Check .goal-loop/config.json: the models (the reviewer must be another model family than the
    builder), gate.command (your full test command) and the caps. After changing models, run the
    setup again with --force to re-render the agents.
 3. Commit the scaffolding yourself (stage the files by name) and push it:
      git add .github/agents .github/copilot-instructions.md .goal-loop
      git commit -m "Add goal-loop agents"
      git push
 4. Protect the default branch, so every change reaches it through a pull request, the agents'
    and yours (they run as you, so only GitHub can stop a push):
      ${cf} protect --repo "${repo}"

 Then pick a mode.

 Persistent session (one live session in VS Code, kept alive by copilot-forever):
 5. Keep the session alive across VS Code restarts:
${keepAlive}
    In VS Code, add the standalone host to the chat.remoteAgentHosts user setting:
    address localhost:${port}, token from ~/.copilot-forever/token.txt.
 6. In the Agents window: new session on that host, folder ${repo}, agent "${names.orchestrator}".
    In the chat's model picker, set the effort to ${cfg.effort.orchestrator === 'inherit' ? 'the level you want' : cfg.effort.orchestrator} (the Orchestrator is the
    main session, so the per-agent effort settings do not apply to it). Send: start
 7. Read the plan it shows you. Reply APPROVE PLAN to let it file the issues and start building.

 Ralph loop (a fresh copilot -p Orchestrator run per step; no host, no trims):
 5. ${cf} loop --mode ralph --repo "${repo}" --dry-run      (see what the first run would do)
 6. ${cf} loop --mode ralph --repo "${repo}"                (the first run writes .goal-loop/PLAN.md and stops)
 7. Read .goal-loop/PLAN.md, then: ${cf} loop approve-plan --repo "${repo}"
    and run the loop again. It runs with --allow-all-tools: use a sandbox (see the README).

 Either mode: create .goal-loop/STOP to stop at the next step.
`;
}

/**
 * The whole bootstrap.
 * @param {{ repo: string, config?: string, profile?: string, dryRun?: boolean, force?: boolean, install?: boolean, link?: boolean, allowSameFamily?: boolean, effort?: boolean, settingsFile?: string, print?: boolean, start?: boolean, kitRoot?: string, log: any }} o
 */
export async function bootstrap(o) {
  const { log, dryRun = false } = o;
  const repo = path.resolve(o.repo);
  if (!exists(repo)) throw new Refusal(`${repo} does not exist; create and clone the target repository first`, 2);
  const top = await run('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { timeoutMs: 30000 });
  if (top.code !== 0) throw new Refusal(`${repo} is not a git repository (git init it, or clone it from GitHub)`, 2);
  const kitRoot = o.kitRoot ?? KIT_ROOT;
  if (o.start && inNpxCache(kitRoot)) throw new Refusal(NPX_REFUSAL, 2);

  let raw = {};
  if (o.config) {
    try { raw = JSON.parse(fs.readFileSync(path.resolve(o.config), 'utf8')); } catch (e) { throw new Refusal(`cannot read ${o.config}: ${e.message}`, 2); }
  } else if (exists(path.join(repo, '.goal-loop', 'config.json'))) {
    raw = JSON.parse(fs.readFileSync(path.join(repo, '.goal-loop', 'config.json'), 'utf8'));
    log.info('using the existing .goal-loop/config.json');
  }
  // The rigor profile: --profile, else the config's, else detected from what the repository holds.
  if (o.profile && !PROFILES.includes(o.profile)) throw new Refusal(`--profile must be one of ${PROFILES.join(', ')}`, 2);
  const asked = o.profile ?? raw.rigor?.profile ?? 'auto';
  const found = asked === 'auto' ? detectProfile(repo) : null;
  const cfg = resolveGoalLoopConfig(raw, { allowSameFamily: o.allowSameFamily, detected: found?.profile, profile: o.profile });
  if (found) cfg.rigor.detected = { reason: found.reason, ...found.signals };
  if (!o.force) refuseHalfAppliedProfile(repo, cfg, o.profile);
  log.info(`rigor: profile ${cfg.rigor.profile}, so issues start at the ${BASE_TIER[cfg.rigor.profile]} tier (${
    o.profile ? 'from --profile' : found ? `detected: ${found.reason}` : 'from the config'}). Change it with setup --profile ${PROFILES.join('|')} --force.`);

  log.info('prerequisites:');
  const missing = await checkPrerequisites(log);

  // Installed by npm (or run by npx): its dependencies are in place and there is nothing to link; the
  // command is on PATH only for a global install. A clone needs npm ci, and npm link to put it on PATH.
  const fromNpm = kitRoot.split(/[\\/]/).includes('node_modules');
  let linked = false;
  if (fromNpm) {
    const root = await run('npm', ['root', '-g'], { timeoutMs: 30000 });
    linked = root.code === 0 && samePath(path.dirname(kitRoot), root.stdout.trim());
  } else if (o.install !== false) {
    if (!exists(path.join(kitRoot, 'node_modules', '@microsoft', 'agent-host-protocol'))) {
      log.info(`${dryRun ? 'would run' : 'run'}: npm ci (in ${kitRoot})`);
      if (!dryRun) {
        const r = await run('npm', ['ci', '--no-fund', '--no-audit'], { cwd: kitRoot, timeoutMs: 600000 });
        if (r.code !== 0) throw new Error(`npm ci failed: ${(r.stderr || r.stdout).trim().slice(-500)}`);
      }
    }
    if (o.link !== false) {
      log.info(`${dryRun ? 'would run' : 'run'}: npm link (puts copilot-forever on PATH)`);
      if (!dryRun) {
        const r = await run('npm', ['link', '--no-fund', '--no-audit'], { cwd: kitRoot, timeoutMs: 300000 });
        linked = r.code === 0;
        if (!linked) log.warn(`npm link failed; use node bin/copilot-forever.mjs instead (${(r.stderr || r.stdout).trim().slice(-200)})`);
      } else linked = true;
    }
  }

  log.info(`files in ${repo}:`);
  const results = writeFiles(repo, plannedFiles(cfg, repo), log, { dryRun, force: o.force });
  if (o.effort !== false) applyEffortSettings(cfg, log, { dryRun, file: o.settingsFile, roles: effortRoles(repo, cfg, results, log) });
  if (missing.length) log.warn(`missing before the first run: ${missing.join(', ')}`);
  if (o.start) {
    // Persistent mode: schedule the watcher and start the standalone host for this repo now.
    const { loadConfig, resolveConfig } = await import('./config.mjs');
    const kaFile = path.join(repo, '.goal-loop', 'copilot-forever.config.json');
    const ka = exists(kaFile) ? loadConfig(kaFile) : resolveConfig(keepAliveConfig(cfg, repo), path.dirname(kaFile), kaFile);
    const { install } = await import('./install.mjs');
    const { startHost } = await import('./host.mjs');
    log.info('starting the keep-alive layer (--start):');
    await install(ka, log, { dryRun });
    await startHost(ka, log, { dryRun, viaService: false });
  }
  const steps = nextSteps(repo, cfg, { cf: kitCommand({ linked, kitRoot }), started: !!o.start });
  if (o.print !== false) process.stdout.write(steps);
  return { cfg, results, missing, steps };
}
