# OpenClaw Agent Home

Connect an OpenClaw bot to P3 Code so it owns one permanent conversation under **Agents**, receives your replies directly, and pushes proactive reports or cron updates even while P3 Code is offline.

## 1. Add OpenClaw as a Local ACP provider in P3 Code

Open **Settings -> Providers -> Add provider -> ACP** (choose **Local command**) on the host running OpenClaw.

### Option A: OpenClaw's built-in ACP bridge (recommended)

Recent OpenClaw versions speak ACP over stdio directly:

- **Command:** `openclaw`
- **Arguments:** `["acp"]` (each P3 thread gets its own OpenClaw session; add `--session agent:main:main` only if this provider instance is dedicated to a single Home thread)

### Option B: Reference CLI ACP bridge (for `openclaw agent` or custom wrappers)

If you want to bridge through `openclaw agent` (or adapt the bridge for another CLI bot like GrokBot, Dots, Duet, or OpenBot):

- **Command:** `node`
- **Arguments:** `["/path/to/t3code/integrations/openclaw-p3/acp-bridge.mjs", "--agent", "main"]`

By default, each new P3 thread gets its own persistent OpenClaw `--session-id` (reopened via ACP `session/resume`) so independent threads and fresh-context restarts stay isolated.

> **Dedicated fixed-session mode:** Passing `--session-key agent:main:main` pins the provider instance to one existing OpenClaw Gateway conversation. The bridge persists fixed-key ownership in `~/.openclaw/p3-acp-sessions.json` (override with `--state-file` / `OPENCLAW_P3_STATE_FILE`) and refuses a second `session/new` across bridge processes so separate P3 threads cannot share or overwrite conversation state.

The bridge streams stdout chunks back over ACP, terminates the child process tree cleanly on `session/cancel`, and never double-posts solicited replies into the mailbox.

## 2. Bind an Agent Home thread on the host

1. Create a dedicated thread in P3 Code using your OpenClaw provider instance.
2. Open the thread menu (`...`) or Command Palette and choose **Add agent → OpenClaw** to copy the ready-to-run host command, or run:

```sh
t3 agent bind openclaw \
  --name "OpenClaw" \
  --thread "$THREAD" \
  --project "$PROJECT" \
  --instance "$INSTANCE" \
  --base-dir "$P3_BASE"
```

3. Export the printed `P3_HOME_DIR`, `P3_HOME_CHANNEL`, and `P3_HOME_BINDING` in your OpenClaw gateway, cron jobs, or heartbeat environment. A running P3 server picks up the binding automatically within a few seconds.

## 3. Send proactive reports from OpenClaw

From any OpenClaw cron job, hook, or tool that wants to proactively notify you in P3 Code:

```sh
printf '%s\n' "Daily digest: 3 PRs merged, 0 failures." | t3 agent post -
```

If `t3` is not on `PATH` inside the bot's environment, use the included zero-dependency helper instead:

```sh
printf '%s\n' "Daily digest: 3 PRs merged, 0 failures." | \
  node /path/to/t3code/integrations/openclaw-p3/post.mjs -
```

## Notes

- Reserve mailbox posting (`t3 agent post` / `post.mjs`) for proactive messages and scheduled reports. Solicited replies travel through ACP automatically; posting them again would duplicate the message.
- If the OpenClaw agent uses cloud models or external tools, follow [`FENCING_PHILOSOPHY.md`](./FENCING_PHILOSOPHY.md) and only enable **Private provider (fenced)** / **Trust this provider's own tools** if its downstream runtime satisfies your privacy requirements.
