# P3 Code Changelog

This changelog tracks **P3 Code-exclusive changes** relative to upstream [T3 Code](https://github.com/pingdotgg/t3code).
P3 Code keeps `package.json` aligned with upstream T3 Code's version to minimize rebase drift; entries below are grouped by date and note the upstream base when relevant.

For the core rule behind hard blocks vs. user warnings, see [`FENCING_PHILOSOPHY.md`](./FENCING_PHILOSOPHY.md).

---

## 2027-01-01

- [Grok Bot](./AGENT_HOME.md) can use a shared P3 sign-in for unfenced work and replies without a per-message deadline. Existing chat-only routines stay in place until upgraded. Bot chats show elapsed time and activity P3 can verify.

## 2026-12-31

- [Grok Bot and webhook bots](./AGENT_HOME.md) can now connect with a single setup message and approval in P3. P3 verifies the routine before sharing pending messages. Retry or reconnect in the same chat without granting access to projects.

## 2026-12-28

- Direct bot chats use the standard message editor and send controls. Choose **Set up automatic replies** in a pending chat to finish connecting your bot. Rename an MCP bot from **Manage** or by renaming its chat. An amber dot indicates that automatic replies are off.

- Added **Settings → Bots** to connect and manage [agents](./AGENT_HOME.md) on desktop, web and mobile. **Add bot** creates a dedicated chat by default. Choose **Use existing thread** to keep a conversation.

- Grok Bot can now set up automatic [Agent Home](./AGENT_HOME.md) replies from one pasted message. A one-time form links a private routine without copying a webhook key, and the bot reads pending messages through MCP.

- Added two-way [Agent Home](./AGENT_HOME.md) chat for MCP and local bots on web, desktop and mobile. A bot can read messages and reply in the same thread. An optional webhook notifies an MCP bot when you send. Existing provider-backed mailboxes keep their behavior.

## 2026-12-27

- Added [Add agent](./AGENT_HOME.md) to the thread menu and Command Palette on web, desktop and mobile. Grok Bot, Muse and other compatible MCP bots can receive one setup message and post reports to a dedicated thread. Local bots can send reports with `t3 agent post --binding` without exporting three variables.

## 2026-12-26

- Added the OpenClaw Agent Home integration ([`OPENCLAW_HOME.md`](./OPENCLAW_HOME.md), [`integrations/openclaw-p3/`](../../integrations/openclaw-p3/)) with a reference ACP v1 stdio bridge and zero-dependency mailbox helper, plus a guided **Set up / Manage Agent Home** UI flow (with host-local copyable commands, provider/fencing/paused status, and provider icons in the Agents sidebar).
- Generalized Hermes Home into multi-bot **Agent Home** ([`AGENT_HOME.md`](./AGENT_HOME.md)): a single P3 server can now host multiple bot mailboxes under `agent-homes/<slot>/` alongside legacy `hermes-home/` hosts with zero migration, hot-reloads binding changes without restarting, adds the host-local `t3 agent bind / list / post / disable` CLI, isolates retired bindings by UUID, and brings the **Agents** section and report-only unread controls to both mobile clients.
- A Codex update requested through Update now or Update all waits for active work to finish and retries automatically. Other providers can update while it waits. The queue lasts until the P3 Code server stops.

- Fixed a startup crash when the sidebar loaded its first thread (`chosenScopeProjectKeys` after upstream sidebar refactor) and removed an unused `useMessages()` call in `PullRequestGuideTab`.
- Added multi-environment **Apply to all** sync for Private text generation models, Private provider / native tool trust toggles, and Private/Cloud MCP server toggles.

## 2026-12-23

- Hermes can now discover P3’s secure input prompt. P3 includes `request_secret` in the initial tool list for agents that defer MCP tools.

## 2026-12-13 · based on upstream T3 Code `v0.1.16` (`57761ea1b2`)

- Rebased 67 P3 commits over 263 upstream changes. Kept the thread and group lock indicators, MCP server approvals, session checks and tool isolation. Migrated thread fencing tests to upstream’s in-memory orchestration services.
- Fenced Claude sessions disable the external browser extension even if the machine or provider enables it. MCP capability refreshes and delegation retries keep fenced workspace paths away from cloud provider probes.
- A linked worktree launch from a fenced thread requires a verified private destination. Approval to send a scrubbed brief does not grant checkout access.
- The Mac installer checks the executable path when detecting a running desktop and skips installation if the process list is unavailable.
- Reviewed fork history, restarts with pending steers, audio attachments, scheduling, background titles, MCP sign-in refresh, guest sharing, relay and update paths. OAuth refresh exchanges grant data with the issuer without sending thread content. Upstream now carries the same Blume MDX pin.

## 2026-12-12 · based on upstream T3 Code `v0.1.16` (`1809b8df0f`)

- Rebased 62 P3 commits over 297 upstream changes. Kept the lock indicators in pop-outs and project pickers, the fenced guest-share restriction, and the fence status in paged MCP thread reads.
- Background compaction now checks the thread, provider session and current tool permissions before preparing or applying a copy. Locking a thread or revoking trust during a turn blocks further work on a stale session.
- Reviewed the new CLI model switch, drag-to-project action, queued message ordering, WAV inputs, local dictation cleanup, and relay and update changes. The CLI uses the guarded thread configuration tool. Dragging opens the existing move dialog. Codex native compaction runs within the authorized provider turn.

## Unreleased · Fenced conversations and tools

- Fixed a startup error that blocked fenced conversations with private Pi and Claude providers. P3 now recognizes their tool isolation before opening the session.
- The server and web app now use the same privacy rules. Provider sessions, turn starts and background generation require the policy service. A session cannot start without a readable thread. Missing policy blocks external MCP tools.
- Project locks describe the default across all checkouts. Partial coverage, unavailable status and explicit thread exceptions have distinct indicators. The existing privacy file and individual provider grants remain in place.
- Confirming a cloud send covers the listed thread references and chosen provider for that message. It cannot clear a protected folder check. The composer rechecks remote threads on send and asks only about fenced or unverified references, including new thread launches, replies, linked subagents, queued message edits and multi-model sends. Upgrade clients and server together. Older clients’ blanket approvals are ignored.
- Moving a draft keeps its model choices while privacy settings load. Multi-model sends recheck the destination and ask about cloud providers at send time, so an old selection cannot authorize a new exception.
- Nightly sync checks [privacy coverage](./FENCING_PHILOSOPHY.md#nightly-review) before building or reusing builds. The normal release path runs the guardrails and finishes requested platform builds before pushing.

- Existing name-only MCP approvals expire on upgrade. In **Settings → Tools**, import agent-owned servers you trust, review their destinations and mark them **Private**. Renames and credential rotation keep approval. Disabling the gateway stops P3 from supplying external MCP servers to fenced sessions.
- Claude supports approved managed servers. Pi supports the P3 bridge only. For OpenCode, Hermes and other integrations that load their own tools, enable **Private provider (fenced)** and **Trust this provider’s own tools** separately in **Settings → Providers** for each instance you trust. P3 cannot filter tools the provider loads itself. Unfenced sessions keep their normal configuration. No CLI settings files are changed.
- Changing a provider to Cloud preserves existing conversation locks. Explicitly unfenced conversations remain open.
- Linked machines verify a private launch before sharing the brief and recheck at the destination. Older peers cannot receive private launches. Explicitly scrubbed cloud tasks omit parent attribution.
- Chat and session preparation no longer fetch MCP icons. Open **Settings → Tools** to populate the local cache.

## 2026-12-11 · based on upstream T3 Code `v0.1.15` (`67f96926f1`)

### Added & Hardened

- **Completion wakeup fencing (`t3_thread_launch` `notifyOnCompletion`):** Suppressed server-dispatched launch completion notifications to non-private cloud callers when the launched thread or its project becomes fenced before completing (failing closed if the launched thread shell cannot be read), preventing fenced thread titles, links, and statuses from leaking back into cloud threads.
- **Review-guide fallback regression coverage:** Preserved private-provider fallback filtering across upstream's `investigatesCheckout` refactor in `TextGeneration.ts` and added a regression test ensuring non-investigating private agents (such as OpenCode) never fall back to cloud investigating agents on fenced projects.

### Upstream Sync Notes

- Rebased onto upstream `67f96926f1` (416 upstream commits).
- Verified upstream's first-run `DesktopSignInStep` stays automatically gated by P3 Code's `hasCloudPublicConfig()` opt-in check, voice first-use inline setup remains local-only and enforces `isFenced` before cloud transcription, `promptSuggestionsEnabled` stays scoped to the thread's own provider, and scheduled-task zero-token gate scripts run locally without bypassing model fencing.
- Updated `agentContextBudget.json` for upstream MCP/instruction byte counts and migrated P3 Code Effect lint suppressions and `P3CODE_MAC_SIGN_IDENTITY` config reading to upstream's new Oxlint Effect rules.

---

## 2026-12-11 · based on upstream T3 Code `v0.1.15` (`622d5846111`)

### Added & Hardened

- **MCP Gateway on by default + Private / Cloud MCP server fencing:**
  - Enabled T3 Code's **MCP Gateway** (`mcpGatewayEnabled`) by default in P3 Code so **Settings → Tools** is immediately available across environments (still toggleable in **Settings → Labs**).
  - Added explicit **Private / Cloud** opt-in toggles per MCP server (for both T3-managed servers and **Found in your agents** servers) in **Settings → Tools**, persisted fail-closed in `fencing.json` (`privateMcpServerNames`, defaulting every server to Cloud).
  - Enforced MCP server fencing across session startup (`ProviderSessionManager` / `resolveAgentTools`, including auto-disabling non-private agent-config MCP servers via `disabledAgentMcpServers`), live HTTP gateway requests (`McpGatewayHttp` / `mcpGatewayPolicy`), OAuth sign-ins (`McpSignIn`), and `tools.list` (`ws.ts`), immediately revoking live gateway relays via `McpGateway.policyChanged` whenever fencing or MCP privacy changes.

---

## 2026-12-10 · based on upstream T3 Code `v0.1.15` (`622d5846111`)

### Added & Hardened

- **Fenced draft fanout & popout/subagent indicators:** Stripped cloud fanout selections when moving a draft onto a fenced project and added fence lock indicators on subagent panels and popped-out thread windows.

### Removed

- **Bots sidebar tab & bot-project UI:** Removed the P3-specific Bots sidebar tab, `sidebarBotsTabEnabled` client setting, `Move project to Bots/Threads` menu actions, `set_project_bot` mutation, and associated sidebar/row variants so P3 Code stays tightly focused on privacy/fencing with minimal upstream drift. Existing `fencing.json` files that still contain legacy `botProjectIds` entries continue to load cleanly without triggering corrupt state.

### Upstream Sync Notes

- Rebased onto upstream `622d5846111` (308 upstream commits).
- Carried project fence lock badges into upstream's newly extracted `SidebarProjectScopeMenu` and `DraftHeroProjectPicker` components.
- Verified `IdleCompactionService` fencing gate covers upstream's new scheduled-task warm-cache compaction path, preserved fencing filters alongside `list_scheduled_tasks` prompt omission, preserved fencing args on exact-offset `readAloudController.start`, and updated `agentContextBudget.json` for upstream MCP schema wording.

---

## 2026-12-08 · based on upstream T3 Code `v0.1.15` (`b3cd1f6939`)

### Added & Hardened

- **Canonized Fencing Philosophy ([`FENCING_PHILOSOPHY.md`](./FENCING_PHILOSOPHY.md)):** Formalized the split between hard-blocking silent/automatic/agent leaks and warning (with confirmation) on explicit user sharing across a fence boundary.
- **Thread Group fencing & privacy indicators:**
  - Added lock and mixed-privacy indicators on thread groups in the sidebar.
  - Added one-click **Fence group** / **Unfence group** actions, mixed-group confirmation warnings, and auto-fenced defaults for `+ New thread in group` drafts.
- **Explicit user-sharing warnings (Warn & Confirm):**
  - **Manual fenced context sharing:** Dragging, pasting, or quoting a fenced thread into an unfenced/cloud thread shows an amber composer warning and confirms on send (using a human-only `allowFencedReferences` override while keeping automatic/agent cross-boundary reads blocked server-side).
  - **Multi-model fanout:** Shift-clicking a cloud model in a fenced context warns and confirms unfencing instead of silently blocking or leaking.
  - **Scheduled tasks, Project Settings, PR Review Guide & Publish Repo:** Added lock badges, private-model defaults for fenced projects/threads, and explicit confirmation warnings before saving a cloud model or publishing a fenced project as Public.
- **Visibility & draft defaults:**
  - Added `(Private)` lock badges in the model picker (sorting private providers first in fenced contexts).
  - New threads in fenced projects now auto-default to a private provider, show a lock indicator on the draft hero, and confirm before switching to a cloud model.
  - Added lock badges in the Chat Header and Side Chat Header.
- **Server-side leak closure & boundary inheritance:**
  - **Guest links (T3 Connect):** Hard-blocked guest link creation on fenced threads and immediately revoke active guest access when a thread is fenced.
  - **Defense-in-depth turn gate & idle compaction:** Enforced fencing inside `ProviderTurnStartService` and idle auto-compaction (`/compact`) so background/queued wakes can never hit a cloud provider.
  - **Fork, merge-back & side-chat TOCTOU:** Closed race windows where explicit or history-inherited thread fences could be dropped on fork, merge-back, or side-chat.
  - **Cross-machine Thread Handoff:** Preserved thread/project fencing automatically across linked environments during handoff.
  - **MCP toolkits & milestones:** Enforced fencing across `PullRequests`, `Issues`, `Workflow`, `MilestoneEvents`, `device_open`, remote `t3_thread_launch`/`delegate_task`, `FeedbackStore.answer` TOCTOU, and `GitManager` worktree `cwd` fallback.
  - **SpawnGroup title hygiene:** Prevented `SpawnGroup` from leaking fenced parent thread titles onto cloud or remote child threads.

### Fixed

- Staged `plebdev-ultra` native AppImage builds on disk `TMPDIR` instead of `tmpfs` `/tmp` to prevent out-of-space build failures.

---

## 2026-12-07 · based on upstream T3 Code `v0.1.14`

### Added & Hardened

- **Project fencing discoverability:** Exposed **Fence / Unfence project** in Project Settings, the Command Palette, and project pickers.
- **Read-aloud (TTS) fencing:** Blocked cloud read-aloud synthesis on fenced threads so spoken playback stays private.
- **macOS DMG code signing:** Signed local macOS arm64 DMGs with the local Keychain signing certificate (`P3 Code Local Signing`) so macOS TCC permissions survive rebuilds.

### Fixed & Infra

- Bumped Node SEA toolchain to `26.14.0` to match upstream.
- Fixed a `SIGPIPE` pipeline issue that doubled `HOST_GLIBC` detection during `plebdev-ultra` AppImage deploys.

---

## 2026-12-06

### Added & Hardened

- **T3 Connect host enrollment gate:** Gated `t3 connect` host enrollment CLI behind P3 Code's explicit opt-in flag (`P3CODE_ENABLE_T3_CONNECT=1`) and updated agent context budget tests.
- **Native Linux Desktop AppImage on `plebdev-ultra`:** Automated building and installing `P3-Code.AppImage` in client-only mode via `./scripts/sync-fenced-fork.sh --ultra-desktop` and documented guardrails in [`ULTRA_DESKTOP.md`](./ULTRA_DESKTOP.md).
- **Fleet deploy:** Added `pleb-cloud` dev VPS target to [`scripts/sync-fenced-fork.sh`](../../scripts/sync-fenced-fork.sh).

---

## 2026-12-03 – 2026-12-05

### Hardened & Synced

- **Upstream sync (`chore(sync)`):** Adapted Bots sidebar and fencing guardrail test suites for upstream thread-list and lookup refactors.
- **Fork/side-chat & delegated reads:** Preserved explicit thread fences across fork and side-chat creation and guarded unencoded delegated thread reads.
- **Workspace moves & cross-project mentions:** Guarded thread workspace moves (automatically inheriting project fences onto moved threads) and cross-project mentions after upstream sync.
- **Fleet deploy:** Updated `frostr` fleet deploy target to `frostr-edge-1`.

---

## 2026-12-02

### Added & Hardened

- **T3 Connect disabled by default:** Added a hard kill-switch across server, CLI, desktop, and web (`403` on relay link APIs; blocks saved tunnels from auto-reconnecting on startup). Defaulted `t3 up` and onboarding to Tailscale HTTPS, LAN QR pairing, or SSH, with explicit opt-in via `P3CODE_ENABLE_T3_CONNECT=1`.
- **Stage 1 fencing hardening:** Hardened server and web privacy boundaries across turns, model switches, subagents, MCP, and fail-closed persistence; displayed friendly provider display names in fenced block errors.
- **Docs & Roadmap:** Published [`ROADMAP.md`](./ROADMAP.md) (Stage 1 status, stock mobile vs. mobile fork trade-offs, Stage 2 outline), clarified fork branding across repo docs/About panel/social preview, and refreshed Stage 1 README screenshots.
- **Fleet deploy:** Added `--bots` deploy support for the Hermes bot fleet (`minibot`, `ultrabot`, `beebot`, `towerbot`) and added the `frostr` cloud server target.

### Fixed

- Fixed sidebar **Settle** button click handling on bot and folder rows (`#6`).

---

## 2026-12-01

### Added & Hardened

- **Private background AI, voice & MCP boundaries:**
  - Fenced text generation (titles, branch names, commit messages, PR descriptions), voice transcription (fail-closed on fenced/contextless requests, safe raw-transcript fallback), and MCP tool boundaries.
  - Added **Private text generation model** picker with search and **All-environments** scope.
- **Opt-in Bots sidebar tab:** Made the **Bots** sidebar tab optional and off by default per device (**Settings → General → Sidebar → Bots tab**).
- **P3 Code branding & UI polish:** Generated custom P3 Code app icons, favicons, DMG installer backdrops, sidebar P3 wordmark, and lock icons in web context menus; added screenshot-backed feature guide in `README.md`.
- **Tests:** Isolated `AnalyticsService` tests from host `DO_NOT_TRACK` environment variables.

---

## 2026-11-29 – 2026-11-30 · Initial P3 Code Fork

### Added

- **Sidecar Thread & Project Fencing (`fencing.json`):** Introduced fail-closed sidecar fencing persistence, server-side private-provider hard wall, explicit Private provider opt-in, remote bearer scoping, and title/schedule guards.
- **P3 Code identity & fork-safe updates:** Rebranded runtime web/desktop surfaces to **P3 Code** and disabled upstream auto-updaters across desktop, CLI, and server so official T3 Code releases never overwrite P3 Code.
- **Privacy defaults:** Defaulted product analytics and cloud relay OpenTelemetry tracing to **off**, and blocked upstream feedback submission from fenced threads.
- **Bots sidebar tab:** Added a dedicated **Bots** sidebar tab ordered by recent activity (`#3`) and fixed `delegate_task` project-scoping guidance (`#5`).
- **Sync & fleet tooling:** Added [`scripts/sync-fenced-fork.sh`](../../scripts/sync-fenced-fork.sh) for rebasing onto `upstream/main`, running fork guardrail tests, cross-building macOS/Linux artifacts, and deploying across the fleet.
