import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bootstrap, configForFile, plannedFiles, resolveGoalLoopConfig } from '../src/goal-loop.mjs';
import { ROOT } from './helpers.mjs';
import { detectProfile, presetPaths, profileFor, repoSignals } from '../src/rigor.mjs';
import { logger, rm, tmpDir } from './helpers.mjs';

process.env.COPILOT_HOME ??= tmpDir('cf-copilot-home-');

function gitRepo(files = {}) {
  const d = tmpDir('cf-rigor-');
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), text);
  }
  if (Object.keys(files).length) { g('add', '-A'); g('commit', '-q', '-m', 'init'); }
  return d;
}

test('signals: code, test and package files counted; vendored and build folders skipped', () => {
  const s = repoSignals([
    'src/a.ts', 'src/b.tsx', 'src/a.test.ts', 'tests/test_x.py', 'pkg/x_test.go', 'src/FooTests.cs', 'spec/y.rb',
    'package.json', 'packages/ui/package.json', 'svc/pyproject.toml', 'app/App.csproj',
    'README.md', 'docs/guide.md', '.goal-loop/gate.mjs', '.goal-loop/screenshots.mjs', 'node_modules/z/index.js', 'vendor/lib/x.go', 'dist/bundle.js', 'build/out.js',
  ]);
  assert.deepEqual(s, { codeFiles: 7, testFiles: 5, packages: 4 });
});

test('profiles: any one threshold is enough; below all of them is an app', () => {
  assert.equal(profileFor({ codeFiles: 0, testFiles: 0, packages: 0 }).profile, 'app');
  assert.equal(profileFor({ codeFiles: 99, testFiles: 24, packages: 1 }).profile, 'app');
  assert.equal(profileFor({ codeFiles: 100, testFiles: 0, packages: 0 }).profile, 'service');
  assert.equal(profileFor({ codeFiles: 5, testFiles: 25, packages: 0 }).profile, 'service');
  assert.equal(profileFor({ codeFiles: 5, testFiles: 0, packages: 2 }).profile, 'service');
  assert.equal(profileFor({ codeFiles: 999, testFiles: 200, packages: 0 }).profile, 'system');
  assert.equal(profileFor({ codeFiles: 0, testFiles: 0, packages: 6 }).profile, 'system');
  assert.match(profileFor({ codeFiles: 1200, testFiles: 0, packages: 0 }).reason, /1200 code files \(system from 1000\)/);
});

test('detect: an empty repository and a folder git cannot list are apps; tracked files count, untracked do not', () => {
  const empty = gitRepo();
  const notGit = tmpDir('cf-rigor-plain-');
  const files = {};
  for (let i = 0; i < 30; i++) files[`test/t${i}.test.mjs`] = '';
  const tested = gitRepo(files);
  try {
    assert.equal(detectProfile(empty).profile, 'app');
    assert.equal(detectProfile(notGit).profile, 'app');
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(empty, `u${i}.js`), '');
    assert.equal(detectProfile(empty).profile, 'app', 'untracked files are not the project');
    const t = detectProfile(tested);
    assert.equal(t.profile, 'service');
    assert.deepEqual(t.signals, { codeFiles: 30, testFiles: 30, packages: 0 });
  } finally { rm(empty); rm(notGit); rm(tested); }
});

test('config: the preset sits between the defaults and your values', () => {
  assert.equal(resolveGoalLoopConfig({}).rigor.profile, 'service', 'no detection: the defaults');
  assert.equal(resolveGoalLoopConfig({}).effort.reviewer, 'high');
  const app = resolveGoalLoopConfig({}, { detected: 'app' });
  assert.equal(app.rigor.profile, 'app');
  assert.equal(app.effort.reviewer, 'medium');
  assert.equal(app.buildPrompts.maxPerRun, 1);
  assert.equal(app.effort.builder, 'high', 'the builder is never turned down');
  for (const p of ['app', 'service', 'system']) assert.equal(resolveGoalLoopConfig({ rigor: { profile: p } }).effort.deepReviewer, 'max', `${p}: risky changes keep the max review`);
  const sys = resolveGoalLoopConfig({ rigor: { profile: 'system' } }, { detected: 'app' });
  assert.equal(sys.rigor.profile, 'system', 'the config beats detection');
  assert.equal(sys.gate.timeoutMinutes, 120);
  assert.equal(sys.buildPrompts.maxBytes, 8192);
  const mine = resolveGoalLoopConfig({ rigor: { profile: 'app' }, effort: { reviewer: 'xhigh' } });
  assert.equal(mine.effort.reviewer, 'xhigh', 'your own value beats the preset');
});

