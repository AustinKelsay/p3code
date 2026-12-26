import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { suite } from "./env/cases.mjs";
import { calibrateGraders } from "./env/grader.mjs";

// Run from the repository root. Raw checkpoints stay local in gitignored evals/results/.
const [command, id, other] = process.argv.slice(2);
const read = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const hash = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const git = (...args) => NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();
const root = "evals/results";

function write(file, value) {
  const tmp = file + "." + NodeCrypto.randomUUID();
  NodeFS.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  NodeFS.renameSync(tmp, file);
}

function source() {
  NodeAssert.equal(
    git("status", "--porcelain", "--untracked-files=all"),
    "",
    "Use a clean checkout",
  );
  return git("rev-parse", "HEAD");
}

function fingerprint() {
  const inputs = ["evals/env/cases.mjs", ...suite.inputs];
  return {
    project: suite.project,
    seed: "p3code-eval-v2",
    runtime: process.version,
    platform: HostProcess.Platform.defaultValue() + "/" + HostProcess.Architecture.defaultValue(),
    grader: hash(
      JSON.stringify([
        ["evals/verify.mjs", hash(NodeFS.readFileSync("evals/verify.mjs"))],
        ["evals/env/grader.mjs", hash(NodeFS.readFileSync("evals/env/grader.mjs"))],
      ]),
    ),
    suite: hash(JSON.stringify(inputs.map((f) => [f, hash(NodeFS.readFileSync(f))]))),
    cases: suite.cases.map((c) => c.id),
  };
}

function runDir(key) {
  NodeAssert.match(key ?? "", /^[a-f0-9-]{36}$/, "Supply a run ID");
  return NodePath.join(root, key);
}

function validateSuite() {
  const spec = fingerprint();
  NodeAssert.ok(spec.cases.length > 0 && new Set(spec.cases).size === spec.cases.length);
  for (const c of suite.cases) {
    NodeAssert.match(c.id, /^[a-z][a-z0-9_]*$/);
    NodeAssert.ok(
      c.title && typeof c.measure === "function" && typeof c.grade === "function",
      `Invalid case definition for ${c.id}`,
    );
  }
  const calibration = calibrateGraders();
  NodeAssert.equal(calibration.falsePasses, 0, "Grader calibration had false passes");
  NodeAssert.equal(calibration.falseMisses, 0, "Grader calibration had false misses");
  console.log(
    `Calibrated ${calibration.passed}/${calibration.total} checks across ${spec.cases.length} gates (0 false passes, 0 false misses)`,
  );
  return { spec, calibration };
}

function checkRun(key) {
  const run = read(runDir(key) + "/run.json");
  NodeAssert.equal(run.id, key);
  NodeAssert.deepEqual(run.spec, fingerprint(), "Environment, suite, or grader differs");
  NodeAssert.deepEqual(
    run.rows.map((r) => r.id),
    run.spec.cases,
  );
  const header = read(runDir(key) + "/start.json");
  NodeAssert.deepEqual(header, { id: key, commit: run.commit, spec: run.spec });
  for (const [i, row] of run.rows.entries()) {
    NodeAssert.ok(Number.isFinite(row.ms) && row.ms >= 0);
    NodeAssert.deepEqual(row.header, header);
    NodeAssert.deepEqual(
      row,
      read(runDir(key) + "/" + row.id + ".json"),
      "Run does not match its checkpoint",
    );
    const regraded = suite.cases[i].grade(row.candidate);
    NodeAssert.equal(row.pass, regraded.pass, `Checkpoint grade drift for ${row.id}`);
    NodeAssert.deepEqual(
      row.observed,
      regraded.observed,
      `Checkpoint observed drift for ${row.id}`,
    );
    for (const [name, value] of row.metrics ?? []) {
      NodeAssert.match(name, /^[a-z][a-z0-9_]*$/);
      NodeAssert.ok(Number.isFinite(value));
    }
  }
  return run;
}

