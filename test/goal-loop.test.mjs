import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.mjs';
import { orchestratorAgent } from '../src/ralph.mjs';
import { agentFileName, agentNames, applyEffortSettings, bootstrap, kitCommand, modelFamily, nextSteps, plannedFiles, protectDefaultBranch, render, resolveGoalLoopConfig, TEMPLATES } from '../src/goal-loop.mjs';
import { install } from '../src/install.mjs';
import { inNpxCache } from '../src/util.mjs';
import { ROOT, logger, rm, tmpDir } from './helpers.mjs';

const GATE = path.join(TEMPLATES, 'gate.mjs');
// The bootstrap writes the subagents' effort into Copilot's user settings: keep the tests away
// from the real ~/.copilot.
process.env.COPILOT_HOME = tmpDir('cf-copilot-home-');
process.on('exit', () => fs.rmSync(process.env.COPILOT_HOME, { recursive: true, force: true }));

function gitRepo() {
  const d = tmpDir('cf-gl-');
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  return { d, g };
}

/** A repo with .goal-loop/config.json whose gate command is `node t.js`, and t.js exiting `code`. */
function gateRepo(script = "console.log('3 tests passed'); process.exit(0)", timeoutMinutes = 1) {
  const r = gitRepo();
  fs.mkdirSync(path.join(r.d, '.goal-loop'), { recursive: true });
  fs.writeFileSync(path.join(r.d, '.goal-loop', 'config.json'), JSON.stringify({ gate: { command: 'node t.js', timeoutMinutes } }));
  fs.writeFileSync(path.join(r.d, '.goal-loop', '.gitignore'), 'receipts/\n');
  fs.writeFileSync(path.join(r.d, 't.js'), script);
  r.g('add', '.goal-loop/config.json', '.goal-loop/.gitignore', 't.js');
  r.g('commit', '-q', '-m', 'init');
  return r;
}

const gate = (d, ...a) => spawnSync(process.execPath, [GATE, ...a], { cwd: d, encoding: 'utf8' });
const receipt = (d, label) => JSON.parse(fs.readFileSync(path.join(d, '.goal-loop', 'receipts', `${label}.json`), 'utf8'));

// ---- gate -----------------------------------------------------------------------------------
test('gate: passes on a clean committed tree and writes a receipt bound to the commit', () => {
  const { d, g } = gateRepo();
  try {
    const r = gate(d, '--label', 'batch-1');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rc = receipt(d, 'batch-1');
    assert.equal(rc.result, 'pass');
    assert.equal(rc.commit, g('rev-parse', 'HEAD').trim());
    assert.equal(rc.tree, g('rev-parse', 'HEAD^{tree}').trim());
    assert.equal(rc.command, 'node t.js');
    assert.equal(rc.tests, '3 tests passed');
    assert.match(rc.outputSha256, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(d, rc.log)));
    assert.equal(gate(d, '--verify', 'batch-1').status, 0);
  } finally { rm(d); }
});

test('gate: refuses a dirty index, unstaged changes and untracked files', () => {
  const { d, g } = gateRepo();
  try {
    fs.writeFileSync(path.join(d, 'new.js'), '1');
    let r = gate(d, '--label', 'x');
    assert.equal(r.status, 3);
    assert.match(r.stderr, /refusing: the tree differs from HEAD/);
    assert.equal(gate(d, '--label', 'x', '--allow-untracked').status, 0, 'untracked allowed only on request');
    g('add', 'new.js');
    r = gate(d, '--label', 'x');
    assert.equal(r.status, 3, 'staged change refused');
    g('reset', '-q');
    fs.rmSync(path.join(d, 'new.js'));
    fs.appendFileSync(path.join(d, 't.js'), '\n');
    assert.equal(gate(d, '--label', 'x').status, 3, 'unstaged change refused');
  } finally { rm(d); }
});

test('gate: a failing test command fails the gate and the receipt says so', () => {
  const { d } = gateRepo("console.error('1 failed'); process.exit(7)");
  try {
    const r = gate(d, '--label', 'red');
    assert.equal(r.status, 1);
    const rc = receipt(d, 'red');
    assert.equal(rc.result, 'fail');
    assert.equal(rc.exitCode, 7);
    assert.match(rc.tail, /1 failed/);
    assert.equal(gate(d, '--verify', 'red').status, 4);
  } finally { rm(d); }
});

test('gate: a hung test command is stopped at the timeout, with everything it started', () => {
  // The command starts a child that keeps the output open and never exits, then hangs itself.
  const { d } = gateRepo(`const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
require('fs').writeFileSync('.goal-loop/receipts/child.pid', String(c.pid));
console.log('started');
setInterval(() => {}, 1000);`, 0.05);
  try {
    const t0 = Date.now();
    const r = gate(d, '--label', 'hung');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(Date.now() - t0 < 30000, 'the gate finished soon after its 3 s timeout');
    const rc = receipt(d, 'hung');
    assert.equal(rc.result, 'fail');
    assert.match(rc.notes.join(';'), /timed out after 0\.05 min/);
    const pid = Number(fs.readFileSync(path.join(d, '.goal-loop', 'receipts', 'child.pid'), 'utf8'));
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try { process.kill(pid, 0); spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 250)']); } catch { alive = false; }
    }
    assert.equal(alive, false, 'the child the command started was stopped too');
  } finally { rm(d); }
});

test('gate: a test command that changes tracked files fails', () => {
  const { d } = gateRepo("require('fs').appendFileSync('t.js', '//x'); process.exit(0)");
  try {
    assert.equal(gate(d, '--label', 'mut').status, 1);
    assert.match(receipt(d, 'mut').notes.join(' '), /changed the tree/);
  } finally { rm(d); }
});

test('gate --verify fails after a new commit, a dirty tree or a changed command', () => {
  const { d, g } = gateRepo();
  try {
    assert.equal(gate(d, '--label', 'b').status, 0);
    fs.appendFileSync(path.join(d, 't.js'), '\n');
    let v = gate(d, '--verify', 'b');
    assert.equal(v.status, 4);
    assert.match(v.stderr, /not clean/);
    g('commit', '-q', '-am', 'more');
    v = gate(d, '--verify', 'b');
    assert.equal(v.status, 4);
    assert.match(v.stderr, /receipt is for/);
    assert.equal(gate(d, '--verify', 'missing').status, 4);
    assert.equal(gate(d, '--label', 'b').status, 0, 'rerun is allowed');
    assert.ok(fs.readdirSync(path.join(d, '.goal-loop', 'receipts')).some((n) => /^b\.prev-.*\.json$/.test(n)), 'previous receipt kept');
  } finally { rm(d); }
});