test('config: --profile switches and resets every preset value; your other settings stay', () => {
  const was = { rigor: { profile: 'app' }, effort: { reviewer: 'medium' }, review: { firstRoundMinutes: 10, deltaRoundMinutes: 5 }, caps: { maxIssuesPerPlan: 5 } };
  const now = resolveGoalLoopConfig(was, { profile: 'service' });
  assert.equal(now.rigor.profile, 'service');
  assert.equal(now.effort.reviewer, 'high');
  assert.equal(now.review.firstRoundMinutes, 15);
  assert.equal(now.caps.maxIssuesPerPlan, 5);
  const down = resolveGoalLoopConfig({ rigor: { profile: 'system' }, gate: { command: 'make test', timeoutMinutes: 120 }, buildPrompts: { maxPerRun: 6, maxBytes: 8192, minutes: 15 } }, { profile: 'service' });
  assert.deepEqual([down.gate.timeoutMinutes, down.gate.command, down.buildPrompts.maxPerRun, down.buildPrompts.maxBytes], [30, 'make test', 3, 4096]);
  assert.ok(presetPaths().includes('gate.timeoutMinutes'));
  assert.ok(!presetPaths().includes('gate.command'), 'the gate command is never a preset value');
});

test('config: an unknown profile and a bad escalateBaseAfter are refused', () => {
  assert.throws(() => resolveGoalLoopConfig({ rigor: { profile: 'huge' } }), /rigor\.profile must be one of auto, app, service, system/);
  assert.throws(() => resolveGoalLoopConfig({ rigor: { escalateBaseAfter: 0 } }), /rigor\.escalateBaseAfter must be a positive integer/);
});