function execute(home, bin, args, allowFailure = false) {
  const r = NodeChildProcess.spawnSync(bin, args, {
    encoding: "utf8",
    cwd: process.cwd(),
    timeout: 180000,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      TMPDIR: home,
      LANG: "en_US.UTF-8",
    },
  });
  if (r.error) throw r.error;
  if (r.status === null || (!allowFailure && r.status !== 0)) {
    throw Error(`${bin} failed (exit ${r.status}): ${(r.stderr || r.stdout || "").slice(-600)}`);
  }
  return r;
}

async function runSuite(spec) {
  const commit = source();
  const key = command === "resume" ? id : NodeCrypto.randomUUID();
  const folder = runDir(key);
  const header = { id: key, commit, spec };
  if (command === "resume") {
    NodeAssert.deepEqual(read(folder + "/start.json"), header, "Checkpoint mismatch");
  } else {
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    write(folder + "/start.json", header);
  }
  console.log("Run", key);
  const rows = [];
  for (const c of suite.cases) {
    const file = folder + "/" + c.id + ".json";
    let row;
    if (command === "resume" && NodeFS.existsSync(file)) {
      row = read(file);
      NodeAssert.deepEqual(row.header, header);
      NodeAssert.equal(row.id, c.id);
      const regraded = c.grade(row.candidate);
      NodeAssert.equal(row.pass, regraded.pass);
    }
    if (!row?.pass) {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p3code-eval-"));
      const start = performance.now();
      try {
        const result = await c.measure({ home, exec: (...a) => execute(home, ...a) });
        const graded = c.grade(result.candidate);
        row = {
          header,
          id: c.id,
          ms: Math.round(performance.now() - start),
          candidate: result.candidate,
          observed: graded.observed,
          metrics: graded.metrics,
          trace: result.trace,
          pass: graded.pass,
        };
      } catch (e) {
        const graded = c.grade(null);
        row = {
          header,
          id: c.id,
          ms: Math.round(performance.now() - start),
          candidate: null,
          observed: graded.observed,
          metrics: graded.metrics,
          error: e instanceof Error ? e.message : String(e),
          pass: false,
        };
        console.error(c.id, row.error);
      } finally {
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
      NodeAssert.equal(source(), commit);
      NodeAssert.deepEqual(fingerprint(), spec);
      write(file, row);
    }
    rows.push(row);
    console.log(
      row.pass ? "PASS" : "FAIL",
      row.id,
      row.ms + " ms",
      JSON.stringify(row.observed).slice(0, 240),
    );
  }
  NodeAssert.equal(source(), commit);
  write(folder + "/run.json", { ...header, at: new Date().toISOString(), rows });
  if (!rows.every((r) => r.pass)) process.exitCode = 1;
}

const { spec, calibration } = validateSuite();
switch (command) {
  case "validate":
    break;
  case "run":
  case "resume":
    await runSuite(spec);
    break;
  case "compare": {
    const a = checkRun(id);
    const b = checkRun(other);
    for (const [i, r] of b.rows.entries()) {
      const prev = a.rows[i];
      console.log(r.id, prev.pass, "→", r.pass, "elapsed Δ", r.ms - prev.ms, "ms");
      if (!r.pass) process.exitCode = 1;
    }
    break;
  }
  case "record": {
    const r = checkRun(id);
    NodeAssert.equal(source(), r.commit, "Run against this commit before recording");
    const failed = r.rows.filter((x) => !x.pass).length;
    write("evals/scorecard.json", {
      schema: 1,
      project: suite.project,
      commit: r.commit,
      evaluatedAt: r.at,
      status: failed ? "fail" : "pass",
      summary: suite.summary,
      environment: [spec.platform, spec.runtime, spec.seed].join(" "),
      gates: { passed: r.rows.length - failed, failed },
      metrics: [
        ...r.rows.flatMap((x) => [[x.id + "_ms", x.ms], ...(x.metrics ?? [])]),
        ["grader_calibration", `${calibration.passed}/${calibration.total}`],
      ],
      reportPath: "evals/report.md",
    });
    if (failed) process.exitCode = 1;
    break;
  }
  default:
    throw Error("Use validate, run, resume ID, compare ID ID or record ID");
}
