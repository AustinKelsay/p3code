import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { promptAgentHome } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Clipboard from "expo-clipboard";
import { msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";

export function openAgentHomeCommandPrompt(
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): void {
  const command = mcpAppEnvironment.configureAgentHome;
  const prepared = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(thread.environmentId),
  );
  promptAgentHome(thread, m, prepared._tag === "Some" ? prepared.value.httpBaseUrl : null, {
    configure: appAtomRegistry.get(command.permissionAtom(thread.environmentId))
      ? async (change) => {
          const result = await runAtomCommand(appAtomRegistry, command, {
            environmentId: thread.environmentId,
            input: { threadId: thread.id, change },
          });
          return result._tag === "Success" ? result.value : null;
        }
      : null,
    alert: Dialog.alert,
    choose: (title, choices) => void Dialog.choose(title, choices),
    prompt: (request, onConfirm) => void Dialog.prompt({ ...request, onConfirm }),
    copy: (text, done) => {
      const failed = () => Dialog.alert(m(msg("Could not copy to clipboard.")));
      void Clipboard.setStringAsync(text).then((ok) => (ok ? done() : failed()), failed);
    },
  });
}
