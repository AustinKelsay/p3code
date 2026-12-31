import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

const LEGACY_HOME_DIR_NAME = "hermes-home";
const AGENT_HOMES_DIR_NAME = "agent-homes";
const RETIRED_DIR_NAME = ".retired";
const BIND_LOCK_DIR_NAME = ".agent-home.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_ATTEMPTS = 50;
const LOCK_RETRY_DELAY = "50 millis";

const LockOwner = Schema.Struct({
  token: Schema.String,
  pid: Schema.optional(Schema.Number),
  acquiredAt: Schema.Number,
});
const decodeLockOwner = Schema.decodeUnknownEffect(Schema.fromJsonString(LockOwner));
const encodeLockOwner = Schema.encodeEffect(Schema.fromJsonString(LockOwner));

function currentProcessId(): number {
  return process.pid;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Only confirmed ESRCH means the owner exited; EPERM/EACCES/other errors preserve the lock.
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

export const BINDING_FILENAME = "binding.json";
export const REPORT_FILENAME_PATTERN = /^\d+-[a-f0-9]{32}\.json$/;

const AgentHomeSlot = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));

const AgentHomeBinding = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  threadId: ThreadId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  name: TrimmedNonEmptyString,
  chat: Schema.optional(Schema.Boolean),
  enabled: Schema.Boolean,
});
export type AgentHomeBinding = typeof AgentHomeBinding.Type;

const AgentHomeReport = Schema.Struct({
  text: TrimmedNonEmptyString,
});

export const decodeAgentHomeBinding = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentHomeBinding),
);
const encodeAgentHomeBinding = Schema.encodeEffect(Schema.fromJsonString(AgentHomeBinding));
export const decodeAgentHomeReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentHomeReport),
);
const encodeAgentHomeReport = Schema.encodeEffect(Schema.fromJsonString(AgentHomeReport));

export class AgentHomeStoreError extends Schema.TaggedError<AgentHomeStoreError>()(
  "AgentHomeStoreError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface DiscoveredBindingDir {
  readonly slot: string;
  readonly source: "legacy" | "slot";
  readonly directory: string;
  readonly bindingPath: string;
}

export interface DiscoveryErrorEntry {
  readonly slot: string;
  readonly directory: string;
  readonly reason: string;
}

export interface BindingDiscoveryResult {
  readonly bindings: ReadonlyArray<DiscoveredBindingDir>;
  readonly errors: ReadonlyArray<DiscoveryErrorEntry>;
}

export interface RetiredBindingEntry {
  readonly filePath: string;
  readonly binding: AgentHomeBinding;
}

export type ListedAgentHome =
  | {
      readonly slot: string;
      readonly source: "legacy" | "slot";
      readonly directory: string;
      readonly binding: AgentHomeBinding;
      readonly queuedCount: number;
      readonly invalidCount: number;
    }
  | {
      readonly slot: string;
      readonly source: "legacy" | "slot";
      readonly directory: string;
      readonly error: string;
    };

const isAgentHomeSlot = Schema.is(AgentHomeSlot);

