# P3 Code · Search lab

[Open the interactive search lab](start.html) · [All 6 chapters](index.html) · [Eval report](../evals/report.md)

You remember the project, but the thread has a different title. Find the right conversation, then check its privacy before adding context.

The search example uses the synthetic `mention-of-a-project` case in [thread search](../evals/thread-search/cases.ts).

## Where is “Model rollout”?

Recorded results for `acmelytics` in a synthetic workspace. Switch surfaces to see the first matching rows.

- **Web palette** — Row 3 / Model rollout · 01 New thread in acmelytics → 02 project: acmelytics → 03 Model rollout
- **Thread list** — Row 1 / Model rollout · 01 Model rollout → 02 Default model visibility → 03 Flash model data
- **Mobile palette** — Row 2 / Model rollout · 01 project: acmelytics → 02 Model rollout → 03 Default model visibility
- **Nitro palette** — Row 2 / Model rollout · 01 project: acmelytics → 02 Model rollout → 03 Default model visibility

## 1. Look beyond the project name

Search for `acmelytics`. In the web palette the first two entries create a thread or open the project. Choose **Model rollout** in row three to reopen the conversation.

The thread list only contains conversations, so the same title appears first there.

```sh
node evals/thread-search/run.ts --out evals/results/search-example
```

## 2. Protect new drafts together

Right-click a project in the sidebar and choose **Fence project**. Look for the amber lock beside the folder. Start a new draft and confirm it defaults to a private provider.

If the context menu already shows **Unfence project**, leave the fence in place to keep the inherited protection.

![Project context menu showing Unfence project on a fenced folder.](assets/project-context-menu.png)

## 3. Read the lock before you send

For one conversation, right-click its row or open the Command Palette and choose **Fence thread**. Confirm the amber lock on that thread before entering private material.

A thread can stay fenced because it previously used a private provider. An explicit **Unfence thread** overrides project inheritance.

![Thread context menu showing Unfence thread on a fenced conversation.](assets/switch-thread-menu.png)

## Check the guide

Run the automated QA suite with Node 24+ and the Ardia automation launcher on macOS:

```sh
pnpm --dir guides install --no-lockfile
CHROME_BIN="$HOME/.local/bin/ardia-automation" node guides/qa.mjs --print
```