test('gate --verify --base fails when the base moved on since the gated commit', () => {
  const { d, g } = gateRepo();
  try {
    g('branch', 'base-old');
    assert.equal(gate(d, '--label', 'b').status, 0);
    let v = gate(d, '--verify', 'b', '--base', 'base-old');
    assert.equal(v.status, 0, v.stdout + v.stderr);
    // The default branch moves on: a commit HEAD does not contain.
    g('checkout', '-q', '-b', 'base-new');
    fs.writeFileSync(path.join(d, 'other.txt'), 'x');
    g('add', 'other.txt');
    g('commit', '-q', '-m', 'moved');
    g('checkout', '-q', 'main');
    v = gate(d, '--verify', 'b', '--base', 'base-new');
    assert.equal(v.status, 4);
    assert.match(v.stderr, /the base moved: base-new/);
    assert.equal(gate(d, '--verify', 'b', '--base', 'no-such-ref').status, 2);
    assert.equal(gate(d, '--verify', 'b', '--base').status, 2, 'a missing ref is a usage error');
    // Merging the moved base in makes a new commit, so the old receipt no longer matches HEAD.
    g('merge', '-q', '--no-edit', 'base-new');
    v = gate(d, '--verify', 'b', '--base', 'base-new');
    assert.equal(v.status, 4);
    assert.match(v.stderr, /receipt is for/);
  } finally { rm(d); }
});

test('gate: dry-run, no commit, bad label, missing command', () => {
  const { d } = gateRepo();
  try {
    const r = gate(d, '--label', 'dry', '--dry-run');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /would run `node t.js`/);
    assert.ok(!fs.existsSync(path.join(d, '.goal-loop', 'receipts', 'dry.json')));
    assert.equal(gate(d, '--label', '../x').status, 2);
    fs.writeFileSync(path.join(d, 'other.json'), '{"gate":{}}');
    assert.equal(gate(d, '--label', 'x', '--config', 'other.json').status, 2);
  } finally { rm(d); }
  const e = gitRepo();
  try {
    fs.mkdirSync(path.join(e.d, '.goal-loop'));
    fs.writeFileSync(path.join(e.d, '.goal-loop', 'config.json'), '{"gate":{"command":"node -v"}}');
    const r = gate(e.d, '--label', 'x');
    assert.equal(r.status, 3);
    assert.match(r.stderr, /no commit/);
  } finally { rm(e.d); }
});

test('gate: the receipt records host evidence, and no trend until three earlier passing runs', () => {
  const { d } = gateRepo();
  try {
    assert.equal(gate(d, '--label', 'h').status, 0);
    const rc = receipt(d, 'h');
    assert.equal(rc.workers, null, 'no worker count without gate.workers');
    assert.equal(rc.commandRun, undefined, 'commandRun only when it differs from command');
    assert.equal(rc.host.platform, process.platform);
    assert.ok(rc.host.totalMemMB > 0 && rc.host.cpus > 0);
    for (const s of [rc.host.start, rc.host.end]) {
      assert.ok(s.availableMemMB > 0);
      if (process.platform === 'win32') {
        assert.ok(s.commitPercent > 0 && s.commitPercent <= 100, `commit charge should be read on Windows: ${s.commitPercent}`);
      } else if (process.platform === 'linux') {
        // Linux overcommits by default, so the commit charge can be above 100%.
        assert.ok(Number.isFinite(s.commitPercent) && s.commitPercent > 0, `commit charge should be read on Linux: ${s.commitPercent}`);
      } else {
        assert.equal(s.commitPercent, null);
      }
    }
    assert.ok(rc.host.minAvailableMemMB <= rc.host.start.availableMemMB);
    assert.equal(rc.trend, null);
    assert.ok(Array.isArray(rc.warnings));
    // Two earlier passing runs are still not enough for a trend.
    assert.equal(gate(d, '--label', 'h2').status, 0);
    assert.equal(receipt(d, 'h2').trend, null, 'one earlier run: no trend');
    assert.equal(gate(d, '--label', 'h3').status, 0);
    assert.equal(receipt(d, 'h3').trend, null, 'two earlier runs: no trend');
  } finally { rm(d); }
});

test('gate: gate.workers sizes the worker count, passes it as {workers} and GATE_WORKERS, and warns when it falls', () => {
  const { d, g } = gateRepo("console.log(`argv=${process.argv[2]} env=${process.env.GATE_WORKERS}`); console.log('3 tests passed')");
  try {
    const cfgFile = path.join(d, '.goal-loop', 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ gate: { command: 'node t.js {workers}', timeoutMinutes: 1, workers: { max: 3, memoryPerWorkerMB: 1, reserveMB: 0 } } }));
    g('add', '.goal-loop/config.json');
    g('commit', '-q', '-m', 'workers');
    // Three earlier passing runs of the same command that had 8 workers.
    const dir = path.join(d, '.goal-loop', 'receipts');
    fs.mkdirSync(dir, { recursive: true });
    for (const i of [1, 2, 3]) {
      fs.writeFileSync(path.join(dir, `old-${i}.json`), JSON.stringify({ result: 'pass', command: 'node t.js {workers}', durationSeconds: 100, workers: 8, finishedAt: `2026-01-0${i}T00:00:00.000Z` }));
    }
    const r = gate(d, '--label', 'w');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rc = receipt(d, 'w');
    assert.equal(rc.workers, 3);
    assert.equal(rc.command, 'node t.js {workers}');
    assert.equal(rc.commandRun, 'node t.js 3');
    assert.match(fs.readFileSync(path.join(d, rc.log), 'utf8'), /argv=3 env=3/);
    assert.deepEqual({ runs: rc.trend.runs, medianSeconds: rc.trend.medianSeconds, medianWorkers: rc.trend.medianWorkers }, { runs: 3, medianSeconds: 100, medianWorkers: 8 });
    assert.ok(rc.warnings.some((w) => /fewer workers than usual: 3 against a median of 8/.test(w)), rc.warnings.join('\n'));
    assert.match(r.stdout, /gate: warning: fewer workers/);
    assert.equal(gate(d, '--verify', 'w').status, 0, 'verify compares the configured command, not the expanded one');
    // Too little memory for even one worker's share: the count falls to 1 (macOS always uses max).
    fs.writeFileSync(cfgFile, JSON.stringify({ gate: { command: 'node t.js {workers}', timeoutMinutes: 1, workers: { max: 3, memoryPerWorkerMB: 1000000000, reserveMB: 0 } } }));
    g('add', '.goal-loop/config.json');
    g('commit', '-q', '-m', 'huge per-worker memory');
    assert.equal(gate(d, '--label', 'w1').status, 0);
    const expected = process.platform === 'darwin' ? 3 : 1;
    assert.equal(receipt(d, 'w1').workers, expected);
    assert.equal(receipt(d, 'w1').commandRun, `node t.js ${expected}`);
  } finally { rm(d); }
});

