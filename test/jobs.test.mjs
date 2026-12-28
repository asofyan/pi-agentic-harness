import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  GRACE_MS,
  RUNNER_SRC,
  RUNNER_VERSION,
  beginNextTurn,
  canSendTurn,
  claimDeliveries,
  ensureRunner,
  finalizeJob,
  finalizeJobs,
  finalizeRunningLocked,
  jobFile,
  jobsDir,
  lockOwnerPid,
  lockPath,
  needsWatcher,
  releaseDeliveries,
  resultPathForTurn,
  saveJob,
  withLock,
} from "../extensions/jobs.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-jobs-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freshDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function writeSpec(cwd, id, command, args, extra = {}) {
  const specPath = jobFile(cwd, id, "spec.json");
  fs.mkdirSync(path.dirname(specPath), { recursive: true });
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        command,
        args,
        cwd,
        env: process.env,
        logPath: jobFile(cwd, id, "log"),
        resultPath: jobFile(cwd, id, "result.json"),
        ...extra,
      },
      null,
      2,
    ),
  );
  return specPath;
}

const msgLine = (text, extra = {}) =>
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      model: "m",
      usage: { input: 12, output: 34, cost: 0.001 },
      ...extra,
    },
  });

// ------------------------------------------------- 1. runner end-to-end ---
{
  const cwd = freshDir("runner");
  const runner = ensureRunner(cwd);
  assert.equal(fs.readFileSync(runner, "utf-8"), RUNNER_SRC, "runner.mjs ditulis dari RUNNER_SRC");
  assert.equal(
    fs.readFileSync(path.join(jobsDir(cwd), ".runner-version"), "utf-8").trim(),
    RUNNER_VERSION,
    ".runner-version cocok",
  );
  assert.ok(RUNNER_SRC.includes("uncaughtException"), "runner menangani uncaughtException");

  const fake = path.join(cwd, "fake-pi.mjs");
  fs.writeFileSync(
    fake,
    [
      `process.stdout.write(${JSON.stringify(msgLine("halo dari fake pi"))} + "\\n");`,
      'process.stderr.write("stderr-ilustrasi\\n");',
      "process.exit(0);",
    ].join("\n"),
  );

  const id = "job-runner";
  const spec = writeSpec(cwd, id, process.execPath, [fake]);
  const run = spawnSync(process.execPath, [runner, spec], { encoding: "utf-8" });
  assert.equal(run.status, 0, "runner sukses keluar 0: " + run.stderr);

  const res = readJson(jobFile(cwd, id, "result.json"));
  assert.equal(res.exitCode, 0);
  assert.equal(res.output, "halo dari fake pi");
  assert.equal(res.model, "m");
  assert.deepEqual(res.usage, { input: 12, output: 34, cost: 0.001 });

  const log = fs.readFileSync(jobFile(cwd, id, "log"), "utf-8");
  assert.ok(log.includes("message_end"), "log memuat stdout JSONL mentah");
  assert.ok(log.includes("stderr-ilustrasi"), "log memuat stderr");

  // job record -> finalize -> done, idempotent
  saveJob(cwd, { id, agent: "fixer", task: "runner e2e", cwd, status: "running", pid: process.pid, startedAt: Date.now() });
  const done = finalizeRunningLocked(cwd).find((j) => j.id === id);
  assert.equal(done.status, "done");
  assert.equal(done.result, "halo dari fake pi");
  assert.equal(done.exitCode, 0);
  assert.equal(done.deliveredAt, undefined);
  assert.equal(done.readAt, undefined);
  const endedAt = done.endedAt;
  assert.equal(finalizeRunningLocked(cwd).find((j) => j.id === id).endedAt, endedAt, "finalize idempotent");
  assert.equal(finalizeJob(cwd, readJson(jobFile(cwd, id, "job.json"))), false, "job non-running tidak diubah");

  // non-zero exit -> failed
  const fakeFail = path.join(cwd, "fake-fail.mjs");
  fs.writeFileSync(
    fakeFail,
    [
      `process.stdout.write(${JSON.stringify(msgLine("sebagian", { stopReason: "error", errorMessage: "model meledak", usage: { input: 1, output: 2 } }))} + "\\n");`,
      "process.exit(3);",
    ].join("\n"),
  );
  const failId = "job-fail";
  const failSpec = writeSpec(cwd, failId, process.execPath, [fakeFail]);
  const failRun = spawnSync(process.execPath, [runner, failSpec], { encoding: "utf-8" });
  assert.equal(failRun.status, 0, "runner tetap keluar 0 setelah menulis hasil gagal");
  const failRes = readJson(jobFile(cwd, failId, "result.json"));
  assert.equal(failRes.exitCode, 3);
  assert.equal(failRes.errorMessage, "model meledak");
  saveJob(cwd, { id: failId, agent: "fixer", task: "gagal", cwd, status: "running", pid: process.pid, startedAt: Date.now() });
  const failed = finalizeRunningLocked(cwd).find((j) => j.id === failId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "model meledak");
  assert.equal(failed.exitCode, 3);

  // spawn gagal (early-exit runner) tetap menulis result.json
  const badId = "job-spawn-gagal";
  const badSpec = writeSpec(cwd, badId, "/nonexistent/harness-xyz-bin", []);
  const badRun = spawnSync(process.execPath, [runner, badSpec], { encoding: "utf-8" });
  assert.equal(badRun.status, 1);
  const badRes = readJson(jobFile(cwd, badId, "result.json"));
  assert.equal(badRes.exitCode, 1);
  assert.match(badRes.errorMessage, /spawn gagal/);
}

