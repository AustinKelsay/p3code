# P3 Code · Pick up a private thread.

[Open the visual guide](index.html) · [Run the evals](../evals/REPORT.md)

You remember the project, but the thread has a different title. Find the right conversation, then check its privacy before adding context.

The two workspace captures are shared with the [fork overview](../README.md). The search example uses the synthetic `mention-of-a-project` case in [thread search](../evals/thread-search/cases.ts).

## Where is “Model rollout”?

Recorded results for acmelytics in a synthetic workspace. Switch surfaces to see the first matching rows.

- **Web palette** — Row 3 / Model rollout · 01 New thread in acmelytics → 02 project: acmelytics → 03 Model rollout
- **Thread list** — Row 1 / Model rollout · 01 Model rollout → 02 Default model visibility → 03 Flash model data
- **Mobile palette** — Row 2 / Model rollout · 01 project: acmelytics → 02 Model rollout → 03 Default model visibility
- **Nitro palette** — Row 2 / Model rollout · 01 project: acmelytics → 02 Model rollout → 03 Default model visibility

Use the repository’s Node and Vite+ toolchain with workspace dependencies installed. Run from the fork root.

```sh
vp i --frozen-lockfile
```

## 1. Look beyond the project name

Search for acmelytics. In the web palette the first two entries create a thread or open the project. Choose Model rollout in row three to reopen the conversation.

The thread list only contains conversations. The same title appears first there. Use the example above to compare all four surfaces.

```sh
node evals/thread-search/run.ts --out evals/results/search-example
```

## 2. Protect new drafts together

Right-click a project in the sidebar and choose Fence project. Look for the amber lock beside the folder. Start a new draft and confirm it defaults to a private provider.

The screenshot shows an already fenced project. The menu now offers Unfence project. Leave the fence in place to keep the inherited protection.

![Personal vault project with a lock and the Unfence project menu command.](../docs/p3code/project-fencing.png)

## 3. Read the lock before you send

For one conversation, right-click its row or open the Command Palette and choose Fence thread. Confirm the amber lock on that thread before entering private material.

A thread can stay fenced because it previously used a private provider. An explicit Unfence thread can override project inheritance. If the lock is unexpected, inspect the project and provider history first.

![A locked thread in the P3 Code sidebar with the context menu open.](../docs/p3code/fencing-workspace.png)

## Check the guide

Open `guides/index.html` from disk. Run these checks with Node 24+ and the Ardia automation launcher on macOS. The pinned browser driver goes into the ignored results directory.

```sh
npm install --prefix evals/results/qa --ignore-scripts --no-save playwright-core@1.66.0
CHROME_BIN="$HOME/.local/bin/ardia-automation" node guides/qa.mjs
```

Review both screenshots in `evals/results/qa`. Repeat after changing the copy, examples or captures. Keep the visual and text editions in sync with the cases.
