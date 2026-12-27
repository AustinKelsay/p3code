# Agent Home

An **Agent Home** gives any autonomous bot or persistent agent one permanent conversation on a P3 Code server, pinned under **Agents** in the sidebar across paired web, desktop, and mobile clients.

- **Replies (You → Bot):** go through the thread's existing P3 provider (native provider or local ACP executable).
- **Proactive messages (Bot → You):** travel through a durable, host-local mailbox directory (`<stateDir>/agent-homes/<slot>/`), even while P3 Code is offline.
- **No central registry or extra network listener:** a single P3 server can host one or many Agent Homes, and existing single-bot Hermes hosts (`<stateDir>/hermes-home/`) continue working unchanged.

For the Hermes-specific plugin recipe, see [`HERMES_HOME.md`](./HERMES_HOME.md). For the OpenClaw recipe and reference ACP stdio bridge, see [`OPENCLAW_HOME.md`](./OPENCLAW_HOME.md).

## Set up a bot

1. On the bot host, create a dedicated ordinary thread in P3 Code using the bot's provider (an existing provider instance or local ACP provider). Keep its project, readers, and fencing settings appropriate for all reports it will send.
2. Open the thread menu or Command Palette and choose **Set up Agent Home...** to generate the ready-to-run host command, or fetch the thread's `threadId`, `projectId`, and `providerInstanceId` with `t3 thread show "$THREAD" --json --base-dir "$P3_BASE"`.
3. Bind a host-local mailbox slot once using the local CLI:

```sh
t3 agent bind studio \
  --name "Studio Bot" \
  --thread "$THREAD" \
  --project "$PROJECT" \
  --instance "$INSTANCE" \
  --base-dir "$P3_BASE"
```

This prints the three environment variables to give the bot process:

```sh
P3_HOME_DIR=/path/to/userdata/agent-homes/studio
P3_HOME_CHANNEL=<threadId>
P3_HOME_BINDING=<bindingUuid>
```

A running P3 server picks up new and disabled bindings automatically within a few seconds—no restart required.

## Sending reports from any bot

With `P3_HOME_DIR`, `P3_HOME_CHANNEL`, and `P3_HOME_BINDING` set in the bot's environment, any bot, cron job, or wrapper can queue a text/Markdown report with one command (works even while P3 is stopped):

```sh
printf '%s\n' "Nightly build passed." | t3 agent post -
```

Or a bot in any language can write directly to the mailbox protocol:

1. Read `$P3_HOME_DIR/binding.json` and confirm `enabled === true`, `threadId === $P3_HOME_CHANNEL`, and `id === $P3_HOME_BINDING`.
2. Write `{"text": "..."}` to a private temp file inside `$P3_HOME_DIR/<binding.id>/`, `fsync`, and atomically rename it to `<epoch_ns>-<32_lowercase_hex>.json`.
3. P3 commits the message and its idempotency receipt together, then removes the file.

## Inspecting and retiring a Home

```sh
t3 agent list --base-dir "$P3_BASE"
t3 agent disable studio --base-dir "$P3_BASE"
```

Disabling removes the **Agents** shortcut while retaining full thread history and any undelivered outbox files on disk. Rebinding a thread later allocates a fresh binding UUID so stale files or old reports from a retired bot cannot leak into the new binding.

Legacy Hermes bindings can also be inspected with `t3 agent list` and disabled with `t3 agent disable hermes-home`.

## Trust boundary and fencing

- Only host-local bindings choose a mailbox's destination; remote paired clients cannot bind, unbind, or redirect local bot mailboxes.
- Incoming reports do not start a model turn and inherit the thread's existing fence and access controls.
- While Agent Home is active, guest sharing and cross-machine thread moves are blocked, and forked threads never inherit mailbox ownership.
- On the next user reply in the thread, P3 quotes intervening reports from the active binding as reference-only context for the bound provider.