// ------------------------------ 2. detached background + pickup nanti ---
{
  const cwd = freshDir("detached");
  const runner = ensureRunner(cwd);
  const slow = path.join(cwd, "fake-slow.mjs");
  fs.writeFileSync(
    slow,
    [
      "await new Promise((r) => setTimeout(r, 300));",
      `process.stdout.write(${JSON.stringify(msgLine("selesai lambat", { usage: { input: 5, output: 7, cost: 0.0002 } }))} + "\\n");`,
    ].join("\n"),
  );

  const id = "job-lambat";
  const spec = writeSpec(cwd, id, process.execPath, [slow]);
  const child = spawn(process.execPath, [runner, spec], { cwd, detached: true, stdio: "ignore" });
  child.unref();
  saveJob(cwd, { id, agent: "fixer", task: "lambat", cwd, status: "running", pid: child.pid, startedAt: Date.now() });

  // langsung setelah spawn: masih jalan
  const early = await finalizeJobs(cwd);
  assert.equal(early.find((j) => j.id === id).status, "running", "belum selesai -> tetap running");
  assert.ok(needsWatcher(cwd), "job running -> watcher perlu nyala");

  // tunggu runner detached selesai
  const resPath = jobFile(cwd, id, "result.json");
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(resPath) && Date.now() < deadline) await sleep(30);
  assert.ok(fs.existsSync(resPath), "runner detached harus menulis result.json");

  const after = (await finalizeJobs(cwd)).find((j) => j.id === id);
  assert.equal(after.status, "done");
  assert.equal(after.result, "selesai lambat");
  assert.equal(after.usage.input, 5);

  // klaim pengiriman: tepat sekali
  const first = await claimDeliveries(cwd);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, id);
  assert.ok(first[0].deliveredAt > 0);
  assert.equal(
    readJson(jobFile(cwd, id, "job.json")).deliveredAt,
    first[0].deliveredAt,
    "deliveredAt ter-persist di job.json",
  );
  assert.equal((await claimDeliveries(cwd)).length, 0, "sudah diklaim -> tidak bisa diklaim lagi");
  assert.equal(needsWatcher(cwd), false, "semua selesai & terkirim -> watcher boleh berhenti");

  // restart-safe: job done tanpa deliveredAt/readAt (sesi lama) diklaim di sesi berikutnya
  const oldId = "job-sesi-lama";
  saveJob(cwd, {
    id: oldId,
    agent: "fixer",
    task: "dari sesi lama",
    cwd,
    status: "done",
    startedAt: Date.now() - 5000,
    endedAt: Date.now() - 4000,
    result: "hasil lama",
  });
  assert.ok(needsWatcher(cwd), "hasil selesai belum terkirim -> watcher nyala lagi");
  const picked = await claimDeliveries(cwd);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, oldId);
  assert.equal(picked[0].result, "hasil lama");

  // gagal kirim (sendMessage melempar) -> klaim dilepas -> dicoba lagi tick berikutnya
  await releaseDeliveries(cwd, [{ id: oldId, deliveredAt: picked[0].deliveredAt }]);
  const retry = await claimDeliveries(cwd);
  assert.equal(retry.length, 1, "hasil gagal kirim harus bisa diklaim ulang");
  assert.equal(retry[0].id, oldId);
  assert.equal((await claimDeliveries(cwd)).length, 0);

  // compare-and-clear: klaim basi (timestamp beda) TIDAK menghapus klaim baru
  await releaseDeliveries(cwd, [{ id: oldId, deliveredAt: retry[0].deliveredAt }]);
  const fresh = await claimDeliveries(cwd);
  assert.equal(fresh.length, 1);
  await releaseDeliveries(cwd, [{ id: oldId, deliveredAt: fresh[0].deliveredAt - 1 }]);
  const persisted = readJson(jobFile(cwd, oldId, "job.json"));
  assert.equal(persisted.deliveredAt, fresh[0].deliveredAt, "klaim basi tidak boleh menghapus deliveredAt baru");
  assert.equal((await claimDeliveries(cwd)).length, 0);

  // sudah dibaca manual (readAt) -> tidak diklaim
  const readId = "job-dibaca";
  saveJob(cwd, {
    id: readId,
    agent: "fixer",
    task: "dibaca",
    cwd,
    status: "done",
    startedAt: Date.now(),
    endedAt: Date.now(),
    result: "x",
    readAt: Date.now(),
  });
  assert.equal(needsWatcher(cwd), false, "job selesai yang sudah dibaca tidak menahan watcher");
  assert.equal((await claimDeliveries(cwd)).length, 0);
}

