# Orchestrator map

How the goal loop works, from one goal to merged pull requests: who does what, in what order, what is checked where, and where a person comes in. Everything here is taken from the agent files in [templates/goal-loop](../templates/goal-loop/README.md); when this map and an agent file disagree, the agent file is what runs.

## The whole loop on one screen

```mermaid
flowchart LR
  subgraph P1["Phase 1: goal to approved plan"]
    direction TB
    G["GOAL.md"] --> AI["Architect: intake<br/>writes PLAN.md"]
    AI --> HA{"Human:<br/>APPROVE PLAN?"}
    HA -->|changes| AI
    HA -->|yes| AF["Architect: file-issues<br/>(capped, labelled)"]
    AF --> Q[("GitHub issue queue")]
  end

  subgraph P2["Phase 2: one batch at a time"]
    direction TB
    CK{"STOP file?<br/>cap reached?"} -->|no| PB["pick batch: first unblocked<br/>issue + up to 2 coupled"]
    CK -->|yes| HO["handoff, stop"]
    PB --> IS["per issue: Builder,<br/>review rounds, commit"]
    IS -.->|"round cap reached"| PK["park: needs-human"]
    IS --> GT{"gate.mjs:<br/>full tests"}
    GT -->|red| IS
    GT -->|green| PR["verify, push,<br/>one PR per batch"]
    PR --> MG["merge: human, or agent<br/>after green CI"]
    MG --> VC["verify issues closed,<br/>handoff addendum"]
    VC --> CK
    VC -.->|"queue empty"| DN["final addendum, stop"]
  end

  P1 ==> P2
```

## One batch in detail

```mermaid
sequenceDiagram
  autonumber
  participant O as Orchestrator
  participant A as Architect
  participant B as Builder
  participant R as Diff Reviewer<br/>(other model family)
  participant T as gate.mjs
  participant GH as GitHub

  O->>GH: gh issue list (queue), pick batch, label in-progress
  loop each issue in the batch
    opt a stated trigger only (hard stop, open shared interface, wrong premise), at most maxPerRun
      O->>A: build-prompt (trigger recorded in the handoff)
      A-->>O: .goal-loop/prompts/ISSUE.md (under maxBytes, no scripts)
    end
    O->>B: the issue as the brief, branch, files in scope, focused test command
    B-->>O: changes left unstaged + report (files, tests, criteria)
    O->>O: run the focused tests itself, screenshots if the UI changed, stage files by name
    loop review round, at most maxReviewRounds
      O->>R: staged diff, what it claims, the consumer that must accept it
      R-->>O: findings + verdict
      alt blocking findings
        O->>B: fresh delegation with the exact blockers (never via the Architect)
        B-->>O: repair
      end
    end
    alt still not ready after the last round
      O->>GH: label needs-human, comment open findings, move out of batch
    else ready
      O->>O: deletion check, commit locally
    end
  end
  O->>T: gate --label BATCH (clean, committed tree)
  T-->>O: receipt (pass/fail, commit, tree, duration)
  O->>T: gate --verify BATCH just before the push
  O->>GH: push branch, gh pr create (Closes #N, review rounds, receipt)
  O->>GH: merge per policy, then gh issue view each issue: closed?
  O->>O: handoff addendum
```

## Roles

| Role | Model (default) | Does | Never |
|---|---|---|---|
| **Orchestrator** | `claude-sonnet-5.5` | Runs the loop: plan approval, batching, every delegation, focused-test check, staging, commits, the gate, push, PR, merge (if the policy allows), closure, handoff. | Pushes to the default branch, enables auto-merge, treats an automated "Continue." as plan approval. |
| **Architect** | `claude-sonnet-5.5`, effort high | `intake` (plan, with a Design section when there is a UI), `file-issues` (after approval), `build-prompt` (only on a stated trigger, under `buildPrompts.maxBytes`), `triage` (failures). | Edits code or tests, writes scripts or probes, writes a build prompt for a repair round, closes issues, pushes, merges. |
| **Builder** | `claude-sonnet-5.5` | Implements one issue with focused tests; repairs exactly the findings it is given. | Makes design decisions, adds dependencies, stages, commits, weakens a test. Stops and reports instead of guessing. |
| **Diff Reviewer** | `gpt-6.1-sol` (fallback `gpt-6-luna`), effort high | Asks "does the next consumer accept this change?": renders what crosses the boundary, probes untested paths, checks that each test would fail without the fix. Sorts each finding as a blocker or a follow-up. Reviews round 1 of an ordinary change and every delta round, which covers only the repair diff. | Edits, stages or commits; approves because tests pass; promotes a follow-up to a blocker. |
| **Deep Reviewer** | the reviewer's model, effort max | The same reviewer, for round 1 of a risky change (security or privacy, untrusted input, stored data, a shared contract, CI and deploy), and the once-per-run acceptance review of the finished product against the goal. | The same. |

