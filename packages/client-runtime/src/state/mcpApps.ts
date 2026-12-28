import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { AgentChat, botDraft } from "./agentHome.ts";
import { scheduledTaskDefaultModel } from "../scheduledTaskModel.ts";
import type { EnvironmentProject } from "./models.ts";
import type { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    launchBotThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:agent-home:launch",
      tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
    }),
    sendAgentMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:agent-home:send",
      tag: WS_METHODS.agentHomeSend,
    }),
    configureAgentHome: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:agent-home:configure",
      tag: WS_METHODS.agentHomeConfigure,
    }),
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:call-tool",
      tag: WS_METHODS.mcpAppsCallTool,
    }),
    toolInfo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    /** The tool definition an app reads from its host context. */
    toolInfoQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    readResource: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:read-resource",
      tag: WS_METHODS.mcpAppsReadResource,
    }),
    updateModelContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:update-model-context",
      tag: WS_METHODS.mcpAppsUpdateModelContext,
    }),
  };
}

export async function sendBotDraft(
  registry: AtomRegistry.AtomRegistry,
  command: ReturnType<typeof createMcpAppEnvironmentAtoms>["sendAgentMessage"],
  pending: ReturnType<typeof botDraft>["pending"],
  chat: AgentChat,
  text: string,
  source: "web" | "mobile",
  onSent: () => void,
) {
  if (!text.trim() || registry.get(pending)) return "";
  // Keep the binding busy across editor unmounts until its delivery settles.
  const release = registry.mount(pending);
  registry.set(pending, true);
  try {
    const result = await runAtomCommand(registry, command, chat.request(text, source));
    if (result._tag === "Success") onSent();
    return chat.feedback(result._tag === "Success" ? result.value.delivery : "failed");
  } catch {
    return chat.feedback("failed");
  } finally {
    registry.set(pending, false);
    release();
  }
}

// Launching without an initial message creates a conversation without starting a provider run.
export async function createBotThread(input: {
  registry: AtomRegistry.AtomRegistry;
  environmentId: EnvironmentId;
  project: EnvironmentProject | null;
  config: ServerConfig | null;
  commandId: string;
  name: string;
  preset?: string | undefined;
  source: "web" | "mobile";
  openScratch: ReturnType<typeof createProjectEnvironmentAtoms>["openScratch"];
  launch: ReturnType<typeof createMcpAppEnvironmentAtoms>["launchBotThread"];
}) {
  const { registry, environmentId, config, name } = input;
  if (!config || !name.trim()) return null;
  let project = input.project;
  if (!project) {
    const result = await runAtomCommand(registry, input.openScratch, { environmentId, input: {} });
    if (result._tag !== "Success") return null;
    project = result.value;
  }
  if (project.environmentId !== environmentId || project.archivedAt != null) return null;
  const preset = input.preset;
  const providers =
    preset === "hermes-agent" || preset === "openclaw"
      ? config.providers.filter((provider) => {
          if (provider.driver !== "acpRegistry") return false;
          const settings = config.settings.providerInstances?.[provider.instanceId]?.config;
          if (!settings || typeof settings !== "object") return false;
          const local = "source" in settings && settings.source === "local";
          const id = local
            ? "commandPath" in settings && settings.commandPath
            : "agentId" in settings && settings.agentId;
          if (typeof id !== "string") return false;
          const command = id
            .split(/[\\/]/)
            .pop()
            ?.toLowerCase()
            .replace(/\.(exe|cmd)$/, "");
          return preset === "hermes-agent"
            ? command === "hermes" || command === "hermes-agent"
            : command === "openclaw";
        })
      : config.providers;
  const modelSelection = scheduledTaskDefaultModel({ ...config, providers }, project);
  if (!modelSelection) return null;
  const result = await runAtomCommand(registry, input.launch, {
    environmentId,
    input: {
      commandId: CommandId.make(input.commandId),
      creationSource: input.source,
      projectId: project.id,
      title: name.trim(),
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    },
  });
  return result._tag === "Success" ? result.value.projection.thread : null;
}