// -------------------------- 3. finalize-on-read & dead-runner fallback ---
{
  const cwd = freshDir("finalize");
  const now = Date.now();

  saveJob(cwd, {
    id: "job-mati",
    agent: "fixer",
    task: "mati",
    cwd,
    status: "running",
    pid: 2_000_000_000,
    startedAt: now - GRACE_MS - 1000,
  });
  saveJob(cwd, {
    id: "job-tanpa-pid",
    agent: "fixer",
    task: "x",
    cwd,
    status: "running",
    startedAt: now - GRACE_MS - 1000,
  });
  saveJob(cwd, {
    id: "job-grace",
    agent: "fixer",
    task: "x",
    cwd,
    status: "running",
    pid: 2_000_000_000,
    startedAt: now,
  });
  saveJob(cwd, {
    id: "job-hidup",
    agent: "fixer",
    task: "x",
    cwd,
    status: "running",
    pid: process.pid,
    startedAt: now - 60_000,
  });

  const jobs = finalizeRunningLocked(cwd);
  const dead = jobs.find((j) => j.id === "job-mati");
  assert.equal(dead.status, "failed");
  assert.equal(dead.error, "runner berhenti tanpa menulis hasil");
  assert.ok(dead.endedAt >= now);
  assert.equal(jobs.find((j) => j.id === "job-tanpa-pid").status, "failed", "pid undefined + lewat grace -> failed");
  assert.equal(jobs.find((j) => j.id === "job-grace").status, "running", "masih dalam grace -> tetap running");
  assert.equal(jobs.find((j) => j.id === "job-hidup").status, "running", "pid hidup -> tetap running");

  // idempotent: finalize ulang tidak mengubah endedAt
  assert.equal(finalizeRunningLocked(cwd).find((j) => j.id === "job-mati").endedAt, dead.endedAt);

  // result.json rusak -> failed dengan error jelas
  fs.writeFileSync(jobFile(cwd, "job-rusak", "result.json"), "{bukan json");
  saveJob(cwd, { id: "job-rusak", agent: "fixer", task: "rusak", cwd, status: "running", pid: process.pid, startedAt: now });
  const broken = finalizeRunningLocked(cwd).find((j) => j.id === "job-rusak");
  assert.equal(broken.status, "failed");
  assert.match(broken.error, /tidak terbaca|rusak/);

  // finalize-on-read: result sudah ada -> done (tidak pernah "MASIH JALAN")
  saveJob(cwd, { id: "job-siap", agent: "fixer", task: "siap", cwd, status: "running", pid: process.pid, startedAt: now });
  fs.writeFileSync(jobFile(cwd, "job-siap", "result.json"), JSON.stringify({ exitCode: 0, output: "beres", endedAt: now }));
  const read = (await finalizeJobs(cwd)).find((j) => j.id === "job-siap");
  assert.equal(read.status, "done");
  assert.equal(read.result, "beres");

  // dibaca manual via tool -> readAt diisi -> tidak diklaim watcher
  read.readAt = Date.now();
  saveJob(cwd, read);
  const claimed = await claimDeliveries(cwd);
  assert.equal(claimed.some((j) => j.id === "job-siap"), false, "job yang sudah dibaca tidak diklaim");
  assert.equal(claimed.some((j) => j.id === "job-mati"), true, "job gagal yang belum dikirim tetap diklaim");
}

