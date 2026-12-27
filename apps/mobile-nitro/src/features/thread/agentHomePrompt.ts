import {
  buildAgentHomeBindCommand,
  buildAgentHomeDisableCommand,
  buildAgentHomeListCommand,
  getAgentHome,
  slugifyAgentHomeSlot,
} from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { alert as showAlert, copyText, prompt } from "../../ui/uikit.ts";

export async function openAgentHomeCommandPrompt(
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): Promise<void> {
  const home = getAgentHome(thread);
  if (home) {
    const disableCmd = buildAgentHomeDisableCommand({
      slot: home.slot,
      bindingId: home.bindingId,
    });
    const command = disableCmd ?? buildAgentHomeListCommand();
    copyText(command);
    showAlert(
      m(msg("Agent Home command copied")),
      disableCmd
        ? m(msg`Run on the bot host to disable this Agent Home:\n\n${{ command }}`)
        : m(
            msg`Run on the bot host to inspect Agent Home slots before disabling:\n\n${{ command }}`,
          ),
    );
    return;
  }

  const rawSlot = await prompt({
    title: m(msg("Set up Agent Home")),
    message: m(msg("Choose a host slot name for this bot.")),
    placeholder: "openclaw",
    initialValue: slugifyAgentHomeSlot(thread.title),
    confirmText: m(msg("Copy bind command")),
  });
  if (rawSlot === undefined) return;
  const command = buildAgentHomeBindCommand({
    slot: slugifyAgentHomeSlot(rawSlot),
    name: thread.title,
    threadId: thread.id,
    projectId: thread.projectId,
    instanceId: thread.providerInstanceId,
  });
  copyText(command);
  showAlert(
    m(msg("Agent Home setup command copied")),
    m(msg`Run on the bot host to bind this thread as an Agent Home:\n\n${{ command }}`),
  );
}