The reviewer must be a different model family from the Builder; bootstrap refuses a same-family config. Models are passed explicitly on every delegation.

## Decision points

| When | The Orchestrator |
|---|---|
| Before every delegation, gate and push | Checks `.goal-loop/STOP`. If present: writes the handoff and stops. |
| Before each batch | Checks the caps (`maxBatchesPerRun`, `maxIssuesPerPlan`, `maxDiscoveredIssuesPerRun`). If one is reached: finishes the batch in hand, writes the handoff, stops. |
| The plan is shown | Waits. Only a human message containing `APPROVE PLAN` counts. |
| Picking a batch | Takes the first issue whose dependencies are closed, plus up to `maxBatchSize - 1` issues tightly coupled to it (a dependency, or the same files or interface). Never unrelated issues. |
| Briefing the Builder | The issue is the brief. A build prompt only on a stated trigger (a Builder hard stop that needs a design decision, an interface later issues depend on that the plan leaves open, a premise the code contradicts), recorded in the handoff, at most `buildPrompts.maxPerRun` per run; an oversize prompt or a script beside it is discarded. Never for a repair round. |
| An issue changes the UI | Takes the screenshots (`screenshots.mjs`: light and dark, desktop and phone), gives them to the reviewer with the plan's Design section, and publishes them in the PR. |
| The status file has a `cost_warning` | Notes it in the handoff and cuts that role back for the rest of the run (no more build prompts; Diff Reviewer for round 1 unless clearly risky). |
| The Builder hits a hard stop | Sends it to the Architect for triage; a decision reserved for the human goes to the human. |
| Picking an issue | Starts it at the rigor profile's tier (`app` light, `service` standard, `system` full), or the plan's **Rigor** line if higher. Raises it one tier, never lowers it, on evidence: a risky change, a repair that still has blockers, a red gate it caused, a design hard stop, or a break outside its files. After `rigor.escalateBaseAfter` raises in a run, issues start a tier higher. |
| Round 1 of a change | At light, the Diff Reviewer (a risky change is raised to standard first). At standard, the Deep Reviewer when it touches security or privacy, untrusted input, stored data, a shared contract or CI and deploy, otherwise the Diff Reviewer. At full, always the Deep Reviewer, checking the changed code's callers. |
| Review finds a blocker or a repair regression | Fresh Builder delegation with the exact blockers, then a delta review of only the repair diff (`git diff <previous tree> <new tree>`) by the Diff Reviewer (a full review if a shared interface changed). |
| Review finds a follow-up | Checks the sorting first: a finding with ordinary reach (any supported device or input, a missing or refusing dependency), an accessibility failure or a break with an earlier issue's code is moved to the blockers. A true follow-up goes to the batch's follow-up issue and never starts a repair round. |
| Review finds code the issue does not need (size) | A follow-up, unless the extra code breaks something. Leftovers the change itself made unused are deleted with a blocker repair, or alone with only the focused tests and no further review round. |
| Review round `maxReviewRounds` ends with blockers open | Parks the issue (`needs-human` label, comment with open blockers and a recommendation) and continues with independent work. |
| The gate is red | Finds the issue that caused it, repairs, re-reviews, commits, gates again. |
| Merge policy `human` | Starts the next batch only if it doesn't depend on the unmerged PR; otherwise writes the handoff and waits with a watchdog. |
| Merge policy `agent-after-green` | Merges only after green CI checks and a receipt that matches the PR head. A repository with no CI is treated as `human`. |
| After a merge | Checks each issue's state; closes any GitHub missed, with a comment linking the PR. |
| Finding new problems | Files immediately only for security, data integrity or a blocker; everything else goes into one follow-up issue per batch. |
| No unparked issue left, every PR merged | Runs the acceptance review once: the Deep Reviewer gets the goal and the default branch, no diff, and tries every requirement as a user. Its blockers become one queue issue (a discovered issue, one tier above the base), worked as usual; with the discovered-issue cap full, they are parked in the handoff instead. The handoff records the findings before anything is filed, then the filing, both keyed to the plan's `Approved:` time: a resumed session files from the record instead of reviewing again. Then the final addendum (what was built, PRs, receipts, review rounds, acceptance result, parked items, wall-clock time), and stops. |

