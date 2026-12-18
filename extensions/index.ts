/**
 * agentic-harness — "tulang punggung" (backbone) ala Fryxell/data4sci.
 *
 * Memberi loop eksplisit untuk pekerjaan yang didelegasikan ke sub agents:
 *   plan (DAG) -> node status -> budget/pressure -> verification -> report.
 *
 * Tools (dipanggil oleh sub agents & orchestrator):
 *   harness_plan_open      mulai/atur ulang satu plan aktif per project
 *   harness_add_node       tambah node (fase Fryxell: explore/plan/worker/critic/promoter)
 *   harness_node_status    transisi status node + catat bukti + tagih budget
 *   harness_plan_status    snapshot plan: node, completion, budget pressure, guidance
 *   harness_plan_report    finalisasi: tulis .harness/report.md (fase promoter)
 *
 * Plus eksekusi lepas (detached):
 *   harness_dispatch       jalankan sub agent sebagai proses latar, balas seketika
 *   harness_jobs           daftar job latar + ekor log
 *   harness_job_result     hasil satu job
 *   harness_job_cancel     hentikan satu job
 *
 * Penyimpanan: <cwd>/.harness/plan.json + report.md. Ditulis atomik + file lock
 * agar aman dipakai sub agents paralel (proses pi terpisah). Job latar hidup di
 * <cwd>/.harness/jobs/ dan tetap jalan walau pi ditutup; saat sesi berikutnya
 * dibuka, watcher melanjutkan pemantauan dan mengirim hasilnya sebagai pesan.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { cleanupHarness } from "./cleanup";

// ---------------------------------------------------------------- state ---

interface PlanNode {
  id: string;
  role: string; // explore | plan | worker | critic | promoter | support
  task: string;
  deps: string[];
  acceptance?: string;
  model?: string;
  status: string; // pending | running | done | failed | blocked
  note?: string;
  evidence?: string;
}

interface Plan {
  id: string;
  goal: string;
  createdAt: number;
  nodes: Record<string, PlanNode>;
  trace: Array<{ ts: number; nodeId: string; status: string; note?: string }>;
  budget: {
    maxCalls: number;
    callsUsed: number;
    maxSeconds: number;
    startedAt: number;
  };
}

const DEFAULTS = { maxCalls: 40, maxSeconds: 3600 };

function harnessDir(cwd: string) {
  return path.join(cwd, ".harness");
}
function planPath(cwd: string) {
  return path.join(harnessDir(cwd), "plan.json");
}
function lockPath(cwd: string) {
  return path.join(harnessDir(cwd), ".lock");
}

/** File lock sederhana antir-proses (sub agents = proses pi terpisah). */
async function withLock<T>(cwd: string, fn: () => T): Promise<T> {
  const lock = lockPath(cwd);
  fs.mkdirSync(harnessDir(cwd), { recursive: true });
  const deadline = Date.now() + 5000;
  let fd: number | undefined;
  while (!fd) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch {
      if (Date.now() > deadline) throw new Error("harness: timeout menunggu file lock");
      await new Promise((r) => setTimeout(r, 50));
      if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 10_000) {
        try { fs.unlinkSync(lock); } catch { /* ignore */ }
      }
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

function loadPlan(cwd: string): Plan {
  const p = planPath(cwd);
  if (!fs.existsSync(p)) {
    throw new Error(
      "Belum ada plan. Panggil harness_plan_open dulu (atau minta orchestrator membuat plan).",
    );
  }
  return JSON.parse(fs.readFileSync(p, "utf-8")) as Plan;
}

function savePlan(cwd: string, plan: Plan) {
  fs.mkdirSync(harnessDir(cwd), { recursive: true });
  const tmp = planPath(cwd) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2));
  fs.renameSync(tmp, planPath(cwd));
}

// ----------------------------------------------------------- detach jobs ---

/**
 * Satu unit kerja latar: satu sub agent, satu tugas, satu proses `pi -p`.
 * Proses dijalankan oleh runner terpisah (detached) sehingga pi boleh lanjut
 * bekerja — atau ditutup — tanpa membunuh pekerjaan itu.
 */
interface Job {
  id: string;
  nodeId?: string;
  agent: string;
  task: string;
  cwd: string;
  model?: string;
  status: "running" | "done" | "failed";
  pid?: number;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  result?: string;
  error?: string;
  usage?: { cost?: number | { total?: number }; input?: number; output?: number; turns?: number };
}

function jobsDir(cwd: string) {
  return path.join(harnessDir(cwd), "jobs");
}
function jobFile(cwd: string, id: string, ext: string) {
  return path.join(jobsDir(cwd), `${id}.${ext}`);
}

/**
 * Runner terpisah: men-spawn `pi -p`, menyalin keluarannya ke log, lalu menulis
 * .result.json sekali di akhir (juga saat gagal). Karena hasil selalu mendarat
 * sebagai berkas, pemantau tidak perlu bergantung pada pid atau hidupnya pi.
 */
