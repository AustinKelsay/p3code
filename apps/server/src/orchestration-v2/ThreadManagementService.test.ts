import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FencingService from "../fencing/FencingService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly environmentId?: EnvironmentId;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerEnvIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(options?.environmentId ?? EnvironmentId.make("env:local")),
  });
  const layerMgmt =
    options?.worktreeRestore === undefined
      ? Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
          Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerEnvIdentity)),
        )
      : Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerCore,
              layerReceipts,
              layerSettings,
              layerEnvIdentity,
              LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
              options.worktreeRestore,
            ),
          ),
        );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

const cloudInstanceId = ProviderInstanceId.make("codex_cloud");
const privateInstanceId = ProviderInstanceId.make("local_private");
const localEnvId = EnvironmentId.make("env:local");

const fencedLayer = (fencing: Layer.Layer<FencingService.FencingService>) =>
  Layer.mergeAll(
    makeLayer({
      environmentId: localEnvId,
      adapters: [makeStubAdapter(cloudInstanceId), makeStubAdapter(privateInstanceId)],
      settings: {
        providerInstances: {
          [cloudInstanceId]: { driver: "codex", displayName: "plus", enabled: true },
          [privateInstanceId]: { driver: "codex", enabled: true },
        },
      },
    }),
    fencing,
    ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    NodeServices.layer,
  );

const seedThread = (threadId: ThreadId, projectId: ProjectId, instanceId = cloudInstanceId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Source",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const seedMessage = (threadId: ThreadId, key: string, instanceId = cloudInstanceId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(key),
      threadId,
      messageId: MessageId.make(key),
      text: key,
      attachments: [],
      modelSelection: { instanceId, model: "gpt-5" },
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }),
  );

const seedForkSource = (threadId: ThreadId, projectId: ProjectId, instanceId = cloudInstanceId) =>
  Effect.gen(function* () {
    yield* seedThread(threadId, projectId, instanceId);
    yield* seedMessage(threadId, "first", instanceId);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("stable"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: now,
            completedAt: now,
            checkpointId: CheckpointId.make("checkpoint:stable"),
          },
        },
      ],
    });
  });

