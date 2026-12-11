import { assert, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { gatewayCandidate, gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});

it("blocks non-private MCP servers on fenced threads and allows explicitly private ones", () => {
  const thread = { projectId: null };
  const settings = settingsWith("https://notes.example/mcp", "Bearer abc123");
  const blockedFence = { fenced: true, privateMcpServerNames: new Set<string>() };
  const allowedFence = { fenced: true, privateMcpServerNames: new Set(["notes"]) };

  assert.isFalse(gatewayStillAllows(settings, thread, routed, blockedFence));
  assert.isUndefined(gatewayCandidate(settings, thread, "notes", blockedFence));

  assert.isTrue(gatewayStillAllows(settings, thread, routed, allowedFence));
  assert.isDefined(gatewayCandidate(settings, thread, "notes", allowedFence));
});
