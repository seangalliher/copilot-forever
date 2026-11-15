# One prompt versus the loop, on LoopBoard

The record behind the numbers in the README's [When to use it](../README.md#when-to-use-it-and-when-not-to) section. It is one data point for one small app, not a benchmark.

## The single session

| | |
|---|---|
| Date | 2026-11-15 |
| Tool | Claude Code in headless mode (`claude -p`): one prompt, no follow-up messages |
| Model | Claude Sonnet 5.5, effort high: the same model as the loop's Builder (`claude-sonnet-5.5` in the loop's config) |
| Prompt | [demo/GOAL.md](../demo/GOAL.md) as it is, plus one paragraph: build it in this empty folder, commit, do not push |
| Time | 11 m 17 s, 49 turns |
| Cost | $1.59 (the tool's reported API cost) |
| Source | The run's JSON result (`duration_ms` 677328, `num_turns` 49, `total_cost_usd` 1.59); kept by the author, not in this repository |
| Result | About 2,500 lines: a React and Tailwind app with the goal's design bar, 19 unit tests, lint, a production build and a browser smoke test, all passing |

The run had no plan approval, no issues, no independent review, no receipted gate and no pull requests. Nobody has checked its code against hidden acceptance tests.

## The loop's earlier runs

Both ran on earlier versions of the same goal, before the faster-review changes, the Architect limits and the rigor profiles (see the [changelog](../CHANGELOG.md)). From `copilot-forever report` on each session's `events.jsonl` (the reports are kept by the author, not in this repository):

| Run | Wall time | Agents working | Orchestrator between agents | Waiting for a person or the watcher | Other |
|---|---:|---:|---:|---:|---:|
| 1 (2026-11-09 to 11) | 42 h 24 m | 7 h 19 m | 46 m | 34 h 19 m | 5 s (session stopped) |
| 2 (2026-11-12 to 13) | 18 h 36 m | 10 h 14 m | 2 h 14 m | 6 h 04 m | 4 m (background commands) |

Working time (agents plus the Orchestrator) was about 8 h and 12 h 30 m. The rest of the wall time was waiting: for merges, and in stalls the keep-alive kit has since learned to resume.

## What it shows, and what it does not

- For an app this size, one prompt to a strong model gets a working, good-looking result in minutes. The loop's process is overhead there, which is why small repositories now get the light `app` profile and why the README says when not to use the loop.
- How the app looks came mostly from the goal: the single session was given the version that sets a design bar, which the loop's earlier runs did not have.
- It says nothing about the case the loop was built for: a large system, a queue of issues over days, changes that break code far away, and a full test suite on every change. That needs a different comparison: issues the loop has already closed, given to a single session at the commit before each fix, judged by the same gate and review.
