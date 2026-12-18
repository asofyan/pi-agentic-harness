/**
 * cleanup.ts — membersihkan sisa run harness sebelumnya.
 *
 * Dipanggil dari dua titik di index.ts:
 *   - harness_plan_report : arsipkan sisa yang lebih tua dari plan berjalan
 *   - harness_plan_open   : saat plan baru dibuat, arsipkan seluruh run lama
 *
 * Yang dibersihkan dipindah (bukan dihapus) ke
 * <project>/.harness/arsip/<stamp>-<label>/ sehingga .harness/ kembali bersih
 * tetapi bukti lama tetap bisa dibuka. Job yang masih running tidak pernah
 * dipindah: runner-nya masih menulis ke path absolut di spec.json.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const ARCHIVE_DIR = "arsip";

/** Berkas infrastruktur runner: dibuat ulang otomatis, bukan sisa run. */
const RUNNER_FILES = new Set(["runner.mjs", ".runner-version"]);

export interface JobLike {
  id: string;
  status: string;
  startedAt: number;
}

export interface CleanupOptions {
  /** Hanya arsipkan yang lebih tua dari waktu ini (ms). Default: semua. */
  since?: number;
  /** Ikut arsipkan plan.json & report.md (dipakai saat plan baru dibuka). */
  includePlanFiles?: boolean;
  /** Nama pendek di folder arsip, mis. "run-lama" atau "sisa". */
  label?: string;
}

export interface CleanupResult {
  archiveDir: string;
  files: number;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function newArchiveDir(harnessDir: string, label: string): string {
  const base = path.join(harnessDir, ARCHIVE_DIR);
  fs.mkdirSync(base, { recursive: true });
  const safe = (label || "sisa").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "sisa";
  let target = path.join(base, `${stamp()}-${safe}`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(base, `${stamp()}-${safe}-${n}`);
  fs.mkdirSync(target);
  return target;
}

function move(src: string, destDir: string): boolean {
  try {
    fs.renameSync(src, path.join(destDir, path.basename(src)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Arsipkan sisa run lama dari <cwd>/.harness/.
 * Mengembalikan undefined bila tidak ada yang perlu dibersihkan.
 */
export function cleanupHarness(
  cwd: string,
  jobs: JobLike[],
  opts: CleanupOptions = {},
): CleanupResult | undefined {
  const harnessDir = path.join(cwd, ".harness");
  if (!fs.existsSync(harnessDir)) return undefined;

  const since = opts.since ?? Number.POSITIVE_INFINITY;
  const running = new Set(jobs.filter((j) => j.status === "running").map((j) => j.id));
  const byId = new Map(jobs.map((j) => [j.id, j]));

  const isOlder = (file: string): boolean => {
    try {
      return fs.statSync(file).mtimeMs < since;
    } catch {
      return false;
    }
  };

  // Isi .harness/ di luar jobs/ dan arsip/.
  const top: string[] = [];
  for (const entry of fs.readdirSync(harnessDir)) {
    if (entry === ARCHIVE_DIR || entry === ".lock" || entry === "jobs") continue;
    if (!opts.includePlanFiles && (entry === "plan.json" || entry === "report.md")) continue;
    if (isOlder(path.join(harnessDir, entry))) top.push(entry);
  }

  // Berkas job: pakai startedAt job (bukan mtime) supaya job lama yang baru
  // difinalisasi belakangan tetap terhitung lama.
  const jobsDir = path.join(harnessDir, "jobs");
  const jobFiles: string[] = [];
  if (fs.existsSync(jobsDir)) {
    for (const file of fs.readdirSync(jobsDir)) {
      if (RUNNER_FILES.has(file)) continue;
      const id = file.split(".")[0];
      if (running.has(id)) continue;
      const job = byId.get(id);
      if (job ? job.startedAt < since : isOlder(path.join(jobsDir, file))) jobFiles.push(file);
    }
  }

  if (top.length === 0 && jobFiles.length === 0) return undefined;

  const target = newArchiveDir(harnessDir, opts.label ?? "sisa");
  let files = 0;
  for (const entry of top) if (move(path.join(harnessDir, entry), target)) files += 1;
  if (jobFiles.length) {
    const jobsTarget = path.join(target, "jobs");
    fs.mkdirSync(jobsTarget, { recursive: true });
    for (const file of jobFiles) if (move(path.join(jobsDir, file), jobsTarget)) files += 1;
  }

  fs.writeFileSync(
    path.join(target, "arsip.json"),
    JSON.stringify(
      {
        archivedAt: new Date().toISOString(),
        since: Number.isFinite(since) ? new Date(since).toISOString() : "semua",
        files,
      },
      null,
      2,
    ),
  );
  return { archiveDir: target, files };
}
