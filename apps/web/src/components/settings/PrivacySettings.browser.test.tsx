import { FenceBadge, ProjectFenceBadge } from "../FenceBadge";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mcpServerIdentity } from "@t3tools/shared/agentTools";
import { expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import {
  type FencingSnapshot,
  refreshFencingSnapshot,
  setProviderPrivateDetailed,
} from "../../state/fencing";
import "~/index.css";
import { render } from "../../../test/render";
import { McpServerPrivacyButton } from "./ToolsSettingsPanel";
import { ProviderPrivacySettingsRow } from "./ProviderInstanceDetail";
import { page } from "vite-plus/test/browser";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type { ServerProvider } from "@t3tools/contracts/server";
import { RegistryContext } from "@effect/atom-react";
import { environmentCatalog } from "../../connection/catalog";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment, providersByEnvironmentIgnoringCheckedAtAtom } from "../../state/server";
import { toastManager } from "../ui/toast";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { ThreadsSettingsPanel } from "./SettingsPanels";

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

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const model = { instanceId, model: "local" };
const privateState = { ...fencingSnapshot.state, privateProviderInstanceIds: [instanceId] };
const privateSnapshot = { ...fencingSnapshot, state: privateState };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  version: null,
  skills: [],
  slashCommands: [],
  models: [{ slug: model.model, name: "Local model", isCustom: false, capabilities: null }],
};

async function setupMachines(
  entries: Record<
    string,
    {
      snapshot: FencingSnapshot;
      settings?: ServerSettings;
      readOnly?: boolean;
      offline?: boolean;
      providers?: readonly ServerProvider[];
      fail?: boolean;
    }
  >,
) {
  const presentations = new Map<EnvironmentId, unknown>();
  const providers = new Map<EnvironmentId, readonly ServerProvider[]>();
  const initialValues = new Map<Atom.Atom<unknown>, unknown>([
    [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }],
    [environmentPresentations.presentationsAtom, presentations],
    [providersByEnvironmentIgnoringCheckedAtAtom, providers],
  ] as const);
  const requests: Array<{ label: string; body: Record<string, unknown> }> = [];
  for (const [label, entry] of Object.entries(entries)) {
    const id = EnvironmentId.make(label);
    presentations.set(id, {
      entry: { target: { _tag: "BearerConnectionTarget", label }, profile: Option.none() },
      connection: { phase: entry.offline ? "disconnected" : "connected" },
      serverConfig: {
        settings: entry.settings ?? DEFAULT_SERVER_SETTINGS,
        environment: {
          platform: { os: "linux", arch: "x64" },
          capabilities: {},
          serverVersion: "1.0.0",
        },
      },
    });
    providers.set(id, entry.providers ?? [provider]);
    initialValues.set(
      environmentSession.sessionStateAtom(id),
      AsyncResult.success({
        authenticated: true,
        permissions: entry.readOnly
          ? [AuthOrchestrationOperateScope]
          : [AuthOrchestrationOperateScope, AuthSettingsWriteScope],
      }),
    );
    initialValues.set(
      environmentSession.preparedConnectionValueAtom(id),
      Option.some({
        environmentId: id,
        label,
        httpBaseUrl: `https://${label}.example.test`,
        httpAuthorization: { _tag: "Bearer", token: "test" },
      }),
    );
  }
  const registry = AtomRegistry.make();
  const seeds = [...initialValues].map(([atom, value]) =>
    vi.spyOn(atom, "read").mockReturnValue(value),
  );
  const read = vi.spyOn(appAtomRegistry, "get").mockImplementation(registry.get.bind(registry));
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const label = new URL(String(input)).hostname.split(".")[0]!;
    const entry = entries[label]!;
    if (!init?.body) return Response.json(entry.snapshot);
    const body = JSON.parse(String(init.body));
    requests.push({ label, body });
    if (entry.fail) return Response.json({ message: "Rejected" }, { status: 403 });
    const state = entry.snapshot.state;
    entry.snapshot = {
      ...entry.snapshot,
      state: {
        ...state,
        ...(body.action === "set_provider_private"
          ? { privateProviderInstanceIds: body.isPrivate ? [instanceId] : [] }
          : {}),
        ...(body.action === "set_native_tool_trust"
          ? { trustedNativeToolProviderIds: body.trusted ? [instanceId] : [] }
          : {}),
        ...(body.action === "set_mcp_server_private"
          ? { privateMcpServerIds: body.isPrivate ? [body.serverId] : [] }
          : {}),
        ...(body.action === "set_private_text_generation_model"
          ? { privateTextGenerationModelSelection: body.modelSelection }
          : {}),
      },
    };
    return Response.json(entry.snapshot);
  });
  await Promise.all(
    [...providers.keys()].map((id) => refreshFencingSnapshot(id, { userInitiated: true })),
  );
  const notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
  return {
    requests,
    notify,
    wrap: (children: React.ReactNode) => (
      <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      notify.mockRestore();
      fetchSpy.mockRestore();
      read.mockRestore();
      registry.dispose();
      for (const seed of seeds) seed.mockRestore();
    },
  };
}

