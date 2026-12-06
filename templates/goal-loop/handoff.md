# Handoff

The Orchestrator appends an addendum here after every batch, before every stop and at every safe point. A fresh session resumes from the **latest addendum alone**, so each one is complete on its own. Newest at the bottom.

Template (copy for each addendum):

```markdown
## Addendum <UTC date and time>

- **Why this addendum:** batch done | safe point | log trim | stop file | cap reached | blocked | done
- **Goal:** .goal-loop/GOAL.md; plan .goal-loop/PLAN.md (approved <time>)
- **Run counts:** batches <n> of <caps.maxBatchesPerRun>; issues filed <n>; discovered issues filed <n>; build prompts <n> of <buildPrompts.maxPerRun>
- **Rigor:** profile <rigor.profile>, base tier <light | standard | full> (raised for this run: <yes, after #<n>, #<n> | no>); raises: #<n>: <from> to <to>, <E1-E5>, <one sentence of evidence>; or none
- **Build prompts:** #<n>: trigger <a | b | c | d>, <one sentence of evidence>, <size> bytes (used | discarded); or none
- **Cost warning:** <the status file's cost_warning and what you cut back>, or none
- **Merged:** #<pr> (closes #<n>, #<n>), ...
- **Open PRs:** #<pr>: <state, CI, what it waits for>
- **In flight:** <issue>, branch <name>, phase <build | review round N | gate | PR>, last commit <sha>
- **Next step:** <the exact next action>
- **Parked (needs a human):** #<n>: <decision needed, recommendation>
- **Gate receipts:** .goal-loop/receipts/<label>.json: <pass/fail, commit>
- **Acceptance review:** plan approved <time>; <n> blockers; <n> follow-ups; on <commit> (then one `  - blocker:` or `  - follow-up:` line per finding), or not yet
- **Acceptance filed:** plan approved <time>; <issue #<n> | parked | none>, or not yet
- **Notes:** <anything a fresh session would otherwise rediscover>
```

---
