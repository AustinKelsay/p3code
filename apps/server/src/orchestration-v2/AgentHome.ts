import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { ServerConfig } from "../config.ts";
import {
  BINDING_FILENAME,
  REPORT_FILENAME_PATTERN,
  decodeAgentHomeBinding,
  decodeAgentHomeReport,
  discoverBindingDirs,
  type AgentHomeBinding,
} from "./AgentHomeStore.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

// Both processes run under the host's service account. Only the local binding,
// never a report, chooses the destination. Each Home has its own UUID spool so
// rebinding cannot route pending mail to a different conversation.
const drainBinding = Effect.fn("AgentHome.drainBinding")(function* (
  directory: string,
  binding: AgentHomeBinding,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ProjectionStoreV2;
  const { threadId, projectId, instanceId, name, id } = binding;
  const destination = {
    type: "agent.home" as const,
    bindingId: id,
    threadId,
    projectId,
    instanceId,
    name,
  };
  const outbox = path.join(directory, id);

  const files = binding.enabled
    ? (yield* fs.readDirectory(outbox))
        .filter((entry) => REPORT_FILENAME_PATTERN.test(entry))
        .sort()
    : [];
  const thread = yield* store.findThread(threadId);
  if (!thread || thread.deletedAt) {
    return yield* Effect.fail("Home thread not found or deleted" as const);
  }
  if (binding.enabled && thread.archivedAt) {
    return yield* Effect.fail("Home thread is archived" as const);
  }
  if (binding.enabled && thread.providerInstanceId !== instanceId) {
    return yield* Effect.fail("Home thread provider does not match binding" as const);
  }
  if (
    thread.hermesHome &&
    thread.hermesHome.bindingId !== undefined &&
    thread.hermesHome.bindingId !== id
  ) {
    return yield* Effect.fail("Home is bound to another mailbox" as const);
  }
  if (!binding.enabled) {
    if (thread.hermesHome) {
      yield* orchestrator.dispatch({
        ...destination,
        commandId: CommandId.make(`home:unbind:${id}`),
        action: { type: "unbind" },
      });
    }
    return;
  }
  if (!thread.hermesHome) {
    yield* orchestrator.dispatch({
      ...destination,
      commandId: CommandId.make(`home:bind:${id}`),
      action: { type: "bind" },
    });
  } else if (thread.hermesHome.bindingId === undefined) {
    // Legacy Hermes Homes already consumed `home:bind:<id>` before bindingId
    // existed, so adoption uses a distinct idempotent receipt key.
    yield* orchestrator.dispatch({
      ...destination,
      commandId: CommandId.make(`home:adopt:${id}`),
      action: { type: "bind" },
    });
  }
  for (const entry of files) {
    const report = path.join(outbox, entry);
    const decoded = yield* Effect.result(decodeAgentHomeReport(yield* fs.readFileString(report)));
    if (decoded._tag === "Failure") {
      // Retain a damaged report for recovery without blocking later mail.
      yield* fs.rename(report, report + ".invalid");
      yield* Effect.logWarning("Set aside an invalid Agent Home report", { entry });
      continue;
    }
    const { text } = decoded.success;
    // The command receipt and transcript commit together. A restart after
    // commit but before removal replays the receipt without a second message.
    yield* orchestrator.dispatch({
      ...destination,
      commandId: CommandId.make(`home:report:${id}:${entry}`),
      action: { type: "deliver", text },
    });
    yield* fs.remove(report);
  }
});

export const makeInbox = Effect.fn("AgentHome.makeInbox")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, BINDING_FILENAME);
  if (!(yield* fs.exists(file))) return;
  const binding = yield* decodeAgentHomeBinding(yield* fs.readFileString(file));
  const drain = Effect.fn("AgentHome.drain")(() => drainBinding(directory, binding));
  return { drain, enabled: binding.enabled, binding };
});

function formatCause(cause: unknown): string {
  return userFacingDispatchErrorMessage(cause) ?? String(cause);
}

export const makeReconciler = Effect.fn("AgentHome.makeReconciler")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const lastWarnings = new Map<string, string>();
  const settledDisabled = new Map<string, string>();

  const warnOnce = (key: string, message: string, details: Record<string, unknown>) => {
    const signature = `${message}:${JSON.stringify(details)}`;
    if (lastWarnings.get(key) === signature) return Effect.void;
    lastWarnings.set(key, signature);
    return Effect.logWarning(message, details);
  };

  const tick = Effect.fn("AgentHome.tick")(function* () {
    const discovered = yield* discoverBindingDirs(stateDir);
    const activeDirs = new Set(discovered.map((entry) => entry.directory));
    for (const key of lastWarnings.keys()) {
      if (!activeDirs.has(key)) lastWarnings.delete(key);
    }
    for (const key of settledDisabled.keys()) {
      if (!activeDirs.has(key)) settledDisabled.delete(key);
    }

    const loaded: Array<{
      readonly slot: string;
      readonly directory: string;
      readonly raw: string;
      readonly binding: AgentHomeBinding;
    }> = [];

    for (const entry of discovered) {
      const readResult = yield* Effect.result(
        fs
          .readFileString(entry.bindingPath)
          .pipe(
            Effect.flatMap((raw) =>
              decodeAgentHomeBinding(raw).pipe(Effect.map((binding) => ({ raw, binding }))),
            ),
          ),
      );
      if (readResult._tag === "Failure") {
        settledDisabled.delete(entry.directory);
        yield* warnOnce(entry.directory, "Unable to load Agent Home binding.", {
          slot: entry.slot,
          reason: formatCause(readResult.failure),
        });
        continue;
      }
      loaded.push({
        slot: entry.slot,
        directory: entry.directory,
        raw: readResult.success.raw,
        binding: readResult.success.binding,
      });
    }

    const dirsByBindingId = new Map<string, string[]>();
    const dirsByActiveThread = new Map<string, string[]>();
    for (const item of loaded) {
      const byId = dirsByBindingId.get(item.binding.id) ?? [];
      byId.push(item.directory);
      dirsByBindingId.set(item.binding.id, byId);
      if (item.binding.enabled) {
        const byThread = dirsByActiveThread.get(item.binding.threadId) ?? [];
        byThread.push(item.directory);
        dirsByActiveThread.set(item.binding.threadId, byThread);
      }
    }

    for (const item of loaded) {
      if ((dirsByBindingId.get(item.binding.id)?.length ?? 0) > 1) {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: "Duplicate Agent Home binding ID across mailboxes" },
        );
        continue;
      }
      if (
        item.binding.enabled &&
        (dirsByActiveThread.get(item.binding.threadId)?.length ?? 0) > 1
      ) {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: "Multiple active bindings target the same thread" },
        );
        continue;
      }
      if (!item.binding.enabled && settledDisabled.get(item.directory) === item.raw) {
        continue;
      }
      const outcome = yield* Effect.result(drainBinding(item.directory, item.binding));
      if (outcome._tag === "Success") {
        lastWarnings.delete(item.directory);
        if (!item.binding.enabled) {
          settledDisabled.set(item.directory, item.raw);
        } else {
          settledDisabled.delete(item.directory);
        }
      } else {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: formatCause(outcome.failure) },
        );
      }
    }
  });

  return { tick };
});

export const start = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const reconciler = yield* makeReconciler(stateDir);
  yield* reconciler.tick().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Unable to scan Agent Home bindings.", { reason: formatCause(cause) }),
    ),
    Effect.repeat(Schedule.spaced("3 seconds")),
    Effect.forkScoped,
  );
});
