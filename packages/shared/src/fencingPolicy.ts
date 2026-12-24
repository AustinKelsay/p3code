import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export type ContextThreadReference = ScopedThreadRef & { readonly title?: string };

export function contextThreadReferences(records: readonly ComposerContextRecord[]) {
  const refs = new Map<string, ContextThreadReference>();
  const add = (ref: ContextThreadReference) => {
    const key = JSON.stringify([ref.environmentId, ref.threadId]);
    if (!refs.has(key)) refs.set(key, ref);
  };
  for (const record of records) {
    if (record.kind === "thread" && "threadId" in record) {
      add({ environmentId: record.environmentId, threadId: record.threadId, title: record.title });
    } else if (record.kind === "response" && "citation" in record) {
      const { environmentId, threadId } = record.citation;
      add({ environmentId, threadId });
      for (const sub of record.subagents ?? []) {
        add({
          environmentId: sub.environmentId ?? environmentId,
          threadId: sub.threadId,
          title: sub.title,
        });
      }
    }
  }
  return [...refs.values()];
}

// Decisions are pure. The server owns the state and rechecks at execution time.
// The same rules drive the UI, including the precedence of an explicit exception.
export interface FenceRules {
  readonly privateProviderInstanceIds: readonly string[];
  readonly cloudProviderInstanceIds: readonly string[];
  readonly fencedProjectIds: readonly string[];
  readonly fencedThreadIds: readonly string[];
  readonly unfencedThreadIds: readonly string[];
  readonly trustedNativeToolProviderIds?: readonly string[];
  readonly privateMcpServerIds?: readonly string[];
}

export interface FenceSubject {
  readonly id: string;
  readonly projectId: string;
  readonly providerInstanceId?: string | null | undefined;
  readonly modelSelection?: { readonly instanceId: string } | undefined;
  readonly providerInstanceHistory?: readonly string[] | undefined;
}

export type ThreadFenceReason =
  | "thread"
  | "project"
  | "provider"
  | "unfenced"
  | "open"
  | "corrupt"
  | "unknown";
export interface ThreadFenceResolution {
  readonly fenced: boolean;
  readonly reason: ThreadFenceReason;
}

export function isProviderPrivateInState(state: FenceRules, id: string): boolean {
  return (
    state.privateProviderInstanceIds.includes(id) && !state.cloudProviderInstanceIds.includes(id)
  );
}

export function resolveThreadFenceInState(
  state: FenceRules | undefined,
  thread: FenceSubject,
  corrupt = false,
): ThreadFenceResolution {
  if (corrupt) return { fenced: true, reason: "corrupt" };
  if (!state) return { fenced: true, reason: "unknown" };
  if (state.unfencedThreadIds.includes(thread.id)) return { fenced: false, reason: "unfenced" };
  if (state.fencedThreadIds.includes(thread.id)) return { fenced: true, reason: "thread" };
  if (state.fencedProjectIds.includes(thread.projectId)) return { fenced: true, reason: "project" };
  if (
    [
      thread.providerInstanceId,
      thread.modelSelection?.instanceId,
      ...(thread.providerInstanceHistory ?? []),
    ].some((id) => id != null && isProviderPrivateInState(state, id))
  ) {
    return { fenced: true, reason: "provider" };
  }
  return { fenced: false, reason: "open" };
}

export function resolveFencedToolMode(state: FenceRules, id: string, supportsIsolation: boolean) {
  if (!isProviderPrivateInState(state, id)) return null;
  if (supportsIsolation) return "managed" as const;
  return state.trustedNativeToolProviderIds?.includes(id) ? ("trusted" as const) : null;
}
