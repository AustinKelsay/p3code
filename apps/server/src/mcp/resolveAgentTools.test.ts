import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff, mcpServerIdentity } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });

  it("withholds non-private MCP servers and disables non-private agent MCP servers on fenced threads", () => {
    const fencedContext = {
      fenced: true,
      privateMcpServerIds: new Set([mcpServerIdentity(settings.mcpServers.docs.transport)!]),
    };
    const tools = resolveAgentTools(settings, projectId, undefined, fencedContext);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs"]);
    expect(tools.managedOnly).toBe(true);
    expect(
      resolveAgentTools(
        { ...settings, mcpGatewayEnabled: false },
        projectId,
        undefined,
        fencedContext,
      ).servers,
    ).toEqual([]);
    expect(
      mcpServerIdentity({
        ...settings.mcpServers.docs.transport,
        env: [{ name: "BASE_URL", sensitive: true, value: "hidden" }],
      }),
    ).toBeUndefined();
    expect(
      mcpServerIdentity({ ...settings.mcpServers.docs.transport, command: "different" }),
    ).not.toBe(mcpServerIdentity(settings.mcpServers.docs.transport));
    expect(tools.disabledAgentMcpServers).toBeUndefined();
    const changed = {
      ...settings,
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { docs: { ...settings.mcpServers.github, enabled: true } } },
      },
    };
    expect(resolveAgentTools(changed, projectId, undefined, fencedContext).servers).toEqual([]);
    expect(
      listAgentTools({
        settings: changed,
        projectId,
        overrides: undefined,
        providers: [],
        fencing: fencedContext,
      }).mcpServers.every((s) => !s.enabled),
    ).toBe(true);
    const renamed = { ...settings, mcpServers: { renamed: settings.mcpServers.docs } };
    expect(
      resolveAgentTools(renamed, null, undefined, fencedContext).servers.map((s) => s.name),
    ).toEqual(["renamed"]);
    const replaced = {
      ...settings,
      mcpServers: {
        docs: {
          enabled: true,
          transport: { ...settings.mcpServers.docs.transport, args: ["other.mjs"] },
        },
      },
    };
    expect(resolveAgentTools(replaced, null, undefined, fencedContext).servers).toEqual([]);
    const empty = resolveAgentTools(DEFAULT_SERVER_SETTINGS, null, undefined, fencedContext);
    expect(empty.managedOnly).toBe(true);
    expect(empty.fingerprint).not.toBe(
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, null).fingerprint,
    );

    const listed = listAgentTools({
      settings,
      projectId,
      overrides: undefined,
      providers: [],
      fencing: fencedContext,
    });
    expect(listed.mcpServers.map((server) => [server.name, server.enabled])).toEqual([
      ["docs", true],
      ["github", false],
      ["tracker", false],
    ]);

    const unfencedTools = resolveAgentTools(settings, projectId, undefined, {
      ...fencedContext,
      fenced: false,
    });
    expect(unfencedTools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    expect(unfencedTools.disabledAgentMcpServers).toBeUndefined();
  });
});
