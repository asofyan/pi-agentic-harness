# pi-agentic-harness

Fryxell-style **harness backbone** for [pi](https://github.com/earendil-works/pi): an explicit
plan → execute → verify → communicate loop for work delegated to sub-agents.

Inspired by Scott Fryxell's *[The Harness Is the Thing](https://scott-fryxell.github.io/blog/the-harness-is-the-thing/)*
and the *[Building an Advanced Agentic Harness](https://data4sci.com/blog/building-an-advanced-harness)*
series (planner/worker/critic separation, DAG plans, budgets, verification hierarchy).

## What's inside

| Part | What it does |
|------|--------------|
| `extensions/index.ts` | Registers **11 harness tools** callable by the orchestrator *and* any sub-agent: the plan set `harness_plan_open`, `harness_add_node`, `harness_node_status`, `harness_plan_status`, `harness_plan_report`, plus the background-job set `harness_dispatch`, `harness_jobs`, `harness_job_result`, `harness_job_cancel`, `harness_job_send`, `harness_job_close` (and the `/harness-jobs` slash command). Plan state lives in `<project>/.harness/plan.json` (atomic writes + cross-process file lock); background jobs live in `<project>/.harness/jobs/`. |
| `extensions/jobs.ts` | Durable job lifecycle: file lock with ownership token, finalize-on-read, per-turn claim for delivery, runner v3 (result written atomically even on crash). |
| `extensions/index.ts` (detached runner) | `harness_dispatch` spawns one detached `pi --mode json -p --session <abs .harness/jobs/<id>.session.jsonl>` per task through a small runner (`node .harness/jobs/runner.mjs`) — each job keeps a **persistent pi session**. Close pi and the jobs keep running; reopen the project and the watcher resumes, delivering each per-turn result as a `harness-job` message. |
| `extensions/index.ts` (agent seeding) | After registering the tools, the same extension seeds `agents/*.md` into `~/.pi/agent/agents/` on `session_start`. **Idempotent & non-destructive** — existing agent files (incl. your customizations) are never overwritten. |
| `agents/*.md` | **8 phase-aligned sub-agent definitions** mapping to the Fryxell arc, each with a mandatory *Harness Protocol* (open plan → mark node running → do work → mark done/failed with evidence): |

| Agent | Phase (Fryxell) | Model (default) |
|-------|-----------------|-----------------|
| `explorer`, `librarian` | **explore** — research & mapping | deepseek-v4-flash |
| `oracle` | **plan** (architecture) + **critic** (review/simplify) | deepseek-v4-pro |
| `fixer`, `designer` | **worker** — execute plan nodes | flash / minimax-m2.7 |
| `observer` | **critic** — visual evidence | deepseek-v4-flash |
| `council` | **critic** — multi-model consensus | deepseek-v4-pro |
| `promoter` | **promoter** — communicate the finished work | deepseek-v4-pro |

The Harness Protocol is enforced inside every agent definition: agents must locate
their node, mark it `running`, complete it with evidence (`path:line`, test output),
or mark it `failed` with an error class (`transient | tool_misuse | missing_info | fatal`).

## Install

Requires the **prerequisite** `pi-agents` extension — it provides the `subagent`
tool and discovers agent definitions from `~/.pi/agent/agents/`. Install it first,
then:

```bash
pi install git:github.com/asofyan/pi-agentic-harness@v1.0.0
```

Try without installing (temporary):

```bash
pi -e git:github.com/asofyan/pi-agentic-harness
```

After install, `/reload` (or restart pi). The 8 agents appear in the `subagent` tool
(`/agents` lists them), and the `harness_*` tools are available to every session.

> **Security:** pi packages run with full system access. Review the source
> (`extensions/`, `agents/`) before installing. Plan files are written inside
> your project (`.harness/`).

## Usage — the loop

Every non-trivial task flows through the harness:

```
1. harness_plan_open      goal = one sentence
2. harness_add_node       nodes per phase: explore → plan → worker → critic → promoter (deps + acceptance)
3. subagent()             delegate a node you need answered in the very next step (blocks)
   harness_dispatch       …or hand nodes to background jobs and keep working (does not block)
4. harness_plan_status    check pressure; > 0.9 → degrade to cheap checks (tests/lint)
5. harness_plan_report    finalize .harness/report.md, then @promoter communicates the work
```

Failure policy mirrors the data4sci harness: `missing_info` → **re-plan** (not blind
retry), `transient` → retry with backoff, `tool_misuse` → self-correct, `fatal` → halt.

## Detached jobs — the day-long main-session loop

`subagent()` blocks the turn until the child `pi` exits. `harness_dispatch` does not:
each task becomes a background job running in **its own process group with its own
persistent pi session** — closing pi does not kill it. You keep working in the main
session; the result comes back as a message, and you decide what to do with it.

```
harness_dispatch A B C ─► runner detached (own process group) ─► pi --mode json -p
        │                                                             │
        └── returns in ~10 ms, main session keeps working             └── writes <id>.turn-N.result.json
                                                                                 │
watcher (2 s tick) ─► finished & unclaimed ─► pi.sendMessage({ customType: "harness-job" },
                                               { deliverAs: "followUp", triggerTurn: true })
```

A concrete flow:

```
1. harness_dispatch  [{agent:"explorer", task:"…"}, {agent:"fixer", task:"…"}]
   → two jobs run in the background; you keep working on something else
2. minutes later a "harness-job" message arrives → the turn wakes
   → harness_job_result <id>        read the result (a read marks it read: no later re-notify)
3. more work needed from that subagent?
   → harness_job_send <id> "lanjut bagian 2…"     ← SAME conversation, turn 2
   → its result arrives as another harness-job message
4. done with that job?
   → harness_job_close <id>         session file kept; reopen later with
                                     harness_job_send <id> "…" reopen:true
5. back to work — nobody is blocking you.
```

### Persistence & delivery semantics

| Aspect | Behavior |
|---|---|
| Prompt | initial turn `Task: …`; follow-ups `Lanjutan: …` (passed after `--`) |
| Session | every job has `.harness/jobs/<id>.session.jsonl`; `harness_job_send` continues the same conversation (turn increments; result `<id>.turn-<N>.result.json`; log gets an `=== turn N ===` marker) |
| Send while running | refused — there is no queue; wait for the result, or cancel/close first |
| Close | `harness_job_close` kills a running turn and marks the job closed; the session file is kept, reopen later with `harness_job_send … reopen:true` |
| Cancel | `harness_job_cancel` cancels only the current turn; the job stays open and continuable |
| Notifications | one per turn; the watcher (2 s tick) finalizes under the file lock and claims finished-undelivered jobs before sending — no duplicate notifications across sessions; on send failure the claim is released (compare-and-clear) |
| Restart | `session_start` picks up finished-but-undelivered results in the next session |
| Headless | sessions in `print`/`json` mode (no UI) do **not** watch/claim/deliver — a short `pi -p` in the same repo cannot swallow your results; read them with `harness_job_result` (or `/harness-jobs <id>`) instead |
| Read-once | reading a finished result via `harness_job_result` / `/harness-jobs <id>` sets `readAt` so it is never auto-notified later; subagents don't set `readAt` |
| Single main session | the supported model is **one main (TUI/RPC) session per project** |
| Subagent guard | subagents (`PI_SUBAGENT=1`) never watch/notify and cannot dispatch/send/close/cancel background jobs |
| Opt out of waking | `HARNESS_AUTOWAKE=0` delivers the result as a message without starting a turn |
| Poll cheaply | `harness_jobs` (status + log tail) · `harness_job_result <id>` · `harness_job_cancel <id>` |

### Durability

- Runner v3 writes the result **atomically even on errors** (uncaughtException /
  unhandledRejection / exit); per-turn result files with legacy turn-1 `result.json` fallback.
- A dead/undefined runner pid past a 3 s grace → `failed` (`runner berhenti tanpa menulis hasil`).
- The job lock carries an ownership token; stale takeover only when mtime > 10 s **and**
  the owner pid is dead.
- `spec.json` and `prompt.md` are written mode `0600`; the session transcript is
  `chmod 0600` after finalize. Cleanup archives job files (incl. session & turn results)
  of old, non-running jobs.

Each job carries the agent name, the plan `nodeId` it represents (the node is marked
`running` on dispatch), and its working directory; the agent definition supplies the
model, tool allowlist and system prompt.

## Development / layout

```
pi-agentic-harness/
├── package.json          # pi manifest (extensions only; agents ship as data + installer)
├── extensions/
│   ├── index.ts          # harness_* tools + watcher/notifikasi + agent seeding (idempotent)
│   └── jobs.ts           # durable job lifecycle: lock, finalize, claim, runner v3
├── test/
│   ├── cleanup.test.mjs  # 3 scenarios: arsip/cleanup plan & job lama
│   └── jobs.test.mjs     # 6 scenarios: runner e2e, pickup durable, finalize/dead-runner,
│                         #   lock ownership, multi-turn sesi, reset/legacy/grace
└── agents/               # 8 agent definitions (source of truth)
```

Runtime artifacts inside a project (never committed): `.harness/plan.json`,
`.harness/report.md`, `.harness/jobs/<id>.{job.json,spec.json,prompt.md,log,session.jsonl,turn-N.result.json,result.json}`
(`spec.json` & `prompt.md` mode 0600).

Run the tests:

```bash
npm test    # node --experimental-strip-types test/cleanup.test.mjs && …/test/jobs.test.mjs
```

Verified end-to-end with pi 1.7.0: dispatch → detached job completes → next session
notified → `harness_job_send` resumes the same child session (recalls the prior turn)
→ next session notified for turn 2.

### Cleanup of previous runs

`harness_plan_report` archives leftovers older than the current plan (loose `.harness/`
files and finished jobs from earlier runs), and `harness_plan_open` archives the whole
previous run before creating a new plan. Files move to `.harness/arsip/<stamp>-<label>/`
— nothing is deleted, running jobs and the current plan's `plan.json`/`report.md` are
never touched — so every new harness run starts from a clean `.harness/`.

Start `pi`, create a plan, and inspect `.harness/plan.json` while work proceeds —
the plan is an auditable trace of every step, who did it, and its evidence.

## License

MIT — see [LICENSE](LICENSE). Agent definitions and harness tooling are original
work of this repository's author; the ideas (planner/worker/critic, DAG plans,
budgets, verification hierarchy) follow the openly-published work of
[Scott Fryxell](https://scott-fryxell.github.io/blog/the-harness-is-the-thing/)
and [Data For Science](https://data4sci.com/blog/building-an-advanced-harness).
