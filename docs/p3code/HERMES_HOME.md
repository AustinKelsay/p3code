# Hermes Home

Each bot owns one ordinary conversation on its own P3 server. Under **Agents**, clicking the bot opens that same thread from any paired desktop or web client. The dot beside its name shows the connection to the P3 server. Reports get an unread indicator and use the usual notification settings. The original thread stays in the project for search, mobile access and thread controls.

A message you type still goes through that thread's Hermes ACP provider. Other projects can keep using the provider in independent conversations. Scheduled reports and messages addressed to `p3` travel through a local Hermes plugin. No central computer or new network listener is required. Each host must be online to open its history. A laptop running a bot must be awake for that bot to run.

## Set up one bot

1. Run this P3 build on the bot host. Its P3 service and Hermes profile must share a private local filesystem directory. Run the following commands as their common service account. Use the bot's own P3 data directory, especially on a host that also runs a personal P3 server.
2. Pair each laptop with that P3 environment using the existing environment picker. In the bot environment, start a dedicated ordinary thread with the bot's ACP provider. Give it a clear title. Use a project and thread whose readers and provider are appropriate for all incoming reports. Close any guest link and cancel pending moves before binding. While Home is enabled, P3 blocks guest links and moves to another machine. Paired clients still have access. Moving the thread to another project on the same host keeps Home active. Choose a destination appropriate for the reports and existing history. Keep using the same provider for replies.
3. Get the thread, project and provider instance IDs from `t3 thread show "$THREAD" --json --base-dir "$P3_BASE"` (fields `threadId`, `projectId`, `providerInstanceId` under `thread`). From the checkout root, bind the thread once. The first argument is the directory containing the bot's `statev2.sqlite`.

```sh
python3 integrations/hermes-p3/bind.py "$P3_BASE/userdata" \
  --name "Studio bot" --thread "$THREAD" --project "$PROJECT" --instance "$INSTANCE"
```

4. Put both printed settings (`P3_HOME_DIR` and `P3_HOME_CHANNEL`) in the bot profile's environment for the gateway and any separate cron or ACP processes. Copy the plugin into a new directory in that same Hermes profile and enable it. Keep the existing plugin list.

```sh
mkdir -p "$HERMES_HOME/plugins"
mkdir "$HERMES_HOME/plugins/hermes-p3" &&
  cp integrations/hermes-p3/{__init__.py,plugin.yaml} "$HERMES_HOME/plugins/hermes-p3/"
hermes plugins enable hermes-p3
```

5. Restart the bot's P3 server and Hermes gateway. Open **Agents → Studio bot** on two clients. Try a text-only `send_message` with target `p3` and a scheduled report with `deliver=p3`. Confirm that both clients see the same messages, and that a reply on one shows up on the other. Repeat independently on each host.

## Delivery and recovery

The plugin accepts text for the configured Home only. A successful send means the report is queued locally. Each file is published atomically. With no clients connected the server still saves reports. While P3 is down the files wait in the binding directory. P3 commits the message and its unique receipt together, then removes the file. Replaying a file after a crash is safe. A new send is a new message. Monitor free disk space during long outages.

Reports do not run a model. On an ordinary user reply P3 includes the intervening reports as quoted context for Hermes. The original ACP session, tool policy and normal conversation controls apply. Existing jobs addressed to other platforms keep their destinations. The plugin does not import old chats, forward attachments or relay commands to other chat platforms.

If delivery pauses, check the server warning, permissions, thread ID and provider ID. The project ID is checked only when first binding the thread. Unarchive the thread, close any active guest link, cancel a pending move or restore the configured provider to resume. Reports stay queued while the thread is unavailable. Malformed JSON reports are retained with an `.invalid` suffix. Repair those files before restoring their original names.

To retire Home, stop sending to `p3`, let outstanding reports drain, run `python3 integrations/hermes-p3/bind.py "$P3_BASE/userdata" --disable`, and restart the bot's P3 server. Verify the shortcut disappears. Disable the plugin with `hermes plugins disable hermes-p3` and restart the gateway. History stays in the project. Before rebinding, move the disabled `hermes-home` directory to a private backup. Each binding gets a separate outbox.

## Local verification

Run `python integrations/hermes-p3/test_home.py` using a Python environment with Hermes installed. It creates a temporary profile, discovers the plugin and checks live and standalone delivery without calling a model. The server and Ardia browser coverage lives in the orchestration control, sidebar and notification tests.
