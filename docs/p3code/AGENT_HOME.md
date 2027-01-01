# Agent Home

An **Agent Home** gives any autonomous bot or persistent agent one permanent conversation on a P3 Code server, pinned under **Agents** in the sidebar across paired web, desktop, and mobile clients.

In a bot chat, type a message under **Agents** and the bot can answer in the same thread. P3 saves both sides without starting a coding model. For a bot that only sends reports, you can keep using the thread’s existing provider to discuss them.

For the Hermes-specific plugin recipe, see [`HERMES_HOME.md`](./HERMES_HOME.md). For the OpenClaw recipe and reference ACP stdio bridge, see [`OPENCLAW_HOME.md`](./OPENCLAW_HOME.md).

## Add an agent

Open **Settings → Bots → Add bot**, choose your bot and give it a name. P3 creates a dedicated chat when you copy the setup message or local command. To use a different machine or project, select it in Settings before adding the bot.

To keep an existing conversation, choose **Use existing thread** in the bot picker. You can also choose **Add agent** from a thread’s menu or the Command Palette. Return to **Settings → Bots** to manage connections.

Rename an MCP bot in **Manage** or rename its chat. Both names update together. On desktop, double-click the bot under **Agents** to rename it.

### Connect Grok Bot to your workspace

1. In **Settings → Bots**, choose **Add bot → Grok Bot**. To upgrade an existing Grok chat, choose **Manage → Connect to workspace**. The existing routine keeps working until the new one connects.
2. Enter a name and, if asked, an HTTPS address the bot can reach. Choose **Copy setup message** and paste it in a private Grok chat. The setup code expires after 15 minutes or a server restart. Copy a new message if needed.
3. Use your existing P3 MCP sign-in or approve one with write access. [Grok shares connected apps across your bots](https://docs.grok.com/grok-bot/computer-and-apps). The sign-in covers unfenced work on this server. Choose the level you want all those bots to have. **Full access** also lets a paired bot browse committed files in unfenced Git projects. Ask it to start a coding thread to inspect working changes or edit files.
4. Allow the new private routine to send a test back through the sign-in. Once P3 shows **Active**, the bot can read pending messages, reply and post reports. Disable any superseded routine in Grok.

The webhook wakes the bot without sending message text or an access ticket. Replies can take longer than 15 minutes. P3 shows elapsed time while you wait, records inbox reads, and shows successful P3 project, thread and worktree calls when Grok identifies the conversation. Private reasoning and work inside Grok stay in Grok.

Each wake picks up new work. If a routine stops before answering, use **Check for pending messages** to retry. Wait for the previous attempt to stop first, since a retry can repeat unfinished work. **Disconnect Agent Home** stops this chat and preserves its history. To end workspace access for all bots using the sign-in, revoke it in **Sharing & access**. Disconnecting the chat alone leaves the shared sign-in available.

### Keep replies limited to one chat

Existing chat-only Grok routines keep their original permissions until you upgrade. For a new chat-only connection, choose **Webhook bot** and paste the setup message in your bot's private chat. After the test comes back, choose **Approve this chat**. This shares unanswered messages already waiting here. Each notification grants up to 15 minutes to read and answer the pending messages for that delivery. Separate MCP sign-ins retain their existing access.

If setup stalls, check the server address and routine, then choose **Retry test** or copy a fresh setup message. **Reconnect** keeps your conversation. **Remove webhook** stops notifications. Disable unused routines in your bot as well.

### Connect another MCP bot

Choose **Muse** or **Other MCP bot**, check the HTTPS address and choose **Copy setup message**. Paste it into the bot and approve access. Some bots require you to add the MCP server in their settings first. The bot can read the thread with `t3_thread_read` and reply with `t3_agent_post`. Without a webhook or a watch, ask the bot to check the thread.

### Notify an MCP bot when you send

If your bot accepts incoming webhooks, ask it to create a routine that uses the same connection to reply. In the bot’s routine settings, choose the webhook trigger and get the POST URL and bearer key. In P3, choose **Manage Agent Home → Add webhook**. Paste the HTTPS URL and key there. Leave the key blank only if your bot doesn’t require one. Keep both out of chat.

With a manually configured webhook, each send makes one POST with the new `text`, `messageId`, `threadId` and `bindingId`. The bot should check the two destination IDs and pass the message ID as `replyTo` to `t3_agent_post` so a retry cannot duplicate a reply. The request does not include earlier messages. The bot can read them separately through MCP. A successful POST means the service accepted the notification. The reply appears when the bot posts back.

If delivery is unconfirmed, your message is still in P3. Check the thread before sending again. **Remove webhook** stops notifications and clears the saved URL and key. Disconnecting also clears them. Disable any routine on the bot’s side separately.

MCP bot chat requires an unfenced thread and a running server. You need permission to manage access, read and operate threads to set one up. The MCP bot needs write access and can have other P3 permissions under the same sign-in. Any authorized MCP client with write access to this thread and the current IDs can call `t3_agent_post`. The IDs grant no access by themselves.

Use **Manage Agent Home** to copy the message again or disconnect. Disconnecting invalidates the old ID and preserves the conversation. Revoke the app’s MCP access separately if you want to end its sign-in.

### Connect a local bot

Choose **Hermes**, **OpenClaw**, or **Other local bot**. For a new Hermes or OpenClaw chat, configure its ACP provider on that machine first. If you launch the bot with a custom wrapper, choose **Use existing thread** and select a thread running that provider. Run the generated command once on the P3 host. Use **Advanced** to change the mailbox slot or specify a custom P3 data directory. Open **Manage Agent Home** for the test command. Local bots can queue reports while the P3 server is offline.

**Other local bot** includes `--chat` in the command. Under **Manage Agent Home**, give the bot the **Read messages** and **Local reports** commands. Have it read new user messages with `t3 thread show "$THREAD" --json` and pipe each reply to `t3 agent post --binding "$P3_HOME_BINDING" -`. The bot decides when to check. P3 does not start the bot.

**Hermes** and **OpenClaw** keep their existing provider or ACP chat by default. For a local bot that reads the thread itself, add `--chat` when creating the binding. Omit it for a reports-only mailbox.

To set up a mailbox manually, get the IDs with `t3 thread show "$THREAD" --json --base-dir "$P3_BASE"` and run the following command.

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

## Sending reports from a local bot

Pipe a report to the command from **Manage Agent Home**, using the current binding ID.

```sh
printf '%s\n' "Nightly build passed." | t3 agent post --binding "$P3_HOME_BINDING" --base-dir "$P3_BASE" -
```

With `P3_HOME_DIR`, `P3_HOME_CHANNEL`, and `P3_HOME_BINDING` set in the bot's environment, any bot, cron job, or wrapper can queue a text/Markdown report with one command (works even while P3 is stopped):

```sh
printf '%s\n' "Nightly build passed." | t3 agent post -
```

Or a bot in any language can write directly to the mailbox protocol:

1. Read `$P3_HOME_DIR/binding.json` and confirm `enabled === true`, `threadId === $P3_HOME_CHANNEL`, and `id === $P3_HOME_BINDING`.
2. Write `{"text": "..."}` to a private temp file inside `$P3_HOME_DIR/<binding.id>/`, `fsync`, and atomically rename it to `<epoch_ns>-<32_lowercase_hex>.json`.
3. P3 commits the message and its idempotency receipt together, then removes the file.

## Inspecting and retiring a local Home

```sh
t3 agent list --base-dir "$P3_BASE"
t3 agent disable studio --base-dir "$P3_BASE"
```

Disabling removes the **Agents** shortcut while retaining full thread history and any undelivered outbox files on disk. Rebinding a thread later allocates a fresh binding UUID so stale files or old reports from a retired bot cannot leak into the new binding.

Legacy Hermes bindings can also be inspected with `t3 agent list` and disabled with `t3 agent disable hermes-home`.

## Trust boundary and fencing

- Only the host can create, disable or redirect a local mailbox. MCP connections are stored separately in the thread and never open a local mailbox.
- Incoming reports do not start a model turn and inherit the thread's existing fence and access controls.
- While Agent Home is active, guest sharing and cross-machine thread moves are blocked, and forked threads never inherit mailbox ownership.
- For reports-only mailboxes, on the next user reply in the thread, P3 quotes intervening reports from the active binding as reference-only context for the bound provider.