it("copies native trust only to private peers, then copies provider privacy without granting trust", async () => {
  using fixture = await setupMachines({
    home: {
      snapshot: {
        ...privateSnapshot,
        state: { ...privateState, trustedNativeToolProviderIds: [instanceId] },
      },
    },
    peer: { snapshot: privateSnapshot },
    cloud: { snapshot: fencingSnapshot },
    unrelated: {
      snapshot: fencingSnapshot,
      providers: [{ ...provider, driver: ProviderDriverKind.make("pi") }],
    },
    offline: { snapshot: fencingSnapshot, offline: true },
    locked: { snapshot: fencingSnapshot, readOnly: true },
  });
  const { requests, notify, wrap } = fixture;
  await using screen = await render(
    wrap(
      <ProviderPrivacySettingsRow
        environmentId={EnvironmentId.make("home")}
        instanceId={instanceId}
        displayName="Codex"
        driver={driver}
        disabled={false}
      />,
    ),
  );
  const trust = screen.getByRole("button", { name: /Trust this provider.*Show where/ });
  const privacy = screen.getByRole("button", { name: /Private provider.*Show where/ });
  await trust.click();
  await expect.element(page.getByText("peer", { exact: true })).toBeVisible();
  await expect.element(page.getByText("cloud", { exact: true })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Apply to all" }).click();
  await expect.element(trust).not.toBeInTheDocument();
  expect(requests).toEqual([
    {
      label: "peer",
      body: { action: "set_native_tool_trust", providerInstanceId: instanceId, trusted: true },
    },
  ]);
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Saved on peer." }),
  );
  await privacy.click();
  await page.getByRole("button", { name: "Apply to all" }).click();
  await expect.element(privacy).not.toBeInTheDocument();
  expect(requests.slice(1)).toEqual([
    {
      label: "cloud",
      body: { action: "set_provider_private", providerInstanceId: instanceId, isPrivate: true },
    },
  ]);
  await expect.element(trust).toBeVisible();
});

