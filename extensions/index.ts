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
 *   harness_job_send       lanjutkan job yang sama (turn berikutnya, sesi persisten)
 *   harness_job_close      tutup job (sesi tetap tersimpan untuk reopen)
 *   harness_job_cancel     hentikan turn job yang sedang jalan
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
import {
  type Job,
  beginNextTurn,
  canSendTurn,
  claimDeliveries,
  ensureRunner,
  finalizeJobs,
  finalizeRunningLocked,
  harnessDir,
  jobFile,
  jobsDir,
  loadJobs,
  needsWatcher,
  releaseDeliveries,
  resultPathForTurn,
  saveJob,
  tailFile,
  withLock,
} from "./jobs";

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

function planPath(cwd: string) {
  return path.join(harnessDir(cwd), "plan.json");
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

// ------------------------------------------------------- detached jobs ---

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

/** Satu turn: bangun args pi (sesi persisten) + tulis spec + spawn runner detached. */
function spawnTurnRunner(
  cwd: string,
  job: Job,
  spec: AgentSpec,
  prompt: string,
  turn: number,
): number | undefined {
  const sessionFile = job.sessionFile ?? path.resolve(jobsDir(cwd), `${job.id}.session.jsonl`);
  job.sessionFile = sessionFile;

  const args = ["--mode", "json", "-p", "--session", sessionFile];
  const model = (job.model ?? spec.model)?.trim();
  if (model) args.push("--model", model);
  if (spec.tools?.length) args.push("--tools", spec.tools.join(","));
  if (spec.systemPrompt.trim()) {
    const promptPath = jobFile(cwd, job.id, "prompt.md");
    fs.writeFileSync(promptPath, spec.systemPrompt, { mode: 0o600 });
    args.push("--append-system-prompt", promptPath);
  }
  args.push("--", prompt);
  const invocation = getPiInvocation(args);

  const runner = ensureRunner(cwd);
  const specPath = jobFile(cwd, job.id, "spec.json");
  // spec.json memuat seluruh process.env (bisa berisi kredensial): owner-only.
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        command: invocation.command,
        args: invocation.args,
        cwd: job.cwd,
        env: {
          ...process.env,
          PI_SUBAGENT: "1",
          PI_AGENT_NAME: job.agent,
          PI_HARNESS_JOB: job.id,
          PI_HARNESS_JOB_TURN: String(turn),
        },
        logPath: jobFile(cwd, job.id, "log"),
        resultPath: resultPathForTurn(cwd, job.id, turn),
        turn,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  try {
    fs.chmodSync(specPath, 0o600);
  } catch {
    /* best-effort: filesystem tanpa dukungan chmod */
  }

  const child = spawn(process.execPath, [runner, specPath], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  return child.pid;
}

function spawnJob(
  cwd: string,
  input: { agent: string; task: string; nodeId?: string; cwd?: string; model?: string },
): Job {
  const spec = findAgent(cwd, input.agent);
  if (!spec) throw new Error(`agent tak dikenal: "${input.agent}" — periksa ~/.pi/agent/agents`);
  fs.mkdirSync(jobsDir(cwd), { recursive: true });

  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const now = Date.now();
  const sessionFile = path.resolve(jobsDir(cwd), `${id}.session.jsonl`);
  const model = (input.model ?? spec.model)?.trim();
  const job: Job = {
    id,
    nodeId: input.nodeId,
    agent: input.agent,
    task: input.task,
    cwd: input.cwd ?? cwd,
    model,
    status: "running",
    startedAt: now,
    turn: 1,
    turnStartedAt: now,
    sessionFile,
  };
  job.pid = spawnTurnRunner(cwd, job, spec, `Task: ${input.task}`, 1);
  saveJob(cwd, job);
  return job;
}

/** Transkrip sesi anak owner-only, best-effort (job selesai via cancel/close). */
function chmodSessionFile(sessionFile: string | undefined): void {
  if (!sessionFile) return;
  try {
    fs.chmodSync(sessionFile, 0o600);
  } catch {
    /* file sesi belum ada / sudah dihapus */
  }
}

function killJobGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* sudah mati */
    }
  }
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
  // dibuka dan masih ada job jalan / hasil belum terkirim), dimatikan di
  // session_shutdown. Prosesnya sendiri detached: menutup pi tidak membunuh
  // pekerjaan yang sedang jalan.
  let watcher: ReturnType<typeof setInterval> | null = null;
  let watchedCwd: string | null = null;
  let ticking = false;
  let tickAgain = false;
  let lastUi:
    | { cwd: string; hasUI?: boolean; ui?: { setStatus?: (key: string, text?: string) => void } }
    | null = null;

  function jobSummary(job: Job): string {
    const since = job.turnStartedAt ?? job.startedAt;
    const secs = Math.round(((job.endedAt ?? Date.now()) - since) / 1000);
    const where = job.nodeId ? ` · node ${job.nodeId}` : "";
    const turn = (job.turn ?? 1) > 1 ? ` · turn ${job.turn}` : "";
    const closed = job.closed ? " · closed" : "";
    return `[${job.status}] ${job.id} · ${job.agent}${where}${turn}${closed} · ${secs}s`;
  }

  function notifyJobs(cwd: string, finished: Job[]): boolean {
    const chunks = finished.map((job) => {
      const head = jobSummary(job);
      const body =
        job.status === "done"
          ? (job.result?.trim() || "(selesai tanpa keluaran teks)").slice(0, 2500)
          : `GAGAL: ${job.error ?? "tanpa alasan"}\n\nEkor log:\n${tailFile(jobFile(cwd, job.id, "log"), 1500).slice(-1500)}`;
      const hint = job.closed
        ? "(closed — reopen via harness_job_send reopen:true)"
        : `Lanjutkan: harness_job_send ${job.id} "<instruksi>" · Tutup: harness_job_close ${job.id}`;
      return `${head}\n${body}\n${hint}`;
    });
    const body = [
      "HARNESS JOB SELESAI — hasil latar sudah tersedia. Lanjutkan plan.",
      "",
      ...chunks,
      "",
      "Berikutnya: harness_job_result <id> untuk hasil penuh · harness_job_send <id> \"<instruksi>\" untuk melanjutkan sesi yang sama · harness_job_close <id> untuk menutup · harness_dispatch untuk melepas pekerjaan berikutnya.",
    ].join("\n");
    // Sesi non-UI (-p/RPC) tidak diajak memulai turn baru: pesan masuk konteks
    // tanpa balapan dengan prompt awal (yang membuat prompt() pi melempar error).
    const wake = process.env.HARNESS_AUTOWAKE !== "0" && lastUi?.hasUI !== false;
    try {
      pi.sendMessage(
        { customType: "harness-job", content: body, display: true, details: { jobs: finished.map((j) => j.id) } },
        { deliverAs: "followUp", triggerTurn: wake },
      );
      return true;
    } catch {
      return false; // sesi bisa saja sudah ditutup — pemanggil melepas klaim
    }
  }

  function tick(cwd: string) {
    if (ticking) {
      tickAgain = true; // ada pemicu baru saat tick berjalan: ulangi setelah selesai
      return;
    }
    ticking = true;
    void finalizeAndNotify(cwd)
      .catch(() => {
        /* satu tick gagal tidak boleh membunuh watcher */
      })
      .finally(() => {
        ticking = false;
        if (tickAgain) {
          tickAgain = false;
          if (watcher) tick(watchedCwd ?? cwd);
          return;
        }
        // Berhenti hanya bila tak ada job jalan DAN tak ada hasil belum terkirim/terbaca.
        const cwdNow = watchedCwd ?? cwd;
        if (watcher && !needsWatcher(cwdNow)) stopWatcher();
      });
  }

  /**
   * Finalisasi + klaim di dalam file lock: dua sesi pi yang memantau project
   * yang sama tidak boleh sama-sama menutup job lalu mengirim notifikasi ganda.
   * deliveredAt diisi sebelum lock dilepas; gagal kirim -> klaim dilepas lagi.
   */
  async function finalizeAndNotify(cwd: string) {
    const claimed = await claimDeliveries(cwd);
    if (claimed.length && !notifyJobs(cwd, claimed)) {
      // sendMessage melempar (mis. sesi ditutup): lepas klaim supaya dicoba tick berikutnya.
      await releaseDeliveries(cwd, claimed.map((j) => ({ id: j.id, deliveredAt: j.deliveredAt })));
    }
    const stillRunning = loadJobs(cwd).filter((j) => j.status === "running").length;
    try {
      lastUi?.ui?.setStatus?.("harness", stillRunning > 0 ? `harness: ${stillRunning} job latar` : undefined);
    } catch {
      /* UI opsional (print/RPC mode) */
    }
  }

  function ensureWatcher(cwd: string) {
    // Sesi headless (-p/json, hasUI=false) tidak boleh mengklaim/mengirim hasil:
    // proses pi -p singkat di repo yang sama bisa menelan notifikasi job milik
    // sesi TUI/RPC utama. Headless tetap bisa membaca hasil via harness_job_result
    // (finalize-on-read tetap bekerja tanpa watcher).
    if (lastUi?.hasUI === false) return;
    watchedCwd = cwd;
    if (watcher) {
      tick(cwd); // job baru saat watcher sudah hidup: jangan sampai terlewat
      return;
    }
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
    // Subagent (proses pi anak) tidak boleh ikut memantau/mengirim notifikasi
    // job — itu tugas sesi utama; anak bisa memicu run/notifikasi ganda.
    if (process.env.PI_SUBAGENT === "1") return;
    // Lanjutkan pemantauan bila ada job jalan ATAU hasil selesai yang belum
    // terkirim/terbaca — hasil dari sesi pi sebelumnya dikirim saat sesi dibuka.
    if (needsWatcher(ctx.cwd)) ensureWatcher(ctx.cwd);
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
      "Tiap job memakai sesi pi persisten (--session): hasil tiap turn dikirim otomatis sebagai pesan 'harness-job' di sesi TUI/RPC yang menonton job (bertahan walau pi ditutup lalu dibuka lagi). Di sesi headless (print/json) tidak ada watcher — baca hasil dengan harness_job_result.",
      "Lanjutkan percakapan job yang sama dengan harness_job_send; tutup dengan harness_job_close (sesi tetap tersimpan).",
      "Pakai ini, bukan subagent, bila langkah berikutnya tidak membutuhkan hasil itu sekarang.",
    ].join(" "),
    promptSnippet: "Dispatch persistent-session sub agents as detached background jobs; keep working, results arrive as messages",
    promptGuidelines: [
      "Use harness_dispatch instead of subagent when you do not need the result before your next step; the result arrives later as a 'harness-job' message.",
      "After harness_dispatch returns, continue with independent work instead of polling; a harness-job message will wake you with the results.",
      "Each job keeps a persistent pi session: harness_job_send <id> \"<follow-up>\" continues the SAME conversation; harness_job_close <id> closes it (session retained).",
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

      // Spawn tiap task terisolasi: satu task gagal (mis. agent tak dikenal)
      // tidak boleh membatalkan task lain atau meninggalkan node half-marked.
      const { jobs, warnings } = await withLock(ctx.cwd, () => {
        const plan = fs.existsSync(planPath(ctx.cwd)) ? loadPlan(ctx.cwd) : undefined;
        const spawned: Job[] = [];
        const warns: string[] = [];
        for (const task of params.tasks) {
          let job: Job;
          try {
            job = spawnJob(ctx.cwd, task);
          } catch (err) {
            warns.push(
              `gagal melepas ${task.agent}${task.nodeId ? ` (node ${task.nodeId})` : ""}: ${(err as Error).message}`,
            );
            continue;
          }
          spawned.push(job);
          if (!task.nodeId) continue;
          const node = plan?.nodes[task.nodeId];
          if (!node) {
            warns.push(`nodeId "${task.nodeId}" tidak ada di plan — job tetap dilepas`);
            continue;
          }
          node.status = "running";
          node.note = `job ${job.id} dilepas (latar)`;
          plan!.trace.push({ ts: Date.now(), nodeId: node.id, status: "running", note: node.note });
        }
        if (plan) savePlan(ctx.cwd, plan);
        return { jobs: spawned, warnings: warns };
      });
      if (jobs.length) ensureWatcher(ctx.cwd);

      const lines = [
        `Dilepas ${jobs.length} job latar. Pi TIDAK menunggu — lanjutkan pekerjaan lain sekarang.`,
        "",
        ...jobs.map((j) => `- ${jobSummary(j)} · selesai → pesan otomatis`),
        ...warnings.map((w) => `- ⚠️ ${w}`),
        "",
        "Cek kapan saja: harness_jobs · hasil penuh: harness_job_result <id> · lanjutkan sesi sama: harness_job_send <id> \"<instruksi>\" · tutup: harness_job_close <id>. Watcher mengirim hasil sebagai pesan saat job berakhir.",
      ];
      return text(lines.join("\n"));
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
      // Finalize-on-read: job yang sudah selesai tak pernah dilaporkan "MASIH JALAN".
      const jobs = await finalizeJobs(ctx.cwd);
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
    description: "Hasil satu job latar: status, turn, durasi, biaya, dan keluaran akhir. Job yang masih jalan membalas ekor log; membaca hasil selesai menandai sudah dibaca (tidak dinotifikasi ulang).",
    promptSnippet: "Read one detached harness job result",
    parameters: Type.Object({
      jobId: Type.String({ description: "id job, mis. job-m1x2abcd" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      // Finalize-on-read: job selesai tidak pernah dilaporkan "MASIH JALAN".
      if (!loadJobs(ctx.cwd).some((j) => j.id === params.jobId)) {
        throw new Error(`harness_job_result: job tak dikenal: ${params.jobId}`);
      }
      const job = await withLock(ctx.cwd, () => {
        const found = finalizeRunningLocked(ctx.cwd).find((j) => j.id === params.jobId);
        if (!found) throw new Error(`harness_job_result: job tak dikenal: ${params.jobId}`);
        // Dibaca manual = sudah diterima: jangan auto-notify lagi — kecuali
        // dibaca subagent (anak tidak boleh menahan notifikasi sesi utama).
        if (process.env.PI_SUBAGENT !== "1" && found.status !== "running" && !found.readAt) {
          found.readAt = Date.now();
          saveJob(ctx.cwd, found);
        }
        return found;
      });
      const header = [
        jobSummary(job),
        `agent: ${job.agent}${job.model ? ` (${job.model})` : ""}`,
        `turn: ${job.turn ?? 1}${job.closed ? " · closed" : ""}`,
        `tugas: ${job.task}`,
      ].join("\n");
      if (job.status === "running") {
        const tail = tailFile(jobFile(ctx.cwd, job.id, "log"), 3000);
        return text(`${header}\n\nMASIH JALAN. Ekor log:\n${tail || "(belum ada keluaran)"}`);
      }
      const cost = typeof job.usage?.cost === "number" ? job.usage.cost : job.usage?.cost?.total;
      const turns = job.usage?.turns ? ` · ${job.usage.turns} giliran` : "";
      const usage = job.usage
        ? `\n\nbiaya: $${(cost ?? 0).toFixed(6)} · token masuk ${job.usage.input ?? 0} / keluar ${job.usage.output ?? 0}${turns}`
        : "";
      const body = job.status === "done" ? job.result || "(tanpa keluaran teks)" : `GAGAL: ${job.error ?? "tanpa alasan"}`;
      const hints = [
        `Lanjutkan: harness_job_send ${job.id} "<instruksi>"`,
        `Tutup: harness_job_close ${job.id}`,
        ...(job.closed ? ["(closed — reopen via harness_job_send reopen:true)"] : []),
      ].join("\n");
      return text(`${header}${usage}\n\n${body.slice(0, 8000)}\n\n${hints}`);
    },
  });

  pi.registerTool({
    name: "harness_job_cancel",
    label: "Harness: Job Cancel",
    description:
      "Hentikan turn job latar yang sedang berjalan (SIGTERM ke seluruh grup prosesnya) dan tandai gagal-dibatalkan. " +
      "Job tidak ditutup — sesi tetap bisa dilanjutkan via harness_job_send.",
    promptSnippet: "Cancel the current turn of a detached harness job",
    parameters: Type.Object({
      jobId: Type.String({ description: "id job yang dihentikan" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      if (process.env.PI_SUBAGENT === "1") {
        return text("SUBAGENT GUARD: hanya orchestrator yang boleh membatalkan job latar.");
      }
      return withLock(ctx.cwd, () => {
        // Finalize dulu: job yang sudah selesai tidak boleh dibunuh/ditimpa.
        const job = finalizeRunningLocked(ctx.cwd).find((j) => j.id === params.jobId);
        if (!job) throw new Error(`harness_job_cancel: job tak dikenal: ${params.jobId}`);
        if (job.status !== "running") return text(`Job ${job.id} sudah ${job.status} — tidak ada yang dibatalkan.`);
        killJobGroup(job.pid);
        job.status = "failed";
        job.error = "dibatalkan";
        job.endedAt = Date.now();
        job.readAt = job.endedAt; // dibatalkan manual: jangan auto-notify
        chmodSessionFile(job.sessionFile);
        saveJob(ctx.cwd, job);
        return text(
          `Job ${job.id} dibatalkan (turn ${job.turn ?? 1}). Job tetap terbuka — lanjutkan dengan ` +
            `harness_job_send ${job.id} "<instruksi>" atau tutup dengan harness_job_close ${job.id}.`,
        );
      });
    },
  });

  pi.registerTool({
    name: "harness_job_send",
    label: "Harness: Job Send",
    description: [
      "Kirim pesan lanjutan ke job sub agent yang sudah selesai (done/failed) — turn berikutnya memakai SESI/percakapan yang sama.",
      "Job yang masih running tidak punya antrean: tunggu hasilnya atau cancel/close dulu.",
      "Job yang closed harus dibuka dengan reopen:true (sesi tetap tersimpan).",
    ].join(" "),
    promptSnippet: "Continue a finished background subagent in the same session with a follow-up message",
    promptGuidelines: [
      "Use harness_job_send to continue the SAME background subagent conversation; the result arrives as the next harness-job message.",
      "Use reopen:true to continue a closed job; use harness_job_close when you are done with a job.",
    ],
    parameters: Type.Object({
      jobId: Type.String({ description: "id job yang dilanjutkan, mis. job-m1x2abcd" }),
      message: Type.String({ description: "Pesan/instruksi lanjutan untuk turn berikutnya" }),
      reopen: Type.Optional(Type.Boolean({ description: "true = buka kembali job yang sudah closed (sesi tetap sama)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      if (process.env.PI_SUBAGENT === "1") {
        return text(
          "SUBAGENT GUARD: hanya orchestrator yang boleh melanjutkan job latar. " +
            "Laporkan hasil dan bukti di balasan akhir Anda.",
        );
      }
      const outcome = await withLock(ctx.cwd, () => {
        // Finalize-on-read dulu: job selesai tidak boleh dianggap masih running.
        const job = finalizeRunningLocked(ctx.cwd).find((j) => j.id === params.jobId);
        if (!job) throw new Error(`harness_job_send: job tak dikenal: ${params.jobId}`);

        const reopen = params.reopen === true;
        const gate = canSendTurn(job, reopen);
        if (!gate.ok) {
          if (gate.reason === "running") {
            return {
              spawned: false,
              out:
                `Job ${job.id} masih running — belum bisa dikirimi pesan (tidak ada antrean). ` +
                `Tunggu hasilnya (pesan harness-job), atau batalkan/tutup dulu: harness_job_cancel ${job.id} · harness_job_close ${job.id}.`,
            };
          }
          return {
            spawned: false,
            out:
              `Job ${job.id} sudah ditutup (closed). Sesi percakapan masih tersimpan di ${job.sessionFile ?? "-"}` +
              ` — panggil ulang harness_job_send dengan reopen:true untuk melanjutkan.`,
          };
        }

        const spec = findAgent(ctx.cwd, job.agent);
        if (!spec) {
          return {
            spawned: false,
            out: `Job ${job.id}: agent "${job.agent}" tak dikenal — tidak bisa melanjutkan turn.`,
          };
        }
        if (!job.sessionFile) job.sessionFile = path.resolve(jobsDir(ctx.cwd), `${job.id}.session.jsonl`);
        const newTurn = (job.turn ?? 1) + 1;
        const now = Date.now();
        // Prefix wajib: pesan lanjutan dikirim setelah `--`, jadi prompt berawalan
        // `@` akan diperlakukan pi sebagai file arg ("File not found").
        const pid = spawnTurnRunner(ctx.cwd, job, spec, `Lanjutan: ${params.message}`, newTurn);
        beginNextTurn(job, { pid, now, reopen });
        saveJob(ctx.cwd, job);
        return {
          spawned: true,
          out: [
            `Job ${job.id} dilanjutkan — turn ${job.turn} berjalan di latar (sesi ${job.sessionFile}). Pi TIDAK menunggu.`,
            "Hasil turn ini akan dikirim sebagai pesan harness-job saat selesai.",
          ].join("\n"),
        };
      });
      if (outcome.spawned) ensureWatcher(ctx.cwd);
      return text(outcome.out);
    },
  });

  pi.registerTool({
    name: "harness_job_close",
    label: "Harness: Job Close",
    description: [
      "Tutup job latar: bila masih running, hentikan grup prosesnya lalu tandai failed 'ditutup'.",
      "Sesi percakapan tetap tersimpan dan job tidak auto-notify lagi; lanjutkan nanti dengan harness_job_send reopen:true.",
      "Idempotent bila job sudah closed.",
    ].join(" "),
    promptSnippet: "Close a background subagent job (session kept for reopen)",
    parameters: Type.Object({
      jobId: Type.String({ description: "id job yang ditutup" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastUi = ctx;
      if (process.env.PI_SUBAGENT === "1") {
        return text("SUBAGENT GUARD: hanya orchestrator yang boleh menutup job latar.");
      }
      return withLock(ctx.cwd, () => {
        const job = finalizeRunningLocked(ctx.cwd).find((j) => j.id === params.jobId);
        if (!job) throw new Error(`harness_job_close: job tak dikenal: ${params.jobId}`);
        const now = Date.now();
        let changed = false;
        if (job.status === "running") {
          killJobGroup(job.pid);
          job.status = "failed";
          job.error = "ditutup";
          job.endedAt = now;
          chmodSessionFile(job.sessionFile);
          changed = true;
        }
        if (!job.closed) {
          job.closed = true;
          job.closedAt = now;
          changed = true;
        }
        if (!job.readAt) {
          job.readAt = now; // ditutup manual: jangan auto-notify
          changed = true;
        }
        if (changed) saveJob(ctx.cwd, job);
        const session = job.sessionFile ? ` Sesi percakapan tetap tersimpan: ${job.sessionFile}.` : "";
        return text(
          `Job ${job.id} ditutup (closed, status ${job.status}).${session} ` +
            `Lanjutkan nanti dengan harness_job_send ${job.id} "<instruksi>" reopen:true.`,
        );
      });
    },
  });

  pi.registerCommand("harness-jobs", {
    description: "Job harness latar: status ringkas, atau hasil lengkap dengan /harness-jobs <id>",
    handler: async (args, ctx) => {
      lastUi = ctx;
      if (!loadJobs(ctx.cwd).length) {
        ctx.ui.notify("Belum ada job latar.", "info");
        return;
      }
      const wanted = args.trim();
      if (wanted) {
        // Finalize-on-read: job selesai tidak pernah dilaporkan "MASIH JALAN".
        const job = await withLock(ctx.cwd, () => {
          const found = finalizeRunningLocked(ctx.cwd).find((j) => j.id === wanted);
          if (process.env.PI_SUBAGENT !== "1" && found && found.status !== "running" && !found.readAt) {
            found.readAt = Date.now();
            saveJob(ctx.cwd, found);
          }
          return found;
        });
        if (!job) {
          ctx.ui.notify(`Job ${wanted} tidak dikenal.`, "warning");
          return;
        }
        const body =
          job.status === "running"
            ? `MASIH JALAN. Ekor log:\n${tailFile(jobFile(ctx.cwd, job.id, "log"), 1500) || "(belum ada keluaran)"}`
            : job.result ?? job.error ?? "(belum ada hasil)";
        ctx.ui.notify(`${jobSummary(job)}\n${body}`.slice(0, 1500), "info");
        return;
      }
      const jobs = await finalizeJobs(ctx.cwd);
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