const RUNNER_VERSION = "1";
const RUNNER_SRC = `import { spawn } from "node:child_process";
import * as fs from "node:fs";

const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
let finished = false;
let lastText = "";
let model = null;
let stopReason = null;
let errorMessage = null;
let usage = null;
let stderrTail = "";
const logFd = fs.openSync(spec.logPath, "a");

function finish(code, extra) {
  if (finished) return;
  finished = true;
  const payload = Object.assign(
    {
      exitCode: code,
      output: lastText,
      model: model,
      stopReason: stopReason,
      errorMessage: errorMessage,
      usage: usage,
      stderr: stderrTail.slice(-4000),
      endedAt: Date.now(),
    },
    extra || {},
  );
  const tmp = spec.resultPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, spec.resultPath);
  try { fs.closeSync(logFd); } catch {}
}

let child;
try {
  child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (err) {
  finish(1, { errorMessage: "spawn gagal: " + err.message });
  process.exit(1);
}

let buffer = "";
function handle(line) {
  if (!line.trim()) return;
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type !== "message_end" || !ev.message || ev.message.role !== "assistant") return;
  const m = ev.message;
  for (const part of m.content || []) if (part.type === "text") lastText = part.text;
  if (m.model) model = m.model;
  if (m.stopReason) stopReason = m.stopReason;
  if (m.errorMessage) errorMessage = m.errorMessage;
  if (m.usage) usage = m.usage;
}

child.stdout.on("data", (chunk) => {
  const text = chunk.toString();
  try { fs.writeSync(logFd, text); } catch {}
  buffer += text;
  const lines = buffer.split("\\n");
  buffer = lines.pop() || "";
  for (const line of lines) handle(line);
});

child.stderr.on("data", (chunk) => {
  const text = chunk.toString();
  try { fs.writeSync(logFd, text); } catch {}
  stderrTail += text;
  if (stderrTail.length > 20000) stderrTail = stderrTail.slice(-20000);
});

child.on("error", (err) => finish(1, { errorMessage: "spawn gagal: " + err.message }));
child.on("close", (code) => {
  if (buffer.trim()) handle(buffer);
  finish(code === null ? 1 : code);
  process.exit(0);
});
`;

function ensureRunner(cwd: string): string {
  fs.mkdirSync(jobsDir(cwd), { recursive: true });
  const runner = path.join(jobsDir(cwd), "runner.mjs");
  const stamp = path.join(jobsDir(cwd), ".runner-version");
  if (!fs.existsSync(runner) || fs.readFileSync(stamp, "utf-8").trim() !== RUNNER_VERSION) {
    fs.writeFileSync(runner, RUNNER_SRC);
    fs.writeFileSync(stamp, RUNNER_VERSION);
  }
  return runner;
}

interface AgentSpec {
  name: string;
  model?: string;
  tools?: string[];
  systemPrompt: string;
}

/** Cari definisi agent: direktori user dulu, `.pi/agents` proyek menang. */
function findAgent(cwd: string, name: string): AgentSpec | undefined {
  const dirs: string[] = [path.join(getAgentDir(), "agents")];
  let cur = cwd;
  while (true) {
    const candidate = path.join(cur, ".pi", "agents");
    if (fs.existsSync(candidate)) {
      dirs.push(candidate);
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let found: AgentSpec | undefined;
  for (const dir of dirs) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".md")) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, entry.name), "utf-8");
        const { frontmatter, body } = parseFrontmatter<Record<string, string>>(raw);
        if (frontmatter.name !== name) continue;
        const tools = frontmatter.tools
          ?.split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        found = {
          name,
          model: frontmatter.model,
          tools: tools && tools.length ? tools : undefined,
          systemPrompt: body,
        };
      } catch {
        /* berkas rusak: lewati */
      }
    }
  }
  return found;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
}

function saveJob(cwd: string, job: Job) {
  fs.mkdirSync(jobsDir(cwd), { recursive: true });
  const target = jobFile(cwd, job.id, "job.json");
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
  fs.renameSync(tmp, target);
}

function loadJobs(cwd: string): Job[] {
  try {
    return fs
      .readdirSync(jobsDir(cwd))
      .filter((f) => f.endsWith(".job.json"))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(jobsDir(cwd), f), "utf-8")) as Job;
        } catch {
          return undefined;
        }
      })
      .filter((j): j is Job => !!j)
      .sort((a, b) => a.startedAt - b.startedAt);
  } catch {
    return [];
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tailFile(file: string, maxBytes = 6000): string {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf-8");
  } catch {
    return "";
  }
}

