import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import * as FencingService from "../fencing/FencingService.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";

const envId = EnvironmentId.make("env:spawn-group-fencing");
const fencedProjectId = ProjectId.make("project:fenced-secret");
const openProjectId = ProjectId.make("project:open");
const fencedParentId = ThreadId.make("thread:fenced-parent");
const openParentId = ThreadId.make("thread:open-parent");
const privateProviderId = ProviderInstanceId.make("local_private");
const cloudProviderId = ProviderInstanceId.make("codex_cloud");

const makeScope = (
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
): McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: `thread:${threadId}`,
  thread: { threadId, providerSessionId: "session-1", providerInstanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  linkedEnvironments: true,
  threadGroups: true,
});

const makeShell = (
  id: ThreadId,
  projectId: ProjectId,
  title: string,
  instanceId: ProviderInstanceId,
): OrchestrationV2ThreadShell =>
  ({
    id,
    projectId,
    title,
    group: null,
    deletedAt: null,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "model-1" },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    delegatedFrom: undefined,
    workflowRun: undefined,
  }) as unknown as OrchestrationV2ThreadShell;

const makeThreadsMock = (
  shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  dispatched: Array<OrchestrationV2ServerCommand>,
): ThreadManagement.ThreadManagementService["Service"] =>
  ({
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { replayed: false, sequence: dispatched.length } as never;
      }),
  }) as unknown as ThreadManagement.ThreadManagementService["Service"];

describe("SpawnGroup fencing boundaries", () => {
  it.effect(
    "skips auto-grouping when a fenced parent spawns a non-private cloud or remote child thread",
    () =>
      Effect.gen(function* () {
        const fencedShell = makeShell(
          fencedParentId,
          fencedProjectId,
          "Secret M&A Deal Terms",
          privateProviderId,
        );
        const shells = new Map([[fencedParentId, fencedShell]]);
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const joinedGroups: Array<ThreadGroup> = [];
        const threads = makeThreadsMock(shells, dispatched);
        const scope = makeScope(fencedParentId, privateProviderId);

        // 1. Authorized cloud child must NOT inherit the fenced parent's title in a group.
        yield* SpawnGroup.groupSpawnedThread(
          scope,
          threads,
          fencedParentId,
          (group) =>
            Effect.sync(() => {
              joinedGroups.push(group);
            }),
          undefined,
          cloudProviderId,
        );
        expect(dispatched).toHaveLength(0);
        expect(joinedGroups).toHaveLength(0);

        // 2. Remote linked-machine child must NOT receive the fenced parent's title over the wire.
        yield* SpawnGroup.groupSpawnedThread(
          scope,
          threads,
          fencedParentId,
          (group) =>
            Effect.sync(() => {
              joinedGroups.push(group);
            }),
          "remote-env:child-1",
          "remote",
        );
        expect(dispatched).toHaveLength(0);
        expect(joinedGroups).toHaveLength(0);

        // 3. Omitted target fails closed for a fenced parent.
        yield* SpawnGroup.groupSpawnedThread(scope, threads, fencedParentId, (group) =>
          Effect.sync(() => {
            joinedGroups.push(group);
          }),
        );
        expect(dispatched).toHaveLength(0);
        expect(joinedGroups).toHaveLength(0);

        // 4. Private child spawned from the fenced parent groups normally.
        yield* SpawnGroup.groupSpawnedThread(
          scope,
          threads,
          fencedParentId,
          (group) =>
            Effect.sync(() => {
              joinedGroups.push(group);
            }),
          undefined,
          privateProviderId,
        );
        expect(dispatched).toHaveLength(1);
        expect(joinedGroups).toHaveLength(1);
        expect(joinedGroups[0]?.name).toBe("Secret M&A Deal Terms");
      }).pipe(
        Effect.provide(
          FencingService.FencingService.layerTest({
            fencedProjectIds: [fencedProjectId],
            privateProviderInstanceIds: [privateProviderId],
          }),
        ),
      ),
  );

  it.effect("allows auto-grouping when an unfenced parent spawns a cloud child thread", () =>
    Effect.gen(function* () {
      const openShell = makeShell(openParentId, openProjectId, "Public Refactor", cloudProviderId);
      const shells = new Map([[openParentId, openShell]]);
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const joinedGroups: Array<ThreadGroup> = [];
      const threads = makeThreadsMock(shells, dispatched);

      yield* SpawnGroup.groupSpawnedThread(
        makeScope(openParentId, cloudProviderId),
        threads,
        openParentId,
        (group) =>
          Effect.sync(() => {
            joinedGroups.push(group);
          }),
        undefined,
        cloudProviderId,
      );
      expect(dispatched).toHaveLength(1);
      expect(joinedGroups).toHaveLength(1);
      expect(joinedGroups[0]?.name).toBe("Public Refactor");
    }).pipe(
      Effect.provide(
        FencingService.FencingService.layerTest({
          fencedProjectIds: [fencedProjectId],
          privateProviderInstanceIds: [privateProviderId],
        }),
      ),
    ),
  );
});
