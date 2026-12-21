# copilot-forever

**An AI dev team that runs for days, entirely in GitHub Copilot.** Give it a goal, approve one plan, and a Copilot Orchestrator agent files the GitHub issues, has a Builder implement them, has a Diff Reviewer on a different model family check every change, gates each batch with your own test suite, and opens pull requests. It runs either as one live session that keeps going across VS Code restarts and through its own log trims, or as a Ralph-style loop of fresh `copilot -p` runs.

By **Sean Galliher**. MIT licensed.

> **Try it in an afternoon: [LoopBoard](https://github.com/seangalliher/copilot-forever/blob/main/demo/README.md).** A local-first kanban board built from an empty repository (`seangalliher/loopboard`) on the light `app` profile. The only human input is the goal and one plan approval. It shows the loop working end to end. A single agent session could build an app this small too (see [When to use it](#when-to-use-it-and-when-not-to)); the loop pays off on bigger systems and longer queues. The [video script](https://github.com/seangalliher/copilot-forever/blob/main/demo/VIDEO-SCRIPT.md) walks through the whole solution.

The core is the **agent team**: an Architect that plans and files issues, a Builder, a Diff Reviewer on a different model family (with a deeper pass for risky changes), and an Orchestrator with review rounds and one receipted test gate per batch. It runs in either of two modes (see [Persistent session or Ralph loop?](#persistent-session-or-ralph-loop)). The repository has two layers; use the first on its own, or both together:

| Layer | What it does | Where |
|---|---|---|
| **Keep-alive kit** | Keeps **one** long-lived Copilot agent session running for days: a standalone VS Code agent host that survives editor restarts, automatic `events.jsonl` trims at safe points the agent chooses, followed by an automatic continue, and an automatic continue after a network drop. | this README, `bin/`, `src/` |
| **Goal loop** | Copilot custom agents (Orchestrator, Architect, Builder, and a Diff Reviewer with a Deep Reviewer variant for risky changes), shared standing orders, a receipted test gate and a handoff file, with safe defaults: plan approval, caps, a STOP file, PRs only. Runs as a persistent session (on the keep-alive kit) or as a Ralph loop (`copilot-forever loop --mode ralph`, no kit needed). | [templates/goal-loop](templates/goal-loop/README.md), [Orchestrator map](https://github.com/seangalliher/copilot-forever/blob/main/docs/orchestrator-map.md) |

To set it up, install it from npm and run `setup` in your repository's folder:

```bash
npm install -g copilot-forever
```

```bash
copilot-forever setup
```

`setup` checks your tools and says how to fix any that are missing. It adds the agents and the loop's files to the repository, then prints the remaining steps in order. One of them is `copilot-forever protect`, which makes GitHub require a pull request for every change to your default branch. To look first without installing, run `npx copilot-forever setup --dry-run`, which changes nothing. To work from a clone instead: `git clone https://github.com/seangalliher/copilot-forever.git && node copilot-forever/bootstrap.mjs --repo path/to/your-repo`.

The rest of this README covers the keep-alive kit. The goal loop is documented in [templates/goal-loop/README.md](templates/goal-loop/README.md), and the [Orchestrator map](https://github.com/seangalliher/copilot-forever/blob/main/docs/orchestrator-map.md) shows how it works end to end: every phase, role, decision point and handoff, with diagrams.

## When to use it, and when not to

The loop trades speed for checked work: a plan you approve, issues, a reviewer from another model family, a test gate and a pull request for every change. That pays off when work runs for hours or days, a mistake in one place breaks another, and nobody can watch every step. Where none of that holds, the same process is overhead, and a single agent session is faster.

| Use the goal loop when | Use a single agent session instead when |
|---|---|
| The work is a queue of issues that takes many hours or days | The work fits in one sitting, about an hour or two |
| It should run unattended, overnight or over a weekend | You want to watch and steer every step |
| The codebase is too big for one context window, and changes break things far away | The change is local and easy to check by eye |
| There is a test suite to gate on (or the first issue can create one) | There are no tests, and none are wanted yet |
| Correctness matters more than speed: a product, a library, shared infrastructure | A prototype or a throwaway, or the design is still changing every hour |

An example from building the demo ([the record](docs/one-shot-comparison.md)): one prompt to a single agent session on the same model the loop's Builder uses built the LoopBoard app, with tests and the design bar, in about 11 minutes for $1.59. The loop's two earlier runs, on earlier versions of the goal, took about 8 and 12 hours of working time. For an app that size, the single session is the right tool. The loop was built for the other end: a large multi-agent system where a single session cannot hold the whole system in view and every change has to pass the full suite.

**The two layers are separate choices.** The keep-alive kit is only worth it for a session that has to run for many hours or days. The goal loop can run without it in [Ralph mode](#persistent-session-or-ralph-loop).

**The loop sizes its process to the repository.** `setup` reads what the repository holds (code files, test files, packages) and picks a **rigor profile**: `app`, `service` or `system`. The profile sets the tier each issue starts at: light, standard or full. The Orchestrator raises an issue's tier on evidence, such as a risky change, a repair that still has blockers, a red gate, or a break outside the issue's files. After `rigor.escalateBaseAfter` raises in a run (2 by default; one issue raised twice counts two), it raises the starting tier for the rest of the run. The reviewer from another model family, the gate, PRs only and the caps are the same at every tier. See [Rigor profiles](templates/goal-loop/README.md#rigor-profiles).

## The keep-alive kit

It does three jobs:

1. **Keeps the session alive when VS Code quits.** It runs the session on a *standalone* VS Code agent host bound to localhost, which the OS starts at logon. VS Code attaches to that host instead of owning it.
2. **Keeps the session's event log small enough to resume.** At a safe point the agent chooses itself, a watcher stops the host, trims `events.jsonl` to the latest successful compaction (archiving the full log first), restarts the host, and tells the agent to continue over the open [Agent Host Protocol](https://github.com/microsoft/agent-host-protocol).
3. **Resumes the session when it stops on its own.** When a turn dies on a network error (DNS, connection refused, a timeout, a 5xx from the model API), Copilot retries for a few seconds and then ends the turn, and the session sits idle until someone types. The watcher notices, waits until the model API answers again, and sends a continue. It also continues a session that ended its turn to wait on background work and was never woken, one that ended the session with no reason recorded, and one whose turn was lost when the host's runtime restarted. See [Network resume](#network-resume), [Stall resume](#stall-resume), [Stop resume](#stop-resume) and [Restart resume](#restart-resume).

> **Status (2026-11-07).** Proven on a real session on Windows: the kit trimmed a goal-loop session's log at a safe point (13 MiB to 0.6 MiB) and resumed it with no one at the keyboard. The goal loop has merged three batches of a real app (six issues, three pull requests, every change reviewed and gated) in a private rehearsal of the [LoopBoard](https://github.com/seangalliher/copilot-forever/blob/main/demo/README.md) demo. Not yet seen live: network resume (tested on a copy of a real failed log, not yet on a live network drop) and stall resume (tested on synthetic logs against a fake host). If either continue fails, the notification asks you to send "continue" by hand, and the session is intact either way. CI runs the tests on Windows, macOS and Ubuntu; real runs so far are on Windows only.

## The problem

**VS Code's built-in agent host dies with the editor.** The built-in ("editor") agent host starts each session's `copilot-runtime` as a child of `Code.exe`. Quitting VS Code to install an update, or to free the window's memory (several GB after a day of one long chat), ends the session. A long-running orchestrator then needs a handover to a new session.

**A long `events.jsonl` breaks resume.** Copilot appends every event of a session to `~/.copilot/session-state/<id>/events.jsonl` and never shrinks it. A busy orchestrator adds about 10 MB an hour (300 MB in 30 hours). Large logs cause known failures:

| Issue | What happens |
|---|---|
| [github/copilot-cli#4325](https://github.com/github/copilot-cli/issues/4325) | The session becomes permanently unloadable once `events.jsonl` exceeds V8's maximum string length (closed). |
| [github/copilot-cli#4664](https://github.com/github/copilot-cli/issues/4664) | The CLI crashes with "JavaScript heap out of memory" when resuming a long-standing session (closed). |
| [github/copilot-cli#2609](https://github.com/github/copilot-cli/issues/2609) | `events.jsonl` mutex timeouts and stale `inuse.*.lock` files after a long-lived session grows large. |
| [github/copilot-cli#3907](https://github.com/github/copilot-cli/issues/3907) | CPU at maximum in a long-running session, and data lost when the agent "backed up" the log with a hard link before truncating it. |
| [github/copilot-cli#4663](https://github.com/github/copilot-cli/issues/4663) | A failed compaction is retried on every turn and the context keeps growing. A failed compaction is also why the trim only ever cuts at a compaction with `success: true`. |

Trimming at the latest compaction is safe in principle: after a compaction, the model's context is the compaction summary plus everything after it. Older events are history the model no longer reads.

## How it works

```mermaid
flowchart LR
  subgraph OS["OS scheduler (Task Scheduler / launchd / systemd --user)"]
    HT["host service<br/>at logon"]
    WT["watcher<br/>every 10 min"]
  end
  HT -->|"copilot-forever host start<br/>(clean env)"| H["standalone agent host<br/>code agent host<br/>localhost:47801 + token"]
  H --> RT["copilot-runtime<br/>(the long-lived session)"]
  RT -->|appends| LOG[("~/.copilot/session-state/&lt;id&gt;/events.jsonl")]
  VS["VS Code Agents window"] -. attaches, may quit any time .-> H
  WT -->|"writes"| ST["status file<br/>size, trim_due"]
  RT -->|"reads at safe points"| ST
  RT -->|"writes when trim_due,<br/>then stops"| RQ["request file"]
  RQ --> WT
  WT -->|"1 stop host<br/>2 archive + trim<br/>3 start host"| H
  WT -->|"4 continue<br/>(AHP over WebSocket)"| H
  WT -->|5| N["desktop notification<br/>(+ log)"]
```

**Every watcher run** (default: every 10 minutes) first looks for a trim request, then finds the session and writes the status file:

```json
{
  "session_id": "c0314129-…",
  "ahp_session": "ahp-session:/9f1e…",
  "size_mib": 412.3,
  "threshold_mib": 400,
  "trim_due": true,
  "checked_at": "2026-11-04T10:20:00Z",
  "how_to_request": "…"
}
```

The session is the `session-state` folder whose `workspace.yaml` names your repo as its `cwd` and whose live `inuse.<pid>.lock` PID runs under the standalone host's process tree. Its AHP URI is taken from `code agent ps --json` while the agent works, kept from the last status file while it is idle, or looked up with the AHP `listSessions` command.

**The agent** (see [agent/snippet.md](agent/snippet.md)) reads the status file at every safe point, meaning nothing it started is still running, and after every merge or closure. When `trim_due` is true, it starts no new background or overlapped work, writes a handoff addendum, writes the request file and stops. If it stops doing that, the watcher escalates on its own ([Overdue trims](#overdue-trims)).

**A requested trim run** happens when the request file exists. In order:

1. The session must be idle on two checks `idleRecheckSeconds` apart: not listed as active by the host, the log unwritten for `quietSeconds`, and the last turn ended. The host can keep listing a session as running after its turn ended (seen on a real host: a requested trim waited over 2 hours on it). The watcher never overrides the host. Instead, when the listing says running but the log's last turn ended `staleHostMinutes` ago, it notifies you once (not when that turn ended on an `ask_user` question; a question asked in plain text is not detected). Not while the host lists live background work for the chat either (`backgroundWork` in the chat's AHP snapshot: shells and subagents still running, possibly started by an earlier turn): an agent can end its turn on purpose to wait on a long test gate in a background shell, and seen with the same design, the notice fired then, and pressing Stop would have killed the gate. The notice says whether the host listed no background work or the watcher could not check: open the chat and check first; only if it shows as running with no question, background shell, subagent or other work pending, press Stop.
2. Safety checks run before anything is stopped: that no runtime outside this host has the session open, the Copilot version, the log layout, and whether a successful compaction exists to cut at. If any check refuses, nothing is stopped or changed. The request is archived, the agent is told to continue (the message says the trim did not happen), and you are notified.
3. The watcher stops the host's process tree and waits for the session's runtime to exit, which releases the lock.
4. It trims the log. The full log is first copied to `~/.copilot/session-archive/<id>/events-<UTC>.jsonl`. The trim keeps the session-start header events and every event from the latest `session.compaction_start` whose `session.compaction_complete` has `data.success == true`. An event whose parent was cut is re-parented onto the last header event. The new log is written to a temp file and renamed over the old one, then read back and checked. If the check fails, the archive is restored.
5. It starts the host again, through the installed service, so the host gets the scheduler's fresh environment.
6. It moves the request to `trim-history/` and rewrites the status file, so the resumed agent never reads a stale `trim_due`.
7. It sends the continue message over AHP: `initialize`, `subscribe` to the session, `subscribe` to its default chat, then dispatch `chat/turnStarted`. The turn reuses the model and custom agent of the chat's last user message. If the chat has no earlier user message, it uses your agent file. The send refuses if the chat is busy or names a different custom agent. It counts as sent when the host acts on the turn, and it retries up to 3 times. The first turn after a host restart (this continue, and a pending one below) can take minutes to start, because the session loads its log first. Seen on a real machine: the continue was sent at 02:29:29Z, and the agent started 3 min 13 s later, just after the watcher had given up at 180 s. So its first try waits `firstTurnTimeoutSeconds` (default 480). When any try times out, the watcher checks whether the session log advanced after the send. If it did, the agent started late, and the continue counts as sent, with the delay logged. A later try finds a turn that did start as a busy chat and sends nothing. The host takes a turn before the model is called, so the watcher then reads the session log for up to `turnOutcomeSeconds` (default 90) for the turn's first outcome: the model's reasoning or message or a tool starting means working; a `session.error` saying the host has no Copilot sign-in ("No GitHub OAuth token or Copilot HMAC key provided" and similar) means the continue did not resume anything. A sign-in error is recognised by its message ("This session is not signed in" included) and by its code (`code` or `errorCode` `no_account`; the `authentication` type alone is not enough, since an expired token can carry it too). Seen with the same design: after an automatic trim restarted the host, every resume hit `This session is not signed in`, it was taken for an unrecognised error, and the lanes sat idle for a day with nobody told. A restarted host can lack the sign-in until a VS Code window reconnects to it, and network resume rightly skips that error. Seen with the same design on a real machine: the continue after a 2 a.m. trim was taken, its turn failed 11 s later for that reason, the watcher reported "trimmed and resumed", and the agent sat idle for 12 hours. Now that case keeps the continue owed (below, with reason `auth`), and you get one notification: trimmed but not resumed, Copilot sign-in missing; open VS Code, and the watcher retries. Any other error is reported in the notification; nothing logged in time counts as resumed. If the trim worked but the continue did not go through (or the host did not come back), the watcher records it as owed in `<stateDir>/pending-continue-<instanceName>.json`. Every later run retries it once, before it looks for the session (a restarted host holds no lock on it until a message loads it): the message says when the trim happened and asks the agent to check git state and running work first. Each retry gets the same outcome check. It is cleared when it goes through or when the log shows you resumed the session yourself (the log time is stored again after a failed turn, so that turn's own writes do not count); after `pendingContinueMaxTries` runs it stops and notifies you once. A missing sign-in gets `pendingContinueAuthMaxTries` runs instead (default 144, about a day), since it lasts until you are back at the machine. Seen with the same design on a real machine: no continue was sent after a trim, and the agent sat idle for 22 hours.
8. It shows a desktop notification: trimmed and resumed, trimmed but not resumed (Copilot sign-in missing), trimmed with the continue pending, continue sent but its turn failed, trimmed but resume needed, or needs attention.

If the trim fails, the host is still restarted with the session intact, and the agent is told to continue.

Every message the watcher sends to the session (the continue after a trim, a refused trim, a pending continue, network and stall resume) ends with the log's status, measured when it is sent: `Session log: 412.3 MiB, trim threshold 400 MiB, trim_due: true.`, plus, while the trim is due, a reminder to start no new background work and to request it at the next safe point. The agent sees it even if it skips the status file.

### Overdue trims

A requested trim depends on the agent remembering one housekeeping step, and agents drop habits over long sessions and many compactions. Seen on a goal-loop orchestrator running on this kit's design: it stopped reading the status file at about 78 MiB, kept working through about 20 merges (each one a safe point) for two and a half days, and its log reached about 650 MiB against a 400 MiB threshold. Nothing escalated, and the operator found out only because the editor became slow. It also overlapped read-only preparation with its foreground waits, so even an agent that checks often seldom has nothing running. So while `trim_due` stays true with no request, the watcher escalates by itself:

1. **Nudge.** After `trim.nudgeAfterMinutes` (default 120) it sends the session one message over AHP: "Trim due (650 MiB, threshold 400 MiB, due for 2 h): at your next safe point, write the handoff addendum … and the request file …, then stop", which also says to start no new background or overlapped work. It repeats at most every `trim.nudgeEveryMinutes` (default 60). A nudge to a busy chat is refused by the send (the watcher never interrupts a turn) and tried again on the next run; it counts only once delivered.
2. **Notify.** After `trim.notifyAfterMinutes` (default 720, so 12 hours) you get a desktop notification ("Agent log trim overdue"), repeated as often while the trim stays due.
3. **Forced trim, as a last resort.** When the log passes `trim.forceAtMiB` (default twice `thresholdMiB`, so 800 MiB), the watcher trims without a request, but only after checking for itself what the agent would otherwise vouch for:
   - the session is idle on two checks `idleRecheckSeconds` apart, as for a requested trim: not listed as active by the host, the last turn ended, and the log quiet for `trim.forceQuietMinutes` (default 20, and at least `quietSeconds`). That is longer than a requested trim waits, so a background agent waiting on a slow model call, or a watchdog sleep, has time to write;
   - **nothing works under the host**, from the OS process tree (Windows: CIM; macOS and Linux: `ps`), compared between the two checks: no process under the host starts or exits, none uses more than `trim.forceCpuSeconds` (default 2) of CPU, and no other Copilot runtime (a subagent's, or another session's, which a host restart would also stop) runs under it. The host's own processes down to the session's runtime are left out, and so is `conhost.exe`. Long-lived idle processes pass: on a real Windows host every runtime had a `conhost.exe`, MCP servers (`cmd.exe` running `dotnet` or `node`) and idle shells under it at all times, so "no child processes at all" would never be true;
   - every requested-trim safety check: no other runtime has the session open, a tested Copilot version, a known log layout, and a successful compaction to cut at.

   If every check passes, it trims as a requested trim does (stop the host, archive, trim, restart), appends a short addendum to the handoff file (the start of the latest compaction summary and why the trim was forced), and sends a continue saying the trim was forced, that anything running was stopped with the host, and to re-read the handoff. If any check fails, nothing is stopped: you get a notification with the reason ("forced trim not done", at most once per `notifyAfterMinutes`), the nudges go on, and the next run checks again. Set `trim.forceAtMiB` to `0` to turn forced trims off.

When `trim_due` first became true, and when the last nudge and notifications went out, are kept in `<stateDir>/trim-due-<instanceName>.json`, so a restart does not reset the clock; the record is cleared once the trim is no longer due. A network or stall resume sent in the same run holds the nudge and the forced trim back until the next run. Every decision is logged, and `--dry-run` prints each one without sending, trimming or writing anything (in a dry run the two idle checks follow each other at once).

Forced trims are on by default. The threshold is conservative (twice the trim threshold, far past where the agent was asked and nudged), the checks are stricter than for a requested trim, and a failed check only notifies. Leaving it off risks the failure above: a log that grows without limit until a person notices. What the checks cannot see is work inside the runtime that neither writes the log nor uses a process, such as a background agent waiting longer than `forceQuietMinutes` on one model call; that work is lost, and the forced continue tells the agent to check and restart what was stopped.

### Network resume

On every run with no trim request, the watcher also checks the end of the session log. It sends a continue only when all of these hold:

- The last turn ended in a `session.error` whose message is a network error (DNS, `ECONNREFUSED`, `ECONNRESET`, a timeout, 500/502/503/504), and the session hasn't worked since.
- The error isn't an auth, quota, rate-limit, content-policy or cancel error, or anything unrecognised. Those need you; the watcher logs once that it won't resume and leaves the session alone. One exception: a missing Copilot sign-in on the host (see the trim's outcome check above). Its continue is handed to the pending continue (kind `auth`), which retries it every run until the sign-in is back, and you get one notification: sign in to GitHub Copilot in VS Code, and the owed continue then goes out by itself. Nothing is owed again while a continue is already owed.
- The error is at least `resume.quietMinutes` old, and the log has been quiet that long. The host's session listing is not checked: a turn that dies on an error never writes `assistant.turn_end`, and the host can keep listing the session as active, so that check would never pass (seen live: a DNS error left a session idle 3.7 hours with every run "waiting"). The send itself still refuses if the chat has a turn in progress.
- The model API's host (taken from the error message) resolves and accepts a connection. While it doesn't, the watcher just checks again next run.

The message tells the agent when the error happened and to check where it was (git state, running work, the handoff) before resuming. Each error gets at most `resume.maxTries` continues, `resume.retryMinutes` apart, and there are at most `resume.maxPerDay` continues across all errors in 24 hours, so an API that accepts connections but fails every turn can't cause an endless loop. After that one notification asks you to step in. Set `resume.enabled` to `false` to turn it off.

### Stall resume

An agent that starts background work (a shell with `mode: "async"`, a task with `mode: "background"`) usually ends its turn and is woken by a system notification when that work finishes. If the notification never arrives, the session sits idle until someone types. This has been seen on a real standalone host: after a network error, no completion notification was delivered for the rest of the session, and the orchestrator waited 5.5 hours on a consult that had finished in 17 minutes.

On every run with no trim request, the watcher sends a continue when all of these hold:

- The last working turn (the last turn that called tools) launched background work, and the session hasn't worked since.
- That turn didn't call `task_complete` or `ask_user` (a deliberate stop), and the log doesn't end in an error (network resume handles those).
- The log has been quiet for `stall.quietMinutes`, or for the longest `Start-Sleep` in that turn plus 5 minutes if that is longer, and the session is idle on the host.
- The host lists no live background work for the chat (`backgroundWork` in its AHP snapshot). Work still listed will wake the agent when it ends. If the list cannot be read, this check is skipped.

The message says when the agent stopped and which work it was waiting on, and tells it to check that work's output and to wait in the foreground for anything still running. Each stall gets at most `stall.maxTries` continues, and there are at most `stall.maxPerDay` across all stalls in 24 hours; then one notification asks you to step in. Set `stall.enabled` to `false` to turn it off.

This came from a real run: a DNS failure at 09:34 stopped an orchestrator that then sat idle for more than six hours until a person noticed.

### Stop resume

Network and stall resume treat `task_complete` as a deliberate stop. But an agent can end its session with `task_complete` right after finishing an item, with no reason to stop. On a real standalone host an orchestrator did that at 10:14 and sat idle until 18:23.

So a deliberate stop other than a trim now leaves a marker, `files.stopMarker` (default `logs/agent-stop.json`; the goal loop uses `.goal-loop/agent-stop.json`), as a trim leaves its request:

```json
{ "stopped_at": "2026-11-27T10:45:00Z", "reason": "needs a product decision", "needs": "choose A or B" }
```

On every run with no trim request, the watcher looks at the end of the log:

- **When it sends a continue.** The log's last act is `task_complete`, and nothing has worked since. The runtime unloads the session by itself about 30 seconds later, and that unload (a `sessionEnd` hook with reason `user_exit`, then `session.shutdown`) doesn't count as anyone leaving. Nothing explains the stop: no trim request, no owed continue, no trim request archived from 30 minutes before to 5 minutes after the stop, and no marker for this stop. The stop is `stop.quietMinutes` old, and the log has been quiet that long. One continue then says the stop was unexplained, restates which stops are allowed, and asks the agent to write the marker and stop again if it meant to stop. A stop it was right to make costs one turn.
- **When it leaves the session stopped.** If the marker belongs to this stop, the watcher sends nothing and notifies you once, with the marker's `reason` and `needs`. A marker belongs to a stop in one of two ways. If it was written after the last `task_complete` before it, with no work in between, it was marked after the fact. Otherwise it belongs to the first `task_complete` after it: the agent marking the stop it is about to make. `stopped_at` is read as UTC even without a `Z`. Once the session works after the stop the marker records, the marker moves to `files.stopHistory`.

Each stop gets at most `stop.maxTries` continues, `stop.retryMinutes` apart. There are at most `stop.maxPerDay` continues across all stops in 24 hours. After that, one notification asks you to step in. A continue whose turn fails because the host has no Copilot sign-in is handed to the pending continue, which retries it every run for about a day. Set `stop.enabled` to `false` to turn stop resume off.

The [agent snippet](agent/snippet.md) and the goal-loop Orchestrator both tell the agent to write the marker before any deliberate stop other than a trim.

### Restart resume

A host update or crash can restart the host's runtime while a turn is running. The host keeps listening, but the session's lock (`inuse.<pid>.lock`) still names the dead runtime, and the new runtime hasn't loaded the session. A lookup by live runtime finds nothing, and no resume runs. Seen on a real standalone host: an update restarted the runtime in the middle of a tool call, and the orchestrator sat idle until a person resumed it.

When no session runs under the host, the watcher falls back to the session the status file names. It uses that session when its log was written in the last 24 hours and no lock on it belongs to a live runtime anywhere. A lock is dead when its process is gone, or its PID now belongs to a process started after the lock was written. A session the runtime unloaded cleanly holds no lock at all. Such an *orphaned* session is never trimmed, with one exception (below). It is still resumed:

- If its last turn never ended (no `assistant.turn_end`, no `session.error`) and the log has been quiet `restart.quietMinutes`, one continue says the tool call in progress was lost and its result will never arrive. It sends at most `restart.maxTries` per lost turn, then one notification. On a missing Copilot sign-in the continue is handed to the pending continue.
- Network, stall and stop resume run on it as usual.

**A trim after a clean shutdown.** After the agent requests a trim and stops, the host can unload the session and its runtime exit, so the session is orphaned. Seen live: every run then refused the trim, and the session sat idle for 2.5 hours. The watcher now trims an orphaned session when its log ends with `session.shutdown` written at or after the request's `requested_at` (and the request names this session, or no session): the session is loaded nowhere, so a trim is safe.

### Port held by another process

Seen with the same design: a trim stopped the host, but its port stayed listening under the dead host's PID, because a hung child process had inherited the listening socket. The host start saw the port listening and did nothing, every continue failed with a WebSocket error, and the session sat idle for hours. So when the port is already listening, `host start` (and the trim's host start) first asks who owns it: `netstat -ano` on Windows, `lsof` (else `ss`) on macOS and Linux. The owner is the host when `code agent ps` lists the standalone host on the port and the owner is that process or above or below it in the process tree. If the process query fails, or `code agent ps` lists no host at all, host start cannot tell and keeps the old behaviour. A dead owner, or a live one that is not the host, means the host cannot start: the start fails, and the watcher notifies you once per holder, with its PID, image name and, for a dead owner, the live processes it left behind. The watcher never kills it. A watcher run that finds no host but a listening port checks the same way. If the owner cannot be told, the old behaviour stands.

### Model changes

Seen with the same design: a content-policy refusal made Copilot fall back to an older model by itself, and nothing noticed. Every run, the watcher reads the end of the log for the main session's last `session.model_change` whose `data.newModel` differs from `data.previousModel`, and notifies once per change, naming both models and the time. A subagent's model change (it carries a top-level `agentId`) and the model each assistant message records are ignored, as are changes of only the reasoning effort. With `copilot.expectedModel` set, only a change away from that model is reported. A change older than 24 hours is not reported. The watcher changes nothing about the session.

## Setup

Requirements: Node 22 or newer (the built-in WebSocket is used), VS Code stable with the `code` CLI on PATH, and Copilot in VS Code's Agents window. The Copilot CLI is optional; if it is installed, its version is checked.

Install it as a command:

```bash
npm install -g copilot-forever
```

The scheduled tasks run the kit from where npm installed it, so `npx` alone is not enough for this part: `install` refuses to run from the npx cache. To work from a clone instead, run `npm ci && npm link` in it, and keep the clone where it is. Without `npm link`, use `node bin/copilot-forever.mjs` wherever `copilot-forever` appears below.

**1. Configure.** Run this in the folder where you want the config file to live:

```bash
copilot-forever init --repo /path/to/your/repo
```

This writes `copilot-forever.config.json` and creates the connection token at `~/.copilot-forever/token.txt`, readable by your user only. Edit the config as needed; see [Configuration](#configuration).

**2. Teach the agent.** Paste the output of the next command into your custom agent file (for example `.github/agents/orchestrator.agent.md`). It is [agent/snippet.md](agent/snippet.md) with your configured paths filled in.

```bash
copilot-forever snippet --config copilot-forever.config.json
```

Add the files the kit writes to `.gitignore` (by default `logs/session-log-status.json`, `logs/trim-request.json`, `logs/trim-history/`). Keep the handoff file wherever suits you.

**3. Check.**

```bash
copilot-forever doctor --config copilot-forever.config.json
```

**4. Install the schedule.** Run it from an ordinary terminal, not from inside an agent's shell.

```bash
copilot-forever install --config copilot-forever.config.json
```

| OS | What `install` creates |
|---|---|
| Windows | Task Scheduler tasks **copilot-forever host** (at logon, after 30 s) and **copilot-forever watch** (every N minutes, no overlapping runs). Both run as you, interactive, least privilege, through Windows PowerShell in a headless console (no window). |
| macOS | launchd agents `local.copilot-forever.host` (RunAtLoad, no KeepAlive) and `local.copilot-forever.watch` (StartInterval) in `~/Library/LaunchAgents`. |
| Linux | systemd user units `copilot-forever-host.service` (enabled, `Type=simple`, runs `host start --foreground`) and `copilot-forever-watch.timer` (enabled and started). For the host to run without an open login session, run `loginctl enable-linger` yourself. |

Start the host now (otherwise it starts at your next logon):

```bash
copilot-forever host start --config copilot-forever.config.json
```

**5. Point VS Code at the host.** Add the standalone host to VS Code's remote agent hosts (the `chat.remoteAgentHosts` user setting; see VS Code's documentation for its current format) with address `localhost:47801` and the token from the token file. Then, in the Agents window, start a **new** session on that host with your repo folder and custom agent.

The standalone host lists its own sessions only. An existing session from VS Code's editor host cannot be moved onto it, so moving to the standalone host costs one last handover: have the old session write a handoff and stop, then start the new session from that handoff.

**6. Check it survives.** Quit VS Code completely while the agent works, then reopen it. The session keeps running, and `copilot-forever host status` shows it.

To remove the schedule:

```bash
copilot-forever uninstall --config copilot-forever.config.json
```

Uninstall leaves a running host running, because stopping the host stops the agent. Add `--stop-host` to stop it too.

## Commands

Every command accepts `--config <file>` and `--dry-run`. With `--dry-run`, every check runs but nothing is written, stopped, trimmed, started or sent.

| Command | What it does |
|---|---|
| `init --repo <folder>` | Writes a starter config and creates the token file. |
| `doctor` | Read-only checks: config, the `code` CLI, Copilot versions, the token file's permissions, installation, port, host, session, log layout and whether a trim point exists. |
| `host start [--foreground] [--direct]` | Starts `code agent host --host localhost --port <port> --connection-token-file <token> --new-instance` with a clean environment, unless the port is already listening. With the schedule installed (and `host.startVia` `auto`) it asks the host service to start it; `--direct` spawns it here instead, for this run only (`host.startVia: direct` does that always). The Windows host task uses `--direct`. `--foreground` supervises it (used by systemd and launchd). |
| `host stop` / `host status` | Stops the standalone host's process tree (and with it the session's runtime) or shows it. |
| `watch [--force]` | One watcher run, as described above. `--force` accepts an untested Copilot version; the log layout is always checked. |
| `trim <session-id> [--copy <new-id>]` | Trims a stopped session by hand. `--copy` writes a trimmed copy under a new session id and leaves the source untouched. It refuses while a process in `inuse.<pid>.lock` is alive. |
| `continue [--session <uri>] [--text <msg>] [--probe]` | Sends the continue message (by default to the status file's `ahp_session`). `--probe` is read-only and prints the session's and chat's state. |
| `install` / `uninstall [--stop-host]` | Manages the OS schedule. |
| `snippet` | Prints the agent-side instructions with your paths filled in. |
| `report [--session <id\|path>] [--out <file>] [--json]` | Read-only timing report from the session log (and its trim archives): where the time went (subagents, Orchestrator, waiting for a message, waiting on background commands, quiet, stopped), per role, per issue (runs, wall time and tokens of each role, from the issue each run's task names), per task kind (intake, build-prompt, repair, delta review) and per subagent run, with effort, model and tool time, tokens and Copilot's usage figures, a cost warning when a role other than the builder took more than `budget.maxRoleSharePct` of the agents' time, plus the size of the commits made in the session's span (lines changed per commit, review runs per commit) from `git log` in the repository. Without `--session` it reports on the session in the status file, else the newest session in `repoFolder`. A path needs no config; archives then come from `<COPILOT_HOME>/session-archive`. |

Logs: `~/.copilot-forever/logs/copilot-forever.log` (the kit) and `host-<instanceName>.log` (the host's own output, with the token masked).

## Configuration

`copilot-forever.config.json` is found at `--config`, then `$COPILOT_FOREVER_CONFIG`, then `./copilot-forever.config.json`, then `~/.copilot-forever/config.json`. Only `repoFolder` is required. Relative paths under `files` and `agentFile` resolve against `repoFolder`; other relative paths resolve against the config file's folder. `~` is expanded. [copilot-forever.config.example.json](copilot-forever.config.example.json) lists every key with its default.

| Key | Default | Meaning |
|---|---|---|
| `repoFolder` | (required) | The folder the session works in (its `cwd`). |
| `agentFile` | `.github/agents/orchestrator.agent.md` | Your custom agent. The continue step refuses if the chat's last message names a different agent, and uses this agent when the chat has no earlier user message. |
| `instanceName` | `copilot-forever` | Names the scheduled tasks and units. Change it to run a second instance (with another port). |
| `copilotHome` | `$COPILOT_HOME` or `~/.copilot` | Where `session-state/` lives. |
| `stateDir` | `~/.copilot-forever` | Token, logs, lock. |
| `host.codeCommand` | `code` | The VS Code CLI: a command name or `[executable, ...args]` (for example `code-insiders`). |
| `host.port` | `47801` | Localhost port of the standalone host. |
| `host.tokenFile` | `<stateDir>/token.txt` | Connection token, created owner-only if missing. |
| `host.passEnv` | `[]` | Extra environment variables to pass to the host (see Security). |
| `host.startVia` | `auto` | `auto` starts the host through the installed service; `direct` always spawns it. |
| `trim.thresholdMiB` | `400` | `trim_due` becomes true at this log size. |
| `trim.archiveDir` | `<copilotHome>/session-archive` | Where full logs are archived before a trim. |
| `trim.nudgeAfterMinutes` / `nudgeEveryMinutes` | `120` / `60` | When an overdue trim's first nudge goes to the agent, and how often it repeats. `nudgeAfterMinutes: 0` turns nudges off. |
| `trim.notifyAfterMinutes` | `720` | When you are notified that a trim is overdue, and how often again. `0` turns it off. |
| `trim.forceAtMiB` | `null` (2 × `thresholdMiB`) | Log size at which the watcher trims without a request, once its own checks pass. `0` turns forced trims off. |
| `trim.forceQuietMinutes` / `forceCpuSeconds` | `20` / `2` | A forced trim needs the log quiet this long, and no process under the host using more CPU than this between the two idle checks. |
| `watch.intervalMinutes` | `10` | Watcher schedule. |
| `watch.quietSeconds` / `idleRecheckSeconds` | `120` / `90` | Idle detection. |
| `watch.staleHostMinutes` | `30` | Notify when the host still lists the session as running although its last turn ended this long ago. `0` turns it off. |
| `watch.continueTries` / `continueTimeoutSeconds` | `3` / `180` | Continue attempts, and how long to wait for the agent to start working. |
| `watch.firstTurnTimeoutSeconds` | `480` | How long the first try of the first continue after a host restart waits for the turn to start (the session loads its log first). |
| `watch.slowRunSeconds` | `600` | Log a warning, with the slowest steps, when one watcher run takes longer than this. `0` turns it off. |
| `watch.pendingContinueMaxTries` | `6` | Later watcher runs that retry a continue a trim could not deliver (about an hour at a 10-minute interval), then one notification. |
| `watch.turnOutcomeSeconds` | `90` | After each continue the host takes, how long the watcher reads the session log for the turn's first outcome (work started, or an error). `0` checks once. |
| `watch.pendingContinueAuthMaxTries` | `144` | Retries of an owed continue whose turn failed because the host has no Copilot sign-in (about a day at a 10-minute interval), then one notification. |
| `files.status` / `request` / `history` / `handoff` | `logs/…` | The files shared with the agent. |
| `files.stopMarker` / `stopHistory` | `logs/agent-stop.json` / `logs/stop-history` | The stop marker the agent writes before a deliberate stop, and where it is moved once the session works again. |
| `continueText` | (see example) | The continue message; `{handoff}` is replaced with the handoff path. |
| `resume.enabled` | `true` | Network resume on or off. |
| `resume.quietMinutes` / `retryMinutes` / `maxTries` / `maxPerDay` | `15` / `20` / `3` / `8` | How old the error must be, the gap between continues, the continues per error, and the continues across all errors in 24 hours. |
| `resume.apiHost` / `apiPort` / `probeTimeoutSeconds` | from the error / `443` / `5` | The model API reachability check. |
| `resume.text` | (see example) | The resume message; `{time}` is the error time and `{handoff}` the handoff path. |
| `stall.enabled` | `true` | Stall resume on or off. |
| `stall.quietMinutes` / `maxTries` / `maxPerDay` | `20` / `2` / `24` | The quiet time before a continue (at least the longest watchdog sleep plus 5 minutes), the continues per stall, and the continues across all stalls in 24 hours. |
| `stall.text` | (see example) | The stall message; `{time}` is when the turn ended and `{work}` the background work it launched. |
| `budget.maxRoleSharePct` / `minAgentMinutes` / `checkEveryMinutes` | `40` / `60` / `30` | The cost check. During a run the watcher reads the session log at most every `checkEveryMinutes`; once the agents have worked `minAgentMinutes`, a subagent role other than the builder that took more than `maxRoleSharePct` of their time gets one notification and a `cost_warning` in the status file, which the goal loop's Orchestrator acts on. `report` shows the same warning. `0` turns it off. |
| `stop.enabled` | `true` | Stop resume on or off. |
| `stop.quietMinutes` / `retryMinutes` / `maxTries` / `maxPerDay` | `15` / `20` / `2` / `6` | How old the stop must be, the gap between continues, the continues per stop, and the continues across all stops in 24 hours. |
| `stop.text` | (see source) | The stop message; `{time}` is when the agent stopped and `{marker}` the stop marker's path. |
| `restart.enabled` | `true` | Restart resume on or off. |
| `restart.quietMinutes` / `maxTries` | `5` / `3` | The quiet time before a continue to a session whose turn was lost, and the continues per lost turn. |
| `restart.text` | (see source) | The restart message; `{time}` is the last event's time and `{pids}` the dead runtime's PIDs. |
| `notify` | `true` | Desktop notifications (always logged as well). |
| `copilot.supportedMajors` / `knownLogVersions` | `[1]` / `[1]` | Version and log-layout gates; see Safety. |
| `copilot.expectedModel` | `null` | The model the session should run on. The watcher notifies once per change of the main session's model away from it; `null` notifies on every change. See [Model changes](#model-changes). |

## Safety

- **Version check.** A trim refuses if `copilot --version` or the session's runtime version (from the log header) has a major version other than `copilot.supportedMajors`. `--force` overrides this for one run.
- **Log-schema check.** Before anything is stopped, the whole log is parsed and checked. The first event must be `session.start` with a known `data.version` and the session's own id. Every event must have a `type`, a unique string `id`, and a `parentId` that is a string or null. Every `session.compaction_complete` must carry a boolean `data.success`. Anything else refuses the trim, and nothing is changed.
- **Only safe cut points.** The cut is the latest compaction whose completion has `success: true`. A failed compaction ([#4663](https://github.com/github/copilot-cli/issues/4663)) or one still in progress is never used.
- **Archive first, atomic replace, verify.** The full log is copied (and size-checked) before the trim. The trimmed log replaces the original by rename. It is then read back and checked, and the archive is restored if the check fails. The trim also refuses if the log changed while it was being read.
- **Never on a live session.** The trim refuses while any PID named in an `inuse.<pid>.lock` file is alive.
- **A forced trim checks for itself.** Without a request, the watcher trims only past `trim.forceAtMiB`, after its own idle checks, a process-tree check of everything under the host, and every requested-trim check; otherwise it notifies. See [Overdue trims](#overdue-trims).
- **One host per session.** The Agents window can open a session through a second host while its own host still runs it (seen on a real machine: another repository's session, run by its own host on localhost:47801, was opened through this kit's host on localhost:47811, and messages meant for this kit's chat went to that copy). Two runtimes then write one log. On every run the watcher looks for sessions held by a live runtime under this host and by another runtime of the same executable; a lock counts only if its process started before the lock was written, so a stale lock whose PID was reused does not. It logs them and notifies once per episode, `doctor` warns about them, and a trim of such a session is refused. The watcher never closes either copy. The notice names the other host where `code agent ps` shows it, and says which copy to close: for this repository's session, the copy in the other host; for another folder's session, the copy in this host (stop any turn in its chat, then `host stop` and `host start` while your own session is idle).
- **Dry run everywhere.** `--dry-run` works on every command.
- **One run at a time.** The watcher takes a lock file; overlapping scheduler runs skip. Because a run that is still busy blocks the next one, trims included, each run reads the trim request first, and again before each slow check (network resume, stall resume, overdue trim), so a request written while a run works is trimmed by that run. The log checks never parse the log whole: they find lines by scanning backwards for newlines, parse lines up to 64 KiB, and read only the type, id, timestamp and parent of longer ones. Events can be megabytes each, and seen on a real machine with the same design, a run spent more than 12 minutes in those checks on a ~690 MB log while the scheduler skipped the run that would have trimmed. A run over `watch.slowRunSeconds` is logged with its slowest steps.
- **Hidden helpers.** Every process the kit starts (`code agent ps`, the PowerShell process listing, `copilot --version`, the notifier, the host itself) is started with no console window, so nothing pops up on your desktop while the scheduled watcher runs. Each run logs one line naming the helpers it ran, how often and how long, instead.

## Limits

- **`events.jsonl` is an internal, undocumented format.** It can change in any Copilot release. The schema check is the guard: when the layout changes, the trim refuses rather than guessing. The check matches the logs of Copilot CLI 1.0.x and of VS Code's bundled runtime (1.0.10x) as of November 2026.
- **The Agent Host Protocol is pre-production.** The spec is public and versioned (1.1.0 at the time of writing), but VS Code's standalone `code agent host` is new. The `code agent ps --json` output this kit reads is not a documented interface.
- **Trims only shrink sessions that have compacted.** A session that has never completed a compaction cannot be trimmed.
- **One session per repo folder.** If several sessions under the host work in the same folder, the largest log wins.
- **Windows:** Task Scheduler starts node through Windows PowerShell inside `conhost.exe --headless`, so no console window appears. (`-WindowStyle Hidden` alone lets a window flash on every run.) After upgrading the kit, run `install` again to update existing tasks.
- **Linux/macOS:** desktop notifications need `notify-send` or `osascript` and a desktop session. Otherwise they appear only in the log.

The goal loop adds its own:

- **Agents follow instructions; they are not enforced by code.** Caps, the STOP file, plan approval and the merge policy are rules in the agent files. The gate script, the reviewer-family check in bootstrap, branch protection on GitHub and the PR-only workflow are the hard guards. Turn on branch protection for the default branch (require a PR and passing checks) so a misbehaving agent cannot push to it.
- **Model ids change.** The default models in the config are the ones tested at the time of writing. Check that your Copilot plan offers them, and pick a reviewer from a different vendor than the builder.
- **Young.** The goal-loop templates are distilled from a loop that ran for months; this generic version has merged three batches of one app so far. Expect to tune the agent files for your own repository.
- **Not for small jobs.** On an app that fits in one sitting, a single agent session is faster and cheaper. See [When to use it](#when-to-use-it-and-when-not-to).
- **Cost.** A loop that runs for hours uses premium requests continuously. Watch your Copilot usage on the first runs, and keep `caps.maxBatchesPerRun` low until you know your rate.

## Persistent session or Ralph loop?

A **Ralph loop** is a `while` loop that runs the agent with a fresh context each time: every run starts cold, reads its state from files, does one unit of work and exits. GitHub's [awesome-copilot](https://github.com/github/awesome-copilot/tree/main/cookbook/copilot-sdk) has Ralph loop recipes for the Copilot SDK in five languages (`ralph-loop.md` in each language folder). They are the prior art for the goal loop's Ralph mode.

The goal loop runs either way. The **agent team is the same in both**: the Architect's plan and issues, the Builder, the cross-family Diff Reviewer with up to three review rounds, the Orchestrator's batching, one receipted gate per batch, one PR per batch, verified closure. What differs is what carries the Orchestrator from one batch to the next.

| | Persistent session | Ralph loop |
|---|---|---|
| How it runs | One Orchestrator session in VS Code's Agents window, on the standalone host | `copilot-forever loop --mode ralph`: a fresh `copilot -p` Orchestrator run per step (plan, file issues, one batch) |
| Memory between batches | The session's own context (summarised by compaction) plus the handoff file | The handoff file and the GitHub issues only |
| Watching and steering | Live: read the chat, type a correction, answer a question | After the fact: the run log, transcripts, PRs; steer by editing files or issues between runs |
| Plan approval | Reply `APPROVE PLAN` in the chat | `copilot-forever loop approve-plan` (bound to the plan's hash) |
| Survives VS Code quitting | Yes, through the standalone host | Not affected: it does not use VS Code |
| Log growth | Needs copilot-forever's trim | None: each run's log is small and thrown away |
| Depends on Copilot internals | Yes: `events.jsonl` layout, the Agent Host Protocol, `code agent ps` | No: only the Copilot CLI's documented flags |
| Tool approvals | As configured in the VS Code session | `--allow-all-tools` (required for non-interactive runs), with deny rules |
| Moving parts | Host service, watcher, trim, AHP client | One Node process and `copilot` |

**Ralph is simpler and more robust.** It is immune to log growth and to changes in Copilot's internal formats, a crash costs one run, and there is nothing to keep alive. **The persistent session is more present.** It is one live session you can watch and steer in VS Code, it remembers what went wrong earlier in the run, and copilot-forever keeps it alive across editor restarts and log growth.

The difference is smaller than it looks. A trim is effectively a soft restart: the session continues from its latest compaction summary, which is what Copilot's own compaction already does when the context fills. The persistent session keeps a little more than a Ralph run (the summary, the chat, the session's settings), and costs the keep-alive machinery.

Pick Ralph mode for unattended runs on a build machine or in a sandbox, or if you do not want to depend on Copilot internals. Pick the persistent session when you want to watch and steer.

## Security notes

- **Archived logs hold full transcripts.** Everything in `~/.copilot/session-archive/` is a complete copy of the session: prompts, tool calls, file contents, command output, and possibly secrets that appeared in any of them. Delete old archives when you no longer need them. On macOS and Linux each session's archive folder is mode `700` and each archive `600`; on Windows they inherit your profile folder's permissions.
- **The token file grants full control of the host.** Anyone with the token can drive your agent on localhost. It is created with mode `600` on macOS and Linux, and with an ACL for your user only on Windows. It is never logged: the host's startup banner is masked in its host log, and every log line passes through redaction.
- **Localhost only.** The host is always started with `--host localhost` and a connection token. The kit never passes `0.0.0.0` or `--without-connection-token`.
- **Clean environment.** The host, and every shell the agent opens, starts with an allowlist of OS variables (PATH, HOME/USERPROFILE, temp, locale and the like) plus any names in `host.passEnv`. Variables of whatever ran the command (for example VS Code's `VSCODE_*`, `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, other tools' session variables, tokens in your shell) do not leak into the long-lived agent. Run `install` and `host start` from an ordinary terminal.
- **Ralph mode runs with `--allow-all-tools`.** Non-interactive Copilot runs require it, so every run can execute any command. See [Permissions](templates/goal-loop/README.md#permissions-read-this-before-the-first-run) before the first run.
- **Sandbox if you auto-approve tools.** An agent that runs unattended for days with auto-approved tools can do anything your user account can. Prefer a dedicated user account, VM, container or dev box, keep credentials it does not need out of reach, and review what it pushes.

## Tested versions

| Component | Version |
|---|---|
| Copilot CLI | 1.0.100 (and the runtime VS Code bundles, 1.0.103-unstable, as recorded in session logs) |
| VS Code | stable 1.145 (`code agent host` standalone host) |
| Agent Host Protocol | 1.1.0 negotiated with the host (1.0.0 and 0.9.0 offered as fallbacks) |
| AHP client | [`@microsoft/agent-host-protocol`](https://www.npmjs.com/package/@microsoft/agent-host-protocol) 1.0.0 |
| Node | 22 and 24 |
| OS | Windows 11: unit and end-to-end tests pass, and the reference scripts run a real session. macOS and Linux: CI (unit and end-to-end tests against the fake host, dry-run install) only; see below. |

**Not yet verified on macOS or Linux with a real host:** the launchd agents and systemd units (only generated and checked by tests), `host start --foreground` under a service manager, killing the real host's process tree, and desktop notifications. Reports are welcome.

## Development

```bash
npm ci
npm run build   # type-check (tsc over JSDoc)
npm test        # unit tests + end-to-end against a fake host
```

The tests use small synthetic `events.jsonl` fixtures ([test/fixtures](test/fixtures), regenerated by `make-fixtures.mjs`), a fake AHP WebSocket server ([test/fake-ahp-server.mjs](test/fake-ahp-server.mjs)), and a fake `code` CLI ([test/fake-code.mjs](test/fake-code.mjs)). The fake CLI runs a fake host process tree, so the end-to-end test covers the full cycle: host start, dry run, status, refusal, stop, trim, restart (after the old host's port has closed) and continue. [test/resume.test.mjs](test/resume.test.mjs) covers the network and stall resume decisions, their caps and the API check.

The goal-loop tests ([test/goal-loop.test.mjs](test/goal-loop.test.mjs)) run the gate script in temporary Git repositories (pass, fail, dirty tree, tests that change tracked files, `--verify` after a new commit), render every template, run the bootstrap dry and for real, and check that no project-specific vocabulary appears in the kit, the templates or the demo.

## License

[MIT](LICENSE) © 2026 Sean Galliher
