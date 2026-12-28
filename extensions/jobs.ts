/**
 * jobs.ts — lifecycle job latar (detached) untuk harness.
 *
 * Modul ini sengaja hanya memakai Node builtins (tanpa @earendil-works/* atau
 * typebox) supaya bisa diuji langsung dengan
 *   node --experimental-strip-types test/jobs.test.mjs
 * index.ts mengimpor dari sini dan menyimpan tools + spawn runner + agent lookup.
 *
 * Semantik durable:
 *   - hasil job selalu mendarat di <cwd>/.harness/jobs/<id>.result.json (atomik)
 *   - finalisasi idempotent: running + result.json -> done/failed; runner mati
 *     tanpa hasil (setelah grace) -> failed
 *   - pengiriman hasil diklaim di dalam file lock (deliveredAt) sehingga dua
 *     sesi pi pada project yang sama tidak mengirim notifikasi ganda
 *   - hasil yang belum terkirim/terbaca tetap tersimpan di job.json dan
 *     diklaim lagi saat sesi pi berikutnya dibuka
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Jeda sebelum job berstatus running tanpa hasil dianggap runner-nya sudah mati. */
export const GRACE_MS = 3000;

/** File lock lebih tua dari ini (mtime) boleh diambil alih bila pemiliknya mati. */
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5000;

export interface Job {
  id: string;
  nodeId?: string;
  agent: string;
  task: string;
  cwd: string;
  model?: string;
  status: "running" | "done" | "failed";
  pid?: number;
  startedAt: number;
  /** Nomor turn percakapan (mulai 1); tiap turn memakai sesi pi yang sama. */
  turn: number;
  turnStartedAt?: number;
  /** Sesi pi persisten (absolute path .harness/jobs/<id>.session.jsonl). */
  sessionFile?: string;
  /** Job ditutup manual: tidak auto-notify, sesi tetap tersimpan untuk reopen. */
  closed?: boolean;
  closedAt?: number;
  endedAt?: number;
  exitCode?: number;
  result?: string;
  error?: string;
  /** Kapan notifikasi otomatis (pi.sendMessage) sudah dikirim (flag per-turn). */
  deliveredAt?: number;
  /** Kapan hasil dibaca manual via tool/command — tidak perlu auto-notify lagi (flag per-turn). */
  readAt?: number;
  usage?: { cost?: number | { total?: number }; input?: number; output?: number; turns?: number };
}

export function harnessDir(cwd: string): string {
  return path.join(cwd, ".harness");
}
export function lockPath(cwd: string): string {
  return path.join(harnessDir(cwd), ".lock");
}
export function jobsDir(cwd: string): string {
  return path.join(harnessDir(cwd), "jobs");
}
export function jobFile(cwd: string, id: string, ext: string): string {
  return path.join(jobsDir(cwd), `${id}.${ext}`);
}
export function resultPathForTurn(cwd: string, id: string, turn: number): string {
  return path.join(jobsDir(cwd), `${id}.turn-${turn}.result.json`);
}

/**
 * Mulai turn berikutnya pada job yang sama (mutasi job, kembalikan job yang sama).
 * Flag per-turn (deliveredAt/readAt) di-reset supaya notifikasi turn baru jalan;
 * `reopen` membersihkan status closed. Field hasil turn sebelumnya dibuang.
 */
export function beginNextTurn(
  job: Job,
  opts: { pid?: number; now?: number; reopen?: boolean } = {},
): Job {
  const now = opts.now ?? Date.now();
  job.turn = (job.turn ?? 1) + 1;
  job.turnStartedAt = now;
  job.status = "running";
  job.pid = opts.pid;
  delete job.endedAt;
  delete job.exitCode;
  delete job.error;
  delete job.usage;
  delete job.result;
  delete job.deliveredAt;
  delete job.readAt;
  if (opts.reopen) {
    job.closed = false;
    delete job.closedAt;
  }
  return job;
}