test('templates: the profile, the base tier, the tier table and the raises are rendered', () => {
  const files = (cfg) => Object.fromEntries(plannedFiles(cfg, '/tmp/my-app').map((f) => [f.rel, f.content]));
  const app = files(resolveGoalLoopConfig({}, { detected: 'app' }));
  const orch = app['.github/agents/orchestrator.agent.md'];
  assert.match(orch, /profile is \*\*`app`\*\*[\s\S]*starts at the \*\*light\*\* tier/);
  for (const e of ['E1 risk', 'E2 repair failed', 'E3 gate', 'E4 design', 'E5 reach']) assert.match(orch, new RegExp(`\\*\\*${e}:\\*\\*`));
  assert.match(orch, /never lower it/);
  assert.match(orch, /after 2 raises in this run \(count raise events/);
  assert.match(orch, /\*\*d\.\*\* at the full tier only/);
  assert.match(orch, /never reviewed at the light tier/);
  assert.match(orch, /Rigor sizes the work around them, never the safety/);
  assert.match(app['.github/agents/architect.agent.md'], /\*\*Rigor\*\* \(only when it should start above the profile's tier/);
  assert.match(app['.goal-loop/handoff.md'], /\*\*Rigor:\*\* profile/);
  assert.match(files(resolveGoalLoopConfig({ rigor: { profile: 'system' } }))['.github/agents/orchestrator.agent.md'], /profile is \*\*`system`\*\*[\s\S]*starts at the \*\*full\*\* tier/);
});

test('bootstrap: detects the profile, says why, writes it; a rerun keeps it; --profile switches it', async () => {
  const d = gitRepo();
  try {
    const log = logger();
    const first = await bootstrap({ repo: d, install: false, print: false, effort: false, log });
    assert.equal(first.cfg.rigor.profile, 'app');
    assert.ok(log.lines.some((l) => /rigor: profile app, so issues start at the light tier \(detected: a small or new repository/.test(l)), log.lines.join('\n'));
    const written = JSON.parse(fs.readFileSync(path.join(d, '.goal-loop', 'config.json'), 'utf8'));
    assert.equal(written.rigor.profile, 'app');
    assert.equal(written.rigor.detected.codeFiles, 0);
    assert.equal(written.effort.reviewer, undefined, 'values the profile sets are left out of the file');
    assert.equal(written.effort.builder, 'high');

    // The repository grows, but the written profile stands until you switch it.
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(d, `t${i}.test.js`), '');
    execFileSync('git', ['-C', d, 'add', '-A']);
    const again = await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    assert.equal(again.cfg.rigor.profile, 'app');
    assert.ok(again.results.find((r) => r.rel === '.goal-loop/config.json').action === 'unchanged');

    // Switching an existing repository without --force is refused, not half applied.
    await assert.rejects(bootstrap({ repo: d, profile: 'system', install: false, print: false, effort: false, log: logger() }), /would change the existing \.goal-loop\/config\.json: add --force/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, '.goal-loop', 'config.json'), 'utf8')).rigor.profile, 'app');

    const log2 = logger();
    const sw = await bootstrap({ repo: d, profile: 'service', force: true, install: false, print: false, effort: false, log: log2 });
    assert.equal(sw.cfg.rigor.profile, 'service');
    assert.equal(sw.cfg.effort.reviewer, 'high');
    assert.ok(log2.lines.some((l) => /from --profile/.test(l)));
    await assert.rejects(bootstrap({ repo: d, profile: 'big', install: false, print: false, effort: false, log: logger() }), /--profile must be one of app, service, system/);
  } finally { rm(d); }
});

test('config file: preset values are left out so a hand-edited profile applies; your overrides stay', async () => {
  const d = gitRepo();
  try {
    await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    const file = path.join(d, '.goal-loop', 'config.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.rigor.profile = 'system';
    c.effort.reviewer = 'xhigh';
    fs.writeFileSync(file, JSON.stringify(c));
    const r = await bootstrap({ repo: d, install: false, print: false, effort: false, force: true, log: logger() });
    assert.equal(r.cfg.rigor.profile, 'system');
    assert.equal(r.cfg.review.firstRoundMinutes, 25, 'the system preset applies');
    assert.equal(r.cfg.buildPrompts.maxPerRun, 6);
    assert.equal(r.cfg.effort.reviewer, 'xhigh', 'an added key overrides the profile');
    assert.match(fs.readFileSync(path.join(d, '.github', 'agents', 'orchestrator.agent.md'), 'utf8'), /profile is \*\*`system`\*\*/);
    const again = await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    assert.equal(again.results.find((x) => x.rel === '.goal-loop/config.json').action, 'unchanged');
  } finally { rm(d); }
  const svc = configForFile(resolveGoalLoopConfig({}));
  assert.equal(svc.effort.reviewer, undefined);
  assert.equal(svc.review, undefined, 'an emptied section is dropped');
  assert.equal(resolveGoalLoopConfig(svc).effort.reviewer, 'high', 'the file resolves back to the same config');
});

test('demo: its config runs the app profile it claims', () => {
  const demo = resolveGoalLoopConfig(JSON.parse(fs.readFileSync(path.join(ROOT, 'demo', 'goal-loop.config.json'), 'utf8')));
  const app = resolveGoalLoopConfig({}, { detected: 'app' });
  assert.equal(demo.rigor.profile, 'app');
  for (const k of ['effort', 'review', 'buildPrompts']) assert.deepEqual(demo[k], app[k], k);
});

test('setup never reports a profile it did not apply: --config, a same-profile override and a hand edit need --force', async () => {
  const d = gitRepo();
  const other = path.join(tmpDir('cf-rigor-cfg-'), 'c.json');
  try {
    await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    const file = path.join(d, '.goal-loop', 'config.json');
    // --profile through a --config file that already names it: the repository's file would still change.
    fs.writeFileSync(other, JSON.stringify({ rigor: { profile: 'system' } }));
    await assert.rejects(bootstrap({ repo: d, config: other, profile: 'system', install: false, print: false, effort: false, log: logger() }), /would change the existing \.goal-loop\/config\.json: add --force/);
    // --profile naming the current profile, but resetting an override.
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.effort.reviewer = 'xhigh';
    fs.writeFileSync(file, JSON.stringify(c, null, 2) + '\n');
    await assert.rejects(bootstrap({ repo: d, profile: 'app', install: false, print: false, effort: false, log: logger() }), /add --force/);
    // A hand-edited profile that the rendered agents do not have yet.
    c.rigor.profile = 'system';
    fs.writeFileSync(file, JSON.stringify(c, null, 2) + '\n');
    await assert.rejects(bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() }), /config's profile is system, but the agents in \.github\/agents were rendered for app: add --force/);
    // --profile naming the current profile with nothing to change is fine.
    delete c.effort.reviewer;
    fs.writeFileSync(file, JSON.stringify(c, null, 2) + '\n');
    await bootstrap({ repo: d, force: true, install: false, print: false, effort: false, log: logger() });
    const same = await bootstrap({ repo: d, profile: 'system', install: false, print: false, effort: false, log: logger() });
    assert.equal(same.results.find((x) => x.rel === '.goal-loop/config.json').action, 'unchanged');
  } finally { rm(d); rm(path.dirname(other)); }
});