// ------------------------------------------------- 4. lock ownership ---
{
  const cwd = freshDir("lock");
  const lock = lockPath(cwd);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const old = new Date(Date.now() - 60_000);

  // lock basi (pid mati + mtime lama) -> diambil alih
  fs.writeFileSync(lock, "2000000000-deadbeef-old");
  fs.utimesSync(lock, old, old);
  let insideToken = "";
  const r = await withLock(cwd, () => {
    insideToken = fs.readFileSync(lock, "utf-8");
    return "ok";
  });
  assert.equal(r, "ok");
  assert.ok(insideToken.startsWith(`${process.pid}-`), "token lock memuat pid pemilik");
  assert.equal(lockOwnerPid(insideToken), process.pid);
  assert.ok(!fs.existsSync(lock), "lock dihapus setelah withLock selesai");

  // token rusak + mtime lama -> dianggap basi
  fs.writeFileSync(lock, "garbage");
  fs.utimesSync(lock, old, old);
  assert.equal(await withLock(cwd, () => "ok2"), "ok2");
  assert.ok(!fs.existsSync(lock));

  // token milik pemilik lain saat finally -> jangan unlink
  let stolen = "";
  await withLock(cwd, () => {
    assert.equal(lockOwnerPid(fs.readFileSync(lock, "utf-8")), process.pid);
    stolen = `${process.pid}-other-owner-token`;
    fs.writeFileSync(lock, stolen);
  });
  assert.ok(fs.existsSync(lock), "lock milik pemilik baru tidak boleh dihapus");
  assert.equal(fs.readFileSync(lock, "utf-8"), stolen);
  fs.unlinkSync(lock);

  // pemilik hidup + mtime lama -> TIDAK diambil alih (timeout, lock tetap utuh)
  const live = `${process.pid}-live-owner`;
  fs.writeFileSync(lock, live);
  fs.utimesSync(lock, old, old);
  await assert.rejects(
    withLock(cwd, () => "tidak boleh"),
    /timeout menunggu file lock/,
    "lock pemilik hidup tidak boleh diambil alih",
  );
  assert.equal(fs.readFileSync(lock, "utf-8"), live, "lock pemilik hidup tetap utuh");
  fs.unlinkSync(lock);
}

