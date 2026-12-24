import { useAtomValue } from "@effect/atom-react";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import {
  credentialConnectionId,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  type FenceRules,
  type ThreadFenceResolution,
  isProviderPrivateInState,
  resolveThreadFenceInState,
} from "@t3tools/shared/fencingPolicy";
export type { ThreadFenceResolution, ThreadFenceReason } from "@t3tools/shared/fencingPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPrimaryEnvironmentId, useEnvironmentHttpBaseUrl } from "./environments";
import { environmentIdsKey } from "./environmentAtomList";
import { environmentSession, preparedConnectionsAtom } from "./session";

export interface FencingState extends FenceRules {
  /** Dedicated private text generation model override for fenced threads/projects. */
  readonly privateTextGenerationModelSelection?: ModelSelection | null;
}

export interface FencingSnapshot {
  readonly state: FencingState;
  readonly defaultPrivateProviderInstanceIds: ReadonlyArray<string>;
  readonly corrupt?: boolean | undefined;
  readonly unavailable?: boolean;
}

export interface FencableClientThread {
  readonly id: string;
  readonly projectId: string;
  readonly modelSelection?: { readonly instanceId: string } | undefined;
  readonly runtime?: { readonly providerInstanceId?: string | null | undefined } | null | undefined;
  readonly providerInstanceHistory?: ReadonlyArray<string> | undefined;
}

const EMPTY_FENCING_SNAPSHOT: FencingSnapshot = {
  unavailable: true,
  state: {
    privateProviderInstanceIds: [],
    cloudProviderInstanceIds: [],
    fencedProjectIds: [],
    fencedThreadIds: [],
    unfencedThreadIds: [],
  },
  defaultPrivateProviderInstanceIds: [],
};

export function isProviderPrivateInSnapshot(
  snapshot: FencingSnapshot | undefined,
  providerInstanceId: string,
  _displayName?: string | null,
  _driver?: string | null,
  _baseUrl?: string | null,
): boolean {
  return (
    !!snapshot &&
    !snapshot.corrupt &&
    !snapshot.unavailable &&
    isProviderPrivateInState(snapshot.state, providerInstanceId)
  );
}

export function isMcpServerPrivateInSnapshot(
  snapshot: FencingSnapshot | undefined,
  serverId: string | undefined,
): boolean {
  if (!serverId) return false;
  if (snapshot?.corrupt || snapshot?.unavailable) return false;
  return snapshot?.state.privateMcpServerIds?.includes(serverId) === true;
}

export function isProjectFencedInSnapshot(
  snapshot: FencingSnapshot | undefined,
  projectId: string,
): boolean {
  if (!snapshot || snapshot.unavailable || snapshot.corrupt) return true;
  return snapshot?.state.fencedProjectIds.includes(projectId) === true;
}

export type ProjectFenceStatus = "all" | "mixed" | "none" | "unknown";

// The project setting is a default. An explicit thread exception always wins.
export function projectFenceStatus(
  refs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly projectId: string }>,
  getSnapshot: (id: EnvironmentId) => FencingSnapshot | undefined,
): ProjectFenceStatus {
  let fenced = 0;
  for (const ref of refs) {
    const snapshot = getSnapshot(ref.environmentId);
    if (!snapshot || snapshot.corrupt || snapshot.unavailable) return "unknown";
    if (isProjectFencedInSnapshot(snapshot, ref.projectId)) fenced++;
  }
  return fenced === 0 ? "none" : fenced === refs.length ? "all" : "mixed";
}

// Keep the protective default for access checks, but never offer an "unfence"
// action when there is no verified lock to remove.
export function threadFenceMenuState(fence: ThreadFenceResolution) {
  return fence.reason === "unknown" || fence.reason === "corrupt" ? {} : { isFenced: fence.fenced };
}

export function resolveThreadFenceInSnapshot(
  snapshot: FencingSnapshot | undefined,
  thread: FencableClientThread,
): ThreadFenceResolution {
  return resolveThreadFenceInState(
    snapshot?.unavailable ? undefined : snapshot?.state,
    {
      id: thread.id,
      projectId: thread.projectId,
      modelSelection: thread.modelSelection,
      providerInstanceId: thread.runtime?.providerInstanceId,
      providerInstanceHistory: thread.providerInstanceHistory,
    },
    snapshot?.corrupt,
  );
}

function originOf(urlString: string): string | null {
  try {
    return new URL(urlString).origin;
  } catch {
    return null;
  }
}

function readConnectionForEnvironment(environmentId: EnvironmentId) {
  const prepared = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  return Option.isSome(prepared) ? prepared.value : null;
}

