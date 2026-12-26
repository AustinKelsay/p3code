import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Move this pin only after reviewing the incoming upstream diff, never automatically on rebase.
const reviewed = "3b5a2999695d3cec8e1d818651194e1691a130fe";
const root = NodePath.resolve(import.meta.dirname, "..");
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
const read = (path) => NodeFS.readFileSync(NodePath.resolve(root, path), "utf8");
const source = /^(apps|packages)\/.*\.[cm]?[jt]sx?$/;
const fixture =
  /(?:\.(?:test|spec|stories|testkit)\.|\/(?:__tests__|testkit|fixtures|test|tests)\/)/;
const sensitive =
  /^(?:apps\/server\/src\/(?:server\.ts|ws\.ts|(?:cloud|feedback|guest|mcp|mcpApps|orchestration-v2|peer|provider|relay|scheduledTasks|speech|telemetry|textGeneration)\/|cli\/(?:up|update)\.)|apps\/web\/src\/(?:cloud\/|components\/chat\/(?:useComposerSend|ReadAloudButton))|apps\/desktop\/src\/updates\/|packages\/provider-[^/]+\/src\/server\/)/;
// Git -G examines added AND removed lines, including new outbound calls outside known folders.
const outbound =
  "(fetch|sendBeacon|WebSocket|XMLHttpRequest|EventSource|generateText|streamText|sendMessage|startTurn|transcribe|spawn|execFile)[[:space:]]*\\(|HttpClient\\.|https?://|[Pp]rovider[Ii]nstanceId|[Tt]elemetry|[Ff]enc(ed|ing)";

export function reviewPaths(changed, signals) {
  const flagged = new Set(signals);
  return changed.filter(
    (path) =>
      source.test(path) && !fixture.test(path) && (sensitive.test(path) || flagged.has(path)),
  );
}

export function unregisteredTests(paths, script) {
  return paths.filter(
    (path) =>
      /(?:fenc(?:ed|ing)|privacy).*\.test\.tsx?$/i.test(path) &&
      !script.split(/\s+/).includes(path),
  );
}

export function checkWiring(load) {
  const required = [
    ["apps/server/src/server.ts", /Layer\.provideMerge\(FencingService\.layer\)/],
    [
      "apps/server/src/cloud/hasCloudPublicConfig.ts",
      /isT3ConnectEnabled\(/,
      /isCloudPublicConfigEnabled\(/,
    ],
    [
      "apps/server/src/orchestration-v2/IdleCompactionService.ts",
      /yield\* FencingService\b/,
      /yield\* fencing\.resolveThreadFence\(/,
    ],
    [
      "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
      /yield\* FencingService\.FencingService\b/,
      /yield\* fencing\.fencedToolMode\(/,
    ],
    [
      "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
      /yield\* FencingService\b/,
      /yield\* fencing\.resolveThreadFence\(/,
      /yield\* fencing\.isProviderPrivate\(/,
    ],
    [
      "apps/server/src/textGeneration/TextGeneration.ts",
      /yield\* FencingService\b/,
      /fencing\.isProviderPrivate\(/,
    ],
    [
      "apps/server/src/fencing/FencingService.ts",
      /resolveThreadFenceInState\(/,
      /resolveFencedToolMode\(/,
    ],
    ["apps/web/src/state/fencing.ts", /resolveThreadFenceInState\(/],
    [
      "packages/contracts/src/settings.ts",
      /DEFAULT_TELEMETRY_TIER:\s*TelemetryTier\s*=\s*"off"/,
      /agentFeedback:[\s\S]*?Effect\.succeed\("off" as const\)/,
    ],
  ];
  return required.flatMap(([file, ...checks]) => {
    const text = load(file);
    return checks.every((check) => check.test(text)) ? [] : [file];
  });
}

export function checkCoverage() {
  const base = git("merge-base", "HEAD", "refs/remotes/upstream/main");
  git("merge-base", "--is-ancestor", reviewed, base);
  const diff = (...options) =>
    git(
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      ...options,
      reviewed,
      base,
      "--",
      "apps",
      "packages",
    )
      .split("\0")
      .filter(Boolean);
  const review = reviewPaths(diff(), diff("-G", outbound));
  const missing = unregisteredTests(
    git("ls-files", "--cached", "--others", "--exclude-standard", "-z", "apps", "packages").split(
      "\0",
    ),
    read("scripts/sync-fenced-fork.sh"),
  );
  const wiring = checkWiring(read);
  if (review.length)
    console.error(
      `Review privacy-sensitive upstream changes in ${reviewed}..${base} and update the reviewed commit in scripts/check-fencing-coverage.mjs after review.\n${review.join("\n")}`,
    );
  if (missing.length)
    console.error("Register these privacy suites in sync-fenced-fork.sh", missing);
  if (wiring.length) console.error("Check missing privacy enforcement in", wiring);
  if (review.length || missing.length || wiring.length)
    throw new Error("P3 privacy review required before release.");
  console.log(`Privacy preflight passed for upstream ${base.slice(0, 12)}.`);
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url))
  checkCoverage();
