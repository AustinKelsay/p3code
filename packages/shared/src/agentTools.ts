import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import type {
  McpServerTransport,
  McpServerVariable,
  ThreadToolOverrides,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

/**
 * The approved definition, independent of its display name and credentials. Never persist
 * an argument, header, or URL in the fencing file. An address or command assembled at
 * launch cannot be verified against the one the user saw in Settings.
 */
export function mcpServerIdentity(transport: McpServerTransport): string | undefined {
  // Credential values can be redacted in the UI or rotated by a secret store. A
  // redacted config value that could instead select a destination is unverifiable.
  const variables = (entries: ReadonlyArray<McpServerVariable>) => {
    const values: Array<string> = [];
    for (const { name, value, sensitive } of entries) {
      const credential =
        /^(?:authorization|proxy-authorization|cookie)$|(?:^|[-_])(?:api[-_]?key|token|password|secret)$/i.test(
          name,
        );
      if (sensitive && !credential) return undefined;
      values.push(JSON.stringify([name, credential ? null : value]));
    }
    return values.sort();
  };
  const configuration = variables(transport.type === "stdio" ? transport.env : transport.headers);
  if (!configuration) return undefined;
  const identity =
    transport.type === "stdio"
      ? [transport.type, transport.command, transport.args, configuration]
      : [
          transport.type,
          transport.url,
          configuration,
          transport.oauth?.clientId,
          transport.oauth?.issuer,
          transport.oauth?.tokenEndpoint,
        ];
  const encoded = JSON.stringify(identity);
  if (encoded.includes("${")) return undefined;
  return Hex.encode(sha256(new TextEncoder().encode(encoded)));
}

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers">;

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = mergeProjectDisabledSkills(
    effective.disabledSkills,
    Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
  );
  return { ...effective, mcpServers, disabledSkills };
}
