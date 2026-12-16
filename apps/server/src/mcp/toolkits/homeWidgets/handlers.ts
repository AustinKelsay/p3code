import type { HomeWidget, HomeWidgetError } from "@t3tools/contracts/homeWidget";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import {
  canAccessThreadIfConfigured,
  FENCED_THREAD_ERROR_MESSAGE,
  isCallerPrivateIfConfigured,
  isFencingCorruptIfConfigured,
} from "../../../fencing/FencingService.ts";
import * as HomeWidgets from "../../../homeWidgets.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HomeWidgetToolkit } from "./tools.ts";

const PLACEMENT =
  "Saved. On their phone, the user long-presses the Home Screen, adds the T3 Code widget, and picks this one by title. It updates when the T3 Code app syncs.";

const toFailure = (error: HomeWidgetError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const linkedCallers = { refused: "change this environment's Home Screen widgets" } as const;

const canAccessWidget = Effect.fn("HomeWidgetHandlers.canAccessWidget")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  widget: HomeWidget,
) {
  if (yield* isFencingCorruptIfConfigured) return false;
  if (widget.threadId === undefined) return true;
  if (yield* isCallerPrivateIfConfigured(scope)) return true;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads
    .getThreadShell(widget.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  // Fail closed if the widget's owning thread cannot be resolved for a non-private caller.
  if (shell === null) return false;
  return yield* canAccessThreadIfConfigured(scope, shell);
});

const assertCanAccessWidget = Effect.fn("HomeWidgetHandlers.assertCanAccessWidget")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  widget: HomeWidget,
) {
  if (yield* canAccessWidget(scope, widget)) return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: FENCED_THREAD_ERROR_MESSAGE,
  });
});

export const layer = McpToolAccess.toLayer(HomeWidgetToolkit, {
  t3_widget_set: McpToolAccess.writes(
    ({ id, title, elements }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const widgets = yield* HomeWidgets.HomeWidgetService;
        if (id !== undefined) {
          const { widgets: existingWidgets } = yield* widgets
            .list()
            .pipe(Effect.mapError(toFailure));
          const existing = existingWidgets.find((candidate) => candidate.id === id);
          if (existing !== undefined) {
            yield* assertCanAccessWidget(scope, existing);
          }
        }
        const widget = yield* widgets
          .set({ id, content: { title, elements }, threadId: scope.thread?.threadId })
          .pipe(Effect.mapError(toFailure));
        return { widget, placement: PLACEMENT };
      }),
    { linkedCallers },
  ),
  t3_widget_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const widgets = yield* HomeWidgets.HomeWidgetService;
      const listed = yield* widgets.list().pipe(Effect.mapError(toFailure));
      const visible = yield* Effect.filter(listed.widgets, (widget) =>
        canAccessWidget(scope, widget),
      );
      return { widgets: visible };
    }),
  ),
  t3_widget_delete: McpToolAccess.writes(
    ({ id }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const widgets = yield* HomeWidgets.HomeWidgetService;
        const { widgets: existingWidgets } = yield* widgets.list().pipe(Effect.mapError(toFailure));
        const existing = existingWidgets.find((candidate) => candidate.id === id);
        if (existing !== undefined) {
          yield* assertCanAccessWidget(scope, existing);
        }
        return yield* widgets.delete(id).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
});