function spawnJob(
  cwd: string,
  input: { agent: string; task: string; nodeId?: string; cwd?: string; model?: string },
): Job {
  const spec = findAgent(cwd, input.agent);
  if (!spec) throw new Error(`agent tak dikenal: "${input.agent}" — periksa ~/.pi/agent/agents`);
  fs.mkdirSync(jobsDir(cwd), { recursive: true });

  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const args = ["--mode", "json", "-p", "--no-session"];
  const model = (input.model ?? spec.model)?.trim();
  if (model) args.push("--model", model);
  if (spec.tools?.length) args.push("--tools", spec.tools.join(","));
  if (spec.systemPrompt.trim()) {
    const promptPath = jobFile(cwd, id, "prompt.md");
    fs.writeFileSync(promptPath, spec.systemPrompt, { mode: 0o600 });
    args.push("--append-system-prompt", promptPath);
  }
  args.push(`Task: ${input.task}`);
  const invocation = getPiInvocation(args);

  const runner = ensureRunner(cwd);
  const specPath = jobFile(cwd, id, "spec.json");
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        command: invocation.command,
        args: invocation.args,
        cwd: input.cwd ?? cwd,
        env: { ...process.env, PI_SUBAGENT: "1", PI_AGENT_NAME: input.agent, PI_HARNESS_JOB: id },
        logPath: jobFile(cwd, id, "log"),
        resultPath: jobFile(cwd, id, "result.json"),
      },
      null,
      2,
    ),
  );

  const child = spawn(process.execPath, [runner, specPath], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();

  const job: Job = {
    id,
    nodeId: input.nodeId,
    agent: input.agent,
    task: input.task,
    cwd: input.cwd ?? cwd,
    model,
    status: "running",
    pid: child.pid,
    startedAt: Date.now(),
  };
  saveJob(cwd, job);
  return job;
}

interface Snapshot {
  planId: string;
  goal: string;
  nodes: Array<{ id: string; role: string; status: string; deps: string[]; note?: string }>;
  done: number;
  total: number;
  pct: number;
  failed: string[];
  blocked: string[];
  pressure: number;
  guidance: string;
  budget: { callsUsed: number; maxCalls: number };
  traceTail: number[];
}

function pressureOf(plan: Plan): number {
  const b = plan.budget;
  const calls = b.callsUsed / b.maxCalls;
  const time = (Date.now() - b.startedAt) / 1000 / b.maxSeconds;
  return Math.max(calls, time);
}

function guidance(p: number): string {
  if (p >= 1.0) return "HALT: budget habis. Berhenti, laporkan hasil parsial.";
  if (p > 0.9) return "DEGRADE: skor. Lewati LLM judge/critic mahal; pakai cek deterministik (test/lint) saja.";
  if (p > 0.7) return "WASPADA: hemat. Prioritaskan node kritikal; hindari riset ekspansif.";
  return "OK: jalankan plan penuh.";
}

function snapshot(cwd: string): Snapshot {
  const plan = loadPlan(cwd);
  const nodes = Object.values(plan.nodes);
  const done = nodes.filter((n) => n.status === "done").length;
  const p = pressureOf(plan);
  return {
    planId: plan.id,
    goal: plan.goal,
    nodes: nodes.map((n) => ({ id: n.id, role: n.role, status: n.status, deps: n.deps, note: n.note })),
    done,
    total: nodes.length,
    pct: nodes.length ? Math.round((done / nodes.length) * 100) : 0,
    failed: nodes.filter((n) => n.status === "failed").map((n) => n.id),
    blocked: nodes.filter((n) => n.status === "blocked").map((n) => n.id),
    pressure: p,
    guidance: guidance(p),
    budget: { callsUsed: plan.budget.callsUsed, maxCalls: plan.budget.maxCalls },
    traceTail: plan.trace.slice(-8).map((t) => t.ts),
  };
}

// ---------------------------------------------------------------- tools ---

const RoleEnum = StringEnum(["explore", "plan", "worker", "critic", "promoter", "support"] as const);
const StatusEnum = StringEnum(["running", "done", "failed", "blocked"] as const);

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }], details: {} };
}

