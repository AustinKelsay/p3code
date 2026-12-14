# P3 Code Fencing Philosophy

P3 Code enforces one clear rule for privacy boundaries:

> **Hard-block silent, automatic, or agent-driven leaks. Warn (never silently block) when the user explicitly chooses to share fenced context with a cloud provider.**

---

## 1. Hard-Block: Silent, Automatic, or Agent-Driven Paths

Anything the user might not realize is happening — or that runs in the background or on behalf of an AI agent — must **fail closed** on the server:

- **Background & automatic runs:** Idle auto-compaction (`/compact`), queued runs released after a thread is fenced, PR-watch wakes, delegated-question wakes, and direct orchestrator turn starts must never send a fenced thread or fenced project to a cloud provider.
- **Background AI helpers:** Title generation, summaries, commit/PR/branch text generation, voice transcription (STT), dictation cleanup, and read-aloud (TTS) must use private/local providers on fenced contexts and fail closed if none is configured.
- **Cloud MCP agents, MCP tools & external surfaces:** Non-private MCP callers must never list, read, search, watch, link, or receive milestone notifications for fenced threads or projects (`t3_thread_*`, `t3_project_*`, `PullRequests`, `Issues`, `Workflow`, `MilestoneEvents`, `device_open`, remote launches/delegations). P3 supplies only explicitly approved external MCP servers to fenced sessions, and only while the gateway is on. Live gateway relays are revoked on policy changes.
- **Provider tools.** P3 isolates inherited MCP servers wherever the integration supports it. Other integrations, including OpenCode and Hermes, require a separate **Trust this provider’s own tools** grant for each private instance. This covers tools loaded by the agent, project or plugins, including future changes. Those tools can communicate outside P3’s control even with the gateway off. Revoking the grant blocks the next turn. Changing the instance to Cloud clears the grant.
- **Tool identity.** Import a discovered server in **Settings → Tools** and review its configuration before marking it **Private**. Approval follows the configuration across renames and credential rotation. A different URL, command, argument or destination setting needs fresh approval, even under a familiar name. An unresolved destination cannot be approved. Only the Tools page requests external icons.
- **Conversation history.** Before a private provider changes to Cloud, preserve the locks on existing conversations that used it, including archived ones. Honor explicit unfencing. If the history cannot be read or the locks cannot be saved, leave the provider private.
- **Linked machines.** Verify the selected private instance and its tool policy with the destination before sending private work. The destination rechecks the selected provider and records the lock before launch. An explicitly sanitized cloud delegation omits the parent title, thread reference and inherited model options.
- **External sharing & relays:** Guest sharing links (T3 Connect), cloud relay presence (`AgentAwarenessRelay`), and telemetry/feedback uploads must block fenced threads (and immediately revoke access if a thread is fenced after sharing).
- **Boundary inheritance:** Moving a thread out of a fenced project, forking a fenced thread (including threads fenced by earlier private-provider history), or handing a fenced thread off to another linked machine must preserve the fence automatically so it never silently lands unfenced on a cloud provider.
- **Corrupt fencing state:** If `fencing.json` cannot be read or validated, fail closed on all non-private operations until explicitly recovered.

---

## 2. Warn & Confirm: Explicit, Visible User Actions

When the user is directly and intentionally acting in the UI, P3 Code should make private vs. cloud unmistakably visible, **default to private**, and **warn clearly** rather than dead-ending an explicit choice:

- **Switching a fenced thread, project draft, or group draft to a cloud model:** Warn and ask for confirmation before unfencing and switching.
- **Dragging, pasting, or quoting a fenced thread into a cloud thread:** Keep enabled with a clear amber warning label in the composer and confirmation on send (while keeping automatic/agent cross-boundary references blocked on the server).
- **Multi-model sends.** Moving a draft while the other machine is offline preserves its selections. Recheck the destination before sending. A fenced draft or project requires confirmation for the exact cloud providers in that send. If the destination cannot be verified, keep the draft and stop.
- **Mixing fenced and unfenced threads in a Thread Group:** Show lock / mixed-privacy icons and confirm before mixing (because group names are shared across members).
- **Scheduled tasks, project default models, PR Review Guide, and publishing repos:** Show lock badges, default to private models for fenced projects/threads, and warn before saving a cloud model or publishing a fenced project as Public.
- **Model picker & headers:** Badge private providers with a lock icon, sort private providers first in fenced contexts, and display lock indicators in the sidebar, chat header, side chat header, and draft hero so fencing state is never hidden.

## How to read the lock

A closed lock on a thread means P3 requires a private provider. The tooltip explains whether the lock came from a thread setting, a project default, or provider history. An open lock marks a thread explicitly exempted from automatic fencing. A project lock means all its checkouts default to fenced. A minus indicates mixed defaults. Turning on a mixed project protects the remaining checkouts and preserves individual thread exceptions.

A question mark means privacy status could not be verified. Check connectivity or repair unreadable settings. The UI retries failed reads and refreshes on focus. The server decides at execution time.

Before a cloud send, the composer refreshes the privacy settings of each referenced remote machine and checks the thread against its shell. A verified open thread needs no confirmation. A fenced thread, missing shell or unreadable privacy status requires confirmation. This also applies to new thread launches, replies, linked subagents, queued message edits and multi-model sends.

The receiving server cannot check remote locks itself. It requires the user’s client to authorize each remote reference for the named provider, environment and thread on that send. The same approval covers explicitly confirmed local references. It cannot authorize a protected path or an agent-generated message.

## Nightly review

1. Reuse the rules in `packages/shared/src/fencingPolicy.ts`. Keep the server authoritative. Route new provider work through the existing session, turn and text generation services. Never infer privacy from a provider name or endpoint.
2. After rebasing, run `node scripts/check-fencing-coverage.mjs`. The release script runs it automatically, including with `--no-sync` and `--skip-build`. The check compares the last reviewed upstream commit to the upstream commit actually included in the fork. It also checks key enforcement calls and the release test list.
3. If the check flags changes, review the listed diff for new ways data can leave the machine. Follow each path from its caller to the outgoing request. Fix uncovered cases and register regression tests in `scripts/sync-fenced-fork.sh`. Once reviewed, update the `reviewed` commit in the checker to the reported upstream base, and include the review outcome in the changelog. Do not advance the pin on an unresolved review.
4. Run `./scripts/sync-fenced-fork.sh --no-sync` for local verification before rollout. Use `--skip-build` only for artifacts already built and tested from the same revision.

The preflight uses file paths and source patterns to flag likely changes. It cannot prove that every new feature is safe. Continue reviewing new integrations and direct network calls during each sync.