/** Cek apakah job boleh menerima turn lanjutan (pure; dipakai index & test). */
export function canSendTurn(
  job: Job,
  reopen = false,
): { ok: true } | { ok: false; reason: "running" | "closed" } {
  if (job.closed && !reopen) return { ok: false, reason: "closed" };
  if (job.status === "running") return { ok: false, reason: "running" };
  return { ok: true };
}

// ------------------------------------------------------- lock ownership ---

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let lockSeq = 0;

/** Token unik pemilik lock: pid + random + timestamp. */
function newLockToken(): string {
  lockSeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `${process.pid}-${rand}-${Date.now().toString(36)}-${lockSeq}`;
}

/** Pid pemilik dari token lock; undefined bila token kosong/rusak. */
export function lockOwnerPid(token: string): number | undefined {
  const pid = Number(token.trim().split("-")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ambil alih lock basi hanya bila mtime > 10s DAN pemiliknya mati/tak terbaca. */
function tryTakeoverStaleLock(lock: string): void {
  let content: string;
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs <= LOCK_STALE_MS) return;
    content = fs.readFileSync(lock, "utf-8");
  } catch {
    return;
  }
  const owner = lockOwnerPid(content);
  if (owner !== undefined && pidAlive(owner)) return; // pemilik masih hidup: jangan diganggu
  // Baca ulang + bandingkan: jangan sampai menghapus lock milik pemilik baru.
  try {
    if (fs.readFileSync(lock, "utf-8") !== content) return;
    if (Date.now() - fs.statSync(lock).mtimeMs <= LOCK_STALE_MS) return;
    fs.unlinkSync(lock);
  } catch {
    /* sudah diambil alih proses lain */
  }
}

/** File lock sederhana antra-proses (sub agents = proses pi terpisah). */
export async function withLock<T>(cwd: string, fn: () => T | Promise<T>): Promise<T> {
  const lock = lockPath(cwd);
  fs.mkdirSync(harnessDir(cwd), { recursive: true });
  const token = newLockToken();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      const opened = fs.openSync(lock, "wx");
      try {
        fs.writeSync(opened, token);
      } catch (err) {
        try {
          fs.closeSync(opened);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(lock);
        } catch {
          /* ignore */
        }
        throw err;
      }
      fd = opened;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() > deadline) throw new Error("harness: timeout menunggu file lock");
      await sleep(50 + Math.floor(Math.random() * 30));
      tryTakeoverStaleLock(lock);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    // Hanya hapus lock bila isinya masih token milik kita (bukan pemilik baru).
    try {
      if (fs.readFileSync(lock, "utf-8") === token) fs.unlinkSync(lock);
    } catch {
      /* lock sudah hilang */
    }
  }
}

// ------------------------------------------------------------ job store ---

export function saveJob(cwd: string, job: Job): void {
  fs.mkdirSync(jobsDir(cwd), { recursive: true });
  const target = jobFile(cwd, job.id, "job.json");
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
  fs.renameSync(tmp, target);
}

