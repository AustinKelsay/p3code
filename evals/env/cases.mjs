import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  contextThreadReferences,
  isProviderPrivateInState,
  resolveFencedToolMode,
  resolveThreadFenceInState,
} from "../../packages/shared/src/fencingPolicy.ts";
import {
  REQUIRED_SERVER_SUITES,
  gradeFencingPolicyMatrix,
  gradeFencingServerEnforcement,
  gradeThreadSearchRanking,
} from "./grader.mjs";

const policyState = {
  privateProviderInstanceIds: ["local_ollama", "local_trusted", "conflict_dual"],
  cloudProviderInstanceIds: ["codex_cloud", "conflict_dual"],
  fencedProjectIds: ["proj_vault"],
  fencedThreadIds: ["thread_locked"],
  unfencedThreadIds: ["thread_exception"],
  trustedNativeToolProviderIds: ["local_trusted", "codex_cloud"],
};

const baseThread = { id: "thread_draft", projectId: "proj_open" };

export const suite = {
  project: "p3code",
  inputs: [
    "evals/env/grader.mjs",
    "packages/shared/src/fencingPolicy.ts",
    "apps/server/src/fencing/FencingService.ts",
    "apps/server/src/textGeneration/TextGeneration.ts",
    "apps/server/src/mcp/spawnGroup.ts",
    "apps/server/src/mcp/toolkits/homeWidgets/handlers.ts",
    "apps/server/src/fencing/FencingService.test.ts",
    "apps/server/src/textGeneration/TextGeneration.fencing.test.ts",
    "apps/server/src/mcp/spawnGroup.fencing.test.ts",
    "apps/server/src/mcp/toolkits/homeWidgets/handlers.fencing.test.ts",
    "evals/thread-search/cases.ts",
    "evals/thread-search/run.ts",
    "evals/thread-search/search.ts",
    "pnpm-lock.yaml",
  ],
  summary:
    "Hermetic 4-surface thread search IR benchmark, live server/SQLite/MCP/text-gen fencing enforcement suites, and full fencing policy matrix.",
  cases: [
    {
      id: "thread_search_ranking",
      title: "Four-surface thread search IR benchmark",
      grade: gradeThreadSearchRanking,
      measure({ home, exec }) {
        const out = NodePath.join(home, "rankings");
        exec(process.execPath, ["evals/thread-search/run.ts", "--out", out]);
        const rows = JSON.parse(NodeFS.readFileSync(NodePath.join(out, "results.json"), "utf8"));
        return { candidate: rows, trace: rows };
      },
    },
    {
      id: "fencing_server_enforcement",
      title: "Real server SQLite, MCP, and text-generation fencing enforcement",
      grade: gradeFencingServerEnforcement,
      measure({ home, exec }) {
        const reportFile = NodePath.join(home, "vitest-fencing.json");
        const vpBin = NodePath.resolve("node_modules/.bin/vp");
        exec(
          vpBin,
          [
            "test",
            "run",
            "--reporter=json",
            `--outputFile=${reportFile}`,
            ...REQUIRED_SERVER_SUITES.map((s) => s.file),
          ],
          true,
        );
        const raw = NodeFS.existsSync(reportFile)
          ? JSON.parse(NodeFS.readFileSync(reportFile, "utf8"))
          : null;
        return {
          candidate: raw,
          trace: raw
            ? {
                success: raw.success,
                numPassedTests: raw.numPassedTests,
                numFailedTests: raw.numFailedTests,
                suites: raw.testResults?.map((t) => ({
                  name: t.name,
                  status: t.status,
                  passed: t.assertionResults?.filter((a) => a.status === "passed").length ?? 0,
                  failed: t.assertionResults?.filter((a) => a.status === "failed").length ?? 0,
                })),
              }
            : null,
        };
      },
    },
    {
      id: "fencing_policy_matrix",
      title: "Comprehensive fencing inheritance, precedence, fail-closed, and tool-mode matrix",
      grade: gradeFencingPolicyMatrix,
      measure() {
        const refs = contextThreadReferences([
          { kind: "thread", environmentId: "env-a", threadId: "thread-1", title: "Vault" },
          { kind: "thread", environmentId: "env-a", threadId: "thread-1", title: "Vault dup" },
          {
            kind: "response",
            citation: { environmentId: "env-a", threadId: "thread-2" },
            subagents: [
              { environmentId: "env-b", threadId: "sub-1", title: "Subagent" },
              { environmentId: "env-a", threadId: "thread-2", title: "Dup parent" },
            ],
          },
        ]);

        const candidate = {
          resolutions: {
            open_draft: resolveThreadFenceInState(policyState, baseThread),
            fenced_project: resolveThreadFenceInState(policyState, {
              ...baseThread,
              projectId: "proj_vault",
            }),
            fenced_thread: resolveThreadFenceInState(policyState, {
              ...baseThread,
              id: "thread_locked",
            }),
            thread_precedes_project: resolveThreadFenceInState(policyState, {
              id: "thread_locked",
              projectId: "proj_vault",
            }),
            private_provider_current: resolveThreadFenceInState(policyState, {
              ...baseThread,
              providerInstanceId: "local_ollama",
            }),
            private_provider_model_selection: resolveThreadFenceInState(policyState, {
              ...baseThread,
              modelSelection: { instanceId: "local_ollama" },
            }),
            private_provider_history: resolveThreadFenceInState(policyState, {
              ...baseThread,
              providerInstanceId: "codex_cloud",
              providerInstanceHistory: ["local_ollama", "codex_cloud"],
            }),
            unfenced_overrides_all: resolveThreadFenceInState(policyState, {
              id: "thread_exception",
              projectId: "proj_vault",
              providerInstanceId: "local_ollama",
            }),
            cloud_conflict_not_private: resolveThreadFenceInState(policyState, {
              ...baseThread,
              providerInstanceId: "conflict_dual",
            }),
            missing_policy_fail_closed: resolveThreadFenceInState(undefined, baseThread),
            corrupt_policy_fail_closed: resolveThreadFenceInState(policyState, baseThread, true),
          },
          providerPrivacy: {
            local_private: isProviderPrivateInState(policyState, "local_ollama"),
            cloud_only: isProviderPrivateInState(policyState, "codex_cloud"),
            both_private_and_cloud: isProviderPrivateInState(policyState, "conflict_dual"),
            unknown_provider: isProviderPrivateInState(policyState, "unknown_id"),
          },
          toolModes: {
            private_isolated: resolveFencedToolMode(policyState, "local_ollama", true),
            private_trusted_native: resolveFencedToolMode(policyState, "local_trusted", false),
            private_untrusted_native: resolveFencedToolMode(policyState, "local_ollama", false),
            cloud_isolated: resolveFencedToolMode(policyState, "codex_cloud", true),
            cloud_trusted_native: resolveFencedToolMode(policyState, "codex_cloud", false),
          },
          contextRefIds: refs.map((ref) => `${ref.environmentId}:${ref.threadId}`),
        };

        return { candidate, trace: candidate };
      },
    },
  ],
};
