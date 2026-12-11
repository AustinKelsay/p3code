// oxlint-disable effecttsgo/node-builtin-import -- synchronous realpath check for isolated temp delegate workspaces.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  ModelSelection,
  OrchestratorMcpFailure,
  PROVIDER_DISPLAY_NAMES,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings as ServerSettingsContract,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

export const FENCING_FILE_NAME = "fencing.json";

export class RequirePrivateTextGeneration extends Context.Reference<boolean>(
  "t3/fencing/RequirePrivateTextGeneration",
  { defaultValue: () => false },
) {}

export class FencingPersistenceError extends Schema.TaggedError<FencingPersistenceError>()(
  "FencingPersistenceError",
  {
    operation: Schema.Literals(["read", "write"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} fencing state at ${this.filePath}.`;
  }
}

export const FencingStateSchema = Schema.Struct({
  privateProviderInstanceIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  trustedNativeToolProviderIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  cloudProviderInstanceIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  fencedProjectIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  fencedThreadIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  unfencedThreadIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Old name-only grants cannot prove which endpoint was approved. Ignore them on decode.
  privateMcpServerIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Dedicated private model override for background text generation on fenced threads/projects.
  privateTextGenerationModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
});

export type FencingState = typeof FencingStateSchema.Type;

const EMPTY_FENCING_STATE: FencingState = {
  privateProviderInstanceIds: [],
  cloudProviderInstanceIds: [],
  trustedNativeToolProviderIds: [],
  fencedProjectIds: [],
  fencedThreadIds: [],
  unfencedThreadIds: [],
  privateMcpServerIds: [],
  privateTextGenerationModelSelection: null,
};

export interface ProviderPrivacyHint {
  readonly instanceId: string;
  readonly displayName?: string | undefined;
  readonly driver?: string | undefined;
  readonly baseUrl?: string | undefined;
}

export interface FencableThread {
  readonly id: ThreadId | string;
  readonly projectId: ProjectId | string;
  readonly providerInstanceId?: ProviderInstanceId | string | undefined;
  readonly modelSelection?: Pick<ModelSelection, "instanceId"> | undefined;
  readonly providerInstanceHistory?: ReadonlyArray<ProviderInstanceId | string> | undefined;
}

export type ThreadFenceReason = "thread" | "project" | "provider" | "unfenced" | "open" | "corrupt";

export interface ThreadFenceResolution {
  readonly fenced: boolean;
  readonly reason: ThreadFenceReason;
}

export interface FencingSnapshot {
  readonly state: FencingState;
  readonly defaultPrivateProviderInstanceIds: ReadonlyArray<string>;
  readonly corrupt: boolean;
}

/**
 * Providers never start as private by default; the user must explicitly mark
 * each trusted provider or text generator as private in Settings.
 */
function isProviderPrivateInState(state: FencingState, providerInstanceId: string): boolean {
  if (state.cloudProviderInstanceIds.includes(providerInstanceId)) return false;
  return state.privateProviderInstanceIds.includes(providerInstanceId);
}

function resolveThreadFenceInState(
  state: FencingState,
  thread: FencableThread,
  providerHints?: ReadonlyMap<string, ProviderPrivacyHint>,
  corrupt = false,
): ThreadFenceResolution {
  if (corrupt) {
    return { fenced: true, reason: "corrupt" };
  }
  if (state.unfencedThreadIds.includes(thread.id)) {
    return { fenced: false, reason: "unfenced" };
  }
  if (state.fencedThreadIds.includes(thread.id)) {
    return { fenced: true, reason: "thread" };
  }
  if (state.fencedProjectIds.includes(thread.projectId)) {
    return { fenced: true, reason: "project" };
  }
  const providerIds = new Set<string>();
  if (thread.providerInstanceId) providerIds.add(thread.providerInstanceId);
  if (thread.modelSelection?.instanceId) providerIds.add(thread.modelSelection.instanceId);
  for (const historicalId of thread.providerInstanceHistory ?? []) {
    providerIds.add(historicalId);
  }
  for (const providerId of providerIds) {
    if (isProviderPrivateInState(state, providerId)) {
      return { fenced: true, reason: "provider" };
    }
  }
  return { fenced: false, reason: "open" };
}

function isCallerPrivateInState(
  state: FencingState,
  scope: Pick<McpInvocationScope, "thread" | "client">,
  providerHints?: ReadonlyMap<string, ProviderPrivacyHint>,
  corrupt = false,
): boolean {
  if (corrupt) {
    return false;
  }
  if (scope.thread !== undefined) {
    return isProviderPrivateInState(state, scope.thread.providerInstanceId);
  }
  if (scope.client !== undefined) {
    return scope.client.linked === true && scope.client.callerPrivate === true;
  }
  // In-process local callers with neither a thread nor an external client credential.
  return true;
}

function addUnique(items: ReadonlyArray<string>, value: string): ReadonlyArray<string> {
  return items.includes(value) ? items : [...items, value];
}

function removeValue(items: ReadonlyArray<string>, value: string): ReadonlyArray<string> {
  return items.filter((item) => item !== value);
}

function applySetProviderPrivate(
  state: FencingState,
  providerInstanceId: string,
  isPrivate: boolean,
): FencingState {
  return {
    ...state,
    privateProviderInstanceIds: isPrivate
      ? addUnique(state.privateProviderInstanceIds, providerInstanceId)
      : removeValue(state.privateProviderInstanceIds, providerInstanceId),
    trustedNativeToolProviderIds:
      isPrivate && isProviderPrivateInState(state, providerInstanceId)
        ? state.trustedNativeToolProviderIds
        : removeValue(state.trustedNativeToolProviderIds, providerInstanceId),
    cloudProviderInstanceIds: isPrivate
      ? removeValue(state.cloudProviderInstanceIds, providerInstanceId)
      : addUnique(state.cloudProviderInstanceIds, providerInstanceId),
  };
}

function applySetProjectFenced(
  state: FencingState,
  projectId: string,
  fenced: boolean,
): FencingState {
  return {
    ...state,
    fencedProjectIds: fenced
      ? addUnique(state.fencedProjectIds, projectId)
      : removeValue(state.fencedProjectIds, projectId),
  };
}

function applySetThreadFenced(
  state: FencingState,
  threadId: string,
  fenced: boolean,
): FencingState {
  return {
    ...state,
    fencedThreadIds: fenced
      ? addUnique(state.fencedThreadIds, threadId)
      : removeValue(state.fencedThreadIds, threadId),
    unfencedThreadIds: fenced
      ? removeValue(state.unfencedThreadIds, threadId)
      : addUnique(state.unfencedThreadIds, threadId),
  };
}

function applyResetThreadFence(state: FencingState, threadId: string): FencingState {
  return {
    ...state,
    fencedThreadIds: removeValue(state.fencedThreadIds, threadId),
    unfencedThreadIds: removeValue(state.unfencedThreadIds, threadId),
  };
}

function applySetPrivateTextGenerationModelSelection(
  state: FencingState,
  selection: ModelSelection | null,
): FencingState {
  return {
    ...state,
    privateTextGenerationModelSelection: selection,
  };
}

function applySetMcpServerPrivate(
  state: FencingState,
  serverId: string,
  isPrivate: boolean,
): FencingState {
  return {
    ...state,
    privateMcpServerIds: isPrivate
      ? addUnique(state.privateMcpServerIds, serverId)
      : removeValue(state.privateMcpServerIds, serverId),
  };
}

export const FENCED_THREAD_ERROR_MESSAGE =
  "This thread is fenced and cannot be accessed by non-private providers.";

const FENCED_PROJECT_ERROR_MESSAGE =
  "This project is fenced and cannot be accessed by non-private providers.";

const decodeFencingJson = Schema.decodeUnknownEffect(Schema.fromJsonString(FencingStateSchema));

export class FencingService extends Context.Service<
  FencingService,
  {
    readonly getState: Effect.Effect<FencingState>;
    readonly getSnapshot: Effect.Effect<FencingSnapshot>;
    readonly setProviderPrivate: (
      providerInstanceId: string,
      isPrivate: boolean,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly setNativeToolTrust: (
      providerInstanceId: string,
      trusted: boolean,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly fencedToolMode: (
      providerInstanceId: string,
      supportsIsolation: boolean,
    ) => Effect.Effect<"managed" | "trusted" | null>;
    readonly setProjectFenced: (
      projectId: string,
      fenced: boolean,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly setThreadFenced: (
      threadId: string,
      fenced: boolean,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly resetThreadFence: (
      threadId: string,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly setPrivateTextGenerationModelSelection: (
      selection: ModelSelection | null,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly setMcpServerPrivate: (
      serverId: string,
      isPrivate: boolean,
    ) => Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly isMcpServerPrivate: (serverId: string) => Effect.Effect<boolean>;
    readonly getPrivateMcpServerIds: Effect.Effect<ReadonlySet<string>>;
    readonly recoverCorruptState: Effect.Effect<FencingSnapshot, FencingPersistenceError>;
    readonly isCorrupt: Effect.Effect<boolean>;
    readonly getPrivateTextGenerationModelSelection: Effect.Effect<ModelSelection | null>;
    readonly isProviderPrivate: (providerInstanceId: string) => Effect.Effect<boolean>;
    readonly isCallerPrivate: (
      scope: Pick<McpInvocationScope, "thread" | "client">,
    ) => Effect.Effect<boolean>;
    readonly isProjectFenced: (projectId: string) => Effect.Effect<boolean>;
    readonly resolveThreadFence: (thread: FencableThread) => Effect.Effect<ThreadFenceResolution>;
    readonly canAccessThread: (
      scope: Pick<McpInvocationScope, "thread" | "client">,
      thread: FencableThread,
    ) => Effect.Effect<boolean>;
    readonly assertCanAccessThread: (
      scope: Pick<McpInvocationScope, "thread" | "client">,
      thread: FencableThread,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly assertCanAccessProject: (
      scope: Pick<McpInvocationScope, "thread" | "client">,
      projectId: string,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
  }
>()("t3/fencing/FencingService") {
  static readonly layerTest = (
    initialState: Partial<FencingState> = {},
    providerHints: ReadonlyArray<ProviderPrivacyHint> = [],
    options?: {
      readonly persist?: (state: FencingState) => Effect.Effect<void, FencingPersistenceError>;
      readonly corrupt?: boolean;
    },
  ) =>
    Layer.effect(
      FencingService,
      makeInMemory({ ...EMPTY_FENCING_STATE, ...initialState }, providerHints, options),
    );
}

const buildProviderHintsFromServices = Effect.fn("FencingService.buildProviderHintsFromServices")(
  function* (
    registry: ProviderRegistry.ProviderRegistry["Service"] | undefined,
    settingsService: ServerSettings.ServerSettingsService["Service"] | undefined,
  ): Effect.fn.Return<ReadonlyMap<string, ProviderPrivacyHint>> {
    const hints = new Map<string, ProviderPrivacyHint>();
    if (registry !== undefined) {
      const providers = yield* registry.getProviders.pipe(Effect.orElseSucceed(() => []));
      for (const provider of providers) {
        hints.set(provider.instanceId, {
          instanceId: provider.instanceId,
          displayName: provider.displayName,
          driver: provider.driver,
        });
      }
    }
    if (settingsService !== undefined) {
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings !== null) {
        for (const [id, config] of Object.entries(settings.textGenerators)) {
          hints.set(id, {
            instanceId: id,
            displayName: config.label,
            baseUrl: config.baseUrl,
          });
        }
      }
    }
    return hints;
  },
);

const loadProviderHintsFromRegistry = Effect.gen(function* () {
  const registry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const settingsService = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  return yield* buildProviderHintsFromServices(registry, settingsService);
});

function buildService(input: {
  readonly stateRef: Ref.Ref<FencingState>;
  readonly corruptRef: Ref.Ref<boolean>;
  readonly writeLock: Semaphore.Semaphore;
  readonly persist: (state: FencingState) => Effect.Effect<void, FencingPersistenceError>;
  readonly backupCorruptFile?: () => Effect.Effect<void, FencingPersistenceError>;
  readonly getProviderHints: Effect.Effect<ReadonlyMap<string, ProviderPrivacyHint>>;
  readonly providerThreads?: (
    id: string,
  ) => Effect.Effect<ReadonlyArray<string>, FencingPersistenceError>;
}): FencingService["Service"] {
  const snapshotFor = (state: FencingState): Effect.Effect<FencingSnapshot> =>
    Ref.get(input.corruptRef).pipe(
      Effect.map((corrupt) => ({
        state,
        defaultPrivateProviderInstanceIds: [],
        corrupt,
      })),
    );

  const corruptStateError = () =>
    new FencingPersistenceError({
      operation: "read",
      filePath: FENCING_FILE_NAME,
      cause:
        "fencing.json is corrupt or unreadable. Repair it on disk or run an explicit recovery reset before modifying fencing rules.",
    });

  const mutate = (
    fn: (
      state: FencingState,
    ) => FencingState | Effect.Effect<FencingState, FencingPersistenceError>,
  ) =>
    input.writeLock.withPermits(1)(
      Effect.gen(function* () {
        // Never allow an ordinary setting change to silently overwrite a corrupt fencing.json
        // with an empty state and lift fail-closed protection.
        if (yield* Ref.get(input.corruptRef)) {
          return yield* corruptStateError();
        }
        const current = yield* Ref.get(input.stateRef);
        const change = fn(current);
        const next = Effect.isEffect(change) ? yield* change : change;
        // Persist BEFORE committing to memory so a failed save never claims to be active.
        yield* input.persist(next);
        yield* Ref.set(input.stateRef, next);
        return yield* snapshotFor(next);
      }),
    );

  const recoverCorruptState = input.writeLock.withPermits(1)(
    Effect.gen(function* () {
      if (yield* Ref.get(input.corruptRef)) {
        if (input.backupCorruptFile !== undefined) {
          yield* input.backupCorruptFile();
        }
        yield* input.persist(EMPTY_FENCING_STATE);
        yield* Ref.set(input.stateRef, EMPTY_FENCING_STATE);
        yield* Ref.set(input.corruptRef, false);
      }
      return yield* snapshotFor(yield* Ref.get(input.stateRef));
    }),
  );

  const canAccessThread = Effect.fn("FencingService.canAccessThread")(function* (
    scope: Pick<McpInvocationScope, "thread" | "client">,
    thread: FencableThread,
  ) {
    // A thread can always act on itself, even if the user switched a fenced thread to a cloud model.
    if (scope.thread !== undefined && scope.thread.threadId === thread.id) {
      return true;
    }
    const [state, corrupt, hints] = yield* Effect.all([
      Ref.get(input.stateRef),
      Ref.get(input.corruptRef),
      input.getProviderHints,
    ]);
    if (corrupt) {
      return false;
    }
    if (isCallerPrivateInState(state, scope, hints, corrupt)) {
      return true;
    }
    return !resolveThreadFenceInState(state, thread, hints, corrupt).fenced;
  });

  return FencingService.of({
    getState: Ref.get(input.stateRef),
    getSnapshot: Ref.get(input.stateRef).pipe(Effect.flatMap(snapshotFor)),
    setProviderPrivate: Effect.fn("FencingService.setProviderPrivate")(
      (providerInstanceId: string, isPrivate: boolean) =>
        mutate((state) =>
          Effect.gen(function* () {
            const next = applySetProviderPrivate(state, providerInstanceId, isPrivate);
            if (
              isPrivate ||
              !isProviderPrivateInState(state, providerInstanceId) ||
              !input.providerThreads
            )
              return next;
            // Pin history and remove provider trust in the same sidecar write. An explicit
            // unfence remains the user's decision even when the provider changes later.
            const ids = yield* input.providerThreads(providerInstanceId);
            const excluded = new Set(state.unfencedThreadIds);
            return {
              ...next,
              fencedThreadIds: [
                ...new Set([...state.fencedThreadIds, ...ids.filter((id) => !excluded.has(id))]),
              ],
            };
          }),
        ),
    ),
    setNativeToolTrust: Effect.fn("FencingService.setNativeToolTrust")(
      (id: string, trusted: boolean) =>
        mutate((state) => ({
          ...state,
          trustedNativeToolProviderIds:
            trusted && isProviderPrivateInState(state, id)
              ? addUnique(state.trustedNativeToolProviderIds, id)
              : removeValue(state.trustedNativeToolProviderIds, id),
        })),
    ),
    fencedToolMode: Effect.fn("FencingService.fencedToolMode")(function* (
      id: string,
      supportsIsolation: boolean,
    ) {
      if (yield* Ref.get(input.corruptRef)) return null;
      const state = yield* Ref.get(input.stateRef);
      if (!isProviderPrivateInState(state, id)) return null;
      if (supportsIsolation) return "managed" as const;
      return state.trustedNativeToolProviderIds.includes(id) ? ("trusted" as const) : null;
    }),
    setProjectFenced: Effect.fn("FencingService.setProjectFenced")(
      (projectId: string, fenced: boolean) =>
        mutate((state) => applySetProjectFenced(state, projectId, fenced)),
    ),
    setThreadFenced: Effect.fn("FencingService.setThreadFenced")(
      (threadId: string, fenced: boolean) =>
        mutate((state) => applySetThreadFenced(state, threadId, fenced)),
    ),
    resetThreadFence: Effect.fn("FencingService.resetThreadFence")((threadId: string) =>
      mutate((state) => applyResetThreadFence(state, threadId)),
    ),
    setPrivateTextGenerationModelSelection: Effect.fn(
      "FencingService.setPrivateTextGenerationModelSelection",
    )((selection: ModelSelection | null) =>
      mutate((state) => applySetPrivateTextGenerationModelSelection(state, selection)),
    ),
    setMcpServerPrivate: Effect.fn("FencingService.setMcpServerPrivate")(
      (serverId: string, isPrivate: boolean) =>
        mutate((state) => applySetMcpServerPrivate(state, serverId, isPrivate)),
    ),
    isMcpServerPrivate: Effect.fn("FencingService.isMcpServerPrivate")(function* (
      serverId: string,
    ) {
      if (yield* Ref.get(input.corruptRef)) return false;
      const state = yield* Ref.get(input.stateRef);
      return state.privateMcpServerIds.includes(serverId);
    }),
    getPrivateMcpServerIds: Effect.all([Ref.get(input.stateRef), Ref.get(input.corruptRef)]).pipe(
      Effect.map(([state, corrupt]) =>
        corrupt ? new Set<string>() : new Set(state.privateMcpServerIds),
      ),
    ),
    recoverCorruptState,
    isCorrupt: Ref.get(input.corruptRef),
    getPrivateTextGenerationModelSelection: Effect.all([
      Ref.get(input.stateRef),
      Ref.get(input.corruptRef),
    ]).pipe(
      Effect.map(([state, corrupt]) =>
        corrupt ? null : (state.privateTextGenerationModelSelection ?? null),
      ),
    ),
    isProviderPrivate: Effect.fn("FencingService.isProviderPrivate")((providerInstanceId: string) =>
      Effect.all([Ref.get(input.stateRef), Ref.get(input.corruptRef)]).pipe(
        Effect.map(([state, corrupt]) =>
          corrupt ? false : isProviderPrivateInState(state, providerInstanceId),
        ),
      ),
    ),
    isCallerPrivate: Effect.fn("FencingService.isCallerPrivate")(
      (scope: Pick<McpInvocationScope, "thread" | "client">) =>
        Effect.all([
          Ref.get(input.stateRef),
          Ref.get(input.corruptRef),
          input.getProviderHints,
        ]).pipe(
          Effect.map(([state, corrupt, hints]) =>
            isCallerPrivateInState(state, scope, hints, corrupt),
          ),
        ),
    ),
    isProjectFenced: Effect.fn("FencingService.isProjectFenced")((projectId: string) =>
      Effect.all([Ref.get(input.stateRef), Ref.get(input.corruptRef)]).pipe(
        Effect.map(([state, corrupt]) => corrupt || state.fencedProjectIds.includes(projectId)),
      ),
    ),
    resolveThreadFence: Effect.fn("FencingService.resolveThreadFence")((thread: FencableThread) =>
      Effect.all([Ref.get(input.stateRef), Ref.get(input.corruptRef), input.getProviderHints]).pipe(
        Effect.map(([state, corrupt, hints]) =>
          resolveThreadFenceInState(state, thread, hints, corrupt),
        ),
      ),
    ),
    canAccessThread,
    assertCanAccessThread: Effect.fn("FencingService.assertCanAccessThread")(
      (scope: Pick<McpInvocationScope, "thread" | "client">, thread: FencableThread) =>
        canAccessThread(scope, thread).pipe(
          Effect.flatMap((allowed) =>
            allowed
              ? Effect.void
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: FENCED_THREAD_ERROR_MESSAGE,
                  }),
                ),
          ),
        ),
    ),
    assertCanAccessProject: Effect.fn("FencingService.assertCanAccessProject")(
      (scope: Pick<McpInvocationScope, "thread" | "client">, projectId: string) =>
        Effect.all([
          Ref.get(input.stateRef),
          Ref.get(input.corruptRef),
          input.getProviderHints,
        ]).pipe(
          Effect.flatMap(([state, corrupt, hints]) =>
            !corrupt &&
            (isCallerPrivateInState(state, scope, hints, corrupt) ||
              !state.fencedProjectIds.includes(projectId))
              ? Effect.void
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: FENCED_PROJECT_ERROR_MESSAGE,
                  }),
                ),
          ),
        ),
    ),
  });
}

const makeInMemory = Effect.fn("FencingService.makeInMemory")(function* (
  initialState: FencingState,
  providerHints: ReadonlyArray<ProviderPrivacyHint>,
  options?: {
    readonly persist?: (state: FencingState) => Effect.Effect<void, FencingPersistenceError>;
    readonly corrupt?: boolean;
  },
) {
  const stateRef = yield* Ref.make(initialState);
  const corruptRef = yield* Ref.make(options?.corrupt === true);
  const writeLock = yield* Semaphore.make(1);
  const hintMap = new Map(providerHints.map((hint) => [hint.instanceId, hint]));
  return buildService({
    stateRef,
    corruptRef,
    writeLock,
    persist: options?.persist ?? (() => Effect.void),
    getProviderHints: hintMap.size > 0 ? Effect.succeed(hintMap) : loadProviderHintsFromRegistry,
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(config.stateDir, FENCING_FILE_NAME);

  const loaded: { readonly state: FencingState; readonly corrupt: boolean } = yield* fs
    .readFileString(filePath)
    .pipe(
      Effect.flatMap(decodeFencingJson),
      Effect.map((state): { readonly state: FencingState; readonly corrupt: boolean } => ({
        state,
        corrupt: false,
      })),
      Effect.catch((error) => {
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "PlatformError" &&
          "reason" in error &&
          typeof error.reason === "object" &&
          error.reason !== null &&
          "_tag" in error.reason &&
          error.reason._tag === "NotFound"
        ) {
          return Effect.succeed({ state: EMPTY_FENCING_STATE, corrupt: false });
        }
        // Fail closed when an existing fencing sidecar cannot be read or decoded.
        return Effect.logError(
          "Failed to load fencing.json; failing closed for all non-private callers until repaired.",
          { filePath, error },
        ).pipe(Effect.as({ state: EMPTY_FENCING_STATE, corrupt: true }));
      }),
    );

  const stateRef = yield* Ref.make<FencingState>(loaded.state);
  const corruptRef = yield* Ref.make<boolean>(loaded.corrupt);
  const writeLock = yield* Semaphore.make(1);

  const persist = (state: FencingState): Effect.Effect<void, FencingPersistenceError> =>
    writeFileStringAtomically({
      filePath,
      contents: `${JSON.stringify(state, null, 2)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new FencingPersistenceError({
            operation: "write",
            filePath,
            cause,
          }),
      ),
    );

  const backupCorruptFile = Effect.fn("FencingService.backupCorruptFile")(function* () {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return;
    const now = yield* Clock.currentTimeMillis;
    const backupPath = `${filePath}.corrupt.${now}`;
    yield* fs.copyFile(filePath, backupPath).pipe(
      Effect.mapError(
        (cause) =>
          new FencingPersistenceError({
            operation: "write",
            filePath: backupPath,
            cause,
          }),
      ),
    );
  });

  const registry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const settingsService = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const getProviderHints = buildProviderHintsFromServices(registry, settingsService);
  const database = yield* Effect.serviceOption(SqlClient.SqlClient);
  const providerThreads = Effect.fn("FencingService.providerThreads")(function* (id: string) {
    const failed = (cause: unknown) =>
      new FencingPersistenceError({ operation: "write", filePath, cause });
    if (Option.isNone(database))
      return yield* failed("Cannot preserve provider history without storage.");
    const sql = database.value;
    // Mirror the current selection and root-provider history in the shell, including archives.
    const rows = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE provider_instance_id = ${id} OR json_extract(payload_json, '$.modelSelection.instanceId') = ${id}
      UNION
      SELECT thread_id FROM orchestration_v2_projection_provider_threads
      WHERE thread_id IS NOT NULL AND owner_node_id IS NULL AND provider_instance_id = ${id}
    `.pipe(Effect.mapError(failed));
    return rows.map((row) => row.thread_id);
  });

  return buildService({
    stateRef,
    corruptRef,
    writeLock,
    persist,
    backupCorruptFile,
    providerThreads,
    getProviderHints,
  });
});

export const layer = Layer.effect(FencingService, make);

export const isFencingConfigured = Effect.serviceOption(FencingService).pipe(
  Effect.map(Option.isSome),
);

export const isFencingCorruptIfConfigured = Effect.serviceOption(FencingService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed(false),
      onSome: (fencing) => fencing.isCorrupt,
    }),
  ),
);

export const assertCanAccessThreadIfConfigured = (
  scope: Pick<McpInvocationScope, "thread" | "client">,
  thread: FencableThread,
) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (fencing) => fencing.assertCanAccessThread(scope, thread),
      }),
    ),
  );

export const assertCanAccessProjectIfConfigured = (
  scope: Pick<McpInvocationScope, "thread" | "client">,
  projectId: string,
) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (fencing) => fencing.assertCanAccessProject(scope, projectId),
      }),
    ),
  );

export const canAccessProjectIfConfigured = (
  scope: Pick<McpInvocationScope, "thread" | "client">,
  projectId: string,
): Effect.Effect<boolean> =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(true),
        onSome: (fencing) =>
          fencing.assertCanAccessProject(scope, projectId).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

export const canAccessThreadIfConfigured = (
  scope: Pick<McpInvocationScope, "thread" | "client">,
  thread: FencableThread,
) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(true),
        onSome: (fencing) => fencing.canAccessThread(scope, thread),
      }),
    ),
  );

export const isCallerPrivateIfConfigured = (scope: Pick<McpInvocationScope, "thread" | "client">) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(true),
        onSome: (fencing) => fencing.isCallerPrivate(scope),
      }),
    ),
  );

export const isProjectFencedIfConfigured = (projectId: string) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (fencing) => fencing.isProjectFenced(projectId),
      }),
    ),
  );

export const resolveThreadFenceIfConfigured = (thread: FencableThread) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<ThreadFenceResolution>({ fenced: false, reason: "open" }),
        onSome: (fencing) => fencing.resolveThreadFence(thread),
      }),
    ),
  );

export const isProviderPrivateIfConfigured = (providerInstanceId: string) =>
  Effect.serviceOption(FencingService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(true),
        onSome: (fencing) => fencing.isProviderPrivate(providerInstanceId),
      }),
    ),
  );

export const getPrivateTextGenerationModelSelectionIfConfigured = Effect.serviceOption(
  FencingService,
).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed<ModelSelection | null>(null),
      onSome: (fencing) => fencing.getPrivateTextGenerationModelSelection,
    }),
  ),
);

const fencedCloudCrossingMessage = (providerInstanceId: string) =>
  `This thread is fenced and '${providerInstanceId}' is a non-private (cloud) provider. Pick a private provider, or follow the 'unfenced' skill (~/.agents/skills/unfenced/SKILL.md) to scrub sensitive data from your brief and retry with allowCloudFromFenced: true.`;

const fencedRawHistoryCloudMessage = (providerInstanceId: string) =>
  `This thread is fenced and '${providerInstanceId}' is a non-private (cloud) provider. Agents cannot switch a fenced thread to a cloud model or merge raw fenced history into a cloud thread. Ask the user to make this change in the UI, or follow the 'unfenced' skill (~/.agents/skills/unfenced/SKILL.md) and send a scrubbed brief via delegate_task.`;

export const assertCanCrossToCloudFromFencedIfConfigured = Effect.fn(
  "FencingService.assertCanCrossToCloudFromFencedIfConfigured",
)(function* (input: {
  readonly sourceFenced: boolean;
  readonly targetProviderInstanceId: string;
  readonly allowCloudFromFenced?: boolean | undefined;
}) {
  if (!input.sourceFenced || input.allowCloudFromFenced === true) return;
  if (!(yield* isFencingConfigured)) return;
  const targetPrivate = yield* isProviderPrivateIfConfigured(input.targetProviderInstanceId);
  if (targetPrivate) return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: fencedCloudCrossingMessage(input.targetProviderInstanceId),
  });
});

export const assertCanTransferRawHistoryToProviderIfConfigured = Effect.fn(
  "FencingService.assertCanTransferRawHistoryToProviderIfConfigured",
)(function* (input: { readonly sourceFenced: boolean; readonly targetProviderInstanceId: string }) {
  if (!input.sourceFenced) return;
  if (!(yield* isFencingConfigured)) return;
  const targetPrivate = yield* isProviderPrivateIfConfigured(input.targetProviderInstanceId);
  if (targetPrivate) return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: fencedRawHistoryCloudMessage(input.targetProviderInstanceId),
  });
});

export function formatFencedProviderDisplayName(
  settings: Pick<ServerSettingsContract, "providerInstances"> | undefined,
  instanceId: ProviderInstanceId | string,
): string {
  const entry = settings?.providerInstances[instanceId as ProviderInstanceId];
  if (entry !== undefined) {
    const customName = entry.displayName?.trim();
    const driverName =
      entry.driver === "acpRegistry" ? undefined : PROVIDER_DISPLAY_NAMES[entry.driver];
    if (customName && driverName && !customName.toLowerCase().includes(driverName.toLowerCase())) {
      return `${driverName} (${customName})`;
    }
    if (customName) return customName;
    if (driverName) return driverName;
  }
  return PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind] ?? instanceId;
}

const ISOLATED_CLOUD_DELEGATE_DIR_PREFIX = "p3-fenced-cloud-delegate-";

function isolatedTempRoots(): ReadonlyArray<string> {
  const raw = NodePath.resolve(NodeOS.tmpdir());
  try {
    const real = NodeFS.realpathSync(raw);
    return real === raw ? [raw] : [raw, real];
  } catch {
    return [raw];
  }
}

/**
 * Returns true only for an isolated empty directory directly inside the OS temp
 * directory created for an authorized fenced -> cloud delegation.
 */
export function isIsolatedCloudDelegateWorkspace(worktreePath: string | null | undefined): boolean {
  if (!worktreePath) return false;
  const resolved = NodePath.resolve(worktreePath);
  const base = NodePath.basename(resolved);
  if (!base.startsWith(ISOLATED_CLOUD_DELEGATE_DIR_PREFIX)) return false;
  const dir = NodePath.dirname(resolved);
  return isolatedTempRoots().includes(dir);
}

/**
 * Creates a fresh, empty workspace directory outside the fenced project so an
 * authorized cloud delegate can only see material explicitly scrubbed into its brief.
 */
export const createIsolatedCloudDelegateWorkspace = Effect.fn(
  "FencingService.createIsolatedCloudDelegateWorkspace",
)(function* () {
  return yield* Effect.tryPromise({
    try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), ISOLATED_CLOUD_DELEGATE_DIR_PREFIX)),
    catch: (cause) =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Failed to create isolated workspace for cloud delegation: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
});

/**
 * Resolves the MCP tool fencing context for a thread or project.
 * Returns undefined when FencingService is not configured, and fails closed
 * (fenced with an empty private MCP allowlist) whenever fencing.json is corrupt.
 */
export const resolveAgentToolsFencingContext = Effect.fn(
  "FencingService.resolveAgentToolsFencingContext",
)(function* (input: {
  readonly fencing: Option.Option<Context.Service.Shape<typeof FencingService>>;
  readonly thread?: FencableThread | null | undefined;
  readonly projectId?: ProjectId | string | null | undefined;
}) {
  if (Option.isNone(input.fencing)) return undefined;
  const fencing = input.fencing.value;
  if (yield* fencing.isCorrupt) {
    return {
      fenced: true,
      privateMcpServerIds: new Set<string>(),
    };
  }
  const fenced =
    input.thread !== undefined && input.thread !== null
      ? (yield* fencing.resolveThreadFence(input.thread)).fenced
      : input.projectId !== undefined && input.projectId !== null
        ? yield* fencing.isProjectFenced(input.projectId)
        : false;
  const privateMcpServerIds = yield* fencing.getPrivateMcpServerIds;
  return {
    fenced,
    privateMcpServerIds,
  };
});
