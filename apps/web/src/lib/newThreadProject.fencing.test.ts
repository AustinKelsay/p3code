import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import type { FencingSnapshot } from "../state/fencing";
import { resolveFencedNewThreadProject } from "./newThreadProject";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");

const makeProject = (
  environmentId: EnvironmentId,
  id: ProjectId,
  name = "shared-repo",
): EnvironmentProject =>
  ({
    environmentId,
    id,
    name,
    workspaceRoot: `/repo/${name}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: "https://github.com/example/shared-repo",
      displayName: "example/shared-repo",
      provider: "github",
      owner: "example",
      name: "shared-repo",
    },
    scripts: [],
  }) as unknown as EnvironmentProject;

const makeReadyProvider = (instanceId: string): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: "codex",
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-22T00:00:00.000Z",
    models: [
      {
        slug: "test-model",
        name: "Test Model",
        isCustom: false,
        capabilities: {
          reasoningEffortLevels: [],
          supportsFastMode: false,
          supportsThinkingToggle: false,
          contextWindowOptions: [],
          promptInjectedEffortLevels: [],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  }) as unknown as ServerProvider;

const makeConfig = (providers: ReadonlyArray<ServerProvider>): ServerConfig =>
  ({
    providers,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map((provider) => [
          provider.instanceId,
          {
            driver: provider.driver,
            displayName: provider.displayName,
            enabled: provider.enabled,
          },
        ]),
      ),
    },
  }) as unknown as ServerConfig;

const makeSnapshot = (
  overrides: Partial<FencingSnapshot["state"]> = {},
  flags: { readonly unavailable?: boolean; readonly corrupt?: boolean } = {},
): FencingSnapshot => ({
  ...flags,
  defaultPrivateProviderInstanceIds: [],
  state: {
    privateProviderInstanceIds: [],
    cloudProviderInstanceIds: [],
    fencedProjectIds: [],
    fencedThreadIds: [],
    unfencedThreadIds: [],
    ...overrides,
  },
});

const groupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

describe("resolveFencedNewThreadProject", () => {
  it("never redirects a fenced project to an unfenced checkout on another machine", () => {
    const projectA = makeProject(ENV_A, PROJECT_A);
    const projectB = makeProject(ENV_B, PROJECT_B);
    const snapshots = new Map<EnvironmentId, FencingSnapshot>([
      [ENV_A, makeSnapshot({ fencedProjectIds: [PROJECT_A] })],
      [ENV_B, makeSnapshot({ privateProviderInstanceIds: ["private-b"] })],
    ]);
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeConfig([])],
      [ENV_B, makeConfig([makeReadyProvider("private-b")])],
    ]);

    const selected = resolveFencedNewThreadProject({
      project: projectA,
      projects: [projectA, projectB],
      settings: groupingSettings,
      getFencingSnapshot: (id) => snapshots.get(id),
      isEnvironmentConnected: () => true,
      getServerConfig: (id) => configs.get(id),
    });

    expect(selected).toBe(projectA);
  });

  it("redirects a fenced project only to another verified-fenced checkout with a ready private provider", () => {
    const projectA = makeProject(ENV_A, PROJECT_A);
    const projectB = makeProject(ENV_B, PROJECT_B);
    const snapshots = new Map<EnvironmentId, FencingSnapshot>([
      [ENV_A, makeSnapshot({ fencedProjectIds: [PROJECT_A] })],
      [
        ENV_B,
        makeSnapshot({
          fencedProjectIds: [PROJECT_B],
          privateProviderInstanceIds: ["private-b"],
        }),
      ],
    ]);
    const configs = new Map<EnvironmentId, ServerConfig>([
      // Machine A only has a cloud provider — not usable for a fenced project.
      [ENV_A, makeConfig([makeReadyProvider("cloud-a")])],
      [ENV_B, makeConfig([makeReadyProvider("private-b")])],
    ]);

    const selected = resolveFencedNewThreadProject({
      project: projectA,
      projects: [projectA, projectB],
      settings: groupingSettings,
      getFencingSnapshot: (id) => snapshots.get(id),
      isEnvironmentConnected: () => true,
      getServerConfig: (id) => configs.get(id),
    });

    expect(selected).toBe(projectB);
  });

  it("stays on the source fenced project when the other fenced checkout only has cloud providers", () => {
    const projectA = makeProject(ENV_A, PROJECT_A);
    const projectB = makeProject(ENV_B, PROJECT_B);
    const snapshots = new Map<EnvironmentId, FencingSnapshot>([
      [ENV_A, makeSnapshot({ fencedProjectIds: [PROJECT_A] })],
      [ENV_B, makeSnapshot({ fencedProjectIds: [PROJECT_B] })],
    ]);
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeConfig([makeReadyProvider("cloud-a")])],
      [ENV_B, makeConfig([makeReadyProvider("cloud-b")])],
    ]);

    const selected = resolveFencedNewThreadProject({
      project: projectA,
      projects: [projectA, projectB],
      settings: groupingSettings,
      getFencingSnapshot: (id) => snapshots.get(id),
      isEnvironmentConnected: () => true,
      getServerConfig: (id) => configs.get(id),
    });

    expect(selected).toBe(projectA);
  });

  it("fails closed and stays on the source project when its fencing snapshot is unavailable or corrupt", () => {
    const projectA = makeProject(ENV_A, PROJECT_A);
    const projectB = makeProject(ENV_B, PROJECT_B);
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeConfig([])],
      [ENV_B, makeConfig([makeReadyProvider("cloud-b")])],
    ]);

    for (const flags of [{ unavailable: true }, { corrupt: true }] as const) {
      const snapshots = new Map<EnvironmentId, FencingSnapshot>([
        [ENV_A, makeSnapshot({}, flags)],
        [ENV_B, makeSnapshot()],
      ]);
      const selected = resolveFencedNewThreadProject({
        project: projectA,
        projects: [projectA, projectB],
        settings: groupingSettings,
        getFencingSnapshot: (id) => snapshots.get(id),
        isEnvironmentConnected: () => true,
        getServerConfig: (id) => configs.get(id),
      });
      expect(selected).toBe(projectA);
    }
  });

  it("still redirects an unfenced project to another machine with a ready provider", () => {
    const projectA = makeProject(ENV_A, PROJECT_A);
    const projectB = makeProject(ENV_B, PROJECT_B);
    const snapshots = new Map<EnvironmentId, FencingSnapshot>([
      [ENV_A, makeSnapshot()],
      [ENV_B, makeSnapshot()],
    ]);
    const configs = new Map<EnvironmentId, ServerConfig>([
      [ENV_A, makeConfig([])],
      [ENV_B, makeConfig([makeReadyProvider("cloud-b")])],
    ]);

    const selected = resolveFencedNewThreadProject({
      project: projectA,
      projects: [projectA, projectB],
      settings: groupingSettings,
      getFencingSnapshot: (id) => snapshots.get(id),
      isEnvironmentConnected: () => true,
      getServerConfig: (id) => configs.get(id),
    });

    expect(selected).toBe(projectB);
  });
});
