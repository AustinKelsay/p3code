import {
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
    void Dialog.prompt({
      title: m(msg("Manage Agent Home")),
      message: m(msg("Host base directory (optional). Leave blank for the default (~/.t3).")),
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
            ? m(msg`Run on the bot host to disable this Agent Home:\n\n${{ command }}`)
            : m(
                msg`Run on the bot host to inspect Agent Home slots before disabling:\n\n${{ command }}`,
              ),
        );
      },
    });
    return;
  }

  void Dialog.prompt({
    title: m(msg("Set up Agent Home")),
    message: m(msg("Choose a host slot name for this bot.")),
    placeholder: "openclaw",
    initialValue: slugifyAgentHomeSlot(thread.title),
    confirmText: m(msg("Next")),
    onConfirm: (rawSlot) => {
      const slot = slugifyAgentHomeSlot(rawSlot);
      void Dialog.prompt({
        title: m(msg("Set up Agent Home")),
        message: m(msg("Host base directory (optional). Leave blank for the default (~/.t3).")),
        placeholder: "~/.t3",
        initialValue: "",
        confirmText: m(msg("Copy bind command")),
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
            m(msg`Run on the bot host to bind this thread as an Agent Home:\n\n${{ command }}`),
          );
        },
      });
    },
  });
}
