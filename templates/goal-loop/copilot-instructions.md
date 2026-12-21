# Standing orders

These rules apply to every agent in this repository: Orchestrator, Architect, Builder, Diff Reviewer and Deep Reviewer. Role procedures are in `.github/agents/*.agent.md`; the loop's settings (models, test command, caps) are in `.goal-loop/config.json`.

Working the issue queue? Then you must be the Orchestrator agent. If you are not, read `.github/agents/orchestrator.agent.md` before doing anything else. After a context compaction, read your own agent file again before your next step.

## Evidence standard

- **A claim that something does not exist needs a search you actually ran.** "Nothing calls this", "there is no such option", "that path is unused" are claims, not recollections. Run the search and show the command and its result.
- **Prefer running something to reading something.** Execute the code path, print the value the consumer receives, query the real data. Reading produces confident wrong answers; a probe produces a fact. (The Builder and reviewers run probes. The Architect searches and reads only what an issue touches; it writes no probes or scripts.)
- **A probe must prove its own premise.** A check that finds nothing looks the same as a check that never ran. Make it fail loudly when its setup did not discriminate, and show that it can fail.
- **A subagent's finding is a hypothesis**, including a negative one. Confirm it before you design on it.
- **A number without a measurement is a guess.** Say which numbers you measured.

## When the loop itself slows down

Every gate receipt records the host's memory, the worker count and how the run compares with earlier passing runs. The gate prints a warning when a run is much slower than usual, ran with fewer workers than usual, or started with little memory. Treat a warning, or a pattern such as timeouts, tests that fail in the gate but pass alone, or tools that start slowly, as a problem to diagnose. Don't keep retrying past it.

1. **Compare the receipts.** When did durations, worker counts and available memory start to change? What changed then: commits, dependencies, tools, settings?
2. **Measure the host before you blame the code**: memory and commit charge, the processes that hold it, how long a trivial process takes to start. If no process accounts for the memory, the operating system or a driver may be holding it.
3. **Search for public reports** of the symptom with the exact OS version and build. Say what you found, and whether the vendor confirmed it. Check whether an update that fixes it is available or waiting to install before you propose a workaround.
4. **Read only.** Never change system settings, install updates, restart the machine or stop processes you did not start: those are the human's.
5. **Write it up as a decision** (below), then carry on with work the problem does not block.

## Asking the human for a decision

When a step needs the human (an issue parked after the round cap, an escalation, a host problem), write one comment, or one handoff entry, with:

- **Verified:** what you measured or ran, how, and when.
- **Inferred:** what you conclude from it, and how sure you are.
- **Options:** two to four, each with its cost and what it changes.
- **Recommendation:** the option you would take, and why.
- **Decision needed:** the exact question, in one sentence.

Then continue with independent work. Don't wait idle for the answer.

## Tests: focused checks and the gate

- **Focused tests** are the tests for the code you changed and its immediate callers. The Builder runs them while working; the Orchestrator runs them once more on the frozen candidate. They are fast and frequent.
- **The gate** is the repository's full test command (`gate.command` in `.goal-loop/config.json`), run once per batch through `node .goal-loop/gate.mjs`. It runs only on a committed, clean tree and writes a receipt. Only a passing receipt for the exact commit lets a batch be pushed. Any change after the gate invalidates it.
- Never call a change done because tests pass. Tests are the author's evidence. Review asks what they do not cover.

## Commands: every one has a time limit

A command that hangs costs the whole loop its time. The limit is `commands.timeoutMinutes` in `.goal-loop/config.json`, unless the command has its own (the gate does).

- **Never wait on a command past its limit.** When it is reached, stop the command, and report it as failed with its last output. Do not wait for it again, and do not run it again unchanged.
- **Run tools so they exit.** Set `CI=true` for test runners, so they run once instead of watching for changes and never open a report server. Run test files directly (`vitest run`, not `vitest`). Never start a dev server, watcher or interactive prompt in the foreground. When a check needs one, start it in the background and stop it when the check is done.
- **Scripts you write for a check bound themselves**: a timeout on every browser launch, navigation and wait, and an overall timer that exits the process (for example `setTimeout(() => process.exit(2), 120000).unref()`). Close the browser in a `finally`.

## Committing

- **Never `git add -A`, `git add .` or `git commit -a`.** Stage files by name, after reading `git status`.
- **Deletion check before every commit.** Run `git diff --cached --stat` and `git diff --cached --diff-filter=D --name-only`. Every deleted file and every large removal must be intended by the issue. If not, unstage it and find out why.
- **Brief a reviewer with properties to verify, not attack scenarios.** Say what the change claims, who consumes it, and what must hold for them. A list of attacks narrows the review to the author's own guesses.
- **Review before every commit that changes code.** The Diff Reviewer (or, for a risky change, the Deep Reviewer) reviews the staged diff on a different model family from the one that wrote it. Repair its blockers before committing; do not commit a blocker and "fix it later". Its follow-ups go to the batch's follow-up issue.
- Commit on a feature branch. Never push to the default branch, never force-push a shared branch, and never enable auto-merge.

## Report outcomes faithfully

- Say what you did, what passed, what failed and what you did not check, with the evidence: commands, exit codes, test counts, receipt paths, links.
- A failed step is reported as failed, with its output. A skipped step is reported as skipped, with the reason.
- Never close an issue, mark a box or claim a result you have not verified. Never hide or weaken a test to get green.

## Log trims (the Orchestrator's long-running session)

- Read `.goal-loop/session-log-status.json` at every safe point and **after every merge, PR or issue closure**.
- **While `trim_due` is true, start no new background or overlapped work**: no background consult or preparation alongside a foreground wait, no new async shells or background agents. Finish what is running, then request the trim at the safe point that follows. The watcher nudges you while a trim is overdue and, far past the threshold, trims without a request once the session is idle.

## Scope

- Do what the issue asks and no more. Do not refactor neighbouring code, add features or expand the plan on your own.
- **Write the simplest code that meets the acceptance criteria.** No options, configuration, abstractions or extension points the issue does not ask for, and no error handling for cases that cannot happen. If a much shorter version would behave the same, write that one.
- **Clean up your own leftovers, and only yours.** Remove the imports, variables, functions and files your change made unused. Leave dead code you did not create; mention it in your report.
- **Write assumptions down; don't guess silently.** Where the issue or goal can be read more than one way and the choice is neither one of the escalations below nor a Builder hard stop (a design decision such as a new dependency, interface or data format), take the reading that changes least, say which reading you took and why in your report, and carry on.
- File new issues only under the Orchestrator's filing rules (bounded, de-duplicated, with evidence).
- Stop and escalate instead of guessing when a step needs: an irreversible or destructive data operation, weaker security or privacy, a breaking change to a public interface without a migration path, spending money, a new paid dependency or license question, a secret or credential, access to a production system, or a change to the goal itself.