async function authorizeFencingRequest(
  environmentId: EnvironmentId,
  prepared: PreparedConnection | null,
  url: string,
  headers: Headers,
  init: RequestInit,
): Promise<RequestCredentials | null> {
  const auth = prepared?.httpAuthorization ?? null;
  if (auth?._tag === "Bearer") {
    headers.set("Authorization", `Bearer ${auth.token}`);
    return "omit";
  }
  if (auth?._tag === "Dpop") {
    // A paired host renews with that host. Never use a relay or the desktop token for this path.
    const direct = auth.directConnection;
    const method = init.method;
    if (
      !direct ||
      prepared?.environmentId !== environmentId ||
      prepared.target._tag !== "BearerConnectionTarget" ||
      credentialConnectionId(prepared.target.connectionId) !== direct.connectionId ||
      direct.httpBaseUrl !== prepared.httpBaseUrl ||
      (method !== "GET" && method !== "POST")
    )
      return null;
    const runtime = appAtomRegistry.get(connectionAtomRuntime);
    if (!AsyncResult.isSuccess(runtime)) return null;
    const signed = await Effect.runPromise(
      Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
        const { accessToken } = yield* remote.authorizeDirectDpopHttp(direct);
        const proof = yield* signer.createProof({ method, url, accessToken });
        return { accessToken, proof };
      }).pipe(Effect.provide(runtime.value)),
      { signal: init.signal ?? undefined },
    );
    headers.set("Authorization", `DPoP ${signed.accessToken}`);
    headers.set("DPoP", signed.proof);
    return "omit";
  }
  const primaryEnvId = readPrimaryEnvironmentId();
  const isPrimary = primaryEnvId !== null && environmentId === primaryEnvId;
  if (isPrimary) {
    const requestOrigin = originOf(url);
    const primaryOrigin =
      typeof window !== "undefined" ? originOf(resolvePrimaryEnvironmentHttpUrl("/")) : null;
    if (requestOrigin !== null && primaryOrigin !== null && requestOrigin === primaryOrigin) {
      const primaryToken = await readDesktopPrimaryBearerToken().catch(() => null);
      if (primaryToken) {
        headers.set("Authorization", `Bearer ${primaryToken}`);
        return "omit";
      }
      return "include";
    }
  }
  // Same-origin browser fallback only; never send credentials across origins.
  if (
    typeof window !== "undefined" &&
    originOf(url) !== null &&
    originOf(url) === window.location.origin
  ) {
    return "include";
  }
  return null;
}

type FencingFetchOutcome =
  | { readonly ok: true; readonly snapshot: FencingSnapshot }
  | { readonly ok: false; readonly error: string };

function environmentLabelFor(environmentId: EnvironmentId): string {
  return readConnectionForEnvironment(environmentId)?.label ?? environmentId;
}

