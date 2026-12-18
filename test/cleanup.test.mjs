import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupHarness } from "../extensions/cleanup.ts";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cleanup-"));
const h = path.join(cwd, ".harness");
const jobs = path.join(h, "jobs");
fs.mkdirSync(jobs, { recursive: true });

const now = Date.now();
const old = new Date(now - 60_000);
const write = (p, body = "x") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.utimesSync(p, old, old);
};

// isi .harness
write(path.join(h, "plan.json"), "{}");
write(path.join(h, "report.md"), "# lama");
write(path.join(h, "scratch-old.md"));
fs.writeFileSync(path.join(h, "scratch-new.md"), "baru");
// isi jobs
write(path.join(jobs, "runner.mjs"));
write(path.join(jobs, ".runner-version"));
for (const ext of ["job.json", "spec.json", "log", "result.json"]) write(path.join(jobs, `job-old.${ext}`));
write(path.join(jobs, "job-new.job.json"));
write(path.join(jobs, "job-run.job.json"));
write(path.join(jobs, "job-run.log"));

const jobList = [
  { id: "job-old", status: "done", startedAt: now - 60_000 },
  { id: "job-new", status: "done", startedAt: now },
  { id: "job-run", status: "running", startedAt: now - 60_000 },
];

// --- 1. saat report: hanya sisa yang lebih tua dari plan berjalan
const r1 = cleanupHarness(cwd, jobList, { since: now - 1_000, label: "sisa" });
assert.ok(r1, "harus ada yang diarsipkan");
assert.ok(fs.existsSync(path.join(h, "plan.json")), "plan.json run ini tetap");
assert.ok(fs.existsSync(path.join(h, "report.md")), "report.md run ini tetap");
assert.ok(fs.existsSync(path.join(h, "scratch-new.md")), "berkas baru tetap");
assert.ok(!fs.existsSync(path.join(h, "scratch-old.md")), "berkas lama diarsipkan");
assert.ok(fs.existsSync(path.join(jobs, "job-new.job.json")), "job plan ini tetap");
assert.ok(fs.existsSync(path.join(jobs, "job-run.log")), "job running tidak disentuh");
assert.ok(fs.existsSync(path.join(jobs, "runner.mjs")), "runner tetap");
assert.ok(!fs.existsSync(path.join(jobs, "job-old.log")), "job lama diarsipkan");
assert.ok(fs.existsSync(path.join(r1.archiveDir, "jobs", "job-old.log")), "job lama ada di arsip");
assert.ok(fs.existsSync(path.join(r1.archiveDir, "scratch-old.md")), "berkas lama ada di arsip");

// --- 2. tidak ada sisa -> undefined
assert.equal(cleanupHarness(cwd, jobList, { since: now - 1_000 }), undefined);

// --- 3. saat plan baru: seluruh run lama diarsipkan, running tetap
const r2 = cleanupHarness(cwd, jobList, { includePlanFiles: true, label: "run-lama" });
assert.ok(r2, "run lama harus diarsipkan");
assert.ok(!fs.existsSync(path.join(h, "plan.json")), "plan.json lama pindah");
assert.ok(!fs.existsSync(path.join(h, "report.md")), "report.md lama pindah");
assert.ok(!fs.existsSync(path.join(jobs, "job-new.job.json")), "job selesai pindah");
assert.ok(fs.existsSync(path.join(jobs, "job-run.job.json")), "job running tetap");
assert.ok(fs.existsSync(path.join(r2.archiveDir, "plan.json")));
assert.notEqual(r1.archiveDir, r2.archiveDir, "arsip unik per pembersihan");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("OK — 3 skenario cleanup lulus");