let lastReportNs = 0n;
const nextReportKey = Effect.gen(function* () {
  const nowNs = BigInt(yield* Clock.currentTimeMillis) * 1_000_000n;
  lastReportNs = nowNs > lastReportNs ? nowNs : lastReportNs + 1n;
  const bytes = yield* (yield* SecureRandom.SecureRandom).randomBytes(16);
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${lastReportNs.toString()}-${hex}`;
});

const OWNER_FILE_PREFIX = "owner-";

// Serialize host-local bind/disable/delivery operations across concurrent processes using an
// atomic non-empty directory rename. The lock directory always holds `owner-<token>` while
// held so neither stale-lock reclaim nor a resumed previous owner can delete a fresh lock.
export const withStateDirLock = <A, E, R>(
  stateDir: string,
  effect: Effect.Effect<A, E, R>,
  options?: { readonly staleMs?: number | undefined; readonly maxAttempts?: number | undefined },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staleMs = options?.staleMs ?? LOCK_STALE_MS;
      const maxAttempts = options?.maxAttempts ?? LOCK_MAX_ATTEMPTS;
      const lockDir = path.join(stateDir, BIND_LOCK_DIR_NAME);
      const token = yield* (yield* SecureRandom.SecureRandom).uuidV4();
      const ownerFileName = `${OWNER_FILE_PREFIX}${token}`;
      const tmpLockDir = path.join(stateDir, `${BIND_LOCK_DIR_NAME}.tmp-${token}`);
      const tmpOwnerPath = path.join(tmpLockDir, ownerFileName);

      const pid = currentProcessId();

      const acquire = Effect.gen(function* () {
        yield* fs.makeDirectory(tmpLockDir, { mode: 0o700 });
        const initialNow = yield* Clock.currentTimeMillis;
        yield* fs.writeFileString(
          tmpOwnerPath,
          yield* encodeLockOwner({ token, pid, acquiredAt: initialNow }),
          { mode: 0o600 },
        );

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const renamed = yield* Effect.result(fs.rename(tmpLockDir, lockDir));
          if (renamed._tag === "Success") {
            // Keep the published owner marker immutable so contenders never read a truncated file.
            return { lockDir, ownerPath: path.join(lockDir, ownerFileName) };
          }

          const entriesResult = yield* Effect.result(fs.readDirectory(lockDir));
          if (entriesResult._tag === "Failure") {
            if (entriesResult.failure.reason._tag === "NotFound") {
              continue;
            }
            return yield* new AgentHomeStoreError({
              detail: `Could not acquire Agent Home lock at ${lockDir}.`,
              cause: renamed.failure,
            });
          }

          const entries = entriesResult.success;
          const now = yield* Clock.currentTimeMillis;
          if (entries.length === 0) {
            const stat = yield* Effect.result(fs.stat(lockDir));
            const mtime =
              stat._tag === "Success" ? Option.getOrUndefined(stat.success.mtime) : undefined;
            if (!mtime || now - mtime.getTime() > staleMs) {
              // Non-recursive remove only succeeds if the directory is still empty.
              yield* fs.remove(lockDir).pipe(Effect.ignore);
            }
            continue;
          }

          let reclaimedStale = false;
          for (const entry of entries) {
            const entryPath = path.join(lockDir, entry);
            let isStale = false;
            if (entry.startsWith(OWNER_FILE_PREFIX)) {
              const decoded = yield* Effect.result(
                fs.readFileString(entryPath).pipe(Effect.flatMap(decodeLockOwner)),
              );
              if (decoded._tag === "Success") {
                const ownerPid = decoded.success.pid;
                if (typeof ownerPid === "number" && Number.isInteger(ownerPid) && ownerPid > 0) {
                  // Never reclaim a lock while its owning OS process is still alive.
                  isStale = !isProcessAlive(ownerPid);
                } else {
                  isStale = now - decoded.success.acquiredAt > staleMs;
                }
              } else {
                const stat = yield* Effect.result(fs.stat(entryPath));
                const mtime =
                  stat._tag === "Success" ? Option.getOrUndefined(stat.success.mtime) : undefined;
                isStale = mtime !== undefined && now - mtime.getTime() > staleMs;
              }
            } else {
              const stat = yield* Effect.result(fs.stat(entryPath));
              const mtime =
                stat._tag === "Success" ? Option.getOrUndefined(stat.success.mtime) : undefined;
              isStale = mtime !== undefined && now - mtime.getTime() > staleMs;
            }
            if (!isStale) continue;
            // Only the single process whose unlink succeeds may try removing the empty lock dir.
            const unlinked = yield* Effect.result(fs.remove(entryPath));
            if (unlinked._tag === "Success") {
              reclaimedStale = true;
              yield* fs.remove(lockDir).pipe(Effect.ignore);
            }
          }
          if (reclaimedStale) continue;
          yield* Effect.sleep(LOCK_RETRY_DELAY);
        }

        return yield* new AgentHomeStoreError({
          detail: `Timed out waiting for another Agent Home operation on ${stateDir}. Try again.`,
        });
      }).pipe(Effect.onError(() => fs.remove(tmpLockDir, { recursive: true }).pipe(Effect.ignore)));

      yield* Effect.acquireRelease(acquire, ({ lockDir: heldDir, ownerPath }) =>
        Effect.gen(function* () {
          // Only remove the lock directory if our own owner marker was still present.
          const unlinked = yield* Effect.result(fs.remove(ownerPath));
          if (unlinked._tag === "Success") {
            yield* fs.remove(heldDir).pipe(Effect.ignore);
          }
        }),
      );
      return yield* effect;
    }),
  );

// Write and sync a temp file, then publish exclusively via hard link so a mid-write failure
// never leaves a partial binding.json occupying the slot.
const writeNewFileExclusively = Effect.fn("AgentHomeStore.writeNewFileExclusively")(function* (
  filePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const token = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const tmpPath = path.join(path.dirname(filePath), `.tmp-binding-${token}.json`);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(tmpPath, { flag: "wx", mode: 0o600 });
      const data = new TextEncoder().encode(contents);
      let offset = 0;
      while (offset < data.byteLength) {
        const written = yield* handle.write(data.subarray(offset));
        offset += Number(written);
      }
      yield* handle.sync;
    }),
  ).pipe(
    Effect.andThen(fs.link(tmpPath, filePath)),
    Effect.ensuring(fs.remove(tmpPath).pipe(Effect.ignore)),
  );
});

export const discoverBindingDirs = Effect.fn("AgentHomeStore.discoverBindingDirs")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bindings: DiscoveredBindingDir[] = [];
  const errors: DiscoveryErrorEntry[] = [];

  const legacyDir = path.join(stateDir, LEGACY_HOME_DIR_NAME);
  const legacyStat = yield* Effect.result(fs.stat(legacyDir));
  if (legacyStat._tag === "Success" && legacyStat.success.type === "Directory") {
    const legacyBindingPath = path.join(legacyDir, BINDING_FILENAME);
    const exists = yield* Effect.result(fs.exists(legacyBindingPath));
    if (exists._tag === "Success" && exists.success) {
      bindings.push({
        slot: LEGACY_HOME_DIR_NAME,
        source: "legacy",
        directory: legacyDir,
        bindingPath: legacyBindingPath,
      });
    } else if (exists._tag === "Failure") {
      errors.push({
        slot: LEGACY_HOME_DIR_NAME,
        directory: legacyDir,
        reason: String(exists.failure),
      });
    }
  } else if (legacyStat._tag === "Failure" && legacyStat.failure.reason._tag !== "NotFound") {
    errors.push({
      slot: LEGACY_HOME_DIR_NAME,
      directory: legacyDir,
      reason: String(legacyStat.failure),
    });
  }

  const slotsRoot = path.join(stateDir, AGENT_HOMES_DIR_NAME);
  const rootStat = yield* Effect.result(fs.stat(slotsRoot));
  if (rootStat._tag === "Success" && rootStat.success.type === "Directory") {
    const readDir = yield* Effect.result(fs.readDirectory(slotsRoot));
    if (readDir._tag === "Failure") {
      errors.push({
        slot: AGENT_HOMES_DIR_NAME,
        directory: slotsRoot,
        reason: String(readDir.failure),
      });
    } else {
      for (const entry of [...readDir.success].sort()) {
        if (entry === RETIRED_DIR_NAME) continue;
        const directory = path.join(slotsRoot, entry);
        const entryStat = yield* Effect.result(fs.stat(directory));
        if (entryStat._tag === "Failure") {
          errors.push({ slot: entry, directory, reason: String(entryStat.failure) });
          continue;
        }
        // Ignore stray files (e.g. .DS_Store) inside agent-homes/.
        if (entryStat.success.type !== "Directory") continue;
        const bindingPath = path.join(directory, BINDING_FILENAME);
        const exists = yield* Effect.result(fs.exists(bindingPath));
        if (exists._tag === "Failure") {
          errors.push({ slot: entry, directory, reason: String(exists.failure) });
          continue;
        }
        if (exists.success) {
          bindings.push({
            slot: entry,
            source: "slot",
            directory,
            bindingPath,
          });
        }
      }
    }
  } else if (rootStat._tag === "Failure" && rootStat.failure.reason._tag !== "NotFound") {
    errors.push({
      slot: AGENT_HOMES_DIR_NAME,
      directory: slotsRoot,
      reason: String(rootStat.failure),
    });
  }

  return { bindings, errors };
});

export const discoverRetiredBindings = Effect.fn("AgentHomeStore.discoverRetiredBindings")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const retiredDir = path.join(stateDir, AGENT_HOMES_DIR_NAME, RETIRED_DIR_NAME);
    const stat = yield* Effect.result(fs.stat(retiredDir));
    if (stat._tag === "Failure" || stat.success.type !== "Directory") {
      return [] as ReadonlyArray<RetiredBindingEntry>;
    }
    const entries = yield* fs
      .readDirectory(retiredDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const retired: RetiredBindingEntry[] = [];
    for (const entry of [...entries].sort()) {
      if (!entry.endsWith(".json")) continue;
      const filePath = path.join(retiredDir, entry);
      const decoded = yield* Effect.result(
        fs.readFileString(filePath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
      );
      if (decoded._tag === "Success") {
        retired.push({ filePath, binding: decoded.success });
      }
    }
    return retired;
  },
);

export const bindAgentHome = Effect.fn("AgentHomeStore.bindAgentHome")(function* (input: {
  readonly stateDir: string;
  readonly slot: string;
  readonly name: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly chat?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const trimmedSlot = input.slot.trim();
  if (trimmedSlot === LEGACY_HOME_DIR_NAME || !isAgentHomeSlot(trimmedSlot)) {
    return yield* new AgentHomeStoreError({
      detail: `Invalid slot "${input.slot}". Use lowercase letters, digits, hyphens, or underscores (1-64 chars, not "${LEGACY_HOME_DIR_NAME}").`,
    });
  }
  const trimmedName = input.name.trim();
  if (trimmedName.length === 0) {
    return yield* new AgentHomeStoreError({ detail: "Agent name cannot be empty." });
  }

  const resolvedStateDir = path.resolve(input.stateDir);
  if (!(yield* fs.exists(path.join(resolvedStateDir, "statev2.sqlite")))) {
    return yield* new AgentHomeStoreError({
      detail: `Expected a P3 state directory containing statev2.sqlite at ${resolvedStateDir}.`,
    });
  }

  return yield* withStateDirLock(
    resolvedStateDir,
    Effect.gen(function* () {
      const slotDir = path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME, trimmedSlot);
      const bindingPath = path.join(slotDir, BINDING_FILENAME);
      if (yield* fs.exists(bindingPath)) {
        return yield* new AgentHomeStoreError({
          detail: `Slot "${trimmedSlot}" already has a binding. Disable and retire it, or choose another slot.`,
        });
      }

      const { bindings: existing } = yield* discoverBindingDirs(resolvedStateDir);
      for (const entry of existing) {
        const decoded = yield* Effect.result(
          fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
        );
        if (
          decoded._tag === "Success" &&
          decoded.success.enabled &&
          decoded.success.threadId === input.threadId
        ) {
          return yield* new AgentHomeStoreError({
            detail: `Thread ${input.threadId} already has an active Agent Home binding in slot "${entry.slot}".`,
          });
        }
      }

      const binding: AgentHomeBinding = {
        id: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
        name: trimmedName,
        threadId: input.threadId,
        projectId: input.projectId,
        instanceId: input.instanceId,
        ...(input.chat ? { chat: true } : {}),
        enabled: true,
      };

      const homesRoot = path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME);
      yield* fs.makeDirectory(homesRoot, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(slotDir, { recursive: true, mode: 0o700 });
      const outbox = path.join(slotDir, binding.id);
      yield* fs.makeDirectory(outbox, { mode: 0o700 });
      const encoded = yield* encodeAgentHomeBinding(binding);
      yield* writeNewFileExclusively(bindingPath, encoded).pipe(
        Effect.mapError((cause) =>
          cause.reason._tag === "AlreadyExists"
            ? new AgentHomeStoreError({
                detail: `Slot "${trimmedSlot}" already has a binding. Disable and retire it, or choose another slot.`,
                cause,
              })
            : new AgentHomeStoreError({
                detail: `Could not write Agent Home binding at ${bindingPath}.`,
                cause,
              }),
        ),
      );

      return { slot: trimmedSlot, directory: slotDir, outbox, binding };
    }),
  );
});

export const disableAgentHome = Effect.fn("AgentHomeStore.disableAgentHome")(function* (input: {
  readonly stateDir: string;
  readonly slot?: string | undefined;
  readonly bindingId?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmedSlot = input.slot?.trim();
  const trimmedBindingId = input.bindingId?.trim();
  if (!trimmedSlot && !trimmedBindingId) {
    return yield* new AgentHomeStoreError({
      detail: "Supply a slot name or --binding <uuid> to disable an Agent Home.",
    });
  }

  const resolvedStateDir = path.resolve(input.stateDir);
  return yield* withStateDirLock(
    resolvedStateDir,
    Effect.gen(function* () {
      let targetSlot = trimmedSlot;
      let directory: string | null = null;
      if (trimmedSlot) {
        directory =
          trimmedSlot === LEGACY_HOME_DIR_NAME
            ? path.join(resolvedStateDir, LEGACY_HOME_DIR_NAME)
            : isAgentHomeSlot(trimmedSlot)
              ? path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME, trimmedSlot)
              : null;
        if (directory === null) {
          return yield* new AgentHomeStoreError({ detail: `Invalid slot "${input.slot}".` });
        }
      } else if (trimmedBindingId) {
        const { bindings } = yield* discoverBindingDirs(resolvedStateDir);
        for (const entry of bindings) {
          const decoded = yield* Effect.result(
            fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
          );
          if (decoded._tag === "Success" && decoded.success.id === trimmedBindingId) {
            targetSlot = entry.slot;
            directory = entry.directory;
            break;
          }
        }
        if (directory === null || !targetSlot) {
          return yield* new AgentHomeStoreError({
            detail: `No Agent Home binding found with UUID "${trimmedBindingId}".`,
          });
        }
      }

      const bindingPath = path.join(directory!, BINDING_FILENAME);
      if (!(yield* fs.exists(bindingPath))) {
        return yield* new AgentHomeStoreError({
          detail: `No Agent Home binding found for slot "${targetSlot}".`,
        });
      }
      const binding = yield* fs.readFileString(bindingPath).pipe(
        Effect.flatMap(decodeAgentHomeBinding),
        Effect.mapError(
          (cause) =>
            new AgentHomeStoreError({
              detail: `Binding file for slot "${targetSlot}" is invalid JSON or schema.`,
              cause,
            }),
        ),
      );
      if (trimmedBindingId && binding.id !== trimmedBindingId) {
        return yield* new AgentHomeStoreError({
          detail: `Slot "${targetSlot}" holds binding ${binding.id}, not ${trimmedBindingId}. Refusing to disable a different bot.`,
        });
      }
      const updated: AgentHomeBinding = { ...binding, enabled: false };
      const encoded = yield* encodeAgentHomeBinding(updated);
      yield* writeFileStringAtomically({
        filePath: bindingPath,
        contents: encoded,
      });

      // Record a retirement tombstone so moving the disabled slot to a backup while P3 is
      // stopped still lets P3 unbind the thread on next startup without weakening missing-dir safety.
      const retiredDir = path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME, RETIRED_DIR_NAME);
      yield* fs.makeDirectory(retiredDir, { recursive: true, mode: 0o700 });
      yield* writeFileStringAtomically({
        filePath: path.join(retiredDir, `${updated.id}.json`),
        contents: encoded,
      });

      return { slot: targetSlot!, directory: directory!, binding: updated };
    }),
  );
});

export const listAgentHomes = Effect.fn("AgentHomeStore.listAgentHomes")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { bindings: discovered, errors } = yield* discoverBindingDirs(path.resolve(stateDir));
  const results: ListedAgentHome[] = [];
  for (const error of errors) {
    results.push({
      slot: error.slot,
      source: error.slot === LEGACY_HOME_DIR_NAME ? "legacy" : "slot",
      directory: error.directory,
      error: error.reason,
    });
  }
  for (const entry of discovered) {
    const decoded = yield* Effect.result(
      fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
    );
    if (decoded._tag === "Failure") {
      results.push({
        slot: entry.slot,
        source: entry.source,
        directory: entry.directory,
        error: String(decoded.failure),
      });
      continue;
    }
    const binding = decoded.success;
    const outbox = path.join(entry.directory, binding.id);
    const entries = (yield* fs.exists(outbox))
      ? yield* fs
          .readDirectory(outbox)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
      : [];
    let queuedCount = 0;
    let invalidCount = 0;
    for (const file of entries) {
      if (REPORT_FILENAME_PATTERN.test(file)) queuedCount += 1;
      else if (file.endsWith(".invalid")) invalidCount += 1;
    }
    results.push({
      slot: entry.slot,
      source: entry.source,
      directory: entry.directory,
      binding,
      queuedCount,
      invalidCount,
    });
  }
  return results;
});

export const postBoundAgentReport = Effect.fn("AgentHomeStore.postBoundAgentReport")(
  function* (input: {
    readonly stateDir: string;
    readonly bindingId: string;
    readonly text: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const { bindings } = yield* discoverBindingDirs(input.stateDir);
    for (const entry of bindings) {
      const decoded = yield* Effect.result(
        fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
      );
      if (decoded._tag === "Failure") continue;
      const binding = decoded.success;
      if (!binding.enabled || binding.id !== input.bindingId) continue;
      return yield* postAgentHomeReport({
        homeDir: entry.directory,
        bindingId: binding.id,
        channel: binding.threadId,
        text: input.text,
      });
    }
    return yield* new AgentHomeStoreError({
      detail: "No matching active Agent Home. Copy the current connection instructions from P3.",
    });
  },
);

export const postAgentHomeReport = Effect.fn("AgentHomeStore.postAgentHomeReport")(
  function* (input: {
    readonly homeDir: string;
    readonly channel: string;
    readonly bindingId?: string | undefined;
    readonly text: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (!path.isAbsolute(input.homeDir)) {
      return yield* new AgentHomeStoreError({ detail: "P3_HOME_DIR must be an absolute path." });
    }
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new AgentHomeStoreError({ detail: "Report text cannot be empty." });
    }

    const bindingPath = path.join(input.homeDir, BINDING_FILENAME);
    if (!(yield* fs.exists(bindingPath))) {
      return yield* new AgentHomeStoreError({
        detail: `No Agent Home binding found at ${bindingPath}.`,
      });
    }
    const binding = yield* fs.readFileString(bindingPath).pipe(
      Effect.flatMap(decodeAgentHomeBinding),
      Effect.mapError(
        (cause) =>
          new AgentHomeStoreError({ detail: `Binding at ${bindingPath} is invalid.`, cause }),
      ),
    );
    if (!binding.enabled || binding.threadId !== input.channel) {
      return yield* new AgentHomeStoreError({
        detail: "Inactive Agent Home or P3_HOME_CHANNEL does not match the configured binding.",
      });
    }
    const expectedBindingId = input.bindingId?.trim();
    if (expectedBindingId !== undefined && binding.id !== expectedBindingId) {
      return yield* new AgentHomeStoreError({
        detail:
          "P3_HOME_BINDING does not match the active Agent Home binding. Re-export the variables from `t3 agent bind`.",
      });
    }

    const outbox = path.join(input.homeDir, binding.id);
    const outboxInfo = yield* Effect.result(fs.stat(outbox));
    if (outboxInfo._tag === "Failure" || outboxInfo.success.type !== "Directory") {
      return yield* new AgentHomeStoreError({
        detail: `Agent Home outbox directory is missing at ${outbox}.`,
      });
    }

    const messageId = yield* nextReportKey;
    const filePath = path.join(outbox, `${messageId}.json`);
    yield* writeFileStringAtomically({
      filePath,
      contents: yield* encodeAgentHomeReport({ text: trimmedText }),
    });

    return { messageId, binding, filePath };
  },
);
