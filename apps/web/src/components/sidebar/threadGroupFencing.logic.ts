import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import {
  getDefaultProviderInstanceModel,
  providerInstanceEntriesFor,
  resolveSelectableProviderInstanceEntry,
} from "../../providerInstances";
import {
  isProjectFencedInSnapshot,
  isProviderPrivateInSnapshot,
  resolveThreadFenceInSnapshot,
  type FencableClientThread,
  type FencingSnapshot,
} from "../../state/fencing";

export type ThreadGroupFenceStatus = "all" | "mixed" | "none" | "unknown";

export interface ThreadGroupFenceSummary {
  readonly status: ThreadGroupFenceStatus;
  readonly fencedCount: number;
  readonly unfencedCount: number;
  readonly totalCount: number;
}

export interface FencableGroupMember extends FencableClientThread {
  readonly environmentId: EnvironmentId;
  readonly group?: ThreadGroup | null | undefined;
  readonly archivedAt?: string | null | undefined;
}

export interface ThreadGroupChange<T extends FencableGroupMember = FencableGroupMember> {
  readonly thread: T;
  readonly group: ThreadGroup | null;
}

export interface MixedThreadGroupChange {
  readonly group: ThreadGroup;
  readonly fencedCount: number;
  readonly unfencedCount: number;
}

function memberKey(thread: Pick<FencableGroupMember, "environmentId" | "id">): string {
  return `${thread.environmentId}:${thread.id}`;
}

export function resolveThreadGroupFenceStatus(
  members: ReadonlyArray<FencableGroupMember>,
  getSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined,
): ThreadGroupFenceSummary {
  let unknown = false;
  let fencedCount = 0;
  let unfencedCount = 0;
  for (const member of members) {
    const { fenced, reason } = resolveThreadFenceInSnapshot(
      getSnapshot(member.environmentId),
      member,
    );
    if (reason === "unknown" || reason === "corrupt") unknown = true;
    if (fenced) {
      fencedCount += 1;
    } else {
      unfencedCount += 1;
    }
  }
  const totalCount = fencedCount + unfencedCount;
  const status: ThreadGroupFenceStatus = unknown
    ? "unknown"
    : totalCount === 0 || fencedCount === 0
      ? "none"
      : unfencedCount === 0
        ? "all"
        : "mixed";
  return { status, fencedCount, unfencedCount, totalCount };
}

export function wouldMixThreadGroupFencing(
  existingMembers: ReadonlyArray<FencableGroupMember>,
  incomingThreads: ReadonlyArray<FencableGroupMember>,
  getSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined,
): boolean {
  const combinedByKey = new Map<string, FencableGroupMember>();
  for (const member of existingMembers) {
    combinedByKey.set(memberKey(member), member);
  }
  for (const thread of incomingThreads) {
    combinedByKey.set(memberKey(thread), thread);
  }
  return resolveThreadGroupFenceStatus([...combinedByKey.values()], getSnapshot).status === "mixed";
}

/**
 * Returns every target group in `changes` that would contain both fenced and unfenced threads
 * after the change, skipping groups where no new thread is joining (e.g. a group rename).
 */
export function findMixedThreadGroupChanges<T extends FencableGroupMember>(
  allThreads: ReadonlyArray<T>,
  changes: ReadonlyArray<ThreadGroupChange<T>>,
  getSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined,
): ReadonlyArray<MixedThreadGroupChange> {
  const targetByThreadKey = new Map<string, ThreadGroup | null>();
  const targetGroupsById = new Map<string, ThreadGroup>();
  const addedToGroupIds = new Set<string>();

  for (const change of changes) {
    targetByThreadKey.set(memberKey(change.thread), change.group);
    if (change.group) {
      targetGroupsById.set(change.group.id, change.group);
      if (change.thread.group?.id !== change.group.id) {
        addedToGroupIds.add(change.group.id);
      }
    }
  }

  const mixed: MixedThreadGroupChange[] = [];
  for (const [groupId, group] of targetGroupsById) {
    if (!addedToGroupIds.has(groupId)) continue;
    const resultingMembers = new Map<string, FencableGroupMember>();
    for (const thread of allThreads) {
      if (thread.archivedAt != null) continue;
      const key = memberKey(thread);
      const nextGroup = targetByThreadKey.has(key) ? targetByThreadKey.get(key) : thread.group;
      if (nextGroup?.id === groupId) {
        resultingMembers.set(key, thread);
      }
    }
    for (const change of changes) {
      if (change.group?.id === groupId) {
        resultingMembers.set(memberKey(change.thread), change.thread);
      }
    }
    const summary = resolveThreadGroupFenceStatus([...resultingMembers.values()], getSnapshot);
    if (summary.status === "mixed") {
      mixed.push({
        group,
        fencedCount: summary.fencedCount,
        unfencedCount: summary.unfencedCount,
      });
    }
  }
  return mixed;
}

export function resolvePrivateModelSelectionForFencedDraft(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId | null;
  readonly snapshot: FencingSnapshot | undefined;
  readonly candidateSelection: ModelSelection | null | undefined;
}): ModelSelection | null {
  const { providers, settings, projectId, snapshot, candidateSelection } = input;
  if (candidateSelection && isProviderPrivateInSnapshot(snapshot, candidateSelection.instanceId)) {
    return candidateSelection;
  }
  const entries = providerInstanceEntriesFor(providers, settings, projectId).filter((entry) =>
    isProviderPrivateInSnapshot(snapshot, entry.instanceId),
  );
  const selected =
    resolveSelectableProviderInstanceEntry(entries, undefined) ??
    entries.find((entry) => entry.enabled);
  if (!selected) return null;
  const model = getDefaultProviderInstanceModel(providers, selected.instanceId);
  return model ? { instanceId: selected.instanceId, model } : null;
}

/**
 * Strips non-private cloud models from multi-model fanout selections when a draft moves into
 * a fenced workspace. Multi-model fanout requires at least two selections, so fewer than two
 * remaining private selections clears fanout back to single-model mode.
 */
export function filterPrivateFanoutSelections(
  selections: ReadonlyArray<ModelSelection> | null,
  snapshot: FencingSnapshot | undefined,
): ReadonlyArray<ModelSelection> | null {
  if (selections === null || selections.length === 0) {
    return selections;
  }
  const privateOnly = selections.filter((selection) =>
    isProviderPrivateInSnapshot(snapshot, selection.instanceId),
  );
  return privateOnly.length >= 2 ? privateOnly : null;
}

// A selection can outlive a project move or a privacy change. Only the current
// destination and the actual providers about to receive this send determine consent.
export function fanoutPrivacy(
  snapshot: FencingSnapshot | null,
  projectId: string,
  draftFenced: boolean,
  ids: readonly string[],
) {
  if (!snapshot || snapshot.corrupt || snapshot.unavailable) return null;
  const protectedSend = draftFenced || isProjectFencedInSnapshot(snapshot, projectId);
  const cloud = new Set(
    protectedSend ? ids.filter((id) => !isProviderPrivateInSnapshot(snapshot, id)) : [],
  );
  return { protectedSend, cloud };
}