test('gate: a bad gate.workers, or {workers} without it, is a config error', () => {
  const { d } = gateRepo();
  try {
    const cfgFile = path.join(d, 'other.json');
    for (const workers of [{ max: 0 }, [], 4]) {
      fs.writeFileSync(cfgFile, JSON.stringify({ gate: { command: 'node t.js', workers } }));
      assert.equal(gate(d, '--label', 'x', '--config', 'other.json').status, 2, JSON.stringify(workers));
    }
    fs.writeFileSync(cfgFile, JSON.stringify({ gate: { command: 'node t.js {workers}' } }));
    const r = gate(d, '--label', 'x', '--config', 'other.json');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /gate.workers is not set/);
  } finally { rm(d); }
  assert.throws(() => resolveGoalLoopConfig({ gate: { command: 'npm test', workers: { memoryPerWorkerMB: -1 } } }), /gate.workers/);
  assert.throws(() => resolveGoalLoopConfig({ gate: { command: 'npm test', workers: [] } }), /gate.workers/);
  assert.throws(() => resolveGoalLoopConfig({ gate: { command: 'npm test -- -j {workers}' } }), /gate.workers must be set/);
  assert.doesNotThrow(() => resolveGoalLoopConfig({ gate: { command: 'npm test -- -j {workers}', workers: { max: 8 } } }));
});

// ---- config and templates -------------------------------------------------------------------
test('model families', () => {
  assert.equal(modelFamily('claude-sonnet-5.5'), 'anthropic');
  assert.equal(modelFamily('gpt-6.1-sol'), 'openai');
  assert.equal(modelFamily('o4-mini'), 'openai');
  assert.equal(modelFamily('gemini-3-pro'), 'google');
  assert.equal(modelFamily('mistral-large'), 'mistral');
});

test('config: the reviewer must be another model family than the builder', () => {
  assert.throws(() => resolveGoalLoopConfig({ models: { reviewer: 'claude-opus-5.5' } }), /same model family/);
  assert.doesNotThrow(() => resolveGoalLoopConfig({ models: { reviewer: 'claude-opus-5.5', reviewerFallback: '' } }, { allowSameFamily: true }));
  assert.throws(() => resolveGoalLoopConfig({ github: { mergePolicy: 'auto' } }), /mergePolicy/);
  assert.throws(() => resolveGoalLoopConfig({ caps: { maxBatchSize: 5 } }), /maxBatchSize/);
  assert.throws(() => resolveGoalLoopConfig({ gate: { command: '' } }), /gate.command/);
});

test('render: unknown placeholders are an error', () => {
  assert.equal(render('a {{x.y}} b', { x: { y: 1 } }), 'a 1 b');
  assert.throws(() => render('{{nope}}', {}), /no value/);
});