it("only syncs verified matching MCP destinations and names partial failures", async () => {
  const settings = (url: string) => ({
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { renamed: { enabled: true, transport: { ...transport, url } } },
  });
  const cloud = { ...fencingSnapshot, state: { ...privateState, privateMcpServerIds: [] } };
  const peer = { snapshot: cloud, settings: settings(transport.url) };
  using fixture = await setupMachines({
    local: { snapshot: privateSnapshot, settings: settings(transport.url) },
    good: { ...peer },
    failing: { ...peer, fail: true },
    locked: { ...peer, readOnly: true },
    corrupt: { ...peer, snapshot: { ...cloud, corrupt: true } },
    other: { ...peer, settings: settings("https://other.example/mcp") },
    dynamic: { ...peer, settings: settings("${URL}") },
  });
  const row = (url: string) => (
    <McpServerPrivacyButton
      environmentId={EnvironmentId.make("local")}
      serverName="notes"
      config={{ enabled: true, transport: { ...transport, url } }}
      disabled={false}
      fencingSnapshot={privateSnapshot}
    />
  );
  const { requests, notify, wrap } = fixture;
  await using screen = await render(wrap(row(transport.url)));
  const layers = screen.getByRole("button", { name: /notes.*Show where/ });
  await layers.click();
  await expect.element(page.getByText("good", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Apply to all" }).click();
  await expect.poll(() => notify.mock.calls.length).toBe(1);
  expect(requests.map(({ label }) => label).sort()).toEqual(["failing", "good"]);
  expect(requests[0]?.body).toEqual({
    action: "set_mcp_server_private",
    serverId: mcpServerIdentity(transport),
    isPrivate: true,
  });
  expect(notify.mock.calls[0]?.[0]).toMatchObject({
    title: "Setting saved on some environments",
    description: "Could not save on failing: Rejected\nSaved on good.",
  });
  await screen.rerender(wrap(row("${URL}")));
  await expect.element(layers).not.toBeInTheDocument();
});

it("groups model sources and preserves cloud, unavailable, missing and read-only selections", async () => {
  const selected = {
    ...privateSnapshot,
    state: { ...privateState, privateTextGenerationModelSelection: model },
  };
  using fixture = await setupMachines({
    home: { snapshot: selected },
    same: { snapshot: selected },
    peer: { snapshot: privateSnapshot },
    cloud: { snapshot: fencingSnapshot },
    missing: { snapshot: privateSnapshot, providers: [] },
    locked: { snapshot: privateSnapshot, readOnly: true },
    unknown: { snapshot: { ...privateSnapshot, unavailable: true } },
    corrupt: { snapshot: { ...privateSnapshot, corrupt: true } },
    failed: { snapshot: privateSnapshot, fail: true },
  });
  const { requests, notify, wrap } = fixture;
  await using screen = await render(
    wrap(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <ThreadsSettingsPanel />
      </SettingsScopeProvider>,
    ),
  );
  await screen.getByRole("button", { name: /Private text generation model.*Show where/ }).click();
  await expect.element(page.getByText("codex · local", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Privacy status unavailable", { exact: true })).toBeVisible();
  const apply = page.getByRole("button", { name: "Apply to all" });
  expect(apply.elements().length).toBe(2);
  await apply.first().click();
  await expect.poll(() => notify.mock.calls.length).toBe(1);
  expect(requests.map(({ label }) => label).sort()).toEqual(["failed", "peer"]);
  expect(requests[0]?.body).toEqual({
    action: "set_private_text_generation_model",
    modelSelection: model,
  });
  const description = notify.mock.calls[0]?.[0].description;
  for (const name of ["cloud", "missing", "locked", "unknown", "corrupt", "failed", "peer"])
    expect(description).toContain(name);
  await apply.last().click();
  await expect.poll(() => notify.mock.calls.length).toBe(2);
  expect(
    requests
      .slice(2)
      .map(({ label }) => label)
      .sort(),
  ).toEqual(["home", "peer", "same"]);
  expect(requests.slice(2).every(({ body }) => body.modelSelection === null)).toBe(true);
});

it("checks each private generator's own model list when saving from the picker", async () => {
  const generator = (enabled: boolean) => ({
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      [instanceId]: {
        kind: "openaiCompatible" as const,
        baseUrl: "http://localhost:9090/v1",
        enabled,
        apiKey: "",
      },
    },
  });
  using fixture = await setupMachines({
    primary: { snapshot: privateSnapshot },
    available: { snapshot: privateSnapshot, settings: generator(true) },
    missing: { snapshot: privateSnapshot, settings: generator(true) },
    disabled: { snapshot: privateSnapshot, settings: generator(false) },
    cloud: { snapshot: fencingSnapshot, settings: generator(true) },
    readonly: { snapshot: privateSnapshot, readOnly: true },
  });
  using list = vi
    .spyOn(serverEnvironment.listTextGeneratorModels, "run")
    .mockImplementation((_, { environmentId }) =>
      Effect.succeed({
        models: environmentId === "available" ? [{ id: model.model, name: "Local model" }] : [],
      }),
    );
  const { wrap, requests, notify } = fixture;
  await using screen = await render(
    wrap(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <ThreadsSettingsPanel />
      </SettingsScopeProvider>,
    ),
  );
  await screen.getByRole("button", { name: "Automatic (private)" }).click();
  await page.getByRole("option", { name: /Local model/ }).click();
  await expect.poll(() => notify.mock.calls.length).toBe(1);
  expect(list.mock.calls.map(([, input]) => input.environmentId).sort()).toEqual([
    "available",
    "missing",
  ]);
  expect(requests.map(({ label }) => label).sort()).toEqual(["available", "primary"]);
  for (const { body } of requests) expect(body.modelSelection).toMatchObject(model);
  await screen
    .getByRole("button", { name: "Reset private text generation model to automatic" })
    .click();
  await expect.poll(() => notify.mock.calls.length).toBe(2);
  expect(
    requests
      .slice(2)
      .map(({ label }) => label)
      .sort(),
  ).toEqual(["available", "cloud", "disabled", "missing", "primary"]);
  expect(requests.slice(2).every(({ body }) => body.modelSelection === null)).toBe(true);
});

it("shows a single-machine override without offering to copy beyond the selected scope", async () => {
  using fixture = await setupMachines({
    laptop: {
      snapshot: {
        ...privateSnapshot,
        state: { ...privateState, privateTextGenerationModelSelection: model },
      },
    },
    remote: { snapshot: privateSnapshot },
  });
  const { wrap, requests } = fixture;
  await using screen = await render(
    wrap(
      <SettingsScopeProvider search={{ machine: "laptop" }} onChange={() => {}}>
        <ThreadsSettingsPanel />
      </SettingsScopeProvider>,
    ),
  );
  const layers = screen.getByRole("button", { name: /Private text generation model.*Show where/ });
  await layers.click();
  await expect.element(page.getByRole("dialog").getByText("laptop", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Apply to all" })).not.toBeInTheDocument();
  await layers.click();
  await screen
    .getByRole("button", { name: "Reset private text generation model to automatic" })
    .click();
  await expect.element(layers).not.toBeInTheDocument();
  expect(requests).toEqual([
    {
      label: "laptop",
      body: { action: "set_private_text_generation_model", modelSelection: null },
    },
  ]);
});
