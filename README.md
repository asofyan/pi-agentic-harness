# pi-agentic-harness

Fryxell-style **harness backbone** for [pi](https://github.com/earendil-works/pi): an explicit
plan → execute → verify → communicate loop for work delegated to sub-agents.

Inspired by Scott Fryxell's *[The Harness Is the Thing](https://scott-fryxell.github.io/blog/the-harness-is-the-thing/)*
and the *[Building an Advanced Agentic Harness](https://data4sci.com/blog/building-an-advanced-agentic-harness)*
series (planner/worker/critic separation, DAG plans, budgets, verification hierarchy).

## What's inside

| Part | What it does |
|------|--------------|
| `extensions/index.ts` | Registers **9 harness tools** callable by the orchestrator *and* any sub-agent: `harness_plan_open`, `harness_add_node`, `harness_node_status`, `harness_plan_status`, `harness_plan_report`, plus the detached-job set `harness_dispatch`, `harness_jobs`, `harness_job_result`, `harness_job_cancel` (and the `/harness-jobs` slash command). Plan state lives in `<project>/.harness/plan.json` (atomic writes + cross-process file lock); background jobs live in `<project>/.harness/jobs/`. |
| `extensions/index.ts` (detached runner) | `harness_dispatch` spawns one detached `pi -p --mode json` per task through a small runner (`node .harness/jobs/runner.mjs`). Close pi and the jobs keep running; reopen the project and the watcher resumes, delivering each result as a `harness-job` message. |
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
   harness_dispatch       …or hand a node to a detached job and keep working (does not block)
4. harness_plan_status    check pressure; > 0.9 → degrade to cheap checks (tests/lint)
5. harness_plan_report    finalize .harness/report.md, then @promoter communicates the work
```

Failure policy mirrors the data4sci harness: `missing_info` → **re-plan** (not blind
retry), `transient` → retry with backoff, `tool_misuse` → self-correct, `fatal` → halt.

## Detached jobs — wait without being blocked

`subagent()` blocks the turn until the child `pi` exits. `harness_dispatch` does not:

```
harness_dispatch ─► runner (detached, own process group) ─► pi -p --mode json
        │                                                     │
        └── returns in ~10 ms, pi keeps working               └── writes <id>.result.json
                                                                          │
watcher (2 s tick) ─► job done ─► pi.sendMessage({ customType: "harness-job" },
                                                { deliverAs: "followUp", triggerTurn: true })
```

| Property | Value |
|---|---|
| Detach | `spawn(..., { detached: true })` + `unref()` — closing pi does not kill the job |
| Result | `.harness/jobs/<id>.result.json` — final assistant text, exit code, model, usage/cost |
| Wake-up | the watcher sends a `harness-job` message; pi continues the plan from it |
| Restart-safe | `session_start` resumes watching jobs still `running` when pi was closed mid-flight |
| Two sessions | finalisation happens inside the file lock — no duplicate notifications |
| Opt out of waking | `HARNESS_AUTOWAKE=0` delivers the result as a message without starting a turn |
| Poll cheaply | `harness_jobs` (status + log tail) · `harness_job_result <id>` · `harness_job_cancel <id>` |

Each job carries the agent name, the plan `nodeId` it represents (the node is marked
`running` on dispatch), and its working directory; the agent definition supplies the
model, tool allowlist and system prompt.

## Development / layout

```
pi-agentic-harness/
├── package.json          # pi manifest (extensions only; agents ship as data + installer)
├── extensions/
│   └── index.ts          # harness_* tools + detached job runner + agent seeding (idempotent)
└── agents/               # 8 agent definitions (source of truth)
```

Runtime artifacts inside a project (never committed): `.harness/plan.json`,
`.harness/report.md`, `.harness/jobs/<id>.{job.json,spec.json,log,result.json}`.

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
and [Data For Science](https://data4sci.com/blog/building-an-advanced-agentic-harness).