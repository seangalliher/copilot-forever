// Rigor: how much process the goal loop spends on each issue. A profile, picked once per
// repository from what is in it, sets the starting tier and the agents' settings; the
// Orchestrator raises an issue's tier on evidence (see the Rigor section of orchestrator.agent.md).
import { spawnSync } from 'node:child_process';
import { childOptions } from './proc.mjs';
import path from 'node:path';

export const PROFILES = ['app', 'service', 'system'];
export const TIERS = ['light', 'standard', 'full'];

/** The tier every issue starts at, per profile. */
export const BASE_TIER = { app: 'light', service: 'standard', system: 'full' };

/**
 * What each profile changes from the kit's defaults (goal-loop.config.example.json, which is
 * the service profile). Values in the user's own config win over these, except with setup --profile.
 */
export const PRESETS = {
  app: {
    effort: { reviewer: 'medium' },
    review: { firstRoundMinutes: 10, deltaRoundMinutes: 5 },
    buildPrompts: { maxPerRun: 1 },
  },
  service: {},
  system: {
    effort: { reviewer: 'high' },
    review: { firstRoundMinutes: 25, deltaRoundMinutes: 10 },
    buildPrompts: { maxPerRun: 6, maxBytes: 8192, minutes: 15 },
    gate: { timeoutMinutes: 120 },
  },
};

/** Every config path a preset sets, e.g. "effort.reviewer": setup --profile resets these. */
export function presetPaths() {
  const out = new Set();
  const walk = (o, pre) => { for (const [k, v] of Object.entries(o)) v && typeof v === 'object' ? walk(v, `${pre}${k}.`) : out.add(`${pre}${k}`); };
  for (const p of Object.values(PRESETS)) walk(p, '');
  return [...out];
}

/** Thresholds: a repository reaching any one of a profile's numbers gets at least that profile. */
export const THRESHOLDS = {
  system: { codeFiles: 1000, testFiles: 200, packages: 6 },
  service: { codeFiles: 100, testFiles: 25, packages: 2 },
};

const CODE = /\.(c|cc|cjs|cpp|cs|cts|go|h|hpp|java|js|jsx|kt|mjs|mts|php|py|rb|rs|scala|svelte|swift|ts|tsx|vue)$/i;
const TEST = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$|Tests?\.(cs|java|kt)$/i;
const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|setup\.py|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|[^/]+\.csproj)$/i;
// Vendored code, build output and the loop's own folder are not the project.
const VENDORED = /(^|\/)(node_modules|vendor|third_party|dist|build)\/|^\.goal-loop\//;

/** Count the signals in a list of repository paths (forward slashes). */
export function repoSignals(files) {
  const s = { codeFiles: 0, testFiles: 0, packages: 0 };
  for (const f of files) {
    if (VENDORED.test(f)) continue;
    if (MANIFEST.test(f)) s.packages++;
    if (!CODE.test(f)) continue;
    s.codeFiles++;
    if (TEST.test(f)) s.testFiles++;
  }
  return s;
}

/** The profile those signals call for, with the reason in words. */
export function profileFor(signals) {
  for (const p of ['system', 'service']) {
    const hit = Object.entries(THRESHOLDS[p]).find(([k, n]) => signals[k] >= n);
    if (hit) return { profile: p, reason: `${signals[hit[0]]} ${label(hit[0])} (${p} from ${hit[1]})` };
  }
  return { profile: 'app', reason: `a small or new repository (under ${THRESHOLDS.service.codeFiles} code files, ${THRESHOLDS.service.testFiles} test files and ${THRESHOLDS.service.packages} packages)` };
}

const label = (k) => ({ codeFiles: 'code files', testFiles: 'test files', packages: 'packages' }[k]);

/** Detect the profile from the files git tracks in repo. A repository git cannot list counts as new. */
export function detectProfile(repo) {
  let files = [];
  try {
    const r = spawnSync('git', ['-C', path.resolve(repo), 'ls-files', '-z'], childOptions({ encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (r.status === 0) files = String(r.stdout).split('\0').filter(Boolean);
  } catch { /* not a repository yet, or no commits: a new project */ }
  const signals = repoSignals(files);
  return { ...profileFor(signals), signals };
}
