import { msg } from "gt-i18n";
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

// Reports are runless assistant items. Keep their attribution even after the home is disabled.
export function isAgentHomeReport(
  item: { readonly id: string; readonly runId: string | null } | null | undefined,
): boolean {
  return item?.runId === null && item.id.startsWith("home:report:");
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

export type AgentHomeStatus = "unbound" | "active" | "paused_archived" | "paused_provider_mismatch";

export function agentHomeStatusSummary(
  thread:
    | (Pick<EnvironmentThreadShell, "providerInstanceId" | "archivedAt"> & AgentHomeThreadLike)
    | null
    | undefined,
): AgentHomeStatus {
  const home = getAgentHome(thread);
  if (home === undefined || !thread) return "unbound";
  if (thread.archivedAt !== null) return "paused_archived";
  if (thread.providerInstanceId !== home.instanceId) return "paused_provider_mismatch";
  return "active";
}

export function agentHomePauseReason(status: AgentHomeStatus) {
  if (status === "paused_archived") return msg("Unarchive this thread to resume reports.");
  if (status === "paused_provider_mismatch")
    return msg("Switch back to the original provider to resume reports.");
  return null;
}

export function slugifyAgentHomeSlot(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
  if (cleaned.length === 0 || cleaned === "hermes-home") return "agent";
  return cleaned;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildAgentHomeBindCommand(input: {
  readonly slot: string;
  readonly name: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly instanceId: string;
  readonly baseDir?: string | undefined;
}): string {
  const parts = [
    "t3 agent bind",
    shellQuote(slugifyAgentHomeSlot(input.slot)),
    "--name",
    shellQuote(input.name.trim() || "Agent"),
    "--thread",
    shellQuote(input.threadId),
    "--project",
    shellQuote(input.projectId),
    "--instance",
    shellQuote(input.instanceId),
  ];
  if (input.baseDir && input.baseDir.trim().length > 0) {
    parts.push("--base-dir", shellQuote(input.baseDir.trim()));
  }
  return parts.join(" ");
}

export function buildAgentHomePostCommand(): string {
  return "printf '%s\\n' 'Status update from my bot' | t3 agent post -";
}

export function buildAgentHomeListCommand(baseDir?: string | undefined): string {
  if (baseDir && baseDir.trim().length > 0) {
    return `t3 agent list --base-dir ${shellQuote(baseDir.trim())}`;
  }
  return "t3 agent list";
}

export function buildAgentHomeDisableCommand(input: {
  readonly slot?: string | undefined;
  readonly bindingId?: string | undefined;
  readonly baseDir?: string | undefined;
}): string | null {
  const slot = input.slot?.trim();
  const bindingId = input.bindingId?.trim();
  if (!slot && !bindingId) return null;
  const parts = ["t3 agent disable"];
  if (slot) parts.push(shellQuote(slot));
  if (bindingId) parts.push("--binding", shellQuote(bindingId));
  if (input.baseDir && input.baseDir.trim().length > 0) {
    parts.push("--base-dir", shellQuote(input.baseDir.trim()));
  }
  return parts.join(" ");
}