async function fencingFetchDetailed(
  environmentId: EnvironmentId,
  init: RequestInit,
): Promise<FencingFetchOutcome> {
  const prepared = readConnectionForEnvironment(environmentId);
  const primaryEnvId = readPrimaryEnvironmentId();
  const baseUrl =
    prepared?.httpBaseUrl ??
    (primaryEnvId !== null && environmentId === primaryEnvId && typeof window !== "undefined"
      ? resolvePrimaryEnvironmentHttpUrl("/").replace(/\/+$/, "")
      : null);
  if (!baseUrl) {
    const m = await getMessages();
    return { ok: false, error: m(msg("Environment is not connected.")) };
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/api/fencing`;
  const headers = new Headers(init.headers);
  const credentials = await authorizeFencingRequest(environmentId, prepared, url, headers, init);
  if (!credentials) {
    const m = await getMessages();
    return { ok: false, error: m(msg("Missing authorization for this environment.")) };
  }
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(url, {
    ...init,
    headers,
    credentials,
    redirect: "error",
  });
  if (!response.ok) {
    let message = `Server returned HTTP ${response.status}.`;
    try {
      const payload = (await response.json()) as { readonly message?: unknown } | null;
      if (typeof payload?.message === "string" && payload.message.trim().length > 0) {
        message = payload.message.trim();
      }
    } catch {
      // Ignore non-JSON error bodies.
    }
    return { ok: false, error: message };
  }
  return { ok: true, snapshot: (await response.json()) as FencingSnapshot };
}

async function fencingFetch(
  environmentId: EnvironmentId,
  init: RequestInit,
): Promise<FencingSnapshot | null> {
  const outcome = await fencingFetchDetailed(environmentId, init);
  return outcome.ok ? outcome.snapshot : null;
}

const FAILED_RETRY_COOLDOWN_MS = 5_000;

interface FencingStoreState {
  readonly snapshotsByEnv: Record<string, FencingSnapshot>;
  readonly setSnapshot: (environmentId: EnvironmentId, snapshot: FencingSnapshot) => void;
}

const useFencingStore = create<FencingStoreState>((set) => ({
  snapshotsByEnv: {},
  setSnapshot: (environmentId, snapshot) =>
    set((prev) => ({
      snapshotsByEnv: { ...prev.snapshotsByEnv, [environmentId]: snapshot },
    })),
}));

// Each response carries the whole state, so an environment's requests run in order. A queued request
// takes its URL and credentials together from the connection at the time it runs.
const REQUEST_TIMEOUT_MS = 15_000;
const requestQueueByEnv = new Map<string, Promise<unknown>>();

function runInOrder<T>(environmentId: EnvironmentId, request: () => Promise<T>): Promise<T> {
  const result = (requestQueueByEnv.get(environmentId) ?? Promise.resolve()).then(request);
  requestQueueByEnv.set(
    environmentId,
    result.catch(() => null),
  );
  return result;
}
const lastFailureAtByEnv = new Map<string, number>();

const inflightLoads = new Map<EnvironmentId, Promise<FencingSnapshot | null>>();

export function refreshFencingSnapshot(
  environmentId: EnvironmentId,
  options?: { readonly userInitiated?: boolean },
): Promise<FencingSnapshot | null> {
  const pending = inflightLoads.get(environmentId);
  if (pending) return pending;
  const lastFailure = lastFailureAtByEnv.get(environmentId);
  if (
    !options?.userInitiated &&
    lastFailure !== undefined &&
    Date.now() - lastFailure < FAILED_RETRY_COOLDOWN_MS
  ) {
    return Promise.resolve(null);
  }
  const request = runInOrder(environmentId, async () => {
    const snapshot = await fencingFetch(environmentId, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => null);
    if (snapshot) lastFailureAtByEnv.delete(environmentId);
    else lastFailureAtByEnv.set(environmentId, Date.now());
    useFencingStore.getState().setSnapshot(environmentId, snapshot ?? EMPTY_FENCING_SNAPSHOT);
    return snapshot;
  }).finally(() => inflightLoads.delete(environmentId));
  inflightLoads.set(environmentId, request);
  return request;
}

export function readFencingSnapshot(environmentId: EnvironmentId): FencingSnapshot {
  return useFencingStore.getState().snapshotsByEnv[environmentId] ?? EMPTY_FENCING_SNAPSHOT;
}

// Share a single focus listener and retry timer across all rows for one environment.
const subscriptions = new Map<EnvironmentId, { count: number; dispose: () => void }>();
function observeFencing(id: EnvironmentId) {
  let entry = subscriptions.get(id);
  if (!entry) {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      void refreshFencingSnapshot(id).then((snapshot) => {
        if (!active) return;
        clearTimeout(timer);
        if (!snapshot) timer = setTimeout(refresh, FAILED_RETRY_COOLDOWN_MS);
      });
    };
    window.addEventListener("focus", refresh);
    entry = {
      count: 0,
      dispose: () => {
        active = false;
        clearTimeout(timer);
        window.removeEventListener("focus", refresh);
      },
    };
    subscriptions.set(id, entry);
    refresh();
  }
  const current = entry;
  current.count++;
  return () => {
    if (--current.count > 0) return;
    current.dispose();
    subscriptions.delete(id);
  };
}

export function useFencingSnapshot(environmentId: EnvironmentId | null): FencingSnapshot {
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const snapshot = useFencingStore((state) =>
    environmentId ? state.snapshotsByEnv[environmentId] : undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to server privacy state for this connection
  useEffect(() => {
    if (environmentId && httpBaseUrl) return observeFencing(environmentId);
  }, [environmentId, httpBaseUrl]);
  return snapshot ?? EMPTY_FENCING_SNAPSHOT;
}

export function useFencingSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Readonly<Record<string, FencingSnapshot>> {
  const snapshotsByEnv = useFencingStore((state) => state.snapshotsByEnv);
  const preparedConnections = useAtomValue(
    preparedConnectionsAtom(environmentIdsKey(environmentIds)),
  );
  const readyIds: Array<EnvironmentId> = [];
  for (let i = 0; i < environmentIds.length; i++) {
    const id = environmentIds[i]!;
    const prepared = preparedConnections[i];
    if (
      prepared !== undefined &&
      Option.isSome(prepared) &&
      prepared.value.httpBaseUrl &&
      !readyIds.includes(id)
    ) {
      readyIds.push(id);
    }
  }
  const key = readyIds.join("\0");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- share server privacy subscriptions across grouped projects
  useEffect(() => {
    if (!key) return;
    const stops = (key.split("\0") as Array<EnvironmentId>).map(observeFencing);
    return () => {
      for (const stop of stops) stop();
    };
  }, [key]);
  const result: Record<string, FencingSnapshot> = {};
  for (const id of environmentIds) result[id] = snapshotsByEnv[id] ?? EMPTY_FENCING_SNAPSHOT;
  return result;
}

export type FencingMutation =
  | {
      readonly action: "set_provider_private";
      readonly providerInstanceId: string;
      readonly isPrivate: boolean;
    }
  | {
      readonly action: "set_native_tool_trust";
      readonly providerInstanceId: string;
      readonly trusted: boolean;
    }
  | { readonly action: "set_project_fenced"; readonly projectId: string; readonly fenced: boolean }
  | { readonly action: "set_thread_fenced"; readonly threadId: string; readonly fenced: boolean }
  | {
      readonly action: "set_mcp_server_private";
      readonly serverId: string;
      readonly isPrivate: boolean;
    }
  | {
      readonly action: "set_private_text_generation_model";
      readonly modelSelection: ModelSelection | null;
    }
  | { readonly action: "recover_corrupt_state" };

export type FencingMutationResult =
  | {
      readonly ok: true;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly snapshot: FencingSnapshot;
    }
  | {
      readonly ok: false;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly error: string;
    };

export function mutateFencingDetailed(
  environmentId: EnvironmentId,
  mutation: FencingMutation,
  // Recheck after any earlier privacy changes to this machine have settled.
  validate?: () => Promise<string | undefined>,
): Promise<FencingMutationResult> {
  return runInOrder(environmentId, async () => {
    if (validate) {
      const error = await validate();
      if (error)
        return {
          ok: false,
          environmentId,
          environmentLabel: environmentLabelFor(environmentId),
          error,
        };
    }
    return sendFencingMutationDetailed(environmentId, mutation);
  });
}

async function sendFencingMutationDetailed(
  environmentId: EnvironmentId,
  mutation: FencingMutation,
): Promise<FencingMutationResult> {
  const environmentLabel = environmentLabelFor(environmentId);
  try {
    const outcome = await fencingFetchDetailed(environmentId, {
      method: "POST",
      body: JSON.stringify(mutation),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (outcome.ok) {
      lastFailureAtByEnv.delete(environmentId);
      useFencingStore.getState().setSnapshot(environmentId, outcome.snapshot);
      return { ok: true, environmentId, environmentLabel, snapshot: outcome.snapshot };
    }
    return { ok: false, environmentId, environmentLabel, error: outcome.error };
  } catch (error) {
    const m = await getMessages();
    return {
      ok: false,
      environmentId,
      environmentLabel,
      error: error instanceof Error && error.message ? error.message : m(msg("Request failed.")),
    };
  }
}

async function mutateFencing(
  environmentId: EnvironmentId,
  mutation: FencingMutation,
): Promise<FencingSnapshot | null> {
  const result = await mutateFencingDetailed(environmentId, mutation);
  return result.ok ? result.snapshot : null;
}

export function setProviderPrivateDetailed(
  environmentId: EnvironmentId,
  providerInstanceId: string,
  isPrivate: boolean,
) {
  return mutateFencingDetailed(environmentId, {
    action: "set_provider_private",
    providerInstanceId,
    isPrivate,
  });
}

export function setNativeToolTrustDetailed(
  environmentId: EnvironmentId,
  providerInstanceId: string,
  trusted: boolean,
) {
  return mutateFencingDetailed(environmentId, {
    action: "set_native_tool_trust",
    providerInstanceId,
    trusted,
  });
}

export function setProjectFencedDetailed(
  environmentId: EnvironmentId,
  projectId: string,
  fenced: boolean,
) {
  return mutateFencingDetailed(environmentId, {
    action: "set_project_fenced",
    projectId,
    fenced,
  });
}

export function setProjectFenced(environmentId: EnvironmentId, projectId: string, fenced: boolean) {
  return mutateFencing(environmentId, {
    action: "set_project_fenced",
    projectId,
    fenced,
  });
}

export function setThreadFencedDetailed(
  environmentId: EnvironmentId,
  threadId: string,
  fenced: boolean,
) {
  return mutateFencingDetailed(environmentId, {
    action: "set_thread_fenced",
    threadId,
    fenced,
  });
}

export function setPrivateTextGenerationModelSelection(
  environmentId: EnvironmentId,
  modelSelection: ModelSelection | null,
) {
  return mutateFencing(environmentId, {
    action: "set_private_text_generation_model",
    modelSelection,
  });
}

export function setMcpServerPrivateDetailed(
  environmentId: EnvironmentId,
  serverId: string,
  isPrivate: boolean,
) {
  return mutateFencingDetailed(environmentId, {
    action: "set_mcp_server_private",
    serverId,
    isPrivate,
  });
}
