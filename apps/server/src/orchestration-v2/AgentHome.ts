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
  discoverRetiredBindings,
  withStateDirLock,
  type AgentHomeBinding,
} from "./AgentHomeStore.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const MAX_REPORTS_PER_TICK = 25;

function inferStateDirForHome(path: Path.Path, directory: string): string {
  const parent = path.dirname(directory);
  if (path.basename(parent) === "agent-homes") return path.dirname(parent);
  if (path.basename(directory) === "hermes-home") return parent;
  return directory;
}

// Both processes run under the host's service account. Only the local binding,
// never a report, chooses the destination. Each Home has its own UUID spool so
// rebinding cannot route pending mail to a different conversation.
const drainBinding = Effect.fn("AgentHome.drainBinding")(function* (
  directory: string,
  binding: AgentHomeBinding,
  options?: {
    readonly stateDir?: string | undefined;
    readonly slot?: string | undefined;
    readonly maxReports?: number | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ProjectionStoreV2;
  const { threadId, projectId, instanceId, name, id } = binding;
  const slot = options?.slot ?? path.basename(directory);
  const stateDir = options?.stateDir ?? inferStateDirForHome(path, directory);
  const bindingPath = path.join(directory, BINDING_FILENAME);
  const destination = {
    type: "agent.home" as const,
    bindingId: id,
    slot,
    threadId,
    projectId,
    instanceId,
    name,
  };
  const outbox = path.join(directory, id);

  const isStillActiveBinding = Effect.gen(function* () {
    const currentBinding = yield* Effect.result(
      fs.readFileString(bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
    );
    return (
      currentBinding._tag === "Success" &&
      currentBinding.success.enabled &&
      currentBinding.success.id === id
    );
  });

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
    const bound = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;
        yield* orchestrator.dispatch({
          ...destination,
          commandId: CommandId.make(`home:bind:${id}`),
          action: { type: "bind" },
        });
        return true;
      }),
    );
    if (!bound) return;
  } else if (thread.hermesHome.bindingId === undefined || thread.hermesHome.slot !== slot) {
    // Legacy Hermes Homes already consumed `home:bind:<id>` before bindingId/slot
    // existed, so adoption uses a distinct idempotent receipt key.
    const adopted = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;
        yield* orchestrator.dispatch({
          ...destination,
          commandId: CommandId.make(`home:adopt:${id}`),
          action: { type: "bind" },
        });
        return true;
      }),
    );
    if (!adopted) return;
  }
  const batch = options?.maxReports === undefined ? files : files.slice(0, options.maxReports);
  for (const entry of batch) {
    // Serialize the final binding check and report commit with `disableAgentHome` so
    // no report can commit after `t3 agent disable` returns.
    const shouldContinue = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;

        const report = path.join(outbox, entry);
        const rawReport = yield* Effect.result(fs.readFileString(report));
        if (rawReport._tag === "Failure") {
          if (rawReport.failure.reason._tag === "NotFound") return true;
          return yield* rawReport.failure;
        }
        const decoded = yield* Effect.result(decodeAgentHomeReport(rawReport.success));
        if (decoded._tag === "Failure") {
          // Retain a damaged report for recovery without blocking later mail.
          yield* fs.rename(report, report + ".invalid");
          yield* Effect.logWarning("Set aside an invalid Agent Home report", { entry });
          return true;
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
        return true;
      }),
    );
    if (!shouldContinue) break;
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
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ProjectionStoreV2;
  const lastWarnings = new Map<string, string>();
  const settledDisabled = new Map<string, string>();

  const warnOnce = (key: string, message: string, details: Record<string, unknown>) => {
    const signature = `${message}:${JSON.stringify(details)}`;
    if (lastWarnings.get(key) === signature) return Effect.void;
    lastWarnings.set(key, signature);
    return Effect.logWarning(message, details);
  };

  const reconcileRetired = Effect.fn("AgentHome.reconcileRetired")(function* () {
    const retired = yield* discoverRetiredBindings(stateDir);
    for (const entry of retired) {
      const { binding, filePath } = entry;
      const thread = yield* store.findThread(binding.threadId);
      if (!thread || thread.deletedAt || !thread.hermesHome) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      if (thread.hermesHome.bindingId !== undefined && thread.hermesHome.bindingId !== binding.id) {
        // Already rebound to a newer mailbox; drop the obsolete tombstone.
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      if (thread.hermesHome.instanceId !== binding.instanceId) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      const unbind = yield* Effect.result(
        orchestrator.dispatch({
          type: "agent.home",
          bindingId: binding.id,
          threadId: binding.threadId,
          projectId: binding.projectId,
          instanceId: binding.instanceId,
          name: binding.name,
          commandId: CommandId.make(`home:unbind:${binding.id}`),
          action: { type: "unbind" },
        }),
      );
      if (
        unbind._tag === "Success" ||
        formatCause(unbind.failure) === "Home is bound to another mailbox"
      ) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
      }
    }
  });

  const tick = Effect.fn("AgentHome.tick")(function* () {
    yield* reconcileRetired();

    const { bindings: discovered, errors: discoveryErrors } = yield* discoverBindingDirs(stateDir);
    const activeKeys = new Set([
      ...discovered.map((entry) => entry.directory),
      ...discoveryErrors.map((entry) => entry.directory),
    ]);
    for (const key of lastWarnings.keys()) {
      if (!activeKeys.has(key)) lastWarnings.delete(key);
    }
    for (const key of settledDisabled.keys()) {
      if (!activeKeys.has(key)) settledDisabled.delete(key);
    }

    for (const error of discoveryErrors) {
      yield* warnOnce(error.directory, "Unable to inspect Agent Home directory.", {
        slot: error.slot,
        reason: error.reason,
      });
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
      const outcome = yield* Effect.result(
        drainBinding(item.directory, item.binding, {
          stateDir,
          slot: item.slot,
          maxReports: MAX_REPORTS_PER_TICK,
        }),
      );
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