// --------------------------- 5. multi-turn: sesi persisten + notif per turn ---
{
  const cwd = freshDir("turns");
  const runner = ensureRunner(cwd);
  const fake = path.join(cwd, "fake-session-pi.mjs");
  const fakeSrc = String.raw`
import * as fs from "node:fs";
const args = process.argv.slice(2);
const si = args.indexOf("--session");
const sessionFile = si >= 0 ? args[si + 1] : null;
const sep = args.indexOf("--");
const prompt = sep >= 0 ? args[sep + 1] : "";
let prior = 0;
try {
  const raw = fs.readFileSync(sessionFile, "utf-8").trim();
  prior = raw ? raw.split("\n").length : 0;
} catch {}
fs.appendFileSync(sessionFile, prompt + "\n");
const text = "prompt=" + prompt + " prior=" + prior;
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], model: "m" } }) + "\n");
`;
  fs.writeFileSync(fake, fakeSrc);

  const id = "job-turn";
  const sessionFile = path.resolve(jobsDir(cwd), `${id}.session.jsonl`);
  const spec1 = writeSpec(cwd, id, process.execPath, [fake, "--session", sessionFile, "--", "Task: awal"], {
    turn: 1,
    resultPath: resultPathForTurn(cwd, id, 1),
    env: { ...process.env, PI_HARNESS_JOB_TURN: "1" },
  });
  const run1 = spawnSync(process.execPath, [runner, spec1], { encoding: "utf-8" });
  assert.equal(run1.status, 0, "turn 1 runner sukses: " + run1.stderr);
  const res1 = readJson(resultPathForTurn(cwd, id, 1));
  assert.equal(res1.turn, 1);
  assert.equal(res1.output, "prompt=Task: awal prior=0");

  const now = Date.now();
  saveJob(cwd, {
    id,
    agent: "fixer",
    task: "awal",
    cwd,
    status: "running",
    pid: process.pid,
    startedAt: now,
    turn: 1,
    turnStartedAt: now,
    sessionFile,
  });
  const done1 = finalizeRunningLocked(cwd).find((j) => j.id === id);
  assert.equal(done1.status, "done");
  assert.equal(done1.result, "prompt=Task: awal prior=0");
  assert.ok(fs.existsSync(resultPathForTurn(cwd, id, 1)), "result turn 1 ada");

  const firstClaim = await claimDeliveries(cwd);
  assert.equal(firstClaim.length, 1);
  assert.equal(firstClaim[0].id, id);
  assert.ok(firstClaim[0].deliveredAt > 0);
  assert.equal((await claimDeliveries(cwd)).length, 0, "turn 1 hanya dinotifikasi sekali");

  // turn 2 memakai session file yang SAMA; history bertambah
  const stored = readJson(jobFile(cwd, id, "job.json"));
  const now2 = Date.now();
  beginNextTurn(stored, { pid: process.pid, now: now2, reopen: false });
  assert.equal(stored.turn, 2);
  saveJob(cwd, stored);

  const spec2 = writeSpec(cwd, id, process.execPath, [fake, "--session", sessionFile, "--", "lanjut"], {
    turn: 2,
    resultPath: resultPathForTurn(cwd, id, 2),
    env: { ...process.env, PI_HARNESS_JOB_TURN: "2" },
  });
  const run2 = spawnSync(process.execPath, [runner, spec2], { encoding: "utf-8" });
  assert.equal(run2.status, 0, "turn 2 runner sukses: " + run2.stderr);
  const res2 = readJson(resultPathForTurn(cwd, id, 2));
  assert.equal(res2.turn, 2);
  assert.equal(res2.output, "prompt=lanjut prior=1", "history turn 1 dipakai ulang");
  const log = fs.readFileSync(jobFile(cwd, id, "log"), "utf-8");
  assert.ok(log.includes("=== turn 2 ==="), "log turn 2 punya separator");

  const done2 = finalizeRunningLocked(cwd).find((j) => j.id === id);
  assert.equal(done2.status, "done");
  assert.equal(done2.turn, 2);
  assert.equal(done2.result, "prompt=lanjut prior=1");

  const secondClaim = await claimDeliveries(cwd);
  assert.equal(secondClaim.length, 1, "turn 2 dinotifikasi ulang");
  assert.equal(secondClaim[0].id, id);
  assert.equal(secondClaim[0].turn, 2);
  assert.equal((await claimDeliveries(cwd)).length, 0, "turn 2 hanya dinotifikasi sekali");
  assert.ok(fs.existsSync(resultPathForTurn(cwd, id, 1)), "result turn 1 tetap ada");
}