test('templates: every placeholder renders and frontmatter carries the configured models', () => {
  const cfg = resolveGoalLoopConfig({ models: { builder: 'builder-model-x', reviewer: 'gpt-review', orchestrator: 'orch-y', architect: 'arch-z' } });
  const files = plannedFiles(cfg, '/tmp/my-app');
  for (const f of files) assert.ok(!/\{\{/.test(f.content), `${f.rel} has an unrendered placeholder`);
  const byName = Object.fromEntries(files.map((f) => [f.rel, f.content]));
  assert.match(byName['.github/agents/orchestrator.agent.md'], /^---\nname: "Goal Orchestrator"\n[\s\S]*model: "orch-y"/);
  assert.match(byName['.github/agents/builder.agent.md'], /^---\nname: "Goal Builder"\n/);
  assert.match(byName['.github/agents/diff-reviewer.agent.md'], /^---\nname: "Goal Diff Reviewer"\n/);
  assert.match(byName['.github/agents/orchestrator.agent.md'], /Builder is `Goal Builder`/, 'the Orchestrator delegates by the prefixed names');
  assert.match(byName['.github/agents/builder.agent.md'], /model: "builder-model-x"/);
  assert.match(byName['.github/agents/diff-reviewer.agent.md'], /model: "gpt-review"/);
  const deep = byName['.github/agents/deep-reviewer.agent.md'];
  assert.match(deep, /^---\nname: "Goal Deep Reviewer"\n[\s\S]*model: "gpt-review"/, 'the deep reviewer is the same model under its own name');
  assert.match(deep, /deep reviewer, run at a higher reasoning effort for round 1 of a risky change/);
  assert.match(byName['.github/agents/diff-reviewer.agent.md'], /everyday reviewer: round 1 of an ordinary change, and every delta round/);
  for (const r of [deep, byName['.github/agents/diff-reviewer.agent.md']]) {
    assert.match(r, /about 15 minutes[\s\S]*only the repair diff[\s\S]*about 8 minutes/, 'round budgets rendered');
    assert.match(r, /\*\*Blocker\*\*[\s\S]*\*\*Follow-up\*\*/, 'findings are sorted');
    assert.match(r, /Sort by \*\*reach\*\*, not by what the issue mentions/, 'findings are sorted by reach');
    assert.match(r, /is a blocker even if the issue's acceptance criteria do not name it/);
    assert.match(r, /## Acceptance review \(once, at the end of a run\)[\s\S]*Budget: about 30 minutes\./, 'acceptance review rendered, twice the round-1 budget');
    assert.match(r, /This replaces the round-1 inputs and checklist/);
    assert.match(r, /where the code already has a guard or a helper/i);
  }
  assert.match(byName['.github/agents/architect.agent.md'], /model: "arch-z"/);
  const orch = byName['.github/agents/orchestrator.agent.md'];
  assert.match(orch, /APPROVE PLAN/);
  assert.match(orch, /\.goal-loop\/STOP/);
  assert.match(orch, /Never enable auto-merge/);
  assert.match(orch, /Long-running session: log trims at safe points/, 'safe-point rule embedded');
  assert.match(orch, /\.goal-loop\/trim-request\.json/);
  assert.match(orch, /Only blockers start a repair round/, 'follow-ups do not use up review rounds');
  assert.match(orch, /Move such a finding to the blockers/, 'the Orchestrator checks the sorting');
  assert.match(orch, /run the \*\*acceptance review\*\*, once per plan[\s\S]*If the cap is full, file nothing/, 'one acceptance review per run');
  assert.match(orch, /a budget of about 30 minutes/);
  assert.match(orch, /Only the review line: the review ran and its findings are in the record; go to step 3, and do not run it again/, 'a resumed session files from the record');
  assert.match(orch, /come back here when its PR is merged/);
  assert.match(orch, /Deep Reviewer is `Goal Deep Reviewer`/);
  assert.match(orch, /git diff <previous tree> <new tree>/, 'delta rounds get only the repair diff');
  assert.match(orch, /no single command longer than 10 minutes/);
  assert.match(byName['.github/copilot-instructions.md'], /## Commands: every one has a time limit/);
  assert.match(byName['.github/agents/builder.agent.md'], /make the claim smaller or delete it/, 'repairs shrink claims');
  assert.ok(!/tools:/.test(orch.split('---')[1]), 'orchestrator keeps all tools (it delegates)');
  assert.ok(!/\bedit\b/.test(byName['.github/agents/diff-reviewer.agent.md'].split('---')[1]), 'reviewer cannot edit');
});

test('agents: the name prefix and effort levels are validated; an empty prefix gives plain names', () => {
  assert.deepEqual(agentNames(resolveGoalLoopConfig({})), { orchestrator: 'Goal Orchestrator', architect: 'Goal Architect', builder: 'Goal Builder', reviewer: 'Goal Diff Reviewer', deepReviewer: 'Goal Deep Reviewer' });
  assert.throws(() => resolveGoalLoopConfig({ review: { deltaRoundMinutes: 0 } }), /review\.deltaRoundMinutes/);
  assert.throws(() => resolveGoalLoopConfig({ commands: { timeoutMinutes: 'soon' } }), /commands\.timeoutMinutes/);
  const d = resolveGoalLoopConfig({});
  assert.deepEqual([d.effort.reviewer, d.effort.deepReviewer], ['high', 'max'], 'everyday review at high, risky changes at max');
  assert.equal(agentNames(resolveGoalLoopConfig({ agents: { namePrefix: '' } })).builder, 'Builder');
  assert.throws(() => resolveGoalLoopConfig({ effort: { builder: 'extreme' } }), /effort\.builder must be one of/);
  assert.throws(() => resolveGoalLoopConfig({ agents: { namePrefix: 'a"b' } }), /agents\.namePrefix/);
  assert.equal(resolveGoalLoopConfig({ effort: { reviewer: 'inherit' } }).effort.reviewer, 'inherit');
});

test('effort: written to Copilot settings for the subagents only, keeping other settings and agents', () => {
  const d = tmpDir('cf-effort-');
  const file = path.join(d, 'settings.json');
  try {
    fs.writeFileSync(file, '// comment line\n{ "logLevel": "all", "subagents": { "agents": { "Builder": { "effortLevel": "max" } } } }\n');
    const cfg = resolveGoalLoopConfig({ effort: { builder: 'medium' } });
    assert.ok(applyEffortSettings(cfg, logger(), { file }).changed);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s.logLevel, 'all');
    assert.equal(s.subagents.agents.Builder.effortLevel, 'max', 'an agent the kit does not own is untouched');
    assert.equal(s.subagents.agents['Goal Builder'].effortLevel, 'medium');
    assert.equal(s.subagents.agents['Goal Architect'].effortLevel, 'high');
    assert.equal(s.subagents.agents['Goal Diff Reviewer'].effortLevel, 'high');
    assert.equal(s.subagents.agents['Goal Deep Reviewer'].effortLevel, 'max');
    assert.ok(!('Goal Orchestrator' in s.subagents.agents), 'the main session is set in the picker, not here');
    assert.match(fs.readFileSync(`${file}.bak-copilot-forever`, 'utf8'), /comment line/, 'previous file kept');
    assert.equal(applyEffortSettings(cfg, logger(), { file }).changed, false, 'a rerun changes nothing');
    applyEffortSettings(resolveGoalLoopConfig({ effort: { builder: 'low' } }), logger(), { file });
    assert.match(fs.readFileSync(`${file}.bak-copilot-forever`, 'utf8'), /comment line/, 'a second change keeps the original backup');
    applyEffortSettings(resolveGoalLoopConfig({ effort: { builder: 'inherit' } }), logger(), { file });
    assert.ok(!('Goal Builder' in JSON.parse(fs.readFileSync(file, 'utf8')).subagents.agents), 'inherit removes the entry');
    const before = fs.readFileSync(file, 'utf8');
    applyEffortSettings(resolveGoalLoopConfig({ effort: { builder: 'low' } }), logger(), { file, dryRun: true });
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'dry run writes nothing');
    fs.writeFileSync(file, '{ not json');
    assert.equal(applyEffortSettings(cfg, logger(), { file }).changed, false, 'an unreadable file is left alone');
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
    for (const odd of ['{ "subagents": "oops" }', '{ "subagents": { "agents": [] } }']) {
      fs.writeFileSync(file, odd);
      assert.equal(applyEffortSettings(cfg, logger(), { file }).changed, false, `left alone: ${odd}`);
      assert.equal(fs.readFileSync(file, 'utf8'), odd);
    }
  } finally { rm(d); }
});

test('upgrade: a config from before the name prefix, and agent files kept with the old names', async () => {
  const { d } = gitRepo();
  const home = process.env.COPILOT_HOME;
  const settings = path.join(home, 'settings.json');
  try {
    // The old default ralph.agent is dropped, so Ralph mode asks for the agent that is rendered.
    const old = resolveGoalLoopConfig({ ralph: { agent: 'Orchestrator' } });
    assert.equal(old.ralph.agent, null);
    assert.equal(resolveGoalLoopConfig({ ralph: { agent: 'My Orchestrator' } }).ralph.agent, 'My Orchestrator', 'a name set on purpose is kept');
    // An agent file kept with its old name (rerun without --force) gets no effort entry, and a warning.
    await bootstrap({ repo: d, install: false, print: false, log: logger() });
    const builder = path.join(d, '.github', 'agents', 'builder.agent.md');
    fs.writeFileSync(builder, fs.readFileSync(builder, 'utf8').replace('name: "Goal Builder"', 'name: "Builder"'));
    fs.rmSync(settings, { force: true });
    const log = logger();
    await bootstrap({ repo: d, install: false, print: false, log });
    const agents = JSON.parse(fs.readFileSync(settings, 'utf8')).subagents.agents;
    assert.ok(!('Goal Builder' in agents) && !('Builder' in agents), 'no setting for a name the repo does not have');
    assert.equal(agents['Goal Architect'].effortLevel, 'high');
    assert.ok(log.lines.some((l) => /builder\.agent\.md is named "Builder", not "Goal Builder".*--force/.test(l)), log.lines.join('\n'));
    // Ralph asks for the Orchestrator by the name its file has: the new name after a render,
    // the old one while an older file is kept (a rerun without --force).
    const orch = path.join(d, '.github', 'agents', 'orchestrator.agent.md');
    assert.equal(orchestratorAgent(old, d), 'Goal Orchestrator');
    fs.writeFileSync(orch, fs.readFileSync(orch, 'utf8').replace('name: "Goal Orchestrator"', 'name: "Orchestrator"').replace(/\n/g, '\r\n'));
    assert.equal(orchestratorAgent(old, d), 'Orchestrator', 'kept file, CRLF line endings');
    fs.writeFileSync(orch, '\uFEFF' + fs.readFileSync(orch, 'utf8'));
    assert.equal(orchestratorAgent(old, d), 'Orchestrator', 'kept file saved with a byte-order mark');
    assert.equal(orchestratorAgent(resolveGoalLoopConfig({ ralph: { agent: 'My Orchestrator' } }), d), 'My Orchestrator');
    assert.equal(orchestratorAgent(old, path.join(d, 'nowhere')), 'Goal Orchestrator', 'no file: the configured name');
    // Only the frontmatter counts.
    const body = path.join(d, 'body-only.agent.md');
    fs.writeFileSync(body, '---\ndescription: "x"\n---\nname: "Goal Builder"\n');
    assert.equal(agentFileName(body), null);
  } finally { rm(d); fs.rmSync(settings, { force: true }); }
});

// ---- bootstrap ------------------------------------------------------------------------------
test('bootstrap: dry run writes nothing; a real run renders everything; a rerun skips', async () => {
  const { d } = gitRepo();
  try {
    const log = logger();
    const dry = await bootstrap({ repo: d, dryRun: true, install: false, print: false, log });
    assert.ok(dry.results.every((r) => r.action === 'create'));
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.git'), [], 'dry run wrote nothing');
    assert.match(dry.steps, /APPROVE PLAN/);

    const real = await bootstrap({ repo: d, install: false, print: false, log: logger() });
    for (const r of real.results) assert.ok(fs.existsSync(path.join(d, r.rel)), r.rel);
    // The generated copilot-forever config loads, and resolves to this repo.
    const kc = resolveConfig(JSON.parse(fs.readFileSync(path.join(d, '.goal-loop', 'copilot-forever.config.json'), 'utf8')), path.join(d, '.goal-loop'));
    assert.equal(kc.repoFolder, path.resolve(d));
    assert.equal(kc.files.request, path.join(d, '.goal-loop', 'trim-request.json'));
    assert.equal(kc.agentFile, path.join(d, '.github', 'agents', 'orchestrator.agent.md'));
    // The goal-loop gate works from the rendered config once committed.
    assert.match(fs.readFileSync(path.join(d, '.goal-loop', '.gitignore'), 'utf8'), /handoff\.md/);

    fs.writeFileSync(path.join(d, '.goal-loop', 'GOAL.md'), 'my goal');
    const again = await bootstrap({ repo: d, install: false, print: false, log: logger() });
    assert.ok(again.results.every((r) => r.action === 'unchanged' || r.action === 'keep'), JSON.stringify(again.results));
    fs.appendFileSync(path.join(d, '.github', 'agents', 'builder.agent.md'), 'local edit');
    assert.equal((await bootstrap({ repo: d, install: false, print: false, log: logger() })).results.find((r) => r.rel === '.github/agents/builder.agent.md').action, 'skip');
    const forced = await bootstrap({ repo: d, install: false, force: true, print: false, log: logger() });
    assert.equal(forced.results.find((r) => r.rel === '.goal-loop/GOAL.md').action, 'keep');
    assert.equal(fs.readFileSync(path.join(d, '.goal-loop', 'GOAL.md'), 'utf8'), 'my goal', 'GOAL.md never overwritten');
    assert.equal(forced.results.find((r) => r.rel === '.github/agents/builder.agent.md').action, 'overwrite');
  } finally { rm(d); }
});

test('bootstrap: an existing copilot-instructions.md is kept and the standing orders go beside it', async () => {
  const { d } = gitRepo();
  try {
    fs.mkdirSync(path.join(d, '.github'));
    fs.writeFileSync(path.join(d, '.github', 'copilot-instructions.md'), 'project rules');
    const r = await bootstrap({ repo: d, install: false, print: false, log: logger() });
    assert.equal(fs.readFileSync(path.join(d, '.github', 'copilot-instructions.md'), 'utf8'), 'project rules');
    assert.ok(r.results.some((x) => x.rel === '.goal-loop/copilot-instructions.goal-loop.md' && x.action === 'create'));
  } finally { rm(d); }
});

test('bootstrap: refuses a folder that is not a git repository, and a same-family reviewer', async () => {
  const d = tmpDir('cf-gl-');
  try {
    await assert.rejects(bootstrap({ repo: d, install: false, print: false, log: logger() }), /not a git repository/);
  } finally { rm(d); }
  const { d: g } = gitRepo();
  try {
    const cfg = path.join(g, 'gl.json');
    fs.writeFileSync(cfg, JSON.stringify({ models: { builder: 'gpt-6.1-sol', reviewer: 'gpt-6-luna' } }));
    await assert.rejects(bootstrap({ repo: g, config: cfg, install: false, print: false, log: logger() }), /same model family/);
  } finally { rm(g); }
});

test('bootstrap.mjs --dry-run from the command line', () => {
  const { d } = gitRepo();
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bootstrap.mjs'), '--repo', d, '--dry-run', '--no-install'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /would create\s+\.github\/agents\/orchestrator\.agent\.md/);
    assert.match(r.stdout, /Next steps/);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.git'), []);
  } finally { rm(d); }
});

// ---- vocabulary -----------------------------------------------------------------------------
test('no project-specific vocabulary in the kit, the templates or the demo', () => {
  const banned = [/probos/i, /\bcaptain\b/i, /\bcrew\b/i, /starship/i, /\bnooplex\b/i, /\b(AD|BF)-\d+/, /claude[_-]architect/i, /\bvessel\b/i, /\bwarp\b/i];
  const claudeCode = /claude code/i; // the loop runs entirely in GitHub Copilot
  const skip = new Set(['node_modules', '.git', 'package-lock.json']);
  const self = path.join('test', 'goal-loop.test.mjs');
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const rel = path.relative(ROOT, p);
      if (rel === self || !/\.(md|mjs|js|json|yml|jsonl)$/.test(e.name)) continue;
      const text = fs.readFileSync(p, 'utf8');
      for (const b of banned) if (b.test(text)) hits.push(`${rel}: ${b}`);
      if ((rel.startsWith('templates') || rel.startsWith('demo')) && claudeCode.test(text)) hits.push(`${rel}: ${claudeCode}`);
    }
  };
  walk(ROOT);
  assert.deepEqual(hits, []);
});

