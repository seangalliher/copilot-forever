import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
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
  }
  assert.match(byName['.github/agents/architect.agent.md'], /model: "arch-z"/);
  const orch = byName['.github/agents/orchestrator.agent.md'];
  assert.match(orch, /APPROVE PLAN/);
  assert.match(orch, /\.goal-loop\/STOP/);
  assert.match(orch, /Never enable auto-merge/);
  assert.match(orch, /Long-running session: log trims at safe points/, 'safe-point rule embedded');
  assert.match(orch, /\.goal-loop\/trim-request\.json/);
  assert.match(orch, /Only blockers start a repair round/, 'follow-ups do not use up review rounds');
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
    assert.equal(s.subagents.agents['Goal Architect'].effortLevel, 'max');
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
    assert.equal(agents['Goal Architect'].effortLevel, 'max');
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
