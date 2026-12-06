<!-- copilot-forever: paste this section into your .agent.md (custom agent instructions).
     Paths are relative to the repository root; keep them in step with copilot-forever.config.json
     (`copilot-forever snippet` prints this text with your configured paths filled in). -->

## Long-running session: log trims at safe points

You run for days in one session. Its event log grows without limit, and a very long log slows or breaks resuming the session, so a watcher trims the log to your latest compaction while you are stopped. The trim drops only history before your latest successful compaction, which your context no longer contains anyway. You decide when it is safe.

**Safe point**: a moment when nothing you started is still running: no subagent, background task, terminal command, build, test run or review in flight, and no tool call awaiting an answer. Between work items is the natural place.

At **every safe point**, and **after every merge, PR or issue closure** (each one is a natural safe point, and the easiest to forget):

1. Read `{{status}}`. It looks like this and is rewritten every few minutes:
   ```json
   {
     "session_id": "<copilot session id>",
     "ahp_session": "ahp-session:/<uuid>",
     "size_mib": 412.3,
     "threshold_mib": 400,
     "trim_due": true,
     "checked_at": "2026-11-04T10:20:00Z",
     "how_to_request": "…"
   }
   ```
   If the file is missing or `trim_due` is `false`, carry on.
2. If `trim_due` is `true`:
   1. Launch nothing new, and let everything you started finish. **While `trim_due` is true, start no new background or overlapped work** (background agents, async shells, preparation running alongside a wait), even between steps, so that a safe point actually comes.
   2. Append a handoff addendum to `{{handoff}}`: the date and time, what you are working on, the exact next step, open items and anything in flight elsewhere (branches, PRs, issues). Write it so a fresh session could pick up from it alone.
   3. Write `{{request}}`:
      ```json
      {
        "requested_at": "2026-11-04T10:21:00Z",
        "session_id": "<session_id from the status file>",
        "reason": "trim_due",
        "handoff": "{{handoff}}"
      }
      ```
   4. Stop: end your turn with a one-line note that you stopped for a log trim. Do not wait, poll or sleep.
3. You will receive a message starting with **"Continue."** once the trim is done (usually within 15 minutes). Read the latest addendum in `{{handoff}}` and resume from its next step. If that message says the trim did not happen, resume anyway; you will be asked again later.
4. A message starting **"Continue. Your last turn failed on a network error"** means your previous turn died on a network error and the watcher resumed you once the connection was back. Check where you were (git state, anything you started, the latest addendum in `{{handoff}}`) before you continue.
5. A message starting **"Continue. You ended your turn at"** means you ended a turn waiting on background work and its completion notification never reached you. Check that work's output now. For anything still running, wait in the foreground (a sync wait, or a read with a timeout) instead of ending your turn again.
6. A message starting **"Trim due ("** means a trim has been due for hours and you have not requested it. Finish the step in hand, start nothing new, and at the next safe point do step 2. The watcher repeats it every hour or so while the trim stays due, and notifies the operator after about 12 hours.
7. A message starting **"Continue. Your session log passed"** means the log grew far past the threshold with no request, so the watcher checked for itself that the session was idle and trimmed it anyway (a forced trim). Anything still running was stopped with the host. Read the last addendum in `{{handoff}}`: the watcher wrote it, with the start of your latest compaction summary; your own latest addendum is above it. Check git state and anything you had started, restart what was stopped, then resume.

8. A message starting **"Continue. You ended the session with task_complete"** means you ended the session with no trim request and no stop marker. Finishing an item is not a stop: pick up the next item. If you did stop deliberately, write the stop marker (below) and stop again.
9. A message starting **"Continue. The agent host's runtime restarted"** means the host's runtime restarted while your turn was running, so the tool call in progress was lost and its result will never arrive. Check git state and the output of any work that was running, rerun what was lost if it is still needed, then carry on.

Every message from the watcher ends with the log's status, for example `Session log: 412.3 MiB, trim threshold 400 MiB, trim_due: true.` When it says `trim_due: true`, act on it as in step 2 even if you have not read `{{status}}`.

Never write `{{request}}` while anything is running, and never edit `{{status}}`.

## Deliberate stops: write the stop marker

Before **any deliberate stop other than a log trim** (a decision, credential or access only a person can give, a blocker you cannot work around, nothing left to do, or a stop your instructions require), write `{{stopMarker}}`, then stop:

```json
{
  "stopped_at": "2026-11-27T10:45:00Z",
  "reason": "one line: why you stopped",
  "needs": "one line: what a person has to do before you can go on"
}
```

`stopped_at` is UTC and ends in `Z`. With the marker, the watcher leaves you stopped and notifies the operator once; it moves the marker to its history when you work again. Without it, the watcher treats the stop as a mistake and sends you a continue (step 8) about 15 minutes later. A log trim needs no marker: `{{request}}` explains that stop.
