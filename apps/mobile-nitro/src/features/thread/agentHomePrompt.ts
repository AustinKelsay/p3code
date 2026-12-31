import { randomUUID } from "../../platform/native.ts";
import { createBotThread } from "@t3tools/client-runtime/state/mcp-apps";
import { threadEnvironment } from "../../state/threads.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { serverEnvironment } from "../../state/server.ts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import {
  suggestedBotAddress,
  promptAgentHome,
  type BotPromptTarget,
} from "@t3tools/client-runtime/state/agent-home";
import type { MessageResolver } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { alert, chooseOption, copyText, prompt, promptSecret } from "../../ui/uikit.ts";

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
    alert: (title, body) => void alert(title, body),
    choose: (title, choices) =>
      void chooseOption(
        title,
        choices.map((item) => ({ title: item.text, selected: false })),
      ).then((index) => choices[index]?.onPress()),
    prompt: (request, done) =>
      void (
        request.secure
          ? promptSecret({
              title: request.label,
              message: request.message,
              placeholder: request.label,
              confirmText: request.confirmText,
            })
          : prompt({ ...request, title: request.label })
      ).then((value) => {
        if (value !== undefined) done(value);
      }),
    copy: (text, done) => {
      copyText(text);
      done();
    },
  });
}
