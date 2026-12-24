import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FencedReferenceApproval } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  contextThreadReferences,
  type ContextThreadReference,
} from "@t3tools/shared/fencingPolicy";
import { getMessages, msg } from "gt-react";

import { readLocalApi } from "../../localApi";
import { readThreadShells } from "../../state/entities";
import {
  isProviderPrivateInSnapshot,
  readFencingSnapshot,
  refreshFencingSnapshot,
  resolveThreadFenceInSnapshot,
  type FencingSnapshot,
} from "../../state/fencing";

export function classifyContextReferences(input: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly currentThreadId: ThreadId | null;
  readonly references: readonly ContextThreadReference[];
  readonly allShells: readonly EnvironmentThreadShell[];
  readonly getSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined;
}) {
  const warnings: Array<ScopedThreadRef & { title: string }> = [];
  const approvals: ScopedThreadRef[] = [];
  for (const { environmentId, threadId, title } of input.references) {
    const remote = environmentId !== input.currentEnvironmentId;
    if (!remote && threadId === input.currentThreadId) continue;
    const shell = input.allShells.find(
      (s) => s.environmentId === environmentId && s.id === threadId,
    );
    const needsConfirmation =
      !shell || resolveThreadFenceInSnapshot(input.getSnapshot(environmentId), shell).fenced;
    if (needsConfirmation) {
      warnings.push({ environmentId, threadId, title: shell?.title || title?.trim() || threadId });
    }
    // The receiving server can independently verify only its own threads.
    if (remote || needsConfirmation) approvals.push({ environmentId, threadId });
  }
  return { warnings, approvals };
}

export async function prepareContextReferenceApprovals(input: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly currentThreadId: ThreadId | null;
  readonly records: readonly ComposerContextRecord[];
  readonly providerInstanceIds: readonly ProviderInstanceId[];
}) {
  const result = new Map<ProviderInstanceId, FencedReferenceApproval>();
  const references = contextThreadReferences(input.records);
  if (!references.length) return result;
  const destination = readFencingSnapshot(input.currentEnvironmentId);
  const cloud = new Set(
    input.providerInstanceIds.filter((id) => !isProviderPrivateInSnapshot(destination, id)),
  );
  if (!cloud.size) return result;

  // Join a cold load and recheck even warm remote state before authorizing a cloud send.
  const remoteIds = new Set(references.map((ref) => ref.environmentId));
  remoteIds.delete(input.currentEnvironmentId);
  const remoteSnapshots = new Map(
    await Promise.all(
      [...remoteIds].map(
        async (id) => [id, await refreshFencingSnapshot(id, { userInitiated: true })] as const,
      ),
    ),
  );
  const { warnings, approvals } = classifyContextReferences({
    ...input,
    references,
    allShells: readThreadShells(),
    getSnapshot: (id) =>
      id === input.currentEnvironmentId
        ? readFencingSnapshot(id)
        : (remoteSnapshots.get(id) ?? undefined),
  });
  if (warnings.length) {
    const m = await getMessages();
    const titles = warnings.map((ref) => ref.title.replace(/[\r\n]+/g, " ")).join(", ");
    const prompt = m(
      msg`Share context from fenced or unverified threads (${{ titles }}) with cloud providers (${{ providers: [...cloud].join(", ") }}) for this message only?`,
    );
    const api = readLocalApi();
    const confirmed = api
      ? await api.dialogs.confirm(prompt)
      : typeof window !== "undefined" && window.confirm(prompt);
    if (!confirmed) return null;
  }
  if (approvals.length) {
    for (const providerInstanceId of cloud) {
      result.set(providerInstanceId, { providerInstanceId, references: approvals });
    }
  }
  return result;
}
