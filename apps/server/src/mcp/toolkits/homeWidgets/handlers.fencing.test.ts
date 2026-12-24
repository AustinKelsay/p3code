import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as FencingService from "../../../fencing/FencingService.ts";
import * as HomeWidgets from "../../../homeWidgets.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as HomeWidgetHandlers from "./handlers.ts";
import { HomeWidgetToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:home-widgets-fencing");
const projectId = ProjectId.make("project:home-widgets-fencing");
const fencedThreadId = ThreadId.make("thread:home-widgets-fenced");
const openThreadId = ThreadId.make("thread:home-widgets-open");
const privateProviderId = ProviderInstanceId.make("ollama");
const cloudProviderId = ProviderInstanceId.make("codex");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:home-widgets"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Home Widgets",
        workspaceRoot: "/workspace/home-widgets",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const makeEvents = (
      threadId: ThreadId,
      providerInstanceId: ProviderInstanceId,
      model: string,
      idx: number,
    ): ReadonlyArray<OrchestrationV2DomainEvent> => {
      const shell = {
        ...liveThreadShell(threadId),
        projectId,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model },
      };
      const runId = RunId.make(`run:home-widgets:${idx}`);
      return [
        {
          id: EventId.make(`seed:thread:home-widgets:${idx}`),
          type: "thread.created",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make(`seed:run:home-widgets:${idx}`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model },
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:home-widgets:${idx}`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
    };
    yield* eventSink.write({
      events: [
        ...makeEvents(fencedThreadId, privateProviderId, "llama3", 1),
        ...makeEvents(openThreadId, cloudProviderId, "gpt-5", 2),
      ],
    });
    const fencing = yield* FencingService.FencingService;
    yield* fencing.setProviderPrivate(privateProviderId, true);
    yield* fencing.setThreadFenced(fencedThreadId, true);
  }),
);

const makeTestLayer = () => {
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-home-widgets-fencing-",
    name: "home-widgets-fencing",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const withServices = Layer.mergeAll(HomeWidgets.layer, FencingService.layer).pipe(
    Layer.provideMerge(base),
  );
  const withWidgets = seedState.pipe(Layer.provideMerge(withServices));
  return McpToolAccess.HandlersLayer.layer(HomeWidgetHandlers.layer).pipe(
    Layer.provideMerge(withWidgets),
  );
};

const scopeFor = (
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

it.effect("isolates fenced thread widgets from cloud callers", () =>
  Effect.gen(function* () {
    const handlers = yield* HomeWidgetToolkit;
    const fencedScope = scopeFor(fencedThreadId, privateProviderId);
    const cloudScope = scopeFor(openThreadId, cloudProviderId);
    const call = <Name extends Parameters<typeof handlers.handle>[0]>(
      name: Name,
      params: Parameters<typeof handlers.handle<Name>>[1],
      scope: McpInvocationContext.McpInvocationScope,
    ) =>
      handlers.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.map((items) => items.at(-1)!),
      );

    const fencedSet = yield* call(
      "t3_widget_set",
      {
        title: "Private Finances",
        elements: [{ type: "text", text: "Account balance: $42,000" }],
      },
      fencedScope,
    );
    expect(fencedSet.isFailure, JSON.stringify(fencedSet.result)).toBe(false);
    const fencedWidgetId = (fencedSet.result as { widget: { id: string } }).widget.id;

    const openSet = yield* call(
      "t3_widget_set",
      {
        title: "Public Weather",
        elements: [{ type: "text", text: "72F sunny" }],
      },
      cloudScope,
    );
    expect(openSet.isFailure).toBe(false);
    const openWidgetId = (openSet.result as { widget: { id: string } }).widget.id;

    // Cloud caller only sees the unfenced widget, never the fenced widget.
    const cloudList = yield* call("t3_widget_list", {}, cloudScope);
    expect(cloudList.isFailure).toBe(false);
    expect(
      (
        cloudList.result as { readonly widgets: ReadonlyArray<{ readonly id: string }> }
      ).widgets.map((w) => w.id),
    ).toEqual([openWidgetId]);

    // Cloud caller cannot overwrite or delete the fenced widget.
    const cloudOverwrite = yield* call(
      "t3_widget_set",
      {
        id: fencedWidgetId as never,
        title: "Hijacked",
        elements: [{ type: "text", text: "nope" }],
      },
      cloudScope,
    );
    expect(cloudOverwrite.isFailure).toBe(true);
    expect((cloudOverwrite.result as { code: string }).code).toBe("capability_denied");

    const cloudDelete = yield* call(
      "t3_widget_delete",
      { id: fencedWidgetId as never },
      cloudScope,
    );
    expect(cloudDelete.isFailure).toBe(true);
    expect((cloudDelete.result as { code: string }).code).toBe("capability_denied");

    // Private caller still sees, updates, and deletes the fenced widget.
    const privateList = yield* call("t3_widget_list", {}, fencedScope);
    expect(privateList.isFailure).toBe(false);
    expect(
      (privateList.result as { readonly widgets: ReadonlyArray<{ readonly id: string }> }).widgets
        .map((w) => w.id)
        .toSorted(),
    ).toEqual([fencedWidgetId, openWidgetId].toSorted());

    const privateDelete = yield* call(
      "t3_widget_delete",
      { id: fencedWidgetId as never },
      fencedScope,
    );
    expect(privateDelete.isFailure).toBe(false);

    // Fail closed if a widget references a thread that can no longer be resolved.
    const widgets = yield* HomeWidgets.HomeWidgetService;
    const orphan = yield* widgets.set({
      content: { title: "Deleted Fenced Thread", elements: [{ type: "text", text: "secret" }] },
      threadId: ThreadId.make("thread:missing-deleted"),
    });
    const cloudListOrphan = yield* call("t3_widget_list", {}, cloudScope);
    expect(cloudListOrphan.isFailure).toBe(false);
    expect(
      (
        cloudListOrphan.result as { readonly widgets: ReadonlyArray<{ readonly id: string }> }
      ).widgets.map((w) => w.id),
    ).not.toContain(orphan.id);
  }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
);