test('setup on a repository from an earlier kit, or with --config changes, needs --force; line endings do not count', async () => {
  const d = gitRepo();
  const other = path.join(tmpDir('cf-rigor-cfg-'), 'c.json');
  try {
    await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    const file = path.join(d, '.goal-loop', 'config.json');
    const text = fs.readFileSync(file, 'utf8');
    // CRLF on disk is the same config.
    fs.writeFileSync(file, text.replace(/\n/g, '\r\n'));
    await bootstrap({ repo: d, profile: 'app', install: false, print: false, effort: false, log: logger() });
    // --config with another value, no --profile.
    fs.writeFileSync(other, JSON.stringify({ rigor: { profile: 'app' }, effort: { reviewer: 'xhigh' } }));
    await assert.rejects(bootstrap({ repo: d, config: other, install: false, print: false, effort: false, log: logger() }), /this setup would change the existing \.goal-loop\/config\.json/);
    // An earlier kit: no rigor key in the config, no Rigor section in the Orchestrator.
    const old = JSON.parse(text);
    delete old.rigor;
    fs.writeFileSync(file, JSON.stringify(old, null, 2) + '\n');
    const orch = path.join(d, '.github', 'agents', 'orchestrator.agent.md');
    fs.writeFileSync(orch, '---\nname: "Goal Orchestrator"\n---\n# Orchestrator\n');
    await assert.rejects(bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() }), /add --force/);
    const up = await bootstrap({ repo: d, force: true, install: false, print: false, effort: false, log: logger() });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rigor.profile, up.cfg.rigor.profile);
    assert.match(fs.readFileSync(orch, 'utf8'), /## Rigor/);
  } finally { rm(d); rm(path.dirname(other)); }
});

test('an Orchestrator from an earlier kit with a current config is refused without --force', async () => {
  const d = gitRepo();
  try {
    await bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() });
    fs.writeFileSync(path.join(d, '.github', 'agents', 'orchestrator.agent.md'), '---\nname: "Goal Orchestrator"\n---\n# Orchestrator\n');
    await assert.rejects(bootstrap({ repo: d, install: false, print: false, effort: false, log: logger() }), /rendered for no profile \(an earlier kit\): add --force/);
    await assert.rejects(bootstrap({ repo: d, dryRun: true, install: false, print: false, effort: false, log: logger() }), /add --force/);
  } finally { rm(d); }
});
