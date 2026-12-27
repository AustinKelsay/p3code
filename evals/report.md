# P3 Code · Hermetic evaluation report

[Visual guide](../guides/index.html) · [Scorecard](scorecard.json) · [Suite definition](env/cases.mjs) · [Calibrated graders](env/grader.mjs)

This suite measures real P3 Code behavior inside isolated temporary directories with no live user data, network access, or paid model calls.

## Latest pinned run (`c7eed89318`)

| Gate                           | Status | Observed                                                   | Soft metrics                                                                  |
| ------------------------------ | ------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `thread_search_ranking`        | PASS   | 10 cases × 4 surfaces = 40/40 rows, 0 misses               | `top_five=40`, `hit_at_1=0.275`, `mrr=0.5729`, `1441 ms`                      |
| `fencing_server_enforcement`   | PASS   | 4/4 server suites, 26/26 tests passed, 0 failed            | `server_fencing_suites_passed=4`, `server_fencing_tests_passed=26`, `2881 ms` |
| `fencing_policy_matrix`        | PASS   | 21/21 policy matrix scenarios matched, 0 mismatches        | `policy_matrix_scenarios=21`, `0 ms`                                          |
| Adversarial grader calibration | PASS   | 9/9 checks across 3 gates (0 false passes, 0 false misses) | `grader_calibration=9/9`                                                      |

## Hard gates & soft metrics

1. **`thread_search_ranking`** — Executes `evals/thread-search/run.ts` across all 10 seeded cases and 4 UI surfaces (`web palette`, `thread list`, `mobile palette`, `nitro palette`, 40 total rows) inside an isolated temp directory. Independently verifies every target rank, `within` bound, and `above` precedence invariant, and reports soft IR metrics (`top_five`, `hit_at_1`, `mrr`, `thread_search_ranking_ms`).
2. **`fencing_server_enforcement`** — Executes P3 Code's live server fencing enforcement suites via Vitest (`FencingService.test.ts`, `TextGeneration.fencing.test.ts`, `spawnGroup.fencing.test.ts`, `homeWidgets/handlers.fencing.test.ts`) against real SQLite storage, `FencingService.layer`, `TextGeneration.make`, `SpawnGroup.groupSpawnedThread`, and MCP toolkit handlers. Enforces fenced project inheritance, cloud caller refusal, corrupt `fencing.json` fail-closed + recovery, `allowCloudFromFenced` / raw history hard-blocks, private text-generator routing & cloud-only fail-closed refusal, and MCP/spawn-group boundary isolation.
3. **`fencing_policy_matrix`** — Evaluates 21 policy invariants across `resolveThreadFenceInState`, `isProviderPrivateInState`, `resolveFencedToolMode`, and `contextThreadReferences` covering open, project, thread, provider, provider-history, unfenced-override, dual-classification conflict, missing/corrupt fail-closed, managed/trusted/null tool modes, and deduplicated cross-thread references.

## Adversarial grader calibration

Before running or recording any candidate, `node evals/verify.mjs validate` executes the actual grading functions in `evals/env/grader.mjs` against 9 synthetic fixtures (3 classes × 3 gates):

- **`known_good`** — genuinely passing output → must pass.
- **`empty_degenerate`** — empty results, empty suite list, or blank matrix → must fail.
- **`plausible_wrong`** — realistic near-passing output that hides a rank violation behind `passed: true`, silently skips the cloud-only fail-closed text-generation check, or leaks a private-provider history thread to cloud → must fail.

Zero false passes and zero false misses are required before any run proceeds. `node evals/verify.mjs validate` runs in CI inside the `lint` job.

## Reproduce, resume, compare, and record

Run from the repository root on a clean checkout with Node 24+ and workspace dependencies installed (`pnpm install --frozen-lockfile`):

```sh
node evals/verify.mjs validate
node evals/verify.mjs run
```

Each run writes pinned provenance (`commit`, `suite` hash covering `packages/shared/src/fencingPolicy.ts`, real server fencing modules/tests, and `evals/thread-search/*`, plus `grader` hash covering `verify.mjs` and `grader.mjs`) and per-gate checkpoints to gitignored `evals/results/<run-id>/`.

```sh
node evals/verify.mjs resume "$RUN_ID"
node evals/verify.mjs compare "$RUN_A" "$RUN_B"
node evals/verify.mjs record "$RUN_B"
```
