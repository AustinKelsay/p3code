import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import {
  assertCanAccessProjectIfConfigured,
  assertCanAccessThreadIfConfigured,
  assertCanTransferRawHistoryToProviderIfConfigured,
  canAccessThreadIfConfigured,
  FENCED_THREAD_ERROR_MESSAGE,
  isCallerPrivateIfConfigured,
  isFencingConfigured,
  resolveThreadFenceIfConfigured,
} from "../../../fencing/FencingService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import {
  BotPairings,
  agentReplyPrefix,
  readAgentInbox,
} from "../../../orchestration-v2/AgentHome.ts";
import { ThreadToolkit } from "./tools.ts";

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return { queuedRunId: run.id, ...cutQueuedText(message.text, limit) };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    turnItemRequestIds: [input.requestId],
  });
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

// Serialize inbox pickups so a slow read cannot reclaim work already completed by a faster wake.
const inboxReads = Semaphore.makeUnsafe(1);
const agentDestination = Effect.fn("AgentHome.destination")(function* (input: {
  readonly threadId: ThreadId;
  readonly bindingId: string;
}) {
  const { scope, threads } = yield* readCaller();
  if (!scope.client || scope.thread || scope.client.linked) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a connected external app can access an agent inbox.",
    });
  }

  const target = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
  const unavailableHome = () =>
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "This Agent Home is unavailable. Check the connection instructions and report permissions in P3.",
    });
  if (!target || target.deletedAt !== null) return yield* unavailableHome();
  yield* assertCanAccessThreadIfConfigured(scope, target);
  const home = target.hermesHome;
  if (
    home?.chat !== "mcp" ||
    (home.routine &&
      (!home.workspaceAccess || home.webhook?.workspaceClient !== scope.client.sessionId)) ||
    home.bindingId !== input.bindingId ||
    target.archivedAt ||
    home.instanceId !== target.providerInstanceId
  )
    return yield* unavailableHome();
  return { target, home, threads, unavailableHome };
});
export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  t3_agent_connect: writesThread((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const { pending: pairings } = yield* BotPairings;
      const pair = pairings.get(input.challenge);
      if (
        !pair ||
        pair.threadId !== input.threadId ||
        pair.bindingId !== input.bindingId ||
        !scope.client ||
        scope.thread ||
        scope.client.linked
      )
        return yield* unavailable();
      const target = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(unavailable));
      if (!target || target.deletedAt || target.archivedAt) return yield* unavailable();
      yield* assertCanAccessThreadIfConfigured(scope, target);
      if (pairings.get(input.challenge) !== pair) return yield* unavailable();
      pairings.delete(input.challenge);
      yield* pair.finish(scope.client.sessionId).pipe(Effect.mapError(unavailable));
      return { connected: true as const };
    }),
  ),
  t3_agent_inbox: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { target, home, unavailableHome } = yield* agentDestination(input);
      if (!home.watch) return yield* unavailableHome();
      if (home.webhook && !home.webhook.wakeOnly) return { messages: [] };
      const { activity } = yield* BotPairings;
      const hook = home.webhook;
      // A reply may finish between querying pending messages and handing them to the next wake.
      const busy = new Set(activity.keys());
      const messages = (yield* readAgentInbox(target.id, input.bindingId).pipe(
        Effect.mapError(unavailable),
      )).filter((row) => !busy.has(row.id) && !activity.has(row.id));
      const latest = messages.at(-1);
      if (hook?.workspaceClient && latest) {
        const orchestrator = yield* OrchestratorV2;
        const random = yield* SecureRandom.SecureRandom;
        const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
        const conversation =
          Option.getOrUndefined(client)?.requestMetadata?.["gen_ai.conversation.id"];
        const record = Effect.fn("AgentHome.record")(
          function* (toolName: string, id?: string) {
            const current = yield* orchestrator.getThreadShell(input.threadId);
            if (
              current?.hermesHome?.webhook?.id !== hook.id ||
              !current.hermesHome.waiting ||
              (yield* resolveThreadFenceIfConfigured(current)).fenced
            )
              return;
            yield* orchestrator.dispatch({
              type: "agent.home",
              commandId: CommandId.make(id ?? `home:activity:${yield* random.uuidV4()}`),
              ...input,
              chat: "mcp",
              projectId: current.projectId,
              instanceId: home.instanceId,
              name: home.name,
              action: { type: "activity", webhookId: hook.id, toolName },
            });
          },
          (effect) => Effect.ignore(effect),
        );
        yield* record("t3_agent_inbox", `home:read:${latest.id}`);
        const check = yield* agentDestination(input);
        if (check.home.webhook?.id !== hook.id) return yield* unavailableHome();
        for (const row of messages)
          activity.set(row.id, {
            bindingId: input.bindingId,
            sessionId: hook.workspaceClient,
            conversation: typeof conversation === "string" ? conversation : "",
            record,
          });
        return { messages };
      }
      if (messages.length && (yield* agentDestination(input)).home.webhook?.id !== hook?.id)
        return yield* unavailableHome();
      return { messages };
    }).pipe(inboxReads.withPermits(1)),
  ),
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { threads } = yield* readCaller();
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      const targetTask = tasks.find((task) => task.id === input.taskId);
      if (targetTask === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      yield* assertCanAccessProjectIfConfigured(scope, targetTask.projectId);
      if (targetTask.threadId !== null && !(yield* isCallerPrivateIfConfigured(scope))) {
        const boundShell = yield* threads
          .getThreadShell(targetTask.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (boundShell === null) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: FENCED_THREAD_ERROR_MESSAGE,
          });
        }
        yield* assertCanAccessThreadIfConfigured(scope, boundShell);
      }
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller, threads } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const callerPrivate = yield* isCallerPrivateIfConfigured(scope);
      // Fetch up to the search max before filtering so fenced matches cannot crowd out open ones.
      const requestedLimit = input.limit;
      const searchInput =
        callerPrivate || requestedLimit === undefined
          ? { ...input, projectId: input.projectId ?? caller?.projectId }
          : { ...input, limit: 50, projectId: input.projectId ?? caller?.projectId };
      const { matches } = yield* threadSearch
        .searchThreads(searchInput)
        .pipe(Effect.mapError(unavailable));
      const fencingEnabled = yield* isFencingConfigured;
      const shellsById =
        matches.length > 0 && (!callerPrivate || fencingEnabled)
          ? yield* threads
              .getShellSnapshot({
                location: "active",
                threadIds: matches.map((match) => match.threadId),
              })
              .pipe(
                Effect.map(
                  (snapshot) => new Map(snapshot.threads.map((shell) => [shell.id, shell])),
                ),
                Effect.mapError(unavailable),
              )
          : new Map();
      let visibleMatches = matches;
      if (!callerPrivate && matches.length > 0) {
        const allowed: Array<(typeof matches)[number]> = [];
        for (const match of matches) {
          const shell = shellsById.get(match.threadId);
          // Fail closed when a thread's shell is unavailable so provider-history fences cannot bypass.
          if (shell === undefined) continue;
          if (yield* canAccessThreadIfConfigured(scope, shell)) {
            allowed.push(match);
            if (requestedLimit !== undefined && allowed.length >= requestedLimit) break;
          }
        }
        visibleMatches = allowed;
      }
      const annotatedMatches = yield* Effect.forEach(visibleMatches, (match) =>
        Effect.gen(function* () {
          const shell = shellsById.get(match.threadId);
          const fenced = !fencingEnabled
            ? false
            : shell === undefined
              ? true
              : (yield* resolveThreadFenceIfConfigured(shell)).fenced;
          return {
            ...match,
            link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
            fenced,
          };
        }),
      );
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: annotatedMatches,
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            const target = yield* readThread(targetThreadId);
            if (yield* isFencingConfigured) {
              const sourceShell = yield* threads
                .getThreadShell(projection.thread.id)
                .pipe(Effect.orElseSucceed(() => null));
              const sourceFenced =
                sourceShell === null
                  ? true
                  : (yield* resolveThreadFenceIfConfigured(sourceShell)).fenced;
              yield* assertCanTransferRawHistoryToProviderIfConfigured({
                sourceFenced,
                targetProviderInstanceId: target.projection.thread.modelSelection.instanceId,
              });
            }
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        if (yield* isFencingConfigured) {
          const threadShell = yield* threads
            .getThreadShell(thread.id)
            .pipe(Effect.orElseSucceed(() => null));
          const sourceFenced =
            threadShell === null
              ? true
              : (yield* resolveThreadFenceIfConfigured(threadShell)).fenced;
          yield* assertCanTransferRawHistoryToProviderIfConfigured({
            sourceFenced,
            targetProviderInstanceId: modelSelection.instanceId,
          });
        }
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          });
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const answeredBy = McpInvocationContext.callerThread(
          yield* McpInvocationContext.McpInvocationContext,
        );
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
            ...(answeredBy === undefined ? {} : { answeredBy }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads
              .dispatch({ ...command, keepContextLinks: true })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const { targetRunId } = input;
            if (targetRunId === undefined) {
              const { threads, projection } = yield* readThread(input.threadId);
              const steered = yield* threads
                .steerQueuedRun({
                  threadId: projection.thread.id,
                  commandId: yield* newCommandId(),
                  queuedRunId: runId,
                })
                .pipe(Effect.mapError(dispatchFailure));
              if (steered) return { delivery: "steered" as const };
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The thread has no running turn that can take this message now, so it stays queued.",
              });
            }
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_agent_post: writesThread((input) =>
    Effect.gen(function* () {
      const { target, home, threads, unavailableHome } = yield* agentDestination(input);
      if (input.replyTo !== undefined) {
        if (!input.replyTo.startsWith(`home:message:${input.bindingId}:`))
          return yield* unavailableHome();
        const id = MessageId.make(input.replyTo);
        const original = yield* threads
          .getMessagesById(target.id, [id])
          .pipe(Effect.mapError(unavailable));
        if (original.get(id)?.role !== "user") return yield* unavailableHome();
      }
      const messageId = CommandId.make(
        input.replyTo
          ? agentReplyPrefix(input.bindingId) + input.replyTo
          : `home:report:${input.bindingId}:${yield* newCommandId()}`,
      );
      yield* (yield* OrchestratorV2)
        .dispatch({
          type: "agent.home",
          commandId: messageId,
          bindingId: input.bindingId,
          chat: "mcp",
          threadId: target.id,
          projectId: target.projectId,
          instanceId: home.instanceId,
          name: home.name,
          action: {
            type: "deliver",
            text: input.text,
            ...(home.webhook?.workspaceClient ? { webhookId: home.webhook.id } : {}),
          },
        })
        .pipe(Effect.mapError(unavailableHome));
      if (home.webhook?.workspaceClient && input.replyTo)
        (yield* BotPairings).activity.delete(input.replyTo);
      return { delivered: true as const, messageId };
    }),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const byOwnAgent = caller?.id === projection.thread.id;
      if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
        return yield* threads
          .closeThread({ ...common, action: input.action, byOwnAgent })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
