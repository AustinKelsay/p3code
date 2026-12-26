import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { makeInbox, makeReconciler, start } from "./AgentHome.ts";
import {
  bindAgentHome,
  disableAgentHome,
  listAgentHomes,
  postAgentHomeReport,
} from "./AgentHomeStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

const makeAdapter = (id: ProviderInstanceId) =>
  ({
    instanceId: id,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input) =>
      Effect.succeed({
        instanceId: id,
        driver: ProviderDriverKind.make("codex"),
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: id,
          status: "ready" as const,
          cwd: input.runtimePolicy.cwd,
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
          updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
          lastError: null,
        },
        events: Stream.never,
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
  }) as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = ({ adapter = makeAdapter(instanceId), runEffectWorker = false } = {}) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "hermes-home" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker,
      },
    ),
    NodeServices.layer,
    NodeCrypto.layer,
  );
};

const decodeAcpSettings = Schema.decodeEffect(AcpRegistryDriver.configSchema);

it.live(
  "sends the complete queued Home backlog to ACP once, including long multiline reports",
  () =>
    Effect.gen(function* () {
      const prompts: string[] = [];
      const bot = ProviderInstanceId.make("hermes-fixture");
      const adapter = yield* makeAcpRegistryAdapter({
        instanceId: bot,
        settings: yield* decodeAcpSettings({
          source: "local",
          commandPath: "hermes-acp",
          commandArgs: [],
        }),
        selfInvocation: yield* resolveSelfInvocation(),
        environment: {},
        makeRuntime: (input) =>
          Effect.gen(function* () {
            const peer = yield* makeFakeAcpRuntime({
              sessionId: "hermes-home",
              onPrompt: (request, _options, controller) =>
                Effect.gen(function* () {
                  prompts.push(
                    request.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  yield* controller.emitText("Received");
                  return { stopReason: "end_turn" as const };
                }),
            });
            yield* Effect.addFinalizer(() => peer.controller.close());
            return peer.attach(input);
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:backlog");
        const projectId = ProjectId.make("project:backlog");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-backlog"),
          threadId,
          projectId,
          title: "Home",
          modelSelection: { instanceId: bot, model: "default" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const id = "60000000-1111-4111-8111-111111111111";
        yield* fs.makeDirectory(path.join(dir, id));
        yield* fs.writeFileString(
          path.join(dir, "binding.json"),
          JSON.stringify({
            id,
            name: "Studio",
            projectId,
            threadId,
            instanceId: bot,
            enabled: true,
          }),
        );
        const reports = [
          "Backup checksum 87619",
          ...Array.from({ length: 19 }, (_, index) => "Report " + index),
          "Start of build log\n" + "x".repeat(16_001) + "\nEnd of build log",
        ];
        for (const [index, text] of reports.entries()) {
          yield* fs.writeFileString(
            path.join(dir, id, `${100 + index}-11111111111111111111111111111111.json`),
            JSON.stringify({ text }),
          );
        }
        const inbox = yield* makeInbox(dir);
        assert.ok(inbox);
        yield* inbox.drain();
        assert.isEmpty(prompts);
        const reply = (id: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(id);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("reply-" + id),
              threadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* orchestrator.streamDomainEventsFrom(0).pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.userMessageId === messageId &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.timeout("10 seconds"),
            );
          });
        yield* reply("first", "What was the backup checksum?");
        yield* reply("second", "Thanks");
        assert.lengthOf(prompts, 2);
        const quoted = reports.map((text) => "> " + text.split("\n").join("\n> ")).join("\n\n");
        assert.isTrue(
          prompts[0]!.includes(quoted),
          "the first reply needs every complete report in order",
        );
        assert.notInclude(prompts[1]!, "Earlier Agent Home reports");
        assert.notInclude(prompts[1]!, "87619");
      }).pipe(Effect.provide(makeLayer({ adapter, runEffectWorker: true })));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          DocumentText.layer,
          AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
        ).pipe(
          Layer.provideMerge(AdapterHarness.testLayer()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "blocks cross-machine moves while Home is bound and pauses delivery on departing threads",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const threadId = ThreadId.make("thread:home-handoff");
      const projectId = ProjectId.make("project:home-handoff");
      const dir = yield* fs.makeTempDirectoryScoped();
      const bindingId = "20000000-1111-4111-8111-111111111111";
      const outbox = path.join(dir, bindingId);
      yield* fs.makeDirectory(outbox);
      const bindingPath = path.join(dir, "binding.json");
      const baseBinding = {
        id: bindingId,
        name: "Studio",
        projectId,
        threadId,
        instanceId,
        enabled: true,
      };

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-home-handoff"),
        threadId,
        projectId,
        title: "Home",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* fs.writeFileString(bindingPath, JSON.stringify(baseBinding));
      const inbox = yield* makeInbox(dir);
      assert.ok(inbox);
      yield* inbox.drain();

      const handoff = {
        state: "departing" as const,
        handoffId: "handoff:home-1",
        environmentId: EnvironmentId.make("env:other-host"),
        label: "Other Host",
        projectId: ProjectId.make("project:other-host"),
      };
      const rejectedMove = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("move-bound-home"),
          threadId,
          expected: null,
          handoff,
        }),
      );
      assert.isTrue(Exit.isFailure(rejectedMove));

      // Disabling Home unlocks cross-machine moves.
      yield* fs.writeFileString(bindingPath, JSON.stringify({ ...baseBinding, enabled: false }));
      const disabledInbox = yield* makeInbox(dir);
      assert.ok(disabledInbox);
      yield* disabledInbox.drain();

      yield* orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("move-unbound-home"),
        threadId,
        expected: null,
        handoff,
      });

      // Re-enabling while departing refuses delivery and keeps queued mail on disk.
      const reportPath = path.join(outbox, "100-11111111111111111111111111111111.json");
      yield* fs.writeFileString(reportPath, JSON.stringify({ text: "Must stay queued" }));
      yield* fs.writeFileString(bindingPath, JSON.stringify(baseBinding));
      const retryInbox = yield* makeInbox(dir);
      assert.ok(retryInbox);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(retryInbox.drain())));
      assert.isTrue(yield* fs.exists(reportPath));
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "allows marking a report-only Home unread and reports specific drain failure causes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const threadId = ThreadId.make("thread:home-unread");
      const projectId = ProjectId.make("project:home-unread");
      const dir = yield* fs.makeTempDirectoryScoped();
      const bindingId = "30000000-1111-4111-8111-111111111111";
      const outbox = path.join(dir, bindingId);
      yield* fs.makeDirectory(outbox);
      const bindingPath = path.join(dir, "binding.json");
      const binding = {
        id: bindingId,
        name: "Studio",
        projectId,
        threadId,
        instanceId,
        enabled: true,
      };

      // Missing thread reports a specific reason.
      yield* fs.writeFileString(bindingPath, JSON.stringify(binding));
      const missingInbox = yield* makeInbox(dir);
      assert.ok(missingInbox);
      assert.equal(yield* Effect.flip(missingInbox.drain()), "Home thread not found or deleted");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-home-unread"),
        threadId,
        projectId,
        title: "Home",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const reportPath = path.join(outbox, "100-11111111111111111111111111111111.json");
      yield* fs.writeFileString(reportPath, JSON.stringify({ text: "Morning summary" }));
      yield* missingInbox.drain();

      const shellAfterReport = yield* projections.getThreadShell(threadId);
      assert.ok(shellAfterReport?.hermesHome?.deliveredAt);
      assert.isNull(shellAfterReport.latestRunCompletedAt);

      const deliveredMs = Date.parse(shellAfterReport.hermesHome.deliveredAt);
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("visit-home"),
        threadId,
        visitedAt: DateTime.formatIso(DateTime.makeUnsafe(deliveredMs + 5_000)),
      });
      yield* orchestrator.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("mark-home-unread"),
        threadId,
      });

      const shellAfterUnread = yield* projections.getThreadShell(threadId);
      assert.ok(shellAfterUnread?.lastVisitedAt);
      assert.equal(DateTime.toEpochMillis(shellAfterUnread.lastVisitedAt), deliveredMs - 1);

      // Archived thread reports a specific reason.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-home"),
        threadId,
      });
      yield* fs.writeFileString(
        path.join(outbox, "101-11111111111111111111111111111111.json"),
        JSON.stringify({ text: "Queued while archived" }),
      );
      assert.equal(yield* Effect.flip(missingInbox.drain()), "Home thread is archived");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("logs a bad project on bind and preserves Home after a local move", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const threadId = ThreadId.make("thread:home-project-move");
    const projectA = ProjectId.make("project:home-a");
    const projectB = ProjectId.make("project:home-b");
    const dir = path.join((yield* ServerConfig).stateDir, "hermes-home");
    const bindingId = "40000000-1111-4111-8111-111111111111";
    const outbox = path.join(dir, bindingId);
    yield* fs.makeDirectory(outbox, { recursive: true });
    const bindingPath = path.join(dir, "binding.json");

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-home-move"),
      threadId,
      projectId: projectA,
      title: "Home",
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    // Initial bind must match the configured project.
    yield* fs.writeFileString(
      bindingPath,
      JSON.stringify({
        id: bindingId,
        name: "Studio",
        projectId: projectB,
        threadId,
        instanceId,
        enabled: true,
      }),
    );
    const warning = yield* Deferred.make<unknown>();
    const logger = Logger.make(({ message }) => {
      if (Array.isArray(message) && String(message[0]).startsWith("Agent Home delivery paused")) {
        Deferred.doneUnsafe(warning, Exit.succeed(message[1]));
      }
    });
    const detail = yield* start.pipe(
      Effect.andThen(Deferred.await(warning)),
      Effect.provide(Logger.layer([logger])),
      Effect.scoped,
    );
    assert.deepEqual(detail, {
      slot: "hermes-home",
      reason: "Home thread project does not match binding",
    });
    assert.isUndefined((yield* projections.getThreadShell(threadId))?.hermesHome);

    // Bind against projectA, then move the thread to projectB on the same host.
    const binding = {
      id: bindingId,
      name: "Studio",
      projectId: projectA,
      threadId,
      instanceId,
      enabled: true,
    };
    yield* fs.writeFileString(bindingPath, JSON.stringify(binding));
    const inbox = yield* makeInbox(dir);
    assert.ok(inbox);
    yield* inbox.drain();

    const projection = yield* projections.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:move-project-b"),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: now,
      payload: { ...projection.thread, projectId: projectB, updatedAt: now },
    });

    // Restarted inbox still delivers to the moved thread and can still unbind it.
    const reportPath = path.join(outbox, "100-11111111111111111111111111111111.json");
    yield* fs.writeFileString(reportPath, JSON.stringify({ text: "After project move" }));
    const restartedInbox = yield* makeInbox(dir);
    assert.ok(restartedInbox);
    yield* restartedInbox.drain();
    assert.isFalse(yield* fs.exists(reportPath));

    const movedProjection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      movedProjection.messages.filter((m) => m.role === "assistant").map((m) => m.text),
      ["After project move"],
    );

    yield* fs.writeFileString(bindingPath, JSON.stringify({ ...binding, enabled: false }));
    const disableInbox = yield* makeInbox(dir);
    assert.ok(disableInbox);
    yield* disableInbox.drain();
    assert.isUndefined((yield* projections.getThreadShell(threadId))?.hermesHome);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "home-project-" }).pipe(
        Layer.provideMerge(makeLayer()),
      ),
    ),
  ),
);

