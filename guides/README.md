# P3 Code · Work inside the fence.

Choose a trusted provider, recover a thread, and verify when a switch would change who can read it.

[Visual guide](index.html) · [Complete film](video/out/p3code.mp4) · [PDF](p3code.pdf) · [Search lab](start.html) · [Eval report](../evals/report.md)

Use a sample project with no sensitive information. The examples combine focused workspace captures with the local thread-search fixture. To reproduce the rankings, install workspace dependencies and run the search command with Node 24 or later.

01 [Choose a private provider](provider.html)

02 [Fence a whole project](project.html)

03 [Recover the right thread](search.html)

04 [Keep a thread private](switch.html)

05 [Choose background helpers](helpers.html)

06 [Check who can connect](access.html)

## 01 · Choose a private provider

You want to discuss a private repository. First establish which service will receive the conversation.

[Watch this task](video/out/provider.mp4)

### 1. Start with the endpoint

Open Settings and choose Providers. Select the instance you intend to use. Check who runs its service and what it forwards. In this sample the provider is named Local Ollama. The name alone cannot verify where it sends requests.

![Inspect the provider before opting in.](assets/provider-endpoint.png)

### 2. Make trust explicit

Enable the switch only on a provider you have verified. Threads that use a private provider are fenced automatically. Leave the switch off when the endpoint or its upstream routing is unclear.

![Find Private provider (fenced).](assets/provider-private-toggle.png)

### 3. Check the generator

Under Text generators, inspect the label beside each endpoint. A generator handles tasks such as titles. Its trust setting is separate from the conversation provider. Keep cloud generators labelled Cloud.

![Read the Private and Cloud labels separately.](assets/provider-text-generators.png)

**Does a local-sounding display name establish trust?** No. The endpoint and its operator determine whether to trust a service. The private switch records your decision.

## 02 · Fence a whole project

Put new drafts under the same privacy rule before writing your first message.

[Watch this task](video/out/project.mp4)

### 1. Start at the folder

In the folder view, find the project containing your drafts. Use Fence project from its context menu or the Command Palette. Check the project name and amber lock before changing its scope.

![Locate the project and its amber lock in the sidebar.](assets/project-sidebar-lock.png)

### 2. Read the new menu

The sample shows the menu after fencing. If you already see Unfence project, dismiss the menu. Selecting that command changes the policy you just enabled.

![Unfence project means it is already fenced.](assets/project-context-menu.png)

### 3. Check a fresh draft

Start a new thread in the same project. Check for the amber badge and a private provider before typing. If you see an exception or an unfamiliar provider, stop and inspect the thread settings.

![Look for the lock beside the thread.](assets/project-fresh-draft.png)

**What does an amber lock on the project mean?** New drafts inherit its fence. A project fence applies within its folder. Check individual threads for explicit exceptions.

## 03 · Recover the right thread

You remember the project name acmelytics. The conversation you need is called Model rollout.

[Watch this task](video/out/search.mp4)

### 1. Search by project

Run the bundled search example or try the same approach with your project. In the synthetic results, New thread and the project shortcut precede Model rollout. Choose the third row to reopen the conversation.

```sh
node evals/thread-search/run.ts --out evals/results/search-example
```

Selected output · web palette

```text
acmelytics
01  New thread in acmelytics
02  project: acmelytics
03  Model rollout
```

### 2. Filter the thread list

Use the same query in the thread list. Project actions no longer occupy the first rows, so Model rollout moves to the first position. Check the title and project together.

```sh
node evals/thread-search/run.ts --out evals/results/search-example
```

Selected output · thread list

```text
acmelytics
01  Model rollout
02  Default model visibility
03  Flash model data
```

### 3. Compare mobile results

The mobile and Nitro test palettes both show Model rollout second. These positions describe this fixture. With your own history, match the title and check the lock again after opening.

```sh
node evals/thread-search/run.ts --out evals/results/search-example
```

Selected output · mobile palette

```text
acmelytics
01  project: acmelytics
02  Model rollout
03  Default model visibility
```

**Which web palette result opens the existing conversation?** Model rollout. Project and creation shortcuts can precede a conversation. Match the title before opening it.

## 04 · Keep a thread private

A model change can also change the audience for future turns. Learn to recognize the confirmation before acting.

[Watch this task](video/out/switch.mp4)

### 1. Inspect one thread

Use Fence thread to protect just one conversation. If you see Unfence thread, the thread is already fenced. A previous private provider can also explain a lock in an otherwise open project.

![Right-click its row to inspect the fence.](assets/switch-thread-menu.png)

### 2. Read the warning

The example dialog asks whether to unfence and switch to Codex. Check both the target service and the change in privacy. Do not confirm just to explore a model list.

![A cloud switch asks before removing the fence.](assets/switch-guard-warning.png)

### 3. Keep the boundary

Dismiss the prompt with Cancel and confirm the composer still shows your private model. For a separate public question, start a clean conversation and write only what you intend to share.

![Choose Cancel to stay on your private provider.](assets/switch-stay-fenced.png)

**Which choice keeps the thread fenced in this dialog?** Cancel. Cancel dismisses the proposed switch. Confirm explicitly unfences and switches the thread.

## 05 · Choose background helpers

Titles and branch names can contain as much context as a message. Review their provider separately.

[Watch this task](video/out/helpers.mp4)

### 1. Find Threads

Open Settings and select Threads, then scroll past Auto-settle to Text generation. Start here when conversation replies work but private titles or voice cleanup behave differently.

![Go to Settings and choose Threads.](assets/helpers-threads-nav.png)

### 2. Compare both rows

The sample shows the ordinary Text generation model above Private text generation model. The lower row applies to fenced threads and projects, including titles, branch names and commit text.

![Read the private model setting separately.](assets/helpers-model-rows.png)

### 3. Check Automatic

Automatic (private) selects an enabled private text generator or private provider. If a helper is unavailable, revisit Providers and check the endpoint and label. Keep private data out of a test prompt.

![Confirm an enabled private option exists.](assets/helpers-private-automatic.png)

**Which setting covers generated titles for fenced threads?** Private text generation model. The private setting covers fenced helpers. Automatic chooses an enabled private option.

## 06 · Check who can connect

Before pairing a second machine, inspect which services and clients already have access.

[Watch this task](video/out/access.mp4)

### 1. Inspect network access

In Settings, select Sharing & access. Read Network access for this workstation. The sample limits connections to this machine only. Leave remote access off for a local-only setup.

![Open Sharing & access and check Network access.](assets/access-network-only.png)

### 2. Check the relay

The default fork build displays Disabled in P3 Code for the third-party cloud relay, keeping access on loopback or your own tunnel. Review your own network and MCP settings independently.

![Read the T3 Connect status and local MCP URL.](assets/access-relay-disabled.png)

### 3. Review paired clients

Check Authorized clients against the devices you expect. Leave Create link alone while auditing. If you see an unfamiliar client, verify its identity or revoke access before making changes.

![Inspect Preview tunnel and Authorized clients.](assets/access-authorized-clients.png)

**Does a private provider control remote pairing as well?** No. Provider trust and machine access have separate controls. Check both before sharing a workspace.

[Practice with the sample](START.md) · [Sources and reproduction](video/production.md)
