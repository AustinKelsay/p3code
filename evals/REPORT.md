# P3 Code · Local evaluation

[Visual guide](../guides/index.html) · [Scorecard](scorecard.json) · [Cases and expected outcomes](env/cases.mjs)

- **Ranking** checks ten seeded searches across four surfaces. Each expected title must appear within its case’s rank limit and before any specified lower-priority match. `top_five` counts visible targets among the 40 rows.
- **Inheritance** checks the exact reason and lock state for an open draft, a fenced project, an explicitly fenced thread, private provider history and an explicit exception.
- **Unavailable policy** checks missing or corrupt state and managed tool eligibility. These are in-process policy decisions. No provider, device or production workspace is contacted.

## Reproduce a run

Start in a clean checkout at the commit in the scorecard. Use Node 24 or newer. Use the repository’s Node and Vite+ toolchain with workspace dependencies installed. Run from the fork root.

```sh
vp i --frozen-lockfile
node evals/verify.mjs validate
node evals/verify.mjs run
```

The runner loads the workspace sources and prints a run ID. It checks a correct observation, an empty result and a plausible wrong result for every case. Each measurement gets a temporary directory. Checkpoints and raw measurements stay under the ignored `evals/results/<id>/`.

## Compare or publish

Replace the example variables with the printed IDs. Resume retries only unfinished or failed cases on the same revision and setup. Compare two complete runs with the same case definitions, grader, runtime and platform. A failed candidate exits nonzero. Elapsed times include startup and fixture work. Compare on the same machine under similar load.

```sh
node evals/verify.mjs resume "$FIRST"
node evals/verify.mjs run
node evals/verify.mjs compare "$FIRST" "$SECOND"
node evals/verify.mjs record "$SECOND"
```

Record only from a clean tree at the measured revision. A failed run writes a failing scorecard and exits nonzero. Inspect the per-case observations before accepting any change. After [guide QA](../guides/README.md), pin `guides/manifest.json` and `evals/scorecard.json` to that same revision and commit the two receipts together.
