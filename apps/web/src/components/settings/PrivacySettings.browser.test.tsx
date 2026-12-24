import { FenceBadge, ProjectFenceBadge } from "../FenceBadge";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mcpServerIdentity } from "@t3tools/shared/agentTools";
import { expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { setProviderPrivateDetailed } from "../../state/fencing";
import "~/index.css";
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

it("offers native tool trust separately for each private OpenCode or Hermes instance", async () => {
  const env = EnvironmentId.make("native-tools");
  const id = ProviderInstanceId.make("hermes-work");
  const row = (driver: string, instanceId = id) => (
    <ProviderPrivacySettingsRow
      environmentId={env}
      instanceId={instanceId}
      driver={ProviderDriverKind.make(driver)}
      displayName="Test"
      disabled={false}
    />
  );
  const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
  const connection = environmentSession.preparedConnectionValueAtom(env);
  const registry = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
    atom === connection
      ? Option.some({
          environmentId: env,
          label: "Test",
          httpBaseUrl: "https://remote.example.test",
          httpAuthorization: { _tag: "Bearer", token: "test" },
        })
      : originalGet(atom),
  );
  const requests: unknown[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const mutation = JSON.parse(String(init?.body));
    requests.push(mutation);
    return Response.json({
      ...fencingSnapshot,
      state: {
        ...fencingSnapshot.state,
        privateProviderInstanceIds: [id, "opencode"],
        trustedNativeToolProviderIds: mutation.trusted ? [id] : [],
      },
    });
  });
  try {
    expect((await setProviderPrivateDetailed(env, id, true)).ok).toBe(true);
    await using screen = await render(row("acpRegistry"));
    const toggle = screen.getByRole("switch", { name: "Trust this provider’s own tools" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    expect(requests.at(-1)).toEqual({
      action: "set_native_tool_trust",
      providerInstanceId: id,
      trusted: true,
    });
    await screen.rerender(row("opencode", ProviderInstanceId.make("opencode")));
    await expect.element(toggle).not.toBeChecked();
    await screen.rerender(row("acpRegistry"));
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    expect(requests.at(-1)).toEqual({
      action: "set_native_tool_trust",
      providerInstanceId: id,
      trusted: false,
    });
    await screen.rerender(row("acpRegistry", ProviderInstanceId.make("cloud")));
    await expect.element(toggle).not.toBeInTheDocument();
    await screen.rerender(row("pi"));
    await expect.element(toggle).not.toBeInTheDocument();
  } finally {
    registry.mockRestore();
    fetchSpy.mockRestore();
  }
});

it("distinguishes a default lock, mixed checkouts, unavailable privacy and explicit exceptions", async () => {
  await using screen = await render(<ProjectFenceBadge status="all" />);
  await expect
    .element(screen.getByRole("img", { name: "Fenced by project default" }))
    .toBeVisible();
  await screen.rerender(<ProjectFenceBadge status="mixed" />);
  await expect
    .element(screen.getByRole("img", { name: "Only some checkouts are fenced" }))
    .toBeVisible();
  await screen.rerender(<FenceBadge reason="unknown" />);
  await expect
    .element(screen.getByRole("img", { name: "Privacy status unavailable" }))
    .toBeVisible();
  await screen.rerender(<FenceBadge reason="unfenced" />);
  await expect.element(screen.getByRole("img", { name: /Explicitly unfenced/ })).toBeVisible();
  await screen.rerender(<FenceBadge reason="open" />);
  await expect.element(screen.getByRole("img")).not.toBeInTheDocument();
});
