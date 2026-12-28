import { uuidv4 as randomUUID } from "../../lib/uuid";
import { createBotThread } from "@t3tools/client-runtime/state/mcp-apps";
import { threadEnvironment } from "../../state/threads";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { relayEnvironmentDiscovery } from "../../state/relay";
import {
  suggestedBotAddress,
  promptAgentHome,
  type BotPromptTarget,
} from "@t3tools/client-runtime/state/agent-home";
import * as Clipboard from "expo-clipboard";
import { msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";

export function openAgentHomeCommandPrompt(thread: BotPromptTarget, m: MessageResolver): void {
  const command = mcpAppEnvironment.configureAgentHome;
  const prepared = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(thread.environmentId),
  );
  const relay = appAtomRegistry
    .get(relayEnvironmentDiscovery.stateValueAtom)
    .environments.get(thread.environmentId)?.environment.endpoint.httpBaseUrl;
  const address = suggestedBotAddress(
    relay,
    prepared._tag === "Some" ? prepared.value.httpBaseUrl : null,
  );
  promptAgentHome(thread, m, address, {
    create: async (name, preset) =>
      "useExisting" in thread
        ? createBotThread({
            registry: appAtomRegistry,
            environmentId: thread.environmentId,
            project: thread.project,
            config: appAtomRegistry.get(serverEnvironment.configValueAtom(thread.environmentId)),
            commandId: randomUUID(),
            name,
            preset,
            source: "mobile",
            openScratch: projectEnvironment.openScratch,
            launch: mcpAppEnvironment.launchBotThread,
          })
        : thread,
    rename: async (threadId, title) => {
      const result = await runAtomCommand(appAtomRegistry, threadEnvironment.updateMetadata, {
        environmentId: thread.environmentId,
        input: { threadId, title },
      });
      return result._tag === "Success";
    },
    configure: appAtomRegistry.get(command.permissionAtom(thread.environmentId))
      ? async (threadId, change) => {
          const result = await runAtomCommand(appAtomRegistry, command, {
            environmentId: thread.environmentId,
            input: { threadId, change },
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