test('bootstrap --start --dry-run shows the schedule and host start, and changes nothing', async () => {
  const { d } = gitRepo();
  try {
    const log = logger();
    const r = await bootstrap({ repo: d, dryRun: true, install: false, start: true, print: false, log });
    const text = log.lines.join('\n');
    assert.match(text, /starting the keep-alive layer/);
    assert.match(text, /would (run|write)/);
    assert.match(text, /would (run \(clean env|start the host)|already listening/);
    assert.match(r.steps, /done by --start/);
    assert.match(r.steps, /loop --mode ralph/);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.git'), []);
  } finally { rm(d); }
});

// ---- npm install, setup and protect ------------------------------------------------------------

const FAKE_GH = path.join(ROOT, 'test', 'fake-gh.mjs');

/** Run protectDefaultBranch against the fake gh with this state; returns the result, the log and the state after. */
async function protect(state, o = {}) {
  const d = tmpDir('cf-protect-');
  try {
    const file = path.join(d, 'gh-state.json');
    fs.writeFileSync(file, JSON.stringify(state));
    const log = logger();
    const r = await protectDefaultBranch(d, log, { gh: [process.execPath, FAKE_GH, '--state', file], ...o });
    return { r, text: log.lines.join('\n'), after: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } finally { rm(d); }
}

test('protect: an unprotected default branch gets a pull-request rule that binds admins', async () => {
  const { r, text, after } = await protect({ repo: 'me/app', branch: 'main' });
  assert.equal(r, 'protected');
  assert.equal(after.put.path, 'repos/me/app/branches/main/protection');
  assert.deepEqual(after.put.body, { required_status_checks: null, enforce_admins: true, required_pull_request_reviews: { required_approving_review_count: 0 }, restrictions: null });
  assert.match(text, /protected main in me\/app/);
});

test('protect: existing protection is kept; a dry run changes nothing', async () => {
  const kept = await protect({ repo: 'me/app', branch: 'main', protected: true });
  assert.equal(kept.r, 'exists');
  assert.equal(kept.after.put, undefined);
  const dry = await protect({ repo: 'me/app', branch: 'main' }, { dryRun: true });
  assert.equal(dry.r, 'would');
  assert.equal(dry.after.put, undefined);
});

test('protect: no remote, no default branch, an unreadable rule and a plan without protection all fail with a reason', async () => {
  const none = await protect({});
  assert.equal(none.r, 'failed');
  assert.match(none.text, /no GitHub repository found.*no git remotes found/);
  const empty = await protect({ repo: 'me/app' });
  assert.equal(empty.r, 'failed');
  assert.match(empty.text, /no default branch yet/);
  const unreadable = await protect({ repo: 'me/app', branch: 'main', readError: 'Not Found' });
  assert.equal(unreadable.r, 'failed');
  assert.equal(unreadable.after.put, undefined);
  assert.match(unreadable.text, /cannot read the protection of main.*Not Found/);
  const paid = await protect({ repo: 'me/app', branch: 'main', putError: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' });
  assert.equal(paid.r, 'failed');
  assert.match(paid.text, /paid plans; a public repository has it free/);
});

test('npm installs: the kit command, the next steps and the npx cache', async () => {
  const npxRoot = path.join(path.sep, 'cache', '_npx', 'abc', 'node_modules', 'copilot-forever');
  assert.equal(inNpxCache(npxRoot), true);
  assert.equal(inNpxCache(ROOT), false);
  assert.equal(kitCommand({ linked: true }), 'copilot-forever');
  assert.match(kitCommand({ linked: false }), /^node ".*copilot-forever\.mjs"$/);
  assert.equal(kitCommand({ linked: true, kitRoot: npxRoot }), 'npx copilot-forever');
  const cfg = resolveGoalLoopConfig({});
  const viaNpx = nextSteps('/r', cfg, { cf: 'npx copilot-forever' });
  assert.match(viaNpx, /npx copilot-forever protect --repo "\/r"/);
  assert.match(viaNpx, /npm install -g copilot-forever/);
  assert.match(viaNpx, /^ {6}copilot-forever install --config/m);
  assert.doesNotMatch(viaNpx, /npx copilot-forever install/);
  assert.doesNotMatch(nextSteps('/r', cfg, { cf: 'copilot-forever' }), /npm install -g/);
  const dir = tmpDir('cf-npx-');
  try {
    await assert.rejects(install({ configFile: path.join(dir, 'c.json') }, logger(), { dryRun: true, bin: path.join(npxRoot, 'bin', 'copilot-forever.mjs') }), /npx cache.*npm install -g copilot-forever/);
  } finally { rm(dir); }
});

test('setup from the command line: defaults to this folder and takes goal-loop options', () => {
  const { d } = gitRepo();
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'copilot-forever.mjs'), 'setup', '--dry-run', '--no-install', '--no-effort'], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /setup: .*would create .*orchestrator\.agent\.md/s);
    assert.match(r.stdout, /protect --repo/);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.git'), []);
  } finally { rm(d); }
});

