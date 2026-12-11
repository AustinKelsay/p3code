import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { mcpServerIdentity } from "@t3tools/shared/agentTools";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { McpServerPrivacyButton } from "./ToolsSettingsPanel";
import { ProviderPrivacySettingsRow } from "./ProviderInstanceCard";
const environmentId = EnvironmentId.make("test");
const transport = { type: "http", url: "https://notes.example/mcp", headers: [] } as const;
const fencingSnapshot = {
  defaultPrivateProviderInstanceIds: [],
  state: {
    privateProviderInstanceIds: [],
    cloudProviderInstanceIds: [],
    fencedThreadIds: [],
    unfencedThreadIds: [],
    fencedProjectIds: [],
    privateMcpServerIds: [mcpServerIdentity(transport)!],
  },
};

it("shows approval for the actual server and disables unverifiable destinations", async () => {
  const button = (url: string) => (
    <McpServerPrivacyButton
      environmentId={environmentId}
      config={{ enabled: true, transport: { ...transport, url } }}
      serverName="notes"
      disabled={false}
      fencingSnapshot={fencingSnapshot}
    />
  );
  await using screen = await render(button(transport.url));
  const control = screen.getByRole("button", { name: "Toggle private fencing for notes" });
  await expect.element(control).toHaveAttribute("aria-pressed", "true");
  const replacement = "https://other.example/mcp";
  await screen.rerender(button(replacement));
  await expect.element(control).toHaveAttribute("aria-pressed", "false");
  await screen.rerender(button("${MCP_URL}"));
  await expect.element(control).toBeDisabled();
});

it("explains when a provider can’t continue a locked conversation", async () => {
  await using screen = await render(
    <ProviderPrivacySettingsRow
      environmentId={environmentId}
      instanceId={ProviderInstanceId.make("test")}
      driver={ProviderDriverKind.make("codex")}
      displayName="Test"
      disabled={false}
    />,
  );
  await expect.element(screen.getByText(/cannot isolate MCP tools/)).toBeVisible();
});