export function loadJobs(cwd: string): Job[] {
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

export function tailFile(file: string, maxBytes = 6000): string {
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

// ---------------------------------------------------------------- runner ---

/**
 * Runner terpisah: men-spawn `pi -p`, menyalin keluarannya ke log, lalu menulis
 * .result.json sekali di akhir (juga saat gagal). Karena hasil selalu mendarat
 * sebagai berkas, pemantau tidak perlu bergantung pada pid atau hidupnya pi.
 */
export const RUNNER_VERSION = "3";
export const RUNNER_SRC = `import { spawn } from "node:child_process";
import * as fs from "node:fs";

let spec = null;
try {
  spec = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
} catch (err) {
  process.stderr.write("runner: spec tidak terbaca: " + ((err && err.message) || err) + "\\n");
  process.exit(1);
}

const turn = spec.turn ?? 1;
let finished = false;
let lastText = "";
let model = null;
let stopReason = null;
let errorMessage = null;
let usage = null;
let stderrTail = "";
let logFd = null;
try { logFd = fs.openSync(spec.logPath, "a"); } catch {}

function writeLog(text) {
  if (logFd === null) return;
  try { fs.writeSync(logFd, text); } catch {}
}
if (turn > 1) writeLog("\\n=== turn " + turn + " ===\\n");

function finish(code, extra) {
  if (finished) return;
  finished = true;
  const payload = Object.assign(
    {
      exitCode: code,
      turn: turn,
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
  try {
    const tmp = spec.resultPath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, spec.resultPath);
  } catch {}
  if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }
}

// Kegagalan tak terduga tetap menulis result.json (bukan meninggalkan job menggantung).
process.on("uncaughtException", (err) => {
  finish(1, { errorMessage: "runner error: " + ((err && err.message) || String(err)) });
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  finish(1, { errorMessage: "runner error: " + ((err && err.message) || String(err)) });
  process.exit(1);
});
process.on("exit", (code) => {
  if (!finished) finish(code || 1, { errorMessage: "runner keluar sebelum selesai" });
});

let child;
try {
  child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env || process.env,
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
  writeLog(text);
  buffer += text;
  const lines = buffer.split("\\n");
  buffer = lines.pop() || "";
  for (const line of lines) handle(line);
});

child.stderr.on("data", (chunk) => {
  const text = chunk.toString();
  writeLog(text);
  stderrTail += text;
  if (stderrTail.length > 20000) stderrTail = stderrTail.slice(-20000);
});

child.on("error", (err) => {
  finish(1, { errorMessage: "spawn gagal: " + err.message });
  process.exit(1);
});
child.on("close", (code) => {
  if (buffer.trim()) handle(buffer);
  finish(code === null ? 1 : code);
  process.exit(0);
});
`;

export function ensureRunner(cwd: string): string {
  fs.mkdirSync(jobsDir(cwd), { recursive: true });
  const runner = path.join(jobsDir(cwd), "runner.mjs");
  const stamp = path.join(jobsDir(cwd), ".runner-version");
  if (!fs.existsSync(runner) || fs.readFileSync(stamp, "utf-8").trim() !== RUNNER_VERSION) {
    fs.writeFileSync(runner, RUNNER_SRC);
    fs.writeFileSync(stamp, RUNNER_VERSION);
  }
  return runner;
}

// ------------------------------------------------ finalize / pickup ---

/**
 * Finalisasi satu job running -> done/failed bila hasil sudah ada atau runner
 * sudah mati melewati grace. Idempotent: job non-running tidak disentuh.
 * Pemanggil wajib memegang lock (kecuali lock sudah dipegang test).
 */
/** Sesi transkrip anak bisa memuat data sensitif: 0600 best-effort saat job selesai. */
function chmodSession(job: Job): void {
  if (!job.sessionFile) return;
  try {
    fs.chmodSync(job.sessionFile, 0o600);
  } catch {
    /* file sesi belum ada / sudah dihapus */
  }
}

export function finalizeJob(cwd: string, job: Job, now = Date.now()): boolean {
  if (job.status !== "running") return false;

  const turn = job.turn ?? 1;
  let resultPath = resultPathForTurn(cwd, job.id, turn);
  if (!fs.existsSync(resultPath) && turn === 1) {
    const legacy = jobFile(cwd, job.id, "result.json");
    if (fs.existsSync(legacy)) resultPath = legacy;
  }
  if (fs.existsSync(resultPath)) {
    let res: {
      exitCode?: number;
      output?: string;
      errorMessage?: string;
      usage?: Job["usage"];
      endedAt?: number;
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
      if (!parsed || typeof parsed !== "object") throw new Error("bukan objek JSON");
      res = parsed;
    } catch (err) {
      job.status = "failed";
      job.error = `hasil tidak terbaca (result.json rusak): ${(err as Error).message}`;
      job.endedAt = now;
      chmodSession(job);
      saveJob(cwd, job);
      return true;
    }
    const ok = (res.exitCode ?? 1) === 0 && !res.errorMessage;
    job.status = ok ? "done" : "failed";
    job.exitCode = res.exitCode;
    job.endedAt = res.endedAt ?? now;
    job.result = res.output ?? "";
    job.error = res.errorMessage ?? (ok ? undefined : `exit ${res.exitCode ?? "?"}`);
    job.usage = res.usage;
    chmodSession(job);
    saveJob(cwd, job);
    return true;
  }

  // Runner mati sebelum sempat menulis hasil (mis. dibunuh) — jangan menggantung.
  // Grace diukur dari awal turn ini, bukan awal job.
  const turnStartedAt = job.turnStartedAt ?? job.startedAt;
  const noRunner = job.pid === undefined || !pidAlive(job.pid);
  if (noRunner && now - turnStartedAt > GRACE_MS) {
    job.status = "failed";
    job.error = "runner berhenti tanpa menulis hasil";
    job.endedAt = now;
    chmodSession(job);
    saveJob(cwd, job);
    return true;
  }
  return false;
}

/** Finalisasi semua job running; WAJIB dipanggil di dalam withLock. */
export function finalizeRunningLocked(cwd: string, now = Date.now()): Job[] {
  const jobs = loadJobs(cwd);
  for (const job of jobs) finalizeJob(cwd, job, now);
  return jobs;
}

/** Finalize-on-read untuk pemanggil luar: aman tanpa lock, murah bila tak ada job running. */
export async function finalizeJobs(cwd: string): Promise<Job[]> {
  const jobs = loadJobs(cwd);
  if (!jobs.some((j) => j.status === "running")) return jobs;
  return withLock(cwd, () => finalizeRunningLocked(cwd));
}

/** Job selesai yang belum pernah dikirim otomatis dan belum dibaca manual. */
function deliverable(job: Job): boolean {
  return job.status !== "running" && !job.closed && !job.deliveredAt && !job.readAt;
}

export function hasPendingWork(jobs: Job[]): boolean {
  return jobs.some((j) => j.status === "running" || deliverable(j));
}

export function needsWatcher(cwd: string): boolean {
  return hasPendingWork(loadJobs(cwd));
}

/**
 * Finalisasi + klaim job selesai yang belum terkirim: deliveredAt diisi SEBELUM
 * lock dilepas sehingga sesi lain tidak ikut mengirim. WAJIB di dalam lock.
 */
export function claimFinishedLocked(cwd: string, now = Date.now()): Job[] {
  const jobs = finalizeRunningLocked(cwd, now);
  const claimed: Job[] = [];
  for (const job of jobs) {
    if (!deliverable(job)) continue;
    job.deliveredAt = now;
    saveJob(cwd, job);
    claimed.push(job);
  }
  return claimed;
}

/** Klaim job untuk dikirim sebagai notifikasi (aman antar sesi). */
export async function claimDeliveries(cwd: string): Promise<Job[]> {
  if (!needsWatcher(cwd)) return [];
  return withLock(cwd, () => claimFinishedLocked(cwd));
}

/**
 * Batalkan klaim (mis. pi.sendMessage melempar) supaya dicoba tick berikutnya.
 * Compare-and-clear: hanya menghapus deliveredAt yang SAMA dengan klaim yang
 * dilepas, sehingga klaim basi tidak menghapus klaim baru dari sesi lain.
 */
export async function releaseDeliveries(
  cwd: string,
  claimed: Array<Pick<Job, "id" | "deliveredAt">>,
): Promise<void> {
  if (!claimed.length) return;
  await withLock(cwd, () => {
    const wanted = new Map<string, number>();
    for (const c of claimed) {
      if (c.deliveredAt === undefined) continue;
      wanted.set(c.id, c.deliveredAt);
    }
    if (!wanted.size) return;
    for (const job of loadJobs(cwd)) {
      if (job.deliveredAt === undefined) continue;
      if (wanted.get(job.id) !== job.deliveredAt) continue;
      delete job.deliveredAt;
      saveJob(cwd, job);
    }
  });
}