## Where state lives

| State | Where | Read by |
|---|---|---|
| The goal | `.goal-loop/GOAL.md` | Architect (intake) |
| The plan and its approval | `.goal-loop/PLAN.md` (`Approved: <time>` at the top) | Orchestrator, Architect |
| The work queue | GitHub issues labelled `goal-loop`, `goal-loop:in-progress`, `goal-loop:needs-human` | Orchestrator |
| Build prompts | `.goal-loop/prompts/<issue>.md` | Builder |
| Gate receipts | `.goal-loop/receipts/<batch>.json` | Orchestrator (`--verify`), the PR description |
| Where the run is | `.goal-loop/handoff.md`: one addendum per batch, safe point and stop | A resumed or fresh Orchestrator |
| Settings | `.goal-loop/config.json` (models, gate command, caps, merge policy, labels) | Every agent |

A fresh session must be able to resume from the latest handoff addendum alone. That is what lets the same loop run as one long session or as a [Ralph loop](../templates/goal-loop/README.md#ralph-mode).

## Where a person comes in

1. **Writing the goal.**
2. **Approving the plan** with `APPROVE PLAN` (or `copilot-forever loop approve-plan` in Ralph mode).
3. **Merging PRs,** under the default `human` merge policy.
4. **Parked issues:** anything still not ready after the last review round, or a decision the standing orders reserve for a human (destructive data operations, weaker security, a breaking public interface, spending, credentials, production access, a change to the goal).
5. **Stopping it:** create `.goal-loop/STOP`; delete it and send `resume` to continue.

Everything else runs without you.

## What is enforced by code, and what by instructions

| Enforced by code | Enforced by the agents' instructions |
|---|---|
| `gate.mjs`: refuses a dirty tree, binds the receipt to the commit and tree, fails if tests change tracked files; `--verify` fails if anything changed before the push | Plan approval, caps, the STOP file |
| Bootstrap refuses a reviewer from the Builder's model family | Review before every commit, the round cap |
| GitHub branch protection (turn it on): PRs and passing checks for the default branch | PRs only, merge policy, closure check |
| Ralph mode: `--deny-tool` rules, `--max-ai-credits`, run caps, stall guard | Filing rules, escalation instead of guessing |

Turn on branch protection: it is the guard that holds even if an agent ignores its instructions.

## How the keep-alive kit fits in (persistent session)

The loop above runs inside one Orchestrator session. [copilot-forever](../README.md#the-keep-alive-kit) keeps that session going:

```mermaid
flowchart LR
  W["watcher, every 10 min"] -->|status file: size, trim_due| O["Orchestrator"]
  O -->|"at a safe point with trim_due:<br/>handoff addendum, request file, stop"| W
  W -->|"stop host, trim log to the latest<br/>compaction, restart host"| H["standalone agent host"]
  W -->|"Continue. (trim done)"| O
  W -->|"Continue. (network error, API back)"| O
  O -->|"reads the latest addendum, resumes"| O
```

- **Safe point:** nothing the Orchestrator started is still running. Between batches is the natural one. The Orchestrator checks the status file there and requests a trim only when `trim_due` is true.
- **Network resume:** if a turn dies on a network error, the watcher sends a continue once the model API answers again (capped per error and per day).
- Both continue messages start with "Continue." and point at the handoff. Neither counts as plan approval.

In Ralph mode none of this is needed: each run is a fresh `copilot -p` process that reads the handoff and the issues, does one step, and exits.
