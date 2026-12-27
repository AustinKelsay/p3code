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
import * as Clipboard from "expo-clipboard";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";

export function openAgentHomeCommandPrompt(
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): void {
  const home = getAgentHome(thread);
  if (home) {
    const pauseReason = agentHomePauseReason(agentHomeStatusSummary(thread));
    const directoryHint = m(msg("Leave blank to use ~/.t3, or enter a custom data directory."));
    void Dialog.prompt({
      title: m(msg("Manage Agent Home")),
      message: pauseReason ? `${m(pauseReason)}\n\n${directoryHint}` : directoryHint,
      label: m(msg("Custom data directory")),
      placeholder: "~/.t3",
      initialValue: "",
      confirmText: m(msg("Copy command")),
      onConfirm: (rawBaseDir) => {
        const baseDir = rawBaseDir.trim() || undefined;
        const disableCmd = buildAgentHomeDisableCommand({
          slot: home.slot,
          bindingId: home.bindingId,
          baseDir,
        });
        const command = disableCmd ?? buildAgentHomeListCommand(baseDir);
        void Clipboard.setStringAsync(command).catch(() => undefined);
        Dialog.alert(
          m(msg("Agent Home command copied")),
          disableCmd
            ? m(
                msg`Run this on the bot’s machine to stop reports. Your conversation stays here.\n\n${{ command }}`,
              )
            : m(
                msg`Run this on the bot’s machine to find the slot to disconnect.\n\n${{ command }}`,
              ),
        );
      },
    });
    return;
  }

  void Dialog.prompt({
    title: m(msg("Set up Agent Home")),
    message: m(msg("Choose a unique slot for this bot on its machine.")),
    label: m(msg("Host slot")),
    placeholder: "openclaw",
    initialValue: slugifyAgentHomeSlot(thread.title),
    confirmText: m(msg("Next")),
    onConfirm: (rawSlot) => {
      const slot = slugifyAgentHomeSlot(rawSlot);
      void Dialog.prompt({
        title: m(msg("Set up Agent Home")),
        message: m(msg("Leave blank to use ~/.t3, or enter a custom data directory.")),
        label: m(msg("Custom data directory")),
        placeholder: "~/.t3",
        initialValue: "",
        confirmText: m(msg("Copy command")),
        onConfirm: (rawBaseDir) => {
          const command = buildAgentHomeBindCommand({
            slot,
            name: thread.title,
            threadId: thread.id,
            projectId: thread.projectId,
            instanceId: thread.providerInstanceId,
            baseDir: rawBaseDir.trim() || undefined,
          });
          void Clipboard.setStringAsync(command).catch(() => undefined);
          Dialog.alert(
            m(msg("Agent Home setup command copied")),
            m(
              msg`Run this on the machine that runs your bot. Export the three variables it prints in your bot’s environment.\n\n${{ command }}`,
            ),
          );
        },
      });
    },
  });
}
