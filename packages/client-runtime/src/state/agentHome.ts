import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AgentHome } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentThreadShell } from "./shell.ts";
import { hasUnseenCompletion, type ThreadUnseenCompletionInput } from "./threadStatus.ts";

export type AgentHomeThreadLike = {
  readonly source?: { readonly hermesHome?: AgentHome | undefined } | undefined;
};

export function getAgentHome(
  thread: AgentHomeThreadLike | null | undefined,
): AgentHome | undefined {
  return thread?.source?.hermesHome;
}

export function isAgentHomeThread(thread: AgentHomeThreadLike | null | undefined): boolean {
  return getAgentHome(thread) !== undefined;
}

export function isActiveAgentHome(
  thread: Pick<EnvironmentThreadShell, "providerInstanceId" | "archivedAt"> & AgentHomeThreadLike,
): boolean {
  const home = getAgentHome(thread);
  return home !== undefined && thread.providerInstanceId === home.instanceId && !thread.archivedAt;
}

export function canShareAgentHomeThreadWithGuest(
  thread: AgentHomeThreadLike | null | undefined,
  environmentAllowsGuestShare: boolean,
): boolean {
  return environmentAllowsGuestShare && !isAgentHomeThread(thread);
}

export function isAgentHomeUnread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id"> & ThreadUnseenCompletionInput,
  activeThreadKey?: string | null,
): boolean {
  if (activeThreadKey != null && `${thread.environmentId}:${thread.id}` === activeThreadKey) {
    return false;
  }
  return hasUnseenCompletion(thread);
}

export function selectAgentHomeThreads<
  T extends Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "providerInstanceId" | "archivedAt"
  > &
    AgentHomeThreadLike,
>(
  threads: ReadonlyArray<T>,
  options?: {
    readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
    readonly environmentId?: EnvironmentId | "all" | undefined;
  },
): ReadonlyArray<T> {
  const scopedProjectKeys = options?.scopedProjectKeys ?? null;
  const environmentId = options?.environmentId;
  const active = threads.filter((thread) => {
    if (!isActiveAgentHome(thread)) return false;
    if (
      environmentId !== undefined &&
      environmentId !== "all" &&
      thread.environmentId !== environmentId
    ) {
      return false;
    }
    if (
      scopedProjectKeys !== null &&
      !scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)
    ) {
      return false;
    }
    return true;
  });
  return [...active].sort((a, b) => {
    const nameCompare = getAgentHome(a)!.name.localeCompare(getAgentHome(b)!.name);
    if (nameCompare !== 0) return nameCompare;
    const envCompare = a.environmentId.localeCompare(b.environmentId);
    if (envCompare !== 0) return envCompare;
    return a.id.localeCompare(b.id);
  });
}

export function agentHomeHasDuplicateNames(
  threads: ReadonlyArray<AgentHomeThreadLike>,
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    const name = getAgentHome(thread)?.name;
    if (name !== undefined) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const duplicates = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) duplicates.add(name);
  }
  return duplicates;
}