test('protect: a plan without protection is explained when reading the rule fails too', async () => {
  const r = await protect({ repo: 'me/private', branch: 'main', readError: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' });
  assert.equal(r.r, 'failed');
  assert.match(r.text, /paid plans/);
});

test('bootstrap from an npm install: no npm ci or link, and the printed command matches the install', async () => {
  const { d } = gitRepo();
  try {
    const local = path.join(d, 'project', 'node_modules', 'copilot-forever');
    const log = logger();
    const r = await bootstrap({ repo: d, dryRun: true, kitRoot: local, effort: false, print: false, log });
    assert.doesNotMatch(log.lines.join('\n'), /npm (ci|link)/);
    // Not a global install, so the command is not on PATH: the steps name the file.
    assert.ok(r.steps.includes(`node "${path.join(local, 'bin', 'copilot-forever.mjs')}" protect`), r.steps);
    const npx = path.join(d, '_npx', 'abc', 'node_modules', 'copilot-forever');
    assert.match((await bootstrap({ repo: d, dryRun: true, kitRoot: npx, effort: false, print: false, log: logger() })).steps, /npx copilot-forever protect/);
    await assert.rejects(bootstrap({ repo: d, dryRun: true, kitRoot: npx, start: true, effort: false, print: false, log: logger() }), /npx cache/);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.git'), []);
  } finally { rm(d); }
});

test('npm installs: a global install prints the plain command; a local one warns when scheduling', async () => {
  const root = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  const { d } = gitRepo();
  try {
    const r = await bootstrap({ repo: d, dryRun: true, kitRoot: path.join(root, 'copilot-forever'), effort: false, print: false, log: logger() });
    assert.match(r.steps, /^ {6}copilot-forever protect --repo/m);
    const cfgFile = path.join(d, 'c.json');
    const local = logger();
    await assert.rejects(install({ configFile: cfgFile, stateDir: d, instanceName: 't' }, local, { dryRun: true, platform: 'aix', bin: path.join(d, 'node_modules', 'copilot-forever', 'bin', 'copilot-forever.mjs') }), /unsupported platform aix/);
    assert.match(local.lines.join('\n'), /a project's node_modules/);
    const global = logger();
    await assert.rejects(install({ configFile: cfgFile, stateDir: d, instanceName: 't' }, global, { dryRun: true, platform: 'aix', bin: path.join(root, 'copilot-forever', 'bin', 'copilot-forever.mjs') }), /unsupported platform aix/);
    assert.doesNotMatch(global.lines.join('\n'), /a project's node_modules/);
  } finally { rm(d); }
});

// ---- the Architect's budget and the design bar ---------------------------------------------------

test('templates: the issue is the brief; build prompts need a trigger, a size and time budget, and never serve a repair round', () => {
  const cfg = resolveGoalLoopConfig({});
  const byName = Object.fromEntries(plannedFiles(cfg, '/tmp/my-app').map((f) => [f.rel, f.content]));
  const orch = byName['.github/agents/orchestrator.agent.md'];
  assert.match(orch, /\*\*The issue is the brief\.\*\*/);
  assert.match(orch, /allowed only on a trigger the issue.s tier allows/);
  assert.match(orch, /repair rounds are never triggers/);
  assert.match(orch, /\*\*Build prompts\*\* ledger/);
  assert.match(orch, /At most 3 build prompts per run/);
  assert.match(orch, /over 4096 bytes, or any file in `\.goal-loop\/prompts\/` that is not `\.md`, and you do not use it/);
  assert.match(orch, /A repair round never goes through the Architect/);
  assert.match(orch, /cost_warning/);
  const arch = byName['.github/agents/architect.agent.md'];
  assert.match(arch, /If the request names no trigger, or it is for a repair round, do not write one/);
  assert.match(arch, /Size: under 4096 bytes/);
  assert.match(arch, /Time: about 10 minutes/);
  assert.match(arch, /No probes, scripts or code/);
  assert.doesNotMatch(arch, /verify-first/i, 'the old open-ended build prompt is gone');
  assert.match(byName['.github/copilot-instructions.md'], /The Architect searches and reads only what an issue touches; it writes no probes or scripts/);
  assert.match(byName['.goal-loop/handoff.md'], /\*\*Build prompts:\*\*/);
  assert.equal(cfg.effort.architect, 'high', 'the Architect is no longer at max by default');
});

test('templates: a design bar in the goal and the plan, and screenshots reviewed against it for UI changes', () => {
  const cfg = resolveGoalLoopConfig({ github: { branchPrefix: 'loop/' } });
  const byName = Object.fromEntries(plannedFiles(cfg, '/tmp/my-app').map((f) => [f.rel, f.content]));
  assert.match(byName['.goal-loop/GOAL.md'], /## Look and feel/);
  const arch = byName['.github/agents/architect.agent.md'];
  assert.match(arch, /\*\*Design\*\* \(only when the goal has a user interface/);
  for (const p of [/tokens/, /opens inline/, /native file input hidden behind a button/, /settings in a menu/, /empty states/, /prefers-reduced-motion/]) assert.match(arch, p);
  const orch = byName['.github/agents/orchestrator.agent.md'];
  assert.match(orch, /node \.goal-loop\/screenshots\.mjs --label <issue>/);
  assert.match(orch, /An issue that changes no UI skips this/);
  assert.match(orch, /`loop\/screenshots` branch \(never the default branch\)/);
  for (const r of ['.github/agents/diff-reviewer.agent.md', '.github/agents/deep-reviewer.agent.md']) {
    assert.match(byName[r], /## Visual check \(round 1 of a change to what the user sees\)/);
    assert.match(byName[r], /Design\*\* section of `\.goal-loop\/PLAN\.md`/);
  }
  assert.match(byName['.github/agents/builder.agent.md'], /look at all four \(light and dark, desktop and phone\)/);
  assert.ok(byName['.goal-loop/screenshots.mjs'].startsWith('#!/usr/bin/env node'));
  assert.match(byName['.goal-loop/.gitignore'], /^shots\/$/m, 'screenshots stay out of the project and of the gate');
});

test('config: build-prompt and visual settings are validated', () => {
  const d = resolveGoalLoopConfig({});
  assert.deepEqual(d.buildPrompts, { maxPerRun: 3, maxBytes: 4096, minutes: 10 });
  assert.equal(d.visual.url, 'http://localhost:4173/');
  assert.equal(resolveGoalLoopConfig({ buildPrompts: { maxPerRun: 0 } }).buildPrompts.maxPerRun, 0, '0 allows none');
  assert.throws(() => resolveGoalLoopConfig({ buildPrompts: { maxBytes: 80000 } }), /buildPrompts\.maxBytes must be 16384 or less/);
  assert.throws(() => resolveGoalLoopConfig({ buildPrompts: { minutes: 0 } }), /buildPrompts\.minutes at least 1/);
  assert.throws(() => resolveGoalLoopConfig({ visual: { url: 'https://example.com/' } }), /visual\.url must be a local http URL/);
  assert.equal(resolveGoalLoopConfig({ visual: { serveCommand: '', url: '' } }).visual.serveCommand, '', 'no visual check');
  assert.throws(() => resolveGoalLoopConfig({ visual: { setup: null } }), /visual\.setup must be a string/);
  const demo = resolveGoalLoopConfig(JSON.parse(fs.readFileSync(path.join(ROOT, 'demo', 'goal-loop.config.json'), 'utf8')));
  assert.equal(demo.effort.architect, 'high');
  assert.equal(demo.visual.setup, 'scripts/visual-setup.mjs');
  const goal = fs.readFileSync(path.join(ROOT, 'demo', 'GOAL.md'), 'utf8');
  for (const p of [/## Look and feel/, /native file input is never visible/, /scripts\/visual-setup\.mjs/, /base: '\.\/'/]) assert.match(goal, p);
});

// screenshots.mjs against a fake Playwright (a module in the repo's node_modules) and a tiny server.
const SHOTS = path.join(TEMPLATES, 'screenshots.mjs');
const FAKE_PLAYWRIGHT = [
  "const fs = require('fs');",
  "const log = (m) => fs.appendFileSync(process.env.FAKE_PW_LOG, m + '\\n');",
  'exports.chromium = { launch: async () => ({',
  "  newContext: async (o) => { log('ctx ' + o.viewport.width + ' ' + o.colorScheme); return {",
  '    newPage: async () => ({ setDefaultTimeout() {}, on() {}, waitForTimeout: async () => {},',
  "      goto: async (u) => { const r = await fetch(u); log('goto ' + r.status); },",
  "      screenshot: async ({ path }) => fs.writeFileSync(path, 'png ' + o.viewport.width + ' ' + o.colorScheme) }),",
  '    close: async () => {} }; },',
  "  close: async () => log('closed') }) };",
].join('\n');

function shotsRepo() {
  const r = gitRepo();
  fs.mkdirSync(path.join(r.d, '.goal-loop'), { recursive: true });
  fs.mkdirSync(path.join(r.d, 'node_modules', 'playwright'), { recursive: true });
  fs.writeFileSync(path.join(r.d, 'node_modules', 'playwright', 'package.json'), '{"name":"playwright","main":"index.js"}');
  fs.writeFileSync(path.join(r.d, 'node_modules', 'playwright', 'index.js'), FAKE_PLAYWRIGHT);
  fs.writeFileSync(path.join(r.d, 'package.json'), '{"name":"app","private":true}');
  fs.writeFileSync(path.join(r.d, '.gitignore'), 'node_modules/\n.goal-loop/\nbuilt.txt\npw.log\n');
  // The "server" never exits by itself, so the script must stop it.
  fs.writeFileSync(path.join(r.d, 'serve.js'), "require('http').createServer((q, s) => s.end('ok')).listen(Number(process.argv[2]), '127.0.0.1');");
  fs.writeFileSync(path.join(r.d, 'build.js'), "require('fs').writeFileSync('built.txt', '1');");
  r.g('add', '.gitignore', 'package.json', 'serve.js', 'build.js');
  r.g('commit', '-q', '-m', 'init');
  return r;
}

function freePortLocal() {
  return new Promise((ok) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = /** @type {any} */ (s.address()).port; s.close(() => ok(p)); });
  });
}

test('screenshots: builds, serves, takes light, dark, desktop and phone shots, and stops the server', async () => {
  const r = shotsRepo();
  const port = await freePortLocal();
  fs.writeFileSync(path.join(r.d, '.goal-loop', 'config.json'), JSON.stringify({ visual: {
    buildCommand: 'node build.js', serveCommand: `node serve.js ${port}`, url: `http://127.0.0.1:${port}/`, setup: '', timeoutSeconds: 20 } }));
  const logFile = path.join(r.d, 'pw.log');
  const res = spawnSync(process.execPath, [SHOTS, '--label', '7'], { cwd: r.d, encoding: 'utf8', env: { ...process.env, FAKE_PW_LOG: logFile }, timeout: 90000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(fs.existsSync(path.join(r.d, 'built.txt')), 'built first');
  const dir = path.join(r.d, '.goal-loop', 'shots', '7');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['desktop-dark.png', 'desktop-light.png', 'phone-dark.png', 'phone-light.png', 'problems.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'phone-dark.png'), 'utf8'), 'png 390 dark');
  assert.match(fs.readFileSync(logFile, 'utf8'), /goto 200[\s\S]*closed/);
  assert.match(res.stdout, /4 screenshots in \.goal-loop\/shots\/7\/ \(no page or console errors\)/);
  // The server was stopped, with everything it started.
  await new Promise((ok) => setTimeout(ok, 500));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }));
  rm(r.d);
});

test('screenshots --publish: a commit on the screenshots branch, the tree and branch untouched; a missing Playwright is explained', async () => {
  const r = shotsRepo();
  const port = await freePortLocal();
  fs.writeFileSync(path.join(r.d, '.goal-loop', 'config.json'), JSON.stringify({ github: { branchPrefix: 'goal-loop/' }, visual: {
    buildCommand: '', serveCommand: `node serve.js ${port}`, url: `http://127.0.0.1:${port}/`, setup: 'missing-setup.mjs', timeoutSeconds: 20 } }));
  const bare = tmpDir('cf-gl-remote-');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  r.g('remote', 'add', 'origin', bare);
  const head = r.g('rev-parse', 'HEAD').trim();
  const env = { ...process.env, FAKE_PW_LOG: path.join(r.d, 'pw.log') };
  let res = spawnSync(process.execPath, [SHOTS, '--label', 'batch-2', '--publish'], { cwd: r.d, encoding: 'utf8', env, timeout: 90000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /no missing-setup\.mjs yet; taking the screenshots without it/);
  assert.match(res.stdout, /stored on goal-loop\/screenshots at [0-9a-f]{12} and pushed/);
  assert.match(res.stdout, /\| Phone \(390 px\) \| goal-loop\/screenshots@[0-9a-f]{12}:batch-2\/phone-light\.png/);
  const tree = () => execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'goal-loop/screenshots'], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(tree(), ['batch-2/desktop-dark.png', 'batch-2/desktop-light.png', 'batch-2/phone-dark.png', 'batch-2/phone-light.png']);
  assert.equal(r.g('rev-parse', 'HEAD').trim(), head, 'the batch branch did not move');
  assert.equal(r.g('status', '--porcelain').trim(), '', 'the working tree and index are untouched');
  // A second label adds to the same branch.
  res = spawnSync(process.execPath, [SHOTS, '--label', 'batch-3', '--publish'], { cwd: r.d, encoding: 'utf8', env, timeout: 90000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(tree().length, 8);
  fs.rmSync(path.join(r.d, 'node_modules'), { recursive: true, force: true });
  res = spawnSync(process.execPath, [SHOTS, '--label', 'x'], { cwd: r.d, encoding: 'utf8', env, timeout: 90000 });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /Playwright is not installed in this repository/);
  res = spawnSync(process.execPath, [SHOTS], { cwd: r.d, encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage: --label/);
  rm(r.d); rm(bare);
});
