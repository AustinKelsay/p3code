import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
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
  TurnItemId,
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
import * as Fiber from "effect/Fiber";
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
  withStateDirLock,
} from "./AgentHomeStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
            "--state-file",
            path.join(stateDir, "openclaw-acp-sessions.json"),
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
              P3_HOME_BINDING: bound.binding.id,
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

it.live(
  "survives stray files in agent-homes, adopts moved legacy Hermes Homes, retires moved-away slots via tombstone, and serializes concurrent binds",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");

      const projectA = ProjectId.make("project:upgrade-a");
      const projectB = ProjectId.make("project:upgrade-b");
      const legacyThread = ThreadId.make("thread:legacy-moved");
      const slotThread = ThreadId.make("thread:slot-retired");
      const raceThread = ThreadId.make("thread:race-bind");

      for (const id of [legacyThread, slotThread, raceThread]) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: projectA,
          title: id,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      }

      // 1. Pre-upgrade legacy Hermes Home bound to projectA, then moved locally to projectB.
      const legacyId = "80000000-1111-4111-8111-111111111111";
      const legacyDir = path.join(stateDir, "hermes-home");
      yield* fs.makeDirectory(path.join(legacyDir, legacyId), { recursive: true });
      yield* fs.writeFileString(
        path.join(legacyDir, "binding.json"),
        JSON.stringify({
          id: legacyId,
          name: "Legacy Studio",
          threadId: legacyThread,
          projectId: projectA,
          instanceId,
          enabled: true,
        }),
      );
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(`home:bind:${legacyId}`),
        threadId: legacyThread,
        projectId: projectA,
        instanceId,
        name: "Legacy Studio",
        action: { type: "bind" },
      });
      const movedProj = yield* projections.getThreadProjection(legacyThread);
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:legacy-move-project-b"),
        type: "thread.metadata-updated",
        threadId: legacyThread,
        occurredAt: now,
        payload: { ...movedProj.thread, projectId: projectB, updatedAt: now },
      });
      yield* postAgentHomeReport({
        homeDir: legacyDir,
        channel: legacyThread,
        text: "Report after local project move",
      });

      // 2. Stray regular file (like .DS_Store) inside agent-homes/ must never break discovery.
      yield* fs.makeDirectory(path.join(stateDir, "agent-homes"), { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "agent-homes", ".DS_Store"), "finder-meta");

      // 3. Bind slot, reconcile, disable while P3 is stopped, and move slot dir away to backup.
      const bound = yield* bindAgentHome({
        stateDir,
        slot: "studio",
        name: "Studio Bot",
        threadId: slotThread,
        projectId: projectA,
        instanceId,
      });
      const reconciler = yield* makeReconciler(stateDir);
      yield* reconciler.tick();

      // Legacy moved thread adopted cleanly with slot + bindingId and received its queued report.
      const legacyShell = yield* projections.getThreadShell(legacyThread);
      assert.equal(legacyShell?.hermesHome?.bindingId, legacyId);
      assert.equal(legacyShell?.hermesHome?.slot, "hermes-home");
      assert.deepEqual(
        (yield* projections.getThreadProjection(legacyThread)).messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text),
        ["Report after local project move"],
      );

      // Mismatched --binding UUID refuses to disable the wrong slot.
      const wrongDisable = yield* Effect.result(
        disableAgentHome({
          stateDir,
          slot: "studio",
          bindingId: "99999999-1111-4111-8111-111111111111",
        }),
      );
      assert.isTrue(wrongDisable._tag === "Failure");

      // Disable with matching UUID, then move the disabled slot directory away before P3 reconciles.
      yield* disableAgentHome({ stateDir, slot: "studio", bindingId: bound.binding.id });
      yield* fs.rename(bound.directory, path.join(stateDir, "studio-backup"));
      yield* reconciler.tick();
      assert.isUndefined((yield* projections.getThreadShell(slotThread))?.hermesHome);

      // 4. Concurrent binds to the same thread across two slots: exactly one succeeds.
      const [r1, r2] = yield* Effect.all(
        [
          Effect.result(
            bindAgentHome({
              stateDir,
              slot: "race-a",
              name: "Race A",
              threadId: raceThread,
              projectId: projectA,
              instanceId,
            }),
          ),
          Effect.result(
            bindAgentHome({
              stateDir,
              slot: "race-b",
              name: "Race B",
              threadId: raceThread,
              projectId: projectA,
              instanceId,
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const successes = [r1, r2].filter((outcome) => outcome._tag === "Success");
      assert.equal(successes.length, 1);

      // 5. Reconciler bounds each tick's batch and stops draining immediately if disabled mid-backlog.
      const winner = successes[0]!._tag === "Success" ? successes[0]!.success : null;
      assert.ok(winner);
      for (let i = 0; i < 30; i += 1) {
        yield* postAgentHomeReport({
          homeDir: winner.directory,
          channel: raceThread,
          text: `Batch report ${i}`,
        });
      }
      yield* reconciler.tick();
      // First tick delivers at most 25 reports, leaving 5 queued for subsequent ticks.
      const afterBatch = (yield* projections.getThreadProjection(raceThread)).messages.filter(
        (m) => m.role === "assistant",
      );
      assert.equal(afterBatch.length, 25);
      // Disabling before the next tick keeps the remaining 5 reports untouched on disk.
      yield* disableAgentHome({ stateDir, slot: winner.slot, bindingId: winner.binding.id });
      yield* reconciler.tick();
      assert.isUndefined((yield* projections.getThreadShell(raceThread))?.hermesHome);
      const remainingFiles = (yield* fs.readDirectory(winner.outbox)).filter((entry) =>
        entry.endsWith(".json"),
      );
      assert.equal(remainingFiles.length, 5);
    }).pipe(Effect.provide(makeLayer())),
);

it.live(
  "isolates OpenClaw ACP bridge sessions across processes, rejects unknown resumes, and kills SIGTERM-ignoring descendants",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped();
      const repoRoot = path.resolve(import.meta.dirname, "../../../..");
      const bridgePath = path.join(repoRoot, "integrations/openclaw-p3/acp-bridge.mjs");
      const stateFile = path.join(tmpDir, "acp-sessions.json");
      const corruptStateFile = path.join(tmpDir, "corrupt-acp-sessions.json");
      yield* fs.writeFileString(corruptStateFile, "{truncated-json");
      const cancelPidFile = path.join(tmpDir, "cancel-grandchild.pid");
      const drainPidFile = path.join(tmpDir, "drain-grandchild.pid");
      const detachedPidFile = path.join(tmpDir, "detached-grandchild.pid");

      const leakyBin = path.join(tmpDir, "leaky-openclaw.mjs");
      yield* fs.writeFileString(
        leakyBin,
        `#!${process.execPath}
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");
const spawnStubbornGrandchild = (pidFile, stdio) => {
  const grandchild = NodeChildProcess.spawn(
    ${JSON.stringify(process.execPath)},
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 30000);"],
    { stdio },
  );
  NodeFS.writeFileSync(pidFile, String(grandchild.pid));
};
if (prompt.includes("LEAK_CANCEL")) {
  // Wrapper exits on SIGTERM while grandchild ignores SIGTERM and holds stdout open.
  process.on("SIGTERM", () => process.exit(0));
  spawnStubbornGrandchild(${JSON.stringify(cancelPidFile)}, ["ignore", 1, 2]);
  process.stdout.write("starting slow turn");
  setInterval(() => {}, 30000);
} else if (prompt.includes("LEAK_DRAIN")) {
  // Wrapper exits 0 while stubborn grandchild holds stdout open past drain timeout.
  spawnStubbornGrandchild(${JSON.stringify(drainPidFile)}, ["ignore", 1, 2]);
  process.stdout.write("done-with-leak");
  process.exit(0);
} else if (prompt.includes("LEAK_DETACHED")) {
  // Wrapper exits 0 with independent stdio grandchild so close fires immediately.
  spawnStubbornGrandchild(${JSON.stringify(detachedPidFile)}, ["ignore", "ignore", "ignore"]);
  process.stdout.write("done-detached");
  process.exit(0);
} else {
  process.stdout.write("args=" + process.argv.slice(2).join(" "));
}
`,
      );
      yield* fs.chmod(leakyBin, 0o755);

      const runInteractivePromise = async (
        extraArgs: ReadonlyArray<string>,
        script: (ctx: {
          send: (msg: unknown) => void;
          waitForId: (id: string) => Promise<Record<string, unknown>>;
          waitForText: (needle: string) => Promise<void>;
        }) => Promise<void>,
      ) => {
        const cp = await import("node:child_process");
        const readline = await import("node:readline");
        const child = cp.spawn(
          process.execPath,
          [
            bridgePath,
            "--bin",
            leakyBin,
            "--state-file",
            stateFile,
            "--cancel-grace-ms",
            "200",
            ...extraArgs,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        const lines: Array<Record<string, unknown>> = [];
        const idWaiters = new Map<string, (msg: Record<string, unknown>) => void>();
        const textWaiters: Array<{ needle: string; resolve: () => void }> = [];
        const rl = readline.createInterface({ input: child.stdout });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          lines.push(parsed);
          if (typeof parsed.id === "string" && idWaiters.has(parsed.id)) {
            const resolve = idWaiters.get(parsed.id)!;
            idWaiters.delete(parsed.id);
            resolve(parsed);
          }
          for (let i = textWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = textWaiters[i]!;
            if (line.includes(waiter.needle)) {
              textWaiters.splice(i, 1);
              waiter.resolve();
            }
          }
        });
        const send = (msg: unknown) => {
          child.stdin.write(`${JSON.stringify(msg)}\n`);
        };
        const waitForId = (id: string) => {
          const existing = lines.find((entry) => entry.id === id);
          if (existing) return Promise.resolve(existing);
          return new Promise<Record<string, unknown>>((resolve) => {
            idWaiters.set(id, resolve);
          });
        };
        const waitForText = (needle: string) => {
          if (lines.some((entry) => JSON.stringify(entry).includes(needle))) {
            return Promise.resolve();
          }
          return new Promise<void>((resolve) => {
            textWaiters.push({ needle, resolve });
          });
        };
        try {
          await script({ send, waitForId, waitForText });
        } finally {
          child.stdin.end();
          child.kill("SIGTERM");
        }
      };

      const runInteractive = (
        extraArgs: ReadonlyArray<string>,
        script: (ctx: {
          send: (msg: unknown) => void;
          waitForId: (id: string) => Promise<Record<string, unknown>>;
          waitForText: (needle: string) => Promise<void>;
        }) => Promise<void>,
      ) =>
        Effect.promise(() => runInteractivePromise(extraArgs, script)).pipe(
          Effect.timeout("15 seconds"),
        );

      // 1. Default mode: distinct sessions, rejects unknown/malformed resume IDs, kills SIGTERM-ignoring grandchildren.
      yield* runInteractive(["--agent", "ops"], async ({ send, waitForId, waitForText }) => {
        send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: 1 } });
        const initRes = await waitForId("init");
        const caps = (initRes.result as { agentCapabilities?: Record<string, unknown> })
          .agentCapabilities;
        assert.isUndefined(caps?.loadSession);
        assert.deepEqual(caps?.sessionCapabilities, { resume: {}, delete: {} });

        // Reject invented UUID and all-hyphen malformed IDs.
        send({
          jsonrpc: "2.0",
          id: "bad-unknown",
          method: "session/resume",
          params: {
            sessionId: "openclaw-11111111-2222-4333-8444-555555555555",
            cwd: tmpDir,
          },
        });
        assert.ok((await waitForId("bad-unknown")).error);
        send({
          jsonrpc: "2.0",
          id: "bad-hyphens",
          method: "session/resume",
          params: { sessionId: "openclaw------------------------------------", cwd: tmpDir },
        });
        assert.ok((await waitForId("bad-hyphens")).error);

        send({ jsonrpc: "2.0", id: "s1", method: "session/new", params: { cwd: tmpDir } });
        send({ jsonrpc: "2.0", id: "s2", method: "session/new", params: { cwd: tmpDir } });
        const r1 = (await waitForId("s1")).result as { sessionId: string };
        const r2 = (await waitForId("s2")).result as { sessionId: string };
        assert.notEqual(r1.sessionId, r2.sessionId);

        send({
          jsonrpc: "2.0",
          id: "resume",
          method: "session/resume",
          params: { sessionId: r1.sessionId, cwd: tmpDir },
        });
        assert.deepEqual((await waitForId("resume")).result, {});

        const waitDead = async (pidFile: string) => {
          const fsSync = await import("node:fs");
          const pid = Number(fsSync.readFileSync(pidFile, "utf8").trim());
          await expect.poll(() => isPidAlive(pid), { timeout: 3000, interval: 40 }).toBe(false);
        };

        send({
          jsonrpc: "2.0",
          id: "slow",
          method: "session/prompt",
          params: { sessionId: r1.sessionId, prompt: [{ type: "text", text: "LEAK_CANCEL" }] },
        });
        await waitForText("starting slow turn");
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: r1.sessionId } });
        assert.deepEqual((await waitForId("slow")).result, { stopReason: "cancelled" });
        await waitDead(cancelPidFile);

        // Exit-drain timeout AND normal close path must both terminate stubborn grandchildren.
        send({
          jsonrpc: "2.0",
          id: "drain",
          method: "session/prompt",
          params: { sessionId: r1.sessionId, prompt: [{ type: "text", text: "LEAK_DRAIN" }] },
        });
        assert.deepEqual((await waitForId("drain")).result, { stopReason: "end_turn" });
        await waitDead(drainPidFile);

        send({
          jsonrpc: "2.0",
          id: "detached",
          method: "session/prompt",
          params: { sessionId: r1.sessionId, prompt: [{ type: "text", text: "LEAK_DETACHED" }] },
        });
        assert.deepEqual((await waitForId("detached")).result, { stopReason: "end_turn" });
        await waitDead(detachedPidFile);

        // Next prompt on the same session succeeds cleanly once prior descendants have exited.
        send({
          jsonrpc: "2.0",
          id: "after",
          method: "session/prompt",
          params: { sessionId: r1.sessionId, prompt: [{ type: "text", text: "ping" }] },
        });
        assert.deepEqual((await waitForId("after")).result, { stopReason: "end_turn" });
      });

      const cancelGrandchildPid = Number((yield* fs.readFileString(cancelPidFile)).trim());
      const drainGrandchildPid = Number((yield* fs.readFileString(drainPidFile)).trim());
      const detachedGrandchildPid = Number((yield* fs.readFileString(detachedPidFile)).trim());
      assert.isFalse(isPidAlive(cancelGrandchildPid));
      assert.isFalse(isPidAlive(drainGrandchildPid));
      assert.isFalse(isPidAlive(detachedGrandchildPid));

      // 2. Provider discovery probe (`t3-code-provider-test`) must NOT claim fixed-key ownership.
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "home"],
        async ({ send, waitForId }) => {
          send({
            jsonrpc: "2.0",
            id: "probe-init",
            method: "initialize",
            params: {
              protocolVersion: 1,
              clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
            },
          });
          assert.ok((await waitForId("probe-init")).result);
          send({ jsonrpc: "2.0", id: "probe-new", method: "session/new", params: { cwd: tmpDir } });
          const probeSession = ((await waitForId("probe-new")).result as { sessionId: string })
            .sessionId;
          assert.include(probeSession, "openclaw-ephemeral-");
          send({
            jsonrpc: "2.0",
            id: "probe-del",
            method: "session/delete",
            params: { sessionId: probeSession },
          });
          assert.deepEqual((await waitForId("probe-del")).result, {});
        },
      );

      // 3. Fixed --session-key canonicalizes bare ("home") vs scoped ("agent:ops:home") keys
      // across separate bridge processes while letting the owning session reopen via session/resume.
      let fixedOwnerSessionId = "";
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "home"],
        async ({ send, waitForId }) => {
          send({ jsonrpc: "2.0", id: "s1", method: "session/new", params: { cwd: tmpDir } });
          fixedOwnerSessionId = ((await waitForId("s1")).result as { sessionId: string }).sessionId;
          assert.match(fixedOwnerSessionId, /^openclaw-[0-9a-f-]{36}$/i);
          send({ jsonrpc: "2.0", id: "s2", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("s2")).error);
        },
      );

      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:home"],
        async ({ send, waitForId }) => {
          // Canonicalized key matches "home" -> second bridge process must reject session/new.
          send({ jsonrpc: "2.0", id: "other-new", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("other-new")).error);
          // Reopening the owning session ID across restarts succeeds.
          send({
            jsonrpc: "2.0",
            id: "owner-resume",
            method: "session/resume",
            params: { sessionId: fixedOwnerSessionId, cwd: tmpDir },
          });
          assert.deepEqual((await waitForId("owner-resume")).result, {});
        },
      );

      // 4. Corrupt or structurally inconsistent registries fail closed without overwriting.
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", corruptStateFile],
        async ({ send, waitForId }) => {
          send({
            jsonrpc: "2.0",
            id: "corrupt-new",
            method: "session/new",
            params: { cwd: tmpDir },
          });
          assert.ok((await waitForId("corrupt-new")).error);
        },
      );
      assert.equal(yield* fs.readFileString(corruptStateFile), "{truncated-json");

      const nullOwnerStateFile = path.join(tmpDir, "null-owner-acp-sessions.json");
      const nullOwnerRaw = JSON.stringify({
        version: 1,
        sessions: {
          "openclaw-11111111-1111-4111-8111-111111111111": {
            cwd: tmpDir,
            createdAt: 1,
            fixedKey: "agent:ops:home",
          },
        },
        fixedKeys: { "agent:ops:home": null },
      });
      yield* fs.writeFileString(nullOwnerStateFile, nullOwnerRaw);
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", nullOwnerStateFile],
        async ({ send, waitForId }) => {
          send({ jsonrpc: "2.0", id: "bad-null", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("bad-null")).error);
        },
      );
      assert.equal(yield* fs.readFileString(nullOwnerStateFile), nullOwnerRaw);

      // 5. Upgrading a bare-key registry: an unrelated --agent does NOT hijack it, and explicit
      // resume by the original owner migrates it cleanly.
      const upgradeStateFile = path.join(tmpDir, "upgrade-bare-acp-sessions.json");
      const legacyOwnerId = "openclaw-22222222-2222-4222-8222-222222222222";
      yield* fs.writeFileString(
        upgradeStateFile,
        JSON.stringify({
          version: 1,
          sessions: {
            [legacyOwnerId]: { cwd: tmpDir, createdAt: 1, fixedKey: "home" },
          },
          fixedKeys: { home: legacyOwnerId },
        }),
      );
      yield* runInteractive(
        ["--agent", "other", "--state-file", upgradeStateFile],
        async ({ send, waitForId }) => {
          send({ jsonrpc: "2.0", id: "other-ord", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("other-ord")).result);
        },
      );
      const afterUnrelated = JSON.parse(yield* fs.readFileString(upgradeStateFile)) as {
        fixedKeys: Record<string, string>;
      };
      assert.deepEqual(afterUnrelated.fixedKeys, { home: legacyOwnerId });
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "home", "--state-file", upgradeStateFile],
        async ({ send, waitForId }) => {
          send({ jsonrpc: "2.0", id: "dup-new", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("dup-new")).error);
          send({
            jsonrpc: "2.0",
            id: "orig-resume",
            method: "session/resume",
            params: { sessionId: legacyOwnerId, cwd: tmpDir },
          });
          assert.deepEqual((await waitForId("orig-resume")).result, {});
        },
      );
      const migrated = JSON.parse(yield* fs.readFileString(upgradeStateFile)) as {
        fixedKeys: Record<string, string>;
      };
      assert.deepEqual(migrated.fixedKeys, { "agent:ops:home": legacyOwnerId });

      // 6. Preserve "global" selector verbatim (without blocking distinct "agent:ops:global"),
      // allow prototype-property keys like "constructor"/"__proto__", and reject bare keys without --agent.
      const selectorStateFile = path.join(tmpDir, "selector-acp-sessions.json");
      yield* runInteractive(
        ["--session-key", "global", "--state-file", selectorStateFile],
        async ({ send, waitForId, waitForText }) => {
          send({ jsonrpc: "2.0", id: "g-new", method: "session/new", params: { cwd: tmpDir } });
          const gSession = ((await waitForId("g-new")).result as { sessionId: string }).sessionId;
          send({
            jsonrpc: "2.0",
            id: "g-prompt",
            method: "session/prompt",
            params: { sessionId: gSession, prompt: [{ type: "text", text: "hi" }] },
          });
          await waitForText("--session-key global");
          assert.deepEqual((await waitForId("g-prompt")).result, { stopReason: "end_turn" });
        },
      );
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:global", "--state-file", selectorStateFile],
        async ({ send, waitForId }) => {
          // Canonical "global" is NOT an unresolved bare key, so agent:ops:global must succeed.
          send({ jsonrpc: "2.0", id: "ops-g-new", method: "session/new", params: { cwd: tmpDir } });
          assert.ok((await waitForId("ops-g-new")).result);
        },
      );
      for (const protoKey of ["constructor", "__proto__"]) {
        yield* runInteractive(
          ["--agent", "ops", "--session-key", protoKey, "--state-file", selectorStateFile],
          async ({ send, waitForId }) => {
            send({
              jsonrpc: "2.0",
              id: `proto-${protoKey}`,
              method: "session/new",
              params: { cwd: tmpDir },
            });
            assert.ok((await waitForId(`proto-${protoKey}`)).result);
          },
        );
      }
      yield* runInteractive(
        ["--session-key", "home", "--state-file", selectorStateFile],
        async ({ send, waitForId }) => {
          send({
            jsonrpc: "2.0",
            id: "bare-no-agent",
            method: "session/new",
            params: { cwd: tmpDir },
          });
          assert.ok((await waitForId("bare-no-agent")).error);
        },
      );

      // 8. Same-bridge session/delete during an active prompt kills/reaps cleanly and returns {},
      // and ordinary cancellation flushes the on-disk lease so another bridge can immediately delete.
      const cancelLeaseStateFile = path.join(tmpDir, "cancel-lease-acp-sessions.json");
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", cancelLeaseStateFile],
        async ({ send, waitForId, waitForText }) => {
          send({ jsonrpc: "2.0", id: "c-new", method: "session/new", params: { cwd: tmpDir } });
          const sid = ((await waitForId("c-new")).result as { sessionId: string }).sessionId;
          send({
            jsonrpc: "2.0",
            id: "c-slow",
            method: "session/prompt",
            params: { sessionId: sid, prompt: [{ type: "text", text: "LEAK_CANCEL" }] },
          });
          await waitForText("starting slow turn");
          // Duplicate same-batch deletes from the owning bridge while active must share the
          // pending deletion promise, reject a follow-up prompt with -32602, and both succeed.
          send({
            jsonrpc: "2.0",
            id: "c-del",
            method: "session/delete",
            params: { sessionId: sid },
          });
          send({
            jsonrpc: "2.0",
            id: "c-del-dup",
            method: "session/delete",
            params: { sessionId: sid },
          });
          send({
            jsonrpc: "2.0",
            id: "c-after-del",
            method: "session/prompt",
            params: { sessionId: sid, prompt: [{ type: "text", text: "ping" }] },
          });
          assert.deepEqual((await waitForId("c-slow")).result, { stopReason: "cancelled" });
          const afterDelErr = (await waitForId("c-after-del")).error as { code?: number };
          assert.equal(afterDelErr?.code, -32602);
          assert.deepEqual((await waitForId("c-del")).result, {});
          assert.deepEqual((await waitForId("c-del-dup")).result, {});

          // Legacy live lease without leaseId must survive a registry write+read round-trip cleanly.
          const legacyLeaseFile = path.join(tmpDir, "legacy-lease-acp-sessions.json");
          const legacyLeaseSession = "openclaw-33333333-3333-4333-8333-333333333333";
          const fsSyncLegacy = await import("node:fs");
          fsSyncLegacy.writeFileSync(
            legacyLeaseFile,
            JSON.stringify({
              version: 1,
              sessions: {
                [legacyLeaseSession]: {
                  cwd: tmpDir,
                  createdAt: 1,
                  fixedKey: "agent:ops:legacy-live",
                },
              },
              fixedKeys: { "agent:ops:legacy-live": legacyLeaseSession },
              activePrompts: {
                "agent:ops:legacy-live": {
                  sessionId: legacyLeaseSession,
                  pid: process.pid,
                  childPid: null,
                  startedAt: 1,
                },
              },
            }),
          );
          await runInteractivePromise(
            ["--agent", "ops", "--state-file", legacyLeaseFile],
            async (other) => {
              other.send({
                jsonrpc: "2.0",
                id: "ll-new1",
                method: "session/new",
                params: { cwd: tmpDir },
              });
              assert.ok((await other.waitForId("ll-new1")).result);
              other.send({
                jsonrpc: "2.0",
                id: "ll-new2",
                method: "session/new",
                params: { cwd: tmpDir },
              });
              assert.ok((await other.waitForId("ll-new2")).result);
            },
          );

          // Create another session, cancel its prompt normally, and verify a second bridge can delete it
          // while this bridge stays alive (proving the on-disk lease was flushed).
          send({ jsonrpc: "2.0", id: "c-new2", method: "session/new", params: { cwd: tmpDir } });
          const sid2 = ((await waitForId("c-new2")).result as { sessionId: string }).sessionId;
          send({
            jsonrpc: "2.0",
            id: "c-slow2",
            method: "session/prompt",
            params: { sessionId: sid2, prompt: [{ type: "text", text: "LEAK_CANCEL" }] },
          });
          await waitForText("starting slow turn");
          send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid2 } });
          assert.deepEqual((await waitForId("c-slow2")).result, { stopReason: "cancelled" });
          const fsSync = await import("node:fs");
          const pid = Number(fsSync.readFileSync(cancelPidFile, "utf8").trim());
          await expect.poll(() => isPidAlive(pid), { timeout: 3000, interval: 40 }).toBe(false);

          await expect
            .poll(
              () => {
                const reg = JSON.parse(fsSync.readFileSync(cancelLeaseStateFile, "utf8")) as {
                  activePrompts?: Record<string, unknown>;
                };
                return Object.keys(reg.activePrompts || {}).length;
              },
              { timeout: 3000, interval: 40 },
            )
            .toBe(0);

          await runInteractivePromise(
            [
              "--agent",
              "ops",
              "--session-key",
              "agent:ops:home",
              "--state-file",
              cancelLeaseStateFile,
            ],
            async (other) => {
              other.send({
                jsonrpc: "2.0",
                id: "other-del",
                method: "session/delete",
                params: { sessionId: sid2 },
              });
              assert.deepEqual((await other.waitForId("other-del")).result, {});
            },
          );
        },
      );

      // 7. Cross-process session/delete revokes cached ownership in an already-running bridge.
      const deleteStateFile = path.join(tmpDir, "delete-revoke-acp-sessions.json");
      yield* runInteractive(
        ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", deleteStateFile],
        async ({ send, waitForId }) => {
          send({ jsonrpc: "2.0", id: "a-new", method: "session/new", params: { cwd: tmpDir } });
          const s1 = ((await waitForId("a-new")).result as { sessionId: string }).sessionId;

          await runInteractivePromise(
            ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", deleteStateFile],
            async (mgmt) => {
              mgmt.send({
                jsonrpc: "2.0",
                id: "m-init",
                method: "initialize",
                params: {
                  protocolVersion: 1,
                  clientInfo: { name: "t3-code-session-manager", version: "0.0.0" },
                },
              });
              assert.ok((await mgmt.waitForId("m-init")).result);
              mgmt.send({
                jsonrpc: "2.0",
                id: "m-del",
                method: "session/delete",
                params: { sessionId: s1 },
              });
              assert.deepEqual((await mgmt.waitForId("m-del")).result, {});
            },
          );
          await runInteractivePromise(
            ["--agent", "ops", "--session-key", "agent:ops:home", "--state-file", deleteStateFile],
            async (nextOwner) => {
              nextOwner.send({
                jsonrpc: "2.0",
                id: "b-new",
                method: "session/new",
                params: { cwd: tmpDir },
              });
              const s2 = ((await nextOwner.waitForId("b-new")).result as { sessionId: string })
                .sessionId;
              assert.notEqual(s2, s1);
              nextOwner.send({
                jsonrpc: "2.0",
                id: "b-prompt",
                method: "session/prompt",
                params: { sessionId: s2, prompt: [{ type: "text", text: "owner-b" }] },
              });
              assert.deepEqual((await nextOwner.waitForId("b-prompt")).result, {
                stopReason: "end_turn",
              });
            },
          );

          // Bridge A still has S1 cached, but prompting S1 must now fail before spawning OpenClaw.
          send({
            jsonrpc: "2.0",
            id: "a-stale-prompt",
            method: "session/prompt",
            params: { sessionId: s1, prompt: [{ type: "text", text: "stale-owner-a" }] },
          });
          assert.ok((await waitForId("a-stale-prompt")).error);
        },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "excludes Home reports from all handoff readers, verifies legacy ownership receipts, blocks retired producer bindings, and keeps stale lock recovery ownership-safe",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");

      const project = ProjectId.make("project:r2-security");
      const importedThread = ThreadId.make("thread:r2-imported");
      const legacyThread = ThreadId.make("thread:r2-legacy");
      const rebindThread = ThreadId.make("thread:r2-rebind");

      for (const id of [importedThread, legacyThread, rebindThread]) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: project,
          title: id,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      }

      // 1. All ProjectionStore handoff readers must return genuine imported runless items
      // while excluding runless Agent Home reports (`home:report:*`).
      const now = yield* DateTime.now;
      const importedItemId = TurnItemId.make("import:msg:1");
      yield* projections.apply({
        id: EventId.make("event:r2-import-item"),
        type: "turn-item.updated",
        threadId: importedThread,
        occurredAt: now,
        payload: {
          id: importedItemId,
          threadId: importedThread,
          runId: null,
          nodeId: null,
          type: "assistant_message",
          messageId: MessageId.make("import:msg:1"),
          status: "completed",
          startedAt: now,
          completedAt: now,
          title: null,
          ordinal: 0,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          text: "Imported historical reply",
          streaming: false,
          updatedAt: now,
        },
      });
      const importedHome = yield* bindAgentHome({
        stateDir,
        slot: "imported-bot",
        name: "Imported Bot",
        threadId: importedThread,
        projectId: project,
        instanceId,
      });
      yield* postAgentHomeReport({
        homeDir: importedHome.directory,
        channel: importedThread,
        bindingId: importedHome.binding.id,
        text: "Sensitive proactive report",
      });
      const reconciler = yield* makeReconciler(stateDir);
      yield* reconciler.tick();

      const handoffIds = (yield* projections.getHandoffItems(importedThread, [null])).map(
        (item) => item.id,
      );
      const boundedIds = (yield* projections.getBoundedHandoffItems(importedThread, [null])).map(
        (item) => item.id,
      );
      const switchIds = (yield* projections.getProviderSwitchHistory(importedThread, [null])).map(
        (item) => item.id,
      );
      const turnStartIds = (yield* projections.getTurnStartHistory(importedThread)).map(
        (item) => item.id,
      );
      const tailIds = (yield* projections.getTurnItemTail(importedThread, {
        runIds: [null],
        types: ["assistant_message"],
        limit: 10,
      })).map((item) => item.id);
      for (const ids of [handoffIds, boundedIds, switchIds, turnStartIds, tailIds]) {
        assert.deepEqual(ids, [importedItemId]);
      }

      // 2. Superseded pre-upgrade legacy receipt cannot adopt, unbind, or leak retired reports.
      const supersededLegacyId = "81000000-0000-4111-8111-111111111111";
      const legacyId = "81000000-1111-4111-8111-111111111111";
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(`home:bind:${supersededLegacyId}`),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Retired Legacy",
        action: { type: "bind" },
      });
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(
          `home:report:${supersededLegacyId}:100-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json`,
        ),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Retired Legacy",
        action: { type: "deliver", text: "Retired legacy secret" },
      });
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(`home:unbind:${supersededLegacyId}`),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Retired Legacy",
        action: { type: "unbind" },
      });
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(`home:bind:${legacyId}`),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Real Legacy",
        action: { type: "bind" },
      });
      yield* orchestrator.dispatch({
        type: "agent.home",
        commandId: CommandId.make(
          `home:report:${legacyId}:200-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json`,
        ),
        threadId: legacyThread,
        projectId: project,
        instanceId,
        name: "Real Legacy",
        action: { type: "deliver", text: "Active legacy report" },
      });
      // Unadopted legacy Home context read (no bindingId) must scope strictly to latest active binding.
      const replyMessageId = MessageId.make("user:reply:check-legacy-scope");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:r3-legacy-user-check"),
        threadId: legacyThread,
        messageId: replyMessageId,
        text: "check",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const legacyTranscript = yield* projections.getThreadProjection(legacyThread);
      const replyBefore = legacyTranscript.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === replyMessageId,
      );
      assert.ok(replyBefore);
      const legacyScopedReports = yield* projections.getThreadRecords(legacyThread, ["turnItems"], {
        homeReportsBefore: replyBefore.id,
      });
      assert.deepEqual(
        legacyScopedReports.turnItems.flatMap((item) =>
          item.type === "assistant_message" ? [item.text] : [],
        ),
        ["Active legacy report"],
      );
      // Superseded legacy ID cannot adopt even from `hermes-home`.
      const supersededAdopt = yield* Effect.result(
        orchestrator.dispatch({
          type: "agent.home",
          commandId: CommandId.make(`home:adopt:${supersededLegacyId}`),
          bindingId: supersededLegacyId,
          slot: "hermes-home",
          threadId: legacyThread,
          projectId: project,
          instanceId,
          name: "Retired Legacy",
          action: { type: "bind" },
        }),
      );
      assert.isTrue(supersededAdopt._tag === "Failure");

      const hijackSlot = yield* bindAgentHome({
        stateDir,
        slot: "hijack",
        name: "Hijack",
        threadId: legacyThread,
        projectId: ProjectId.make("project:wrong"),
        instanceId,
      });
      yield* reconciler.tick();
      const afterHijack = yield* projections.getThreadShell(legacyThread);
      assert.equal(afterHijack?.hermesHome?.name, "Real Legacy");
      assert.isUndefined(afterHijack?.hermesHome?.bindingId);

      // Disabling hijack writes an unrelated tombstone; it must NOT unbind the real legacy Home.
      yield* disableAgentHome({ stateDir, slot: "hijack", bindingId: hijackSlot.binding.id });
      yield* fs.remove(hijackSlot.directory, { recursive: true });
      yield* reconciler.tick();
      assert.equal(
        (yield* projections.getThreadShell(legacyThread))?.hermesHome?.name,
        "Real Legacy",
      );

      // 3. Retired bot env with old P3_HOME_BINDING cannot post into a replacement mailbox on the same slot.
      const firstBind = yield* bindAgentHome({
        stateDir,
        slot: "ops",
        name: "Ops Bot",
        threadId: rebindThread,
        projectId: project,
        instanceId,
      });
      yield* reconciler.tick();
      yield* disableAgentHome({ stateDir, slot: "ops", bindingId: firstBind.binding.id });
      yield* fs.rename(firstBind.directory, path.join(stateDir, "ops-retired"));
      yield* reconciler.tick();
      const secondBind = yield* bindAgentHome({
        stateDir,
        slot: "ops",
        name: "Ops Bot v2",
        threadId: rebindThread,
        projectId: project,
        instanceId,
      });
      const stalePost = yield* Effect.result(
        postAgentHomeReport({
          homeDir: secondBind.directory,
          channel: rebindThread,
          bindingId: firstBind.binding.id,
          text: "Stale retired bot cron report",
        }),
      );
      assert.isTrue(stalePost._tag === "Failure");
      const freshPost = yield* postAgentHomeReport({
        homeDir: secondBind.directory,
        channel: rebindThread,
        bindingId: secondBind.binding.id,
        text: "Replacement bot report",
      });
      assert.equal(freshPost.binding.id, secondBind.binding.id);

      // 4. PID-safe lock: never reclaims while owner process is alive, even when aged,
      // and safely reclaims dead-PID locks without overlap.
      const lockStateDir = yield* fs.makeTempDirectoryScoped();
      const lockDir = path.join(lockStateDir, ".agent-home.lock");

      // A live owner PID with acquiredAt: 0 must NEVER be reclaimed while its critical section runs.
      const liveOwnerEntered = yield* Deferred.make<void>();
      const releaseLiveOwner = yield* Deferred.make<void>();
      const liveFiber = yield* withStateDirLock(
        lockStateDir,
        Effect.gen(function* () {
          yield* Deferred.succeed(liveOwnerEntered, undefined);
          yield* Deferred.await(releaseLiveOwner);
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(liveOwnerEntered);
      const liveEntries = yield* fs.readDirectory(lockDir);
      assert.equal(liveEntries.length, 1);
      yield* fs.writeFileString(
        path.join(lockDir, liveEntries[0]!),
        JSON.stringify({ token: "aged-live", pid: process.pid, acquiredAt: 0 }),
      );
      const blockedWhileLive = yield* Effect.result(
        withStateDirLock(lockStateDir, Effect.void, { maxAttempts: 2 }),
      );
      assert.isTrue(blockedWhileLive._tag === "Failure");
      yield* Deferred.succeed(releaseLiveOwner, undefined);
      yield* Fiber.join(liveFiber);
      assert.isFalse(yield* fs.exists(lockDir));

      // Obtain a guaranteed-dead PID by spawning and awaiting a no-op child process.
      const deadPid = yield* Effect.promise(async () => {
        const cp = await import("node:child_process");
        return await new Promise<number>((resolve, reject) => {
          const proc = cp.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
          const pid = proc.pid;
          proc.on("error", reject);
          proc.on("exit", () => resolve(pid!));
        });
      });
      yield* fs.makeDirectory(lockDir, { mode: 0o700 });
      yield* fs.writeFileString(
        path.join(lockDir, "owner-dead"),
        JSON.stringify({ token: "dead", pid: deadPid, acquiredAt: 0 }),
      );
      const lock1Entered = yield* Deferred.make<void>();
      const releaseLock1 = yield* Deferred.make<void>();
      const lock2Entered = yield* Deferred.make<void>();
      let active = 0;
      let maxActive = 0;
      const f1 = yield* withStateDirLock(
        lockStateDir,
        Effect.gen(function* () {
          active += 1;
          maxActive = Math.max(maxActive, active);
          yield* Deferred.succeed(lock1Entered, undefined);
          yield* Deferred.await(releaseLock1);
          active -= 1;
        }),
      ).pipe(Effect.forkChild);
      const f2 = yield* withStateDirLock(
        lockStateDir,
        Effect.gen(function* () {
          active += 1;
          maxActive = Math.max(maxActive, active);
          yield* Deferred.succeed(lock2Entered, undefined);
          active -= 1;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(lock1Entered);
      yield* Deferred.succeed(releaseLock1, undefined);
      yield* Deferred.await(lock2Entered);
      yield* Fiber.join(f1);
      yield* Fiber.join(f2);
      assert.equal(maxActive, 1);
      assert.isFalse(yield* fs.exists(lockDir));

      // 5. Disable serialized with in-flight delivery: once disable returns, no further report commits.
      for (let i = 0; i < 6; i += 1) {
        yield* postAgentHomeReport({
          homeDir: secondBind.directory,
          channel: rebindThread,
          bindingId: secondBind.binding.id,
          text: `Concurrent drain report ${i}`,
        });
      }
      const tickFiber = yield* reconciler.tick().pipe(Effect.forkChild);
      yield* disableAgentHome({ stateDir, slot: "ops", bindingId: secondBind.binding.id });
      const countAtDisableReturn = (yield* projections.getThreadProjection(
        rebindThread,
      )).messages.filter((m) => m.role === "assistant").length;
      yield* Fiber.join(tickFiber);
      const countAfterTick = (yield* projections.getThreadProjection(rebindThread)).messages.filter(
        (m) => m.role === "assistant",
      ).length;
      assert.equal(countAfterTick, countAtDisableReturn);
    }).pipe(Effect.provide(makeLayer())),
);