it.effect(
  "hard-blocks non-private providers on fenced projects and threads until unfenced or using a private/isolated workspace",
  () => {
    const projectId = ProjectId.make("project:thread-management:fenced");
    const threadId = ThreadId.make("thread:thread-management:fenced");
    const fencingLayer = FencingService.FencingService.layerTest({
      fencedProjectIds: [projectId],
      privateProviderInstanceIds: [privateInstanceId],
    });
    const layerTest = fencedLayer(fencingLayer);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const fencing = yield* FencingService.FencingService;

      // 1. Creating a thread in a fenced project with a cloud model is blocked.
      const createBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:fenced-create-cloud"),
          threadId,
          projectId,
          title: "Secret work",
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        }),
      );
      expect(createBlocked).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(createBlocked.message).toContain("fenced");
      expect(createBlocked.message).toContain('"Codex (plus)"');
      expect(createBlocked.message).not.toContain(cloudInstanceId);

      // 2. Creating a thread in a fenced project with a private model succeeds.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:fenced-create-private"),
        threadId,
        projectId,
        title: "Secret work",
        modelSelection: { instanceId: privateInstanceId, model: "qwen" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      // 3. Switching or sending on a fenced thread with a cloud model is blocked.
      const switchBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("cmd:fenced-switch-cloud"),
          threadId,
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
        }),
      );
      expect(switchBlocked.message).toContain("Unfence the thread");

      const sendBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fenced-send-cloud"),
          threadId,
          messageId: MessageId.make("msg:fenced-send-cloud"),
          text: "Hello",
          attachments: [],
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      expect(sendBlocked.message).toContain("Unfence the thread");

      // 4. Once the user explicitly unfences the thread, switching and sending to cloud succeed.
      yield* fencing.setThreadFenced(threadId, false);
      yield* threads.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("cmd:unfenced-switch-cloud"),
        threadId,
        modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:unfenced-send-cloud"),
        threadId,
        messageId: MessageId.make("msg:unfenced-send-cloud"),
        text: "Hello",
        attachments: [],
        modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      expect(projection.thread.modelSelection.instanceId).toBe(cloudInstanceId);
      expect(projection.runs.map((run) => run.userMessageId)).toEqual(["msg:unfenced-send-cloud"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "hard-blocks non-private messages referencing fenced project folders or fenced threads",
  () => {
    const openProjectId = ProjectId.make("project:thread-management:open");
    const fencedProjectId = ProjectId.make("project:thread-management:secret");
    const openThreadId = ThreadId.make("thread:thread-management:open");
    const fencedThreadId = ThreadId.make("thread:thread-management:secret");
    const fencingLayer = FencingService.FencingService.layerTest({
      fencedProjectIds: [fencedProjectId],
      fencedThreadIds: [fencedThreadId],
      privateProviderInstanceIds: [privateInstanceId],
    });
    const layerTest = fencedLayer(fencingLayer);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;

      const projects = yield* ProjectStore.ProjectStoreV2;
      const at = DateTime.formatIso(yield* DateTime.now);
      for (const [projectId, title, workspaceRoot, sequence] of [
        [openProjectId, "Open Repo", "/workspace/open-repo", 1],
        [fencedProjectId, "Secret Vault", "/workspace/secret-vault", 2],
      ] as const) {
        yield* projects.apply({
          sequence,
          eventId: EventId.make(`created:${projectId}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title,
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      yield* seedThread(openThreadId, openProjectId);
      yield* seedThread(fencedThreadId, fencedProjectId);

      // 1. Markdown file/folder link to a fenced project is blocked for cloud providers.
      const linkBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:ref-fenced-project-link"),
          threadId: openThreadId,
          messageId: MessageId.make("msg:ref-fenced-project-link"),
          text: "Compare this with [secret-vault](/workspace/secret-vault) please.",
          attachments: [],
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      expect(linkBlocked.message).toContain('fenced project "Secret Vault"');
      expect(linkBlocked.message).toContain('"Codex (plus)"');

      // 2. MentionContextRecord pointing into a fenced project is blocked for cloud providers.
      const mentionBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:ref-fenced-project-mention"),
          threadId: openThreadId,
          messageId: MessageId.make("msg:ref-fenced-project-mention"),
          text: "Check the attached folder.",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: ComposerContextId.make("ctx-mention-1"),
                kind: "mention",
                label: "secret-vault",
                path: "/workspace/secret-vault/notes.md",
              },
            ],
          },
          attachments: [],
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      expect(mentionBlocked.message).toContain('fenced project "Secret Vault"');

      // 3. ThreadContextRecord pointing to a fenced thread is blocked for cloud providers.
      const referenceMessage = {
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ref-fenced-thread"),
        threadId: openThreadId,
        messageId: MessageId.make("msg:ref-fenced-thread"),
        text: "See earlier thread.",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: ComposerContextId.make("ctx-thread-1"),
              kind: "thread",
              label: "Secret Thread",
              environmentId: localEnvId,
              threadId: fencedThreadId,
              title: "Secret Thread",
            },
          ],
        },
        attachments: [],
        modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      } as const;
      const threadBlocked = yield* Effect.flip(threads.dispatch(referenceMessage));
      expect(threadBlocked.message).toContain("references a fenced thread");

      const approval = {
        providerInstanceId: cloudInstanceId,
        references: [{ environmentId: localEnvId, threadId: fencedThreadId }],
      };
      for (const invalid of [
        { ...approval, providerInstanceId: privateInstanceId },
        { ...approval, references: [{ environmentId: localEnvId, threadId: openThreadId }] },
        {
          ...approval,
          references: [
            { environmentId: EnvironmentId.make("env:other"), threadId: fencedThreadId },
          ],
        },
      ]) {
        const error = yield* Effect.flip(
          threads.dispatch({ ...referenceMessage, fencedReferenceApproval: invalid }),
        );
        expect(error.message).toContain("references a fenced thread");
      }
      const approved = { ...referenceMessage, fencedReferenceApproval: approval };
      const agentError = yield* Effect.flip(threads.dispatch({ ...approved, createdBy: "agent" }));
      expect(agentError.message).toContain("references a fenced thread");
      const pathError = yield* Effect.flip(
        threads.dispatch({ ...approved, text: "See [vault](/workspace/secret-vault/keys.txt)" }),
      );
      expect(pathError.message).toContain('fenced project "Secret Vault"');
      const remoteRef = { environmentId: EnvironmentId.make("env:remote"), threadId: openThreadId };
      const remoteApproval = { providerInstanceId: cloudInstanceId, references: [remoteRef] };
      const remoteRecord = { ...referenceMessage.context.records[0], ...remoteRef };
      const reply = {
        version: 1,
        kind: "response",
        contextId: ComposerContextId.make("ctx-response"),
        label: "Reply",
        itemId: TurnItemId.make("item:reply"),
        citation: {
          version: 1,
          ...remoteRef,
          messageId: MessageId.make("msg:reply"),
          text: "Hi",
          start: 0,
          end: 2,
          prefix: "",
          suffix: "",
        },
      } as const;
      for (const record of [
        remoteRecord,
        reply,
        {
          ...reply,
          citation: { ...reply.citation, environmentId: localEnvId },
          subagents: [{ ...remoteRef, title: "Linked task" }],
        },
        { ...remoteRecord, environmentId: localEnvId, threadId: ThreadId.make("missing") },
      ]) {
        const unapproved = yield* Effect.flip(
          threads.dispatch({
            ...referenceMessage,
            context: { version: 1, records: [record] },
          }),
        );
        expect(unapproved.message).toContain("Could not verify privacy");
      }
      const remoteCreate = {
        type: "thread.create",
        commandId: CommandId.make("cmd:remote-create"),
        threadId: ThreadId.make("thread:remote-create"),
        projectId: openProjectId,
        title: "Remote quote",
        modelSelection: referenceMessage.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make("msg:remote-create"),
          text: "See earlier thread.",
          attachments: [],
          context: { version: 1, records: [remoteRecord] },
          fencedReferenceApproval: remoteApproval,
        },
      } as const;
      const agentCreate = yield* Effect.flip(
        threads.dispatch({ ...remoteCreate, createdBy: "agent" }),
      );
      expect(agentCreate.message).toContain("Could not verify privacy");
      yield* threads.dispatch(remoteCreate);

      yield* threads.dispatch(approved);

      // 4. Editing a queued run to add a fenced project link is also blocked on cloud providers.
      const editBlocked = yield* Effect.flip(
        threads.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("cmd:edit-ref-fenced-project"),
          threadId: openThreadId,
          runId: RunId.make("run:queued-1"),
          text: "Also inspect [secret-vault](/workspace/secret-vault/keys.txt)",
        }),
      );
      expect(editBlocked.message).toContain('fenced project "Secret Vault"');

      // Queued edits referencing remote threads require user-stamped scoped approval.
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:queue-for-edit"),
        threadId: openThreadId,
        messageId: MessageId.make("msg:queue-for-edit"),
        text: "Queued follow-up",
        attachments: [],
        modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRunId = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
        openThreadId,
      )).runs.find((run) => run.userMessageId === "msg:queue-for-edit")!.id;
      const remoteEditBase = {
        type: "queued-run.edit",
        commandId: CommandId.make("cmd:edit-ref-remote"),
        threadId: openThreadId,
        runId: queuedRunId,
        text: "See earlier remote thread.",
        context: { version: 1, records: [remoteRecord] },
      } as const;
      for (const blockedEdit of [
        remoteEditBase,
        { ...remoteEditBase, fencedReferenceApproval: remoteApproval },
        { ...remoteEditBase, fencedReferenceApproval: remoteApproval, createdBy: "agent" as const },
      ]) {
        const error = yield* Effect.flip(threads.dispatch(blockedEdit));
        expect(error.message).toContain("Could not verify privacy");
      }
      yield* threads.dispatch(
        ThreadManagementService.withCreationProvenance(
          { ...remoteEditBase, fencedReferenceApproval: remoteApproval },
          { createdBy: "user", creationSource: "web" },
        ),
      );

      // 5. The same fenced project & thread references succeed when targeting a private provider.
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ref-fenced-private-ok"),
        threadId: openThreadId,
        messageId: MessageId.make("msg:ref-fenced-private-ok"),
        text: "Compare with [secret-vault](/workspace/secret-vault).",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: ComposerContextId.make("ctx-thread-2"),
              kind: "thread",
              label: "Secret Thread",
              environmentId: localEnvId,
              threadId: fencedThreadId,
              title: "Secret Thread",
            },
          ],
        },
        attachments: [],
        modelSelection: { instanceId: privateInstanceId, model: "qwen" },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
        openThreadId,
      );
      expect(projection.runs.map((run) => run.userMessageId)).toEqual([
        "msg:ref-fenced-thread",
        "msg:queue-for-edit",
        "msg:ref-fenced-private-ok",
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "preserves explicit thread fencing on thread.fork and fails closed when fencing state is corrupt",
  () => {
    const openProjectId = ProjectId.make("project:thread-management:fork-open");
    const sourceThreadId = ThreadId.make("thread:thread-management:fork-source");
    const targetThreadId = ThreadId.make("thread:thread-management:fork-target");

    return Effect.gen(function* () {
      // 1. Forking an explicitly fenced thread in an unfenced project pins fencing on the fork.
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const fencing = yield* FencingService.FencingService;

        yield* seedForkSource(sourceThreadId, openProjectId);
        yield* threads.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:fork-fenced-thread"),
          sourceThreadId,
          targetThreadId,
          sourcePoint: { type: "latest_stable" },
          title: "Forked secret thread",
          createdBy: "user",
          creationSource: "web",
        });

        expect((yield* threads.getThreadShell(targetThreadId))?.id).toBe(targetThreadId);
        const targetFence = yield* fencing.resolveThreadFence({
          id: targetThreadId,
          projectId: openProjectId,
          modelSelection: { instanceId: cloudInstanceId },
        });
        expect(targetFence).toEqual({ fenced: true, reason: "thread" });

        // Sending on the forked thread with a non-private provider is immediately blocked.
        const blocked = yield* Effect.flip(
          threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:fork-target-cloud-send"),
            threadId: targetThreadId,
            messageId: MessageId.make("msg:fork-target-cloud-send"),
            text: "Hello from fork",
            attachments: [],
            modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          }),
        );
        expect(blocked.message).toContain("fenced");
      }).pipe(
        Effect.provide(
          fencedLayer(
            FencingService.FencingService.layerTest({
              fencedThreadIds: [sourceThreadId],
            }),
          ),
        ),
      );

      // 2. Forking fails closed when fencing state is corrupt.
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* seedThread(sourceThreadId, openProjectId);
        const rejected = yield* Effect.flip(
          threads.dispatch({
            type: "thread.fork",
            commandId: CommandId.make("cmd:fork-corrupt-fencing"),
            sourceThreadId,
            targetThreadId: ThreadId.make("thread:thread-management:fork-target-corrupt"),
            sourcePoint: { type: "latest_stable" },
            title: "Should fail",
            createdBy: "user",
            creationSource: "web",
          }),
        );
        expect(rejected._tag).toBe("OrchestratorCommandRejectedError");
        if (rejected._tag === "OrchestratorCommandRejectedError") {
          expect(String(rejected.cause)).toContain("Fencing state is unreadable");
        }
      }).pipe(
        Effect.provide(
          fencedLayer(FencingService.FencingService.layerTest({}, [], { corrupt: true })),
        ),
      );
    });
  },
);

it.effect(
  "blocks thread.merge_back, queued-run.start, and queue.resume across fencing boundaries and preserves provider-history fences on fork",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:stage1-fencing");
      const fencedSourceId = ThreadId.make("thread:thread-management:stage1-source");
      const cloudTargetId = ThreadId.make("thread:thread-management:stage1-target");
      const forkTargetId = ThreadId.make("thread:thread-management:stage1-fork-target");
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const fencing = yield* FencingService.FencingService;

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* seedForkSource(fencedSourceId, projectId, privateInstanceId);
        yield* seedThread(cloudTargetId, projectId);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("switch:cloud"),
          threadId: fencedSourceId,
          modelSelection: { instanceId: cloudInstanceId, model: "gpt-5" },
        });
        yield* seedMessage(fencedSourceId, "active");
        yield* seedMessage(fencedSourceId, "queued");
        const projection = yield* orchestrator.getThreadProjection(fencedSourceId);
        const queuedRunId = projection.runs.find((run) => run.status === "queued")!.id;
        const shell = yield* threads.getThreadShell(fencedSourceId);
        expect(shell?.modelSelection.instanceId).toBe(cloudInstanceId);
        expect(shell?.providerInstanceHistory).toContain(privateInstanceId);

        // 1. thread.merge_back from fenced source to cloud target is blocked.
        const mergeBlocked = yield* Effect.flip(
          threads.dispatch({
            type: "thread.merge_back",
            commandId: CommandId.make("cmd:stage1-merge-back"),
            sourceThreadId: fencedSourceId,
            targetThreadId: cloudTargetId,
            sourcePoint: { type: "latest_stable" },
            createdBy: "user",
            creationSource: "web",
          }),
        );
        expect(mergeBlocked._tag).toBe("ThreadManagementProviderInstanceDisabledError");

        // 2. queued-run.start and queue.resume on a fenced thread targeting a cloud run are blocked.
        const queuedStartBlocked = yield* Effect.flip(
          threads.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("cmd:stage1-queued-start"),
            threadId: fencedSourceId,
            runId: queuedRunId,
          }),
        );
        expect(queuedStartBlocked._tag).toBe("ThreadManagementProviderInstanceDisabledError");

        const queueResumeBlocked = yield* Effect.flip(
          threads.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("cmd:stage1-queue-resume"),
            threadId: fencedSourceId,
          }),
        );
        expect(queueResumeBlocked._tag).toBe("ThreadManagementProviderInstanceDisabledError");

        // 3. thread.fork preserves provider-history fences even when current provider is cloud.
        yield* threads.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:stage1-fork-history"),
          sourceThreadId: fencedSourceId,
          targetThreadId: forkTargetId,
          sourcePoint: { type: "latest_stable" },
          title: "Fork of private-history thread",
          createdBy: "user",
          creationSource: "web",
        });
        const forkState = yield* fencing.getState;
        expect(forkState.fencedThreadIds).toContain(forkTargetId);
      }).pipe(
        Effect.provide(
          fencedLayer(
            FencingService.FencingService.layerTest({
              privateProviderInstanceIds: [privateInstanceId],
            }),
          ),
        ),
      );
    }),
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});