it.effect(
  "preserves Home report context across scheduled tasks, fresh-run steering, interrupted redirects, and provider-thread rotation",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sessions = yield* ProviderSessionManagerV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      let serial = 0;

      const setupHome = (threadName: string) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(threadName);
          const projectId = ProjectId.make(`project:${threadName}`);
          const bindingId = `50000000-1111-4111-8111-${String(++serial).padStart(12, "0")}`;
          const homeDir = path.join(dir, threadName);
          const outbox = path.join(homeDir, bindingId);
          yield* fs.makeDirectory(outbox, { recursive: true });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadName}`),
            threadId,
            projectId,
            title: "Home",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* fs.writeFileString(
            path.join(homeDir, "binding.json"),
            JSON.stringify({
              id: bindingId,
              name: "Studio",
              projectId,
              threadId,
              instanceId,
              enabled: true,
            }),
          );
          const inbox = yield* makeInbox(homeDir);
          assert.ok(inbox);
          yield* inbox.drain();
          const deliver = (text: string) =>
            Effect.gen(function* () {
              const name = `${String(100 + ++serial).padStart(4, "0")}-11111111111111111111111111111111.json`;
              yield* fs.writeFileString(path.join(outbox, name), JSON.stringify({ text }));
              yield* inbox.drain();
            });
          return { threadId, deliver };
        });

      const readHomeReports = (threadId: ThreadId, replyMessageId: MessageId) =>
        Effect.gen(function* () {
          const proj = yield* projections.getThreadProjection(threadId);
          const reply = proj.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === replyMessageId,
          );
          assert.ok(reply);
          const boundary = contextBoundaryOrdinal(proj);
          const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
            homeReportsBefore: reply.id,
            homeContextBoundary: boundary,
          });
          return turnItems.flatMap((item) =>
            item.type === "assistant_message" ? [item.text] : [],
          );
        });

      // 1. Scheduled fresh-context run preserves pending reports; intentional fresh reset clears them.
      {
        const { threadId, deliver } = yield* setupHome("thread:home-schedule");
        yield* deliver("Scheduled-check report");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("sched-run"),
          threadId,
          messageId: MessageId.make("sched-msg"),
          text: "Cron prompt",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "system",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("sched:1"),
          freshContext: true,
        });
        const schedProj = yield* projections.getThreadProjection(threadId);
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make(`ev-${++serial}`),
          type: "run.updated",
          threadId,
          runId: schedProj.runs[0]!.id,
          occurredAt: now,
          payload: { ...schedProj.runs[0]!, status: "completed", startedAt: now, completedAt: now },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("after-sched"),
          threadId,
          messageId: MessageId.make("after-sched-msg"),
          text: "Follow up after cron",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        assert.deepEqual(yield* readHomeReports(threadId, MessageId.make("after-sched-msg")), [
          "Scheduled-check report",
        ]);
      }

      // 2. Intentional fresh reset + steering preserves reports that arrived after the reset.
      {
        const { threadId, deliver } = yield* setupHome("thread:home-fresh-steer");
        yield* deliver("Before reset");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("fresh-start-cmd"),
          threadId,
          messageId: MessageId.make("fresh-start"),
          text: "Start fresh",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
          freshContext: true,
        });
        const seeded = yield* projections.getThreadProjection(threadId);
        const fresh = seeded.runs[0]!;
        const nativeThread = seeded.providerThreads[0]!;
        const attempt = seeded.attempts[0]!;
        const node = seeded.nodes[0]!;
        const now = yield* DateTime.now;
        const apply = (
          type: OrchestrationV2DomainEvent["type"],
          payload: OrchestrationV2DomainEvent["payload"],
        ) =>
          projections.apply({
            id: EventId.make(`ev-${++serial}`),
            type,
            threadId,
            runId: fresh.id,
            occurredAt: now,
            payload,
          } as OrchestrationV2DomainEvent);

        const sessionId = ProviderSessionId.make("session:fresh-steer");
        yield* sessions.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "approval-required",
            interactionMode: "default",
          },
        });
        yield* apply("provider-thread.updated", {
          ...nativeThread,
          providerSessionId: sessionId,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "n1",
            strength: "strong",
          },
          status: "active",
          updatedAt: now,
        });
        const turnId = ProviderTurnId.make("turn:fresh-1");
        yield* apply("run.updated", { ...fresh, status: "running", startedAt: now });
        yield* apply("node.updated", {
          ...node,
          providerTurnId: turnId,
          status: "running",
          startedAt: now,
        });
        yield* apply("run-attempt.updated", {
          ...attempt,
          providerTurnId: turnId,
          status: "running",
          startedAt: now,
        });
        yield* apply("provider-turn.updated", {
          id: turnId,
          providerThreadId: nativeThread.id,
          nodeId: node.id,
          runAttemptId: attempt.id,
          nativeTurnRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "t1",
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        });

        yield* deliver("During fresh run");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("fresh-steer-cmd"),
          threadId,
          messageId: MessageId.make("fresh-steer"),
          text: "Steer the fresh run",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: fresh.id },
          createdBy: "user",
          creationSource: "web",
        });
        const steeredProj = yield* projections.getThreadProjection(threadId);
        const steeredRun = steeredProj.runs.find((r) => r.id === fresh.id)!;
        yield* apply("run.updated", {
          ...steeredRun,
          status: "completed",
          startedAt: now,
          completedAt: now,
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("after-fresh-steer-cmd"),
          threadId,
          messageId: MessageId.make("after-fresh-steer"),
          text: "What did the report say?",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        assert.deepEqual(yield* readHomeReports(threadId, MessageId.make("after-fresh-steer")), [
          "During fresh run",
        ]);
      }

      // 3. Interrupted steering redirect keeps report pending; delivered prompt consumes it even across provider-thread rotation.
      {
        const { threadId, deliver } = yield* setupHome("thread:home-steer-rotate");
        yield* deliver("Report 1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("r1-cmd"),
          threadId,
          messageId: MessageId.make("r1-msg"),
          text: "Initial reply",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        const seeded = yield* projections.getThreadProjection(threadId);
        const run1 = seeded.runs[0]!;
        const pt1 = seeded.providerThreads[0]!;
        const attempt1 = seeded.attempts[0]!;
        const node1 = seeded.nodes[0]!;
        const now = yield* DateTime.now;
        const apply = (
          type: OrchestrationV2DomainEvent["type"],
          payload: OrchestrationV2DomainEvent["payload"],
        ) =>
          projections.apply({
            id: EventId.make(`ev-${++serial}`),
            type,
            threadId,
            runId: run1.id,
            occurredAt: now,
            payload,
          } as OrchestrationV2DomainEvent);

        const sessionId = ProviderSessionId.make("session:steer-rotate");
        yield* sessions.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "approval-required",
            interactionMode: "default",
          },
        });
        yield* apply("provider-thread.updated", {
          ...pt1,
          providerSessionId: sessionId,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "n2",
            strength: "strong",
          },
          status: "active",
          updatedAt: now,
        });
        const turn1Id = ProviderTurnId.make("turn:r1-1");
        yield* apply("run.updated", { ...run1, status: "running", startedAt: now });
        yield* apply("node.updated", {
          ...node1,
          providerTurnId: turn1Id,
          status: "running",
          startedAt: now,
        });
        yield* apply("run-attempt.updated", {
          ...attempt1,
          providerTurnId: turn1Id,
          status: "running",
          startedAt: now,
        });
        yield* apply("provider-turn.updated", {
          id: turn1Id,
          providerThreadId: pt1.id,
          nodeId: node1.id,
          runAttemptId: attempt1.id,
          nativeTurnRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "t2",
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        });

        // Report 2 arrives mid-turn, then a steering restart is interrupted before delivery.
        yield* deliver("Report 2");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("r1-steer-cmd"),
          threadId,
          messageId: MessageId.make("r1-steer-msg"),
          text: "Steer interrupted",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: run1.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("r1-interrupt-cmd"),
          threadId,
          runId: run1.id,
        });

        // Check the projection query after the same bot rotates its provider thread.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("r2-cmd"),
          threadId,
          messageId: MessageId.make("r2-msg"),
          text: "Check reports",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        const rotatedProj = yield* projections.getThreadProjection(threadId);
        const run2 = rotatedProj.runs.find((r) => r.userMessageId === "r2-msg")!;
        const pt2Id = ProviderThreadId.make("provider-thread:rotated");
        yield* projections.apply({
          id: EventId.make(`ev-${++serial}`),
          type: "provider-thread.updated",
          threadId,
          runId: run2.id,
          occurredAt: now,
          payload: {
            ...pt1,
            id: pt2Id,
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "n3",
              strength: "strong",
            },
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make(`ev-${++serial}`),
          type: "run.updated",
          threadId,
          runId: run2.id,
          occurredAt: now,
          payload: { ...run2, providerThreadId: pt2Id },
        });
        assert.deepEqual(yield* readHomeReports(threadId, MessageId.make("r2-msg")), ["Report 2"]);
      }
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "reconciles multiple Agent Homes alongside legacy hermes-home, isolates broken bindings, and hot-reloads CLI changes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");

      const createThread = (id: string, project: string) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: ThreadId.make(id),
          projectId: ProjectId.make(project),
          title: id,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

      const legacyThread = ThreadId.make("thread:legacy-bot");
      const alphaThread = ThreadId.make("thread:alpha-bot");
      const betaThread = ThreadId.make("thread:beta-bot");
      const project = ProjectId.make("project:multi-bot");
      yield* createThread(legacyThread, project);
      yield* createThread(alphaThread, project);
      yield* createThread(betaThread, project);

      // Legacy Hermes Home directory alongside generic agent-homes slots.
      const legacyId = "70000000-1111-4111-8111-111111111111";
      const legacyDir = path.join(stateDir, "hermes-home");
      yield* fs.makeDirectory(path.join(legacyDir, legacyId), { recursive: true });
      yield* fs.writeFileString(
        path.join(legacyDir, "binding.json"),
        JSON.stringify({
          id: legacyId,
          name: "Studio",
          threadId: legacyThread,
          projectId: project,
          instanceId,
          enabled: true,
        }),
      );
      // Simulate an already-bound legacy thread lacking bindingId whose `home:bind:<id>` receipt already exists.
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(`home:bind:${legacyId}`),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Studio",
        action: { type: "bind" },
      });
      assert.isUndefined((yield* projections.getThreadShell(legacyThread))?.hermesHome?.bindingId);

      // Two new generic slots sharing the same provider instance and identical display name.
      const alpha = yield* bindAgentHome({
        stateDir,
        slot: "alpha",
        name: "Studio",
        threadId: alphaThread,
        projectId: project,
        instanceId,
      });
      const beta = yield* bindAgentHome({
        stateDir,
        slot: "beta",
        name: "OpenClaw",
        threadId: betaThread,
        projectId: project,
        instanceId,
      });

      // Add a broken/malformed slot that must not stall healthy bots.
      const brokenDir = path.join(stateDir, "agent-homes", "broken");
      yield* fs.makeDirectory(brokenDir, { recursive: true });
      yield* fs.writeFileString(path.join(brokenDir, "binding.json"), "{bad json");

      yield* postAgentHomeReport({
        homeDir: legacyDir,
        channel: legacyThread,
        text: "Legacy mail",
      });
      yield* postAgentHomeReport({
        homeDir: alpha.directory,
        channel: alphaThread,
        text: "Alpha mail",
      });
      yield* postAgentHomeReport({
        homeDir: beta.directory,
        channel: betaThread,
        text: "Beta mail",
      });

      const listed = yield* listAgentHomes(stateDir);
      assert.equal(listed.length, 4);
      const reconciler = yield* makeReconciler(stateDir);
      yield* reconciler.tick();

      // Legacy Home was adopted with bindingId and received its mail without duplicates.
      assert.equal(
        (yield* projections.getThreadShell(legacyThread))?.hermesHome?.bindingId,
        legacyId,
      );
      assert.equal(
        (yield* projections.getThreadShell(alphaThread))?.hermesHome?.bindingId,
        alpha.binding.id,
      );
      assert.equal(
        (yield* projections.getThreadShell(betaThread))?.hermesHome?.bindingId,
        beta.binding.id,
      );
      assert.deepEqual(
        (yield* projections.getThreadProjection(legacyThread)).messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text),
        ["Legacy mail"],
      );
      assert.deepEqual(
        (yield* projections.getThreadProjection(alphaThread)).messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text),
        ["Alpha mail"],
      );
      assert.deepEqual(
        (yield* projections.getThreadProjection(betaThread)).messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text),
        ["Beta mail"],
      );

      // Hot-disable alpha without restarting; beta stays active and legacy stays active.
      yield* disableAgentHome({ stateDir, slot: "alpha" });
      yield* reconciler.tick();
      assert.isUndefined((yield* projections.getThreadShell(alphaThread))?.hermesHome);
      assert.ok((yield* projections.getThreadShell(betaThread))?.hermesHome);
      assert.ok((yield* projections.getThreadShell(legacyThread))?.hermesHome);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "isolates retired bindings from newly rebound Homes and scopes report context by bindingId",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");

      const threadId = ThreadId.make("thread:rebind-iso");
      const projectId = ProjectId.make("project:rebind-iso");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-rebind-iso"),
        threadId,
        projectId,
        title: "Home",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const first = yield* bindAgentHome({
        stateDir,
        slot: "first",
        name: "First Bot",
        threadId,
        projectId,
        instanceId,
      });
      yield* postAgentHomeReport({
        homeDir: first.directory,
        channel: threadId,
        text: "Old bot report",
      });
      const reconciler = yield* makeReconciler(stateDir);
      yield* reconciler.tick();

      // Disable first binding and rebind the same thread to a fresh slot with a new UUID.
      yield* disableAgentHome({ stateDir, slot: "first" });
      yield* reconciler.tick();
      assert.isUndefined((yield* projections.getThreadShell(threadId))?.hermesHome);

      const second = yield* bindAgentHome({
        stateDir,
        slot: "second",
        name: "Second Bot",
        threadId,
        projectId,
        instanceId,
      });
      yield* postAgentHomeReport({
        homeDir: second.directory,
        channel: threadId,
        text: "New bot report",
      });
      yield* reconciler.tick();

      assert.equal(
        (yield* projections.getThreadShell(threadId))?.hermesHome?.bindingId,
        second.binding.id,
      );

      // Stale delivery or unbind from the retired binding is rejected.
      const staleDelivery = yield* Effect.result(
        orchestrator.dispatch({
          type: "agent.home",
          bindingId: first.binding.id,
          commandId: CommandId.make(`home:report:${first.binding.id}:late`),
          threadId,
          projectId,
          instanceId,
          name: "First Bot",
          action: { type: "deliver", text: "Late stale report" },
        }),
      );
      assert.isTrue(staleDelivery._tag === "Failure");

      // Next user reply sees only the active binding's reports, not the retired binding's reports.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("rebind-reply-cmd"),
        threadId,
        messageId: MessageId.make("rebind-reply"),
        text: "What's new?",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const transcript = yield* projections.getThreadProjection(threadId);
      const replyItem = transcript.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "rebind-reply",
      )!;
      const scopedReports = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        homeReportsBefore: replyItem.id,
        homeReportBindingId: second.binding.id,
      });
      assert.deepEqual(
        scopedReports.turnItems.flatMap((item) =>
          item.type === "assistant_message" ? [item.text] : [],
        ),
        ["New bot report"],
      );
    }).pipe(Effect.provide(makeLayer())),
);

it.live(
  "delivers proactive reports from openclaw-p3/post.mjs and routes replies through openclaw-p3/acp-bridge.mjs over real ACP stdio",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const tmpDir = yield* fs.makeTempDirectoryScoped();
      const stateDir = path.join(tmpDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");

      const repoRoot = path.resolve(import.meta.dirname, "../../../..");
      const bridgePath = path.join(repoRoot, "integrations/openclaw-p3/acp-bridge.mjs");
      const postPath = path.join(repoRoot, "integrations/openclaw-p3/post.mjs");
      const callsLog = path.join(tmpDir, "openclaw-calls.jsonl");
      const mockBin = path.join(tmpDir, "mock-openclaw.mjs");

      yield* fs.writeFileString(
        mockBin,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ argv: process.argv.slice(2), prompt }) + "\\n");
process.stdout.write("OpenClaw reply: " + (prompt.includes("99421") ? "saw checksum 99421" : "steady"));
`,
      );
      yield* fs.chmod(mockBin, 0o755);

      const bot = ProviderInstanceId.make("openclaw-e2e");
      const adapter = yield* makeAcpRegistryAdapter({
        instanceId: bot,
        settings: yield* decodeAcpSettings({
          source: "local",
          commandPath: process.execPath,
          commandArgs: [
            bridgePath,
            "--bin",
            mockBin,
            "--agent",
            "ops",
            "--session-key",
            "agent:ops:home",
          ],
        }),
        selfInvocation: yield* resolveSelfInvocation(),
        environment: {},
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:openclaw-home");
        const projectId = ProjectId.make("project:openclaw-home");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-openclaw"),
          threadId,
          projectId,
          title: "OpenClaw",
          modelSelection: { instanceId: bot, model: "default" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const bound = yield* bindAgentHome({
          stateDir,
          slot: "openclaw",
          name: "OpenClaw",
          threadId,
          projectId,
          instanceId: bot,
        });

        // Queue a proactive report using the standalone OpenClaw mailbox script.
        const postProc = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [postPath, "Deploy finished; checksum 99421"], {
            env: {
              ...process.env,
              P3_HOME_DIR: bound.directory,
              P3_HOME_CHANNEL: threadId,
            },
          }),
        );
        const postExit = yield* postProc.exitCode;
        assert.equal(postExit, 0);

        const reconciler = yield* makeReconciler(stateDir);
        yield* reconciler.tick();

        // Proactive ingest must not invoke OpenClaw.
        assert.isFalse(yield* fs.exists(callsLog));

        const reply = (id: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(id);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`openclaw-reply-${id}`),
              threadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            const done = yield* orchestrator.streamDomainEventsFrom(0).pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.userMessageId === messageId &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.timeout("15 seconds"),
            );
            assert.equal(
              done._tag === "Some" && done.value.type === "run.updated"
                ? done.value.payload.status
                : null,
              "completed",
            );
          });

        yield* reply("oc-1", "Confirm the deploy checksum?");
        yield* reply("oc-2", "Thanks");

        const rawLog = yield* fs.readFileString(callsLog);
        const calls = rawLog
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { argv: string[]; prompt: string });
        assert.lengthOf(calls, 2);
        assert.deepEqual(calls[0]!.argv, [
          "agent",
          "--agent",
          "ops",
          "--session-key",
          "agent:ops:home",
          "--message-file",
          "-",
        ]);
        assert.include(calls[0]!.prompt, "Earlier Agent Home reports");
        assert.include(calls[0]!.prompt, "checksum 99421");
        assert.notInclude(calls[1]!.prompt, "Earlier Agent Home reports");

        const projection = yield* projections.getThreadProjection(threadId);
        const assistantTexts = projection.messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text);
        assert.deepEqual(assistantTexts, [
          "Deploy finished; checksum 99421",
          "OpenClaw reply: saw checksum 99421",
          "OpenClaw reply: steady",
        ]);
      }).pipe(Effect.provide(makeLayer({ adapter, runEffectWorker: true })));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          DocumentText.layer,
          AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
        ).pipe(
          Layer.provideMerge(AdapterHarness.testLayer()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
