import {
  agentHomePauseReason,
  agentHomeStatusSummary,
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
    const pauseReason = agentHomePauseReason(agentHomeStatusSummary(thread));
    const directoryHint = m(msg("Leave blank to use ~/.t3, or enter a custom data directory."));
    const rawBaseDir = await prompt({
      title: m(msg("Manage Agent Home")),
      message: pauseReason ? `${m(pauseReason)}\n\n${directoryHint}` : directoryHint,
      placeholder: "~/.t3",
      initialValue: "",
      confirmText:
        home.slot || home.bindingId
          ? m(msg("Copy disconnect command"))
          : m(msg("Copy list command")),
    });
    if (rawBaseDir === undefined) return;
    const baseDir = rawBaseDir.trim() || undefined;
    const disableCmd = buildAgentHomeDisableCommand({
      slot: home.slot,
      bindingId: home.bindingId,
      baseDir,
    });
    const command = disableCmd ?? buildAgentHomeListCommand(baseDir);
    copyText(command);
    showAlert(
      m(msg("Agent Home command copied")),
      disableCmd
        ? m(
            msg`Run this on the bot’s machine to stop reports. Your conversation stays here.\n\n${{ command }}`,
          )
        : m(msg`Run this on the bot’s machine to find the slot to disconnect.\n\n${{ command }}`),
    );
    return;
  }

  const rawSlot = await prompt({
    title: m(msg("Set up Agent Home")),
    message: m(msg("Choose a unique slot for this bot on its machine.")),
    placeholder: "openclaw",
    initialValue: slugifyAgentHomeSlot(thread.title),
    confirmText: m(msg("Next")),
  });
  if (rawSlot === undefined) return;
  const rawBaseDir = await prompt({
    title: m(msg("Set up Agent Home")),
    message: m(msg("Leave blank to use ~/.t3, or enter a custom data directory.")),
    placeholder: "~/.t3",
    initialValue: "",
    confirmText: m(msg("Copy setup command")),
  });
  if (rawBaseDir === undefined) return;
  const command = buildAgentHomeBindCommand({
    slot: slugifyAgentHomeSlot(rawSlot),
    name: thread.title,
    threadId: thread.id,
    projectId: thread.projectId,
    instanceId: thread.providerInstanceId,
    baseDir: rawBaseDir.trim() || undefined,
  });
  copyText(command);
  showAlert(
    m(msg("Agent Home setup command copied")),
    m(
      msg`Run this on the machine that runs your bot. Export the three variables it prints in your bot’s environment.\n\n${{ command }}`,
    ),
  );
}