function hasCycle(nodes: Record<string, PlanNode>, id: string, deps: string[]): boolean {
  // cek sederhana: deps harus ada, dan tidak boleh mengarah balik ke id
  for (const d of deps) {
    if (!nodes[d]) throw new Error(`harness_add_node: deps tak dikenal: ${d}`);
    if (d === id) throw new Error(`harness_add_node: cycle — node tidak boleh tergantung pada dirinya sendiri: ${id}`);
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  // Watcher job latar. Dinyalakan saat job pertama dilepas (atau saat sesi
  // dibuka dan masih ada job jalan), dimatikan di session_shutdown. Prosesnya
  // sendiri detached: menutup pi tidak membunuh pekerjaan yang sedang jalan.
  let watcher: ReturnType<typeof setInterval> | null = null;
  let watchedCwd: string | null = null;
  let ticking = false;
  let lastUi:
    | { cwd: string; ui?: { setStatus?: (key: string, text?: string) => void } }
    | null = null;

  function jobSummary(job: Job): string {
    const secs = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000);
    const where = job.nodeId ? ` · node ${job.nodeId}` : "";
    return `[${job.status}] ${job.id} · ${job.agent}${where} · ${secs}s`;
  }

  function notifyJobs(cwd: string, finished: Job[]) {
    const chunks = finished.map((job) => {
      const head = jobSummary(job);
      const body =
        job.status === "done"
          ? (job.result?.trim() || "(selesai tanpa keluaran teks)").slice(0, 2500)
          : `GAGAL: ${job.error ?? "tanpa alasan"}\n\nEkor log:\n${tailFile(jobFile(cwd, job.id, "log"), 1500).slice(-1500)}`;
      return `${head}\n${body}`;
    });
    const body = [
      "HARNESS JOB SELESAI — hasil latar sudah tersedia. Lanjutkan plan.",
      "",
      ...chunks,
      "",
      "Berikutnya: harness_job_result <id> untuk hasil penuh · harness_node_status untuk memperbarui node · harness_dispatch untuk melepas pekerjaan berikutnya.",
    ].join("\n");
    try {
      pi.sendMessage(
        { customType: "harness-job", content: body, display: true, details: { jobs: finished.map((j) => j.id) } },
        { deliverAs: "followUp", triggerTurn: process.env.HARNESS_AUTOWAKE !== "0" },
      );
    } catch {
      /* sesi bisa saja sudah ditutup */
    }
  }

  function tick(cwd: string) {
    if (ticking) return;
    ticking = true;
    void finalizeAndNotify(cwd)
      .catch(() => {
        /* satu tick gagal tidak boleh membunuh watcher */
      })
      .finally(() => {
        ticking = false;
      });
  }

  /**
   * Finalisasi di dalam file lock: dua sesi pi yang memantau project yang sama
   * tidak boleh sama-sama menutup job lalu mengirim notifikasi ganda.
   */
  async function finalizeAndNotify(cwd: string) {
    const pending = loadJobs(cwd).filter((j) => j.status === "running");
    const finished: Job[] = pending.length
      ? await withLock(cwd, () => {
          const done: Job[] = [];
          for (const job of loadJobs(cwd).filter((j) => j.status === "running")) {
            const resultPath = jobFile(cwd, job.id, "result.json");
            if (fs.existsSync(resultPath)) {
              let res: { exitCode?: number; output?: string; errorMessage?: string; usage?: Job["usage"]; endedAt?: number } = {};
              try {
                res = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
              } catch {
                res = {};
              }
              const ok = (res.exitCode ?? 1) === 0 && !res.errorMessage;
              job.status = ok ? "done" : "failed";
              job.exitCode = res.exitCode;
              job.endedAt = res.endedAt ?? Date.now();
              job.result = res.output ?? "";
              job.error = res.errorMessage ?? (ok ? undefined : `exit ${res.exitCode ?? "?"}`);
              job.usage = res.usage;
              saveJob(cwd, job);
              done.push(job);
              continue;
            }
            // Runner mati sebelum sempat menulis hasil (mis. dibunuh) — jangan menggantung.
            if (job.pid && Date.now() - job.startedAt > 3000 && !pidAlive(job.pid)) {
              job.status = "failed";
              job.error = "runner berhenti tanpa menulis hasil";
              job.endedAt = Date.now();
              saveJob(cwd, job);
              done.push(job);
            }
          }
          return done;
        })
      : [];

    const stillRunning = loadJobs(cwd).filter((j) => j.status === "running").length;
    try {
      lastUi?.ui?.setStatus?.("harness", stillRunning > 0 ? `harness: ${stillRunning} job latar` : undefined);
    } catch {
      /* UI opsional (print/RPC mode) */
    }
    if (finished.length) notifyJobs(cwd, finished);
    // Tidak ada job tersisa: hentikan polling, nyalakan lagi saat dispatch berikutnya.
    if (stillRunning === 0 && watcher) stopWatcher();
  }

  function ensureWatcher(cwd: string) {
    watchedCwd = cwd;
    if (watcher) return;
    watcher = setInterval(() => {
      if (watchedCwd) tick(watchedCwd);
    }, 2000);
    watcher.unref?.();
    try {
      tick(cwd);
    } catch {
      /* abaikan */
    }
  }

  function stopWatcher() {
    if (watcher) {
      clearInterval(watcher);
      watcher = null;
    }
    watchedCwd = null;
  }

  pi.on("session_start", async (_event, ctx) => {
    lastUi = ctx;
    if (loadJobs(ctx.cwd).some((j) => j.status === "running")) ensureWatcher(ctx.cwd);
  });

  pi.on("session_shutdown", () => {
    stopWatcher();
  });

  pi.registerTool({
    name: "harness_plan_open",
    label: "Harness: Open Plan",
    description: [
      "Mulai (atau reset) plan aktif untuk project ini. Bisa dipanggil berulang saat plan berubah.",
      "Goal = satu kalimat hasil akhir. Semua phase Fryxell: explore -> plan -> worker -> critic -> promoter.",
    ].join(" "),
    promptSnippet: "Open/reset the active harness plan with a goal",
    promptGuidelines: [
      "Use harness_plan_open at the start of any non-trivial task to create the plan before delegating.",
    ],
    parameters: Type.Object({
      goal: Type.String({ description: "Hasil akhir yang ingin dicapai, satu kalimat." }),
      reset: Type.Optional(Type.Boolean({ description: "true = buang plan lama & mulai baru." })),
      maxCalls: Type.Optional(Type.Number({ description: "Batasan unit kerja/budget (default 40)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return withLock(ctx.cwd, () => {
        // Guard 1: subagent tidak boleh membuka/menimpa plan orchestrator.
        // Plan adalah milik orchestrator; subagent cukup harness_plan_status
        // + harness_node_status pada plan yang sudah ada.
        if (process.env.PI_SUBAGENT === "1") {
          if (fs.existsSync(planPath(ctx.cwd))) {
            return text(
              "SUBAGENT GUARD: plan aktif sudah dimiliki orchestrator — JANGAN membuka/meng-reset plan. " +
                "Gunakan plan yang ada: cek harness_plan_status untuk melihat node, lalu tandai node Anda " +
                "via harness_node_status.\n" +
                JSON.stringify(snapshot(ctx.cwd), null, 2),
            );
          }
          return text(
            "SUBAGENT GUARD: belum ada plan di project ini dan subagent tidak boleh membuat plan. " +
              "Lanjutkan tugas tanpa harness (atau minta orchestrator membuka plan); " +
              "laporkan hasil dan bukti di balasan akhir Anda.",
          );
        }
        // Guard 2: hormati parameter reset — tanpa reset:true, plan yang sudah
        // aktif dipakai ulang (idempotent), bukan ditimpa diam-diam.
        if (fs.existsSync(planPath(ctx.cwd)) && params.reset !== true) {
          const existing = loadPlan(ctx.cwd);
          return text(
            `Plan sudah aktif — dipakai ulang (reset tidak diset). ID: ${existing.id}. ` +
              `Panggil ulang dengan reset:true bila memang ingin mulai plan baru.\n` +
              JSON.stringify(snapshot(ctx.cwd), null, 2),
          );
        }
        // Run lama diarsipkan dulu supaya setiap plan baru mulai bersih:
        // plan.json, report.md, dan jobs run sebelumnya pindah ke .harness/arsip/.
        const swept = cleanupHarness(ctx.cwd, loadJobs(ctx.cwd), {
          includePlanFiles: true,
          label: "run-lama",
        });
        const now = Date.now();
        const plan: Plan = {
          id: `plan-${now.toString(36)}`,
          goal: params.goal,
          createdAt: now,
          nodes: {},
          trace: [],
          budget: {
            maxCalls: params.maxCalls ?? DEFAULTS.maxCalls,
            callsUsed: 0,
            maxSeconds: DEFAULTS.maxSeconds,
            startedAt: now,
          },
        };
        savePlan(ctx.cwd, plan);
        const archived = swept
          ? `\nSisa run sebelumnya diarsipkan: ${path.relative(ctx.cwd, swept.archiveDir)} (${swept.files} berkas)`
          : "";
        return text(`Plan dibuka: ${plan.id}${archived}\n${JSON.stringify(snapshot(ctx.cwd), null, 2)}`);
      });
    },
  });

  pi.registerTool({
    name: "harness_add_node",
    label: "Harness: Add Node",
    description: "Tambah satu node (unit kerja) ke plan dengan fase role, dependensi, dan acceptance.",
    promptSnippet: "Add a node to the plan (role, deps, acceptance)",
    parameters: Type.Object({
      nodeId: Type.String({ description: "id unik node, kebab-case (mis. impl-auth)" }),
      role: RoleEnum,
      task: Type.String({ description: "Apa yang harus dikerjakan node ini." }),
      deps: Type.Optional(Type.Array(Type.String(), { description: "nodeId yang harus selesai dulu" })),
      acceptance: Type.Optional(Type.String({ description: "Kriteria terima / bukti selesai (mis. test hijau)" })),
      model: Type.Optional(Type.String({ description: "Model yang akan mengerjakan (opsional)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return withLock(ctx.cwd, () => {
        const plan = loadPlan(ctx.cwd);
        if (plan.nodes[params.nodeId]) {
          return text(`Node ${params.nodeId} sudah ada — skip. ${JSON.stringify(snapshot(ctx.cwd))}`);
        }
        hasCycle(plan.nodes, params.nodeId, params.deps ?? []);
        plan.nodes[params.nodeId] = {
          id: params.nodeId,
          role: params.role,
          task: params.task,
          deps: params.deps ?? [],
          acceptance: params.acceptance,
          model: params.model,
          status: "pending",
        };
        savePlan(ctx.cwd, plan);
        return text(`Node ${params.nodeId} (${params.role}) ditambahkan. ${JSON.stringify(snapshot(ctx.cwd))}`);
      });
    },
  });

  pi.registerTool({
    name: "harness_node_status",
    label: "Harness: Node Status",
    description: [
      "Transisi status node: running -> done | failed | blocked. Wajib memberi note (bukti/alasannya).",
      "done = job benar-benar selesai (acceptance terpenuhi). failed = sertakan kelas error:",
      "transient | tool_misuse | missing_info | fatal. Tagih 1 unit budget per panggilan.",
    ].join(" "),
    promptSnippet: "Mark a plan node running/done/failed/blocked with evidence",
    promptGuidelines: [
      "Use harness_node_status to record your node's status with concrete evidence (file:line, test output) before finishing your reply.",
    ],
    parameters: Type.Object({
      nodeId: Type.String(),
      status: StatusEnum,
      note: Type.String({ description: "Bukti / alasan singkat (wajib) — path:line, output test, atau kelas error." }),
      evidence: Type.Optional(Type.String({ description: "Bukti detail opsional" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return withLock(ctx.cwd, () => {
        const plan = loadPlan(ctx.cwd);
        const node = plan.nodes[params.nodeId];
        if (!node) throw new Error(`harness_node_status: node tak dikenal: ${params.nodeId}`);
        node.status = params.status;
        node.note = params.note;
        if (params.evidence) node.evidence = params.evidence;
        plan.budget.callsUsed += 1;
        plan.trace.push({ ts: Date.now(), nodeId: node.id, status: params.status, note: params.note });
        savePlan(ctx.cwd, plan);
        return text(`Node ${params.nodeId} -> ${params.status}. ${JSON.stringify(snapshot(ctx.cwd))}`);
      });
    },
  });

  pi.registerTool({
    name: "harness_plan_status",
    label: "Harness: Plan Status",
    description: "Snapshot plan aktif: semua node + status, completion %, pressure budget, dan guidance degradasi.",
    promptSnippet: "Show the current harness plan snapshot",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      return text("Plan aktif:\n" + JSON.stringify(snapshot(ctx.cwd), null, 2));
    },
  });

  pi.registerTool({
    name: "harness_plan_report",
    label: "Harness: Report",
    description: [
      "Finalisasi pekerjaan: tulis .harness/report.md (ringkasan goal, node, status, budget, trace).",
      "Dipakai fase promoter (komunikasi hasil) & verifikasi akhir oleh critic/orchestrator.",
    ].join(" "),
    promptSnippet: "Finalize the plan: write the harness report",
    parameters: Type.Object({
      outcome: Type.Optional(Type.String({ description: "Hasil akhir / keputusan (ok, failed_verify, dst.)" })),
      communicate: Type.Optional(Type.Boolean({ description: "true = tambahkan draft komunikasi/announcement" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return withLock(ctx.cwd, () => {
        const plan = loadPlan(ctx.cwd);
        // Task selesai: sisa run SEBELUM plan ini (berkas lebih tua dari
        // plan.createdAt) diarsipkan. plan.json & report.md run ini tetap.
        const swept = cleanupHarness(ctx.cwd, loadJobs(ctx.cwd), {
          since: plan.createdAt,
          label: "sisa",
        });
        const snap = snapshot(ctx.cwd);
        const s = snap;
        const report = [
          `# Harness Report — ${s.planId}`,
          "",
          `**Goal:** ${s.goal}`,
          `**Outcome:** ${params.outcome ?? "—"}`,
          `**Completion:** ${s.pct}% (${s.done}/${s.total}) — budget ${s.budget.callsUsed}/${s.budget.maxCalls}, pressure ${s.pressure.toFixed(2)}`,
          "",
          "## Nodes",
          "",
          ...s.nodes.map((n) => `- [${n.status}] \`${n.id}\` (${n.role})${n.note ? ` — ${n.note}` : ""}${n.deps.length ? ` (deps: ${n.deps.join(", ")})` : ""}`),
          "",
          `**Guidance:** ${s.guidance}`,
        ];
        if (params.communicate) {
          report.push("", "## Komunikasi (promoter)", "", "- (menunggu draf promoter: changelog / release note / announcement)");
        }
        if (swept) {
          report.push(
            "",
            `**Arsip sisa run sebelumnya:** \`${path.relative(ctx.cwd, swept.archiveDir)}\` (${swept.files} berkas)`,
          );
        }
        const out = report.join("\n");
        fs.mkdirSync(harnessDir(ctx.cwd), { recursive: true });
        fs.writeFileSync(path.join(harnessDir(ctx.cwd), "report.md"), out);
        return text(out);
      });
    },
  });


  // ------------------------------------------------------- detached tools ---

  pi.registerTool({
    name: "harness_dispatch",
    label: "Harness: Dispatch (latar)",
    description: [
      "Lepas sub agent sebagai job LATAR (proses terpisah, detached) dan balas seketika — pi tidak menunggu.",
      "Hasil tiap job dikirim otomatis sebagai pesan 'harness-job' saat selesai (bahkan setelah pi ditutup lalu dibuka lagi).",
      "Pakai ini, bukan subagent, bila langkah berikutnya tidak membutuhkan hasil itu sekarang.",
    ].join(" "),
    promptSnippet: "Dispatch sub agents as detached background jobs; keep working, results arrive as messages",
    promptGuidelines: [
      "Use harness_dispatch instead of subagent when you do not need the result before your next step; the result arrives later as a 'harness-job' message.",
      "After harness_dispatch returns, continue with independent work instead of polling; a harness-job message will wake you with the results.",
    ],
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          agent: Type.String({ description: "Nama agent (mis. explorer, fixer, oracle)" }),
          task: Type.String({ description: "Tugas lengkap untuk agent itu" }),
          nodeId: Type.Optional(Type.String({ description: "Node plan yang diwakili job ini (otomatis ditandai running)" })),
          cwd: Type.Optional(Type.String({ description: "Direktori kerja job" })),
          model: Type.Optional(Type.String({ description: "Override model (default dari definisi agent)" })),
        }),
        { description: "Daftar job yang dilepas bersamaan" },
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      if (process.env.PI_SUBAGENT === "1") {
        return text(
          "SUBAGENT GUARD: job latar hanya boleh dilepas orchestrator. Kerjakan tugas Anda langsung; " +
            "hasil dan bukti cukup dilaporkan di balasan akhir (lalu orchestrator menandai node).",
        );
      }
      if (!params.tasks.length) return text("Tidak ada tugas — job tidak dilepas.");

      return withLock(ctx.cwd, () => {
        const plan = fs.existsSync(planPath(ctx.cwd)) ? loadPlan(ctx.cwd) : undefined;
        const jobs: Job[] = [];
        const warnings: string[] = [];
        for (const task of params.tasks) {
          const job = spawnJob(ctx.cwd, task);
          jobs.push(job);
          if (!task.nodeId) continue;
          const node = plan?.nodes[task.nodeId];
          if (!node) {
            warnings.push(`nodeId "${task.nodeId}" tidak ada di plan — job tetap dilepas`);
            continue;
          }
          node.status = "running";
          node.note = `job ${job.id} dilepas (latar)`;
          plan!.trace.push({ ts: Date.now(), nodeId: node.id, status: "running", note: node.note });
        }
        if (plan) savePlan(ctx.cwd, plan);
        ensureWatcher(ctx.cwd);

        const lines = [
          `Dilepas ${jobs.length} job latar. Pi TIDAK menunggu — lanjutkan pekerjaan lain sekarang.`,
          "",
          ...jobs.map((j) => `- ${jobSummary(j)} · selesai → pesan otomatis`),
          ...warnings.map((w) => `- ⚠️ ${w}`),
          "",
          "Cek kapan saja: harness_jobs · hasil penuh: harness_job_result <id>. Watcher mengirim hasil sebagai pesan saat job berakhir.",
        ];
        return text(lines.join("\n"));
      });
    },
  });

  pi.registerTool({
    name: "harness_jobs",
    label: "Harness: Jobs",
    description: "Daftar job latar (running/done/failed) plus ekor log opsional. Cek murah, tidak menunggu.",
    promptSnippet: "List detached harness jobs and their status",
    parameters: Type.Object({
      all: Type.Optional(Type.Boolean({ description: "true = tampilkan semua job, bukan 12 terakhir" })),
      tailLines: Type.Optional(Type.Number({ description: "Baris ekor log per job (default 0)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      const jobs = loadJobs(ctx.cwd);
      if (!jobs.length) return text("Belum ada job latar di project ini.");
      const shown = params.all ? jobs : jobs.slice(-12);
      const tailLines = Math.max(0, Math.min(40, params.tailLines ?? 0));
      const blocks = shown.map((job) => {
        const head = `${jobSummary(job)} · ${job.task.replace(/\s+/g, " ").slice(0, 90)}`;
        if (!tailLines) return head;
        const tail = tailFile(jobFile(ctx.cwd, job.id, "log"))
          .split("\n")
          .filter((l) => l.trim())
          .slice(-tailLines)
          .join("\n");
        return `${head}\n${tail}`;
      });
      const running = jobs.filter((j) => j.status === "running").length;
      return text([`${jobs.length} job (${running} jalan, ${jobs.length - running} selesai)`, "", ...blocks].join("\n"));
    },
  });

  pi.registerTool({
    name: "harness_job_result",
    label: "Harness: Job Result",
    description: "Hasil satu job latar: status, durasi, biaya, dan keluaran akhir. Job yang masih jalan membalas ekor log.",
    promptSnippet: "Read one detached harness job result",
    parameters: Type.Object({
      jobId: Type.String({ description: "id job, mis. job-m1x2abcd" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      const job = loadJobs(ctx.cwd).find((j) => j.id === params.jobId);
      if (!job) throw new Error(`harness_job_result: job tak dikenal: ${params.jobId}`);
      const header = [
        jobSummary(job),
        `agent: ${job.agent}${job.model ? ` (${job.model})` : ""}`,
        `tugas: ${job.task}`,
      ].join("\n");
      if (job.status === "running") {
        const tail = tailFile(jobFile(ctx.cwd, job.id, "log"), 3000);
        return text(`${header}\n\nMASIH JALAN. Ekor log:\n${tail || "(belum ada keluaran)"}`);
      }
      const cost = typeof job.usage?.cost === "number" ? job.usage.cost : job.usage?.cost?.total;
      const turns = job.usage.turns ? ` · ${job.usage.turns} giliran` : "";
      const usage = job.usage
        ? `\n\nbiaya: $${(cost ?? 0).toFixed(6)} · token masuk ${job.usage.input ?? 0} / keluar ${job.usage.output ?? 0}${turns}`
        : "";
      const body = job.status === "done" ? job.result || "(tanpa keluaran teks)" : `GAGAL: ${job.error ?? "tanpa alasan"}`;
      return text(`${header}${usage}\n\n${body.slice(0, 8000)}`);
    },
  });

  pi.registerTool({
    name: "harness_job_cancel",
    label: "Harness: Job Cancel",
    description: "Hentikan satu job latar (SIGTERM ke seluruh grup prosesnya) dan tandai gagal-dibatalkan.",
    promptSnippet: "Cancel a detached harness job",
    parameters: Type.Object({
      jobId: Type.String({ description: "id job yang dihentikan" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      return withLock(ctx.cwd, () => {
        const job = loadJobs(ctx.cwd).find((j) => j.id === params.jobId);
        if (!job) throw new Error(`harness_job_cancel: job tak dikenal: ${params.jobId}`);
        if (job.status !== "running") return text(`Job ${job.id} sudah ${job.status} — tidak ada yang dibatalkan.`);
        if (job.pid) {
          try {
            process.kill(-job.pid, "SIGTERM");
          } catch {
            try {
              process.kill(job.pid, "SIGTERM");
            } catch {
              /* sudah mati */
            }
          }
        }
        job.status = "failed";
        job.error = "dibatalkan";
        job.endedAt = Date.now();
        saveJob(ctx.cwd, job);
        return text(`Job ${job.id} dibatalkan.`);
      });
    },
  });

  pi.registerCommand("harness-jobs", {
    description: "Job harness latar: status ringkas, atau hasil lengkap dengan /harness-jobs <id>",
    handler: async (args, ctx) => {
      lastUi = ctx;
      const jobs = loadJobs(ctx.cwd);
      if (!jobs.length) {
        ctx.ui.notify("Belum ada job latar.", "info");
        return;
      }
      const wanted = args.trim();
      if (wanted) {
        const job = jobs.find((j) => j.id === wanted);
        if (!job) {
          ctx.ui.notify(`Job ${wanted} tidak dikenal.`, "warning");
          return;
        }
        ctx.ui.notify(`${jobSummary(job)}\n${job.result ?? job.error ?? "(belum ada hasil)"}`.slice(0, 1500), "info");
        return;
      }
      const running = jobs.filter((j) => j.status === "running").length;
      const lines = jobs.slice(-6).map(jobSummary);
      ctx.ui.notify(`${jobs.length} job · ${running} jalan\n${lines.join("\n")}`, "info");
    },
  });

  // ------------------------------------------------------------------ #
  // Agent seeding — distribusikan definisi agent (agents/*.md) ke pool
  // agent user (~/.pi/agent/agents/). Idempotent & non-destruktif: file
  // yang sudah ada (termasuk kustomisasi user) TIDAK pernah ditimpa.
  // ------------------------------------------------------------------ #

  // Seeding dijalankan saat factory dimuat (berlaku di SEMUA mode, termasuk
  // -p/--no-session) dan diulang saat session_start (idempotent).
  seedAgents();
  pi.on("session_start", seedAgents);
}

/**
 * Directory of this extension file (works under jiti ESM and CJS).
 */
function moduleDir(): string {
  try {
    if (typeof import.meta !== "undefined" && typeof import.meta.url === "string") {
      return fileURLToPath(new URL(".", import.meta.url));
    }
  } catch {
    /* fall through to CJS */
  }
  try {
    return typeof __dirname === "string" ? __dirname : process.cwd();
  } catch {
    return process.cwd();
  }
}

/** Salin definisi agent bawaan ke pool agent user bila belum ada. */
function seedAgents(): void {
  try {
    // Paket: <repo>/agents · salinan berkas tunggal: ./agents di sebelah index.ts.
    const agentsSrc = [path.resolve(moduleDir(), "..", "agents"), path.resolve(moduleDir(), "agents")].find((p) =>
      fs.existsSync(p),
    );
    if (!agentsSrc) return; // tidak ada bundel agent: bukan kesalahan (instalasi satu berkas)
    const agentsDest = path.join(getAgentDir(), "agents");
    fs.mkdirSync(agentsDest, { recursive: true });
    let installed = 0;
    for (const file of fs.readdirSync(agentsSrc)) {
      if (!file.endsWith(".md")) continue;
      if (!fs.statSync(path.join(agentsSrc, file)).isFile()) continue;
      const dest = path.join(agentsDest, file);
      if (fs.existsSync(dest)) continue; // never overwrite existing definitions
      fs.copyFileSync(path.join(agentsSrc, file), dest);
      installed++;
    }
    if (installed > 0) {
      console.log(`[pi-agentic-harness] installed ${installed} agent definition(s) into ${agentsDest}`);
    }
  } catch (err) {
    console.error("[pi-agentic-harness] failed to seed agents:", err);
  }
}