// --------------------- 6. reset turn, closed gating, legacy fallback ---
{
  const cwd = freshDir("turn-reset");
  const now = Date.now();
  const sessionFile = path.resolve(jobsDir(cwd), "job-reset.session.jsonl");
  const job = {
    id: "job-reset",
    agent: "fixer",
    task: "awal",
    cwd,
    status: "done",
    pid: 123,
    startedAt: now - 5000,
    turn: 1,
    turnStartedAt: now - 4000,
    sessionFile,
    endedAt: now - 1000,
    exitCode: 0,
    result: "hasil lama",
    error: "error lama",
    usage: { input: 1, output: 2, cost: 0.01 },
    deliveredAt: now - 3000,
    readAt: now - 2500,
    closed: true,
    closedAt: now - 2000,
  };

  // closed-gating: closed + !reopen ditolak; reopen boleh; running selalu ditolak
  assert.deepEqual(canSendTurn(job), { ok: false, reason: "closed" });
  assert.deepEqual(canSendTurn(job, true), { ok: true });
  assert.deepEqual(canSendTurn({ ...job, closed: false }), { ok: true });
  assert.deepEqual(canSendTurn({ ...job, status: "running", closed: false }), { ok: false, reason: "running" });

  const next = beginNextTurn(job, { pid: 456, now, reopen: false });
  assert.equal(next, job, "beginNextTurn memutasi dan mengembalikan job yang sama");
  assert.equal(job.turn, 2);
  assert.equal(job.status, "running");
  assert.equal(job.pid, 456);
  assert.equal(job.turnStartedAt, now);
  assert.equal(job.endedAt, undefined);
  assert.equal(job.exitCode, undefined);
  assert.equal(job.error, undefined);
  assert.equal(job.usage, undefined);
  assert.equal(job.result, undefined);
  assert.equal(job.deliveredAt, undefined);
  assert.equal(job.readAt, undefined);
  assert.equal(job.closed, true, "closed tidak dibersihkan tanpa reopen");
  assert.equal(job.closedAt, now - 2000, "closedAt dipertahankan bila tidak reopen");
  assert.equal(job.sessionFile, sessionFile, "sessionFile dipertahankan");

  // reopen membersihkan closed + closedAt pada turn berikutnya
  job.status = "done";
  job.result = "hasil turn 2";
  beginNextTurn(job, { pid: 789, now: now + 1000, reopen: true });
  assert.equal(job.turn, 3);
  assert.equal(job.closed, false, "reopen membersihkan closed");
  assert.equal(job.closedAt, undefined);
  assert.equal(job.result, undefined);

  // legacy fallback: turn 1 + <id>.result.json -> done
  saveJob(cwd, {
    id: "job-legacy",
    agent: "fixer",
    task: "legacy",
    cwd,
    status: "running",
    pid: process.pid,
    startedAt: now - 60_000,
    turn: 1,
    turnStartedAt: now - 60_000,
  });
  fs.writeFileSync(
    jobFile(cwd, "job-legacy", "result.json"),
    JSON.stringify({ exitCode: 0, output: "hasil legacy", endedAt: now }),
  );
  const legacy = finalizeRunningLocked(cwd).find((j) => j.id === "job-legacy");
  assert.equal(legacy.status, "done");
  assert.equal(legacy.result, "hasil legacy");

  // turn > 1 tidak jatuh ke file legacy (tidak boleh memakai hasil turn lama)
  saveJob(cwd, {
    id: "job-legacy-turn2",
    agent: "fixer",
    task: "legacy turn 2",
    cwd,
    status: "running",
    pid: process.pid,
    startedAt: now - 60_000,
    turn: 2,
    turnStartedAt: now - 60_000,
  });
  fs.writeFileSync(
    jobFile(cwd, "job-legacy-turn2", "result.json"),
    JSON.stringify({ exitCode: 0, output: "hasil legacy", endedAt: now }),
  );
  const stillRunning = finalizeRunningLocked(cwd).find((j) => j.id === "job-legacy-turn2");
  assert.equal(stillRunning.status, "running", "turn > 1 tidak memakai fallback legacy");
  fs.writeFileSync(
    resultPathForTurn(cwd, "job-legacy-turn2", 2),
    JSON.stringify({ exitCode: 0, output: "hasil turn 2", turn: 2, endedAt: now }),
  );
  const doneTurn2 = finalizeRunningLocked(cwd).find((j) => j.id === "job-legacy-turn2");
  assert.equal(doneTurn2.status, "done");
  assert.equal(doneTurn2.result, "hasil turn 2");

  // grace diukur dari turnStartedAt ?? startedAt
  saveJob(cwd, {
    id: "job-grace-turn",
    agent: "fixer",
    task: "grace",
    cwd,
    status: "running",
    pid: 2_000_000_000,
    startedAt: now - GRACE_MS - 5000,
    turn: 2,
    turnStartedAt: now,
  });
  assert.equal(
    finalizeRunningLocked(cwd).find((j) => j.id === "job-grace-turn").status,
    "running",
    "turn baru belum lewat grace",
  );
  saveJob(cwd, {
    id: "job-mati-turn",
    agent: "fixer",
    task: "mati",
    cwd,
    status: "running",
    pid: 2_000_000_000,
    startedAt: now - GRACE_MS - 5000,
    turn: 2,
    turnStartedAt: now - GRACE_MS - 1000,
  });
  assert.equal(
    finalizeRunningLocked(cwd).find((j) => j.id === "job-mati-turn").status,
    "failed",
    "turn lama mati -> failed",
  );
}

fs.rmSync(root, { recursive: true, force: true });
console.log("OK — 6 skenario jobs lulus (runner, pickup durable, finalize, lock ownership, multi-turn sesi, reset/legacy)");
