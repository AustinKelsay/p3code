import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ComposerContextRecord, EnvironmentId, ThreadId } from "@t3tools/contracts";

import { resolveThreadFenceInSnapshot, type FencingSnapshot } from "../../state/fencing";

export interface FencedContextReference {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}

export function findFencedContextReferences(input: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly currentThreadId: ThreadId | null;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly allShells: ReadonlyArray<EnvironmentThreadShell>;
  readonly getSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined;
}): ReadonlyArray<FencedContextReference> {
  const shellsByKey = new Map<string, EnvironmentThreadShell>();
  const shellsById = new Map<ThreadId, EnvironmentThreadShell>();
  for (const shell of input.allShells) {
    shellsByKey.set(`${shell.environmentId}:${shell.id}`, shell);
    if (shell.environmentId === input.currentEnvironmentId) {
      shellsById.set(shell.id, shell);
    }
  }

  const found = new Map<string, FencedContextReference>();
  const checkShell = (shell: EnvironmentThreadShell | undefined, fallbackTitle?: string) => {
    if (!shell) return;
    if (shell.environmentId === input.currentEnvironmentId && shell.id === input.currentThreadId) {
      return;
    }
    const key = `${shell.environmentId}:${shell.id}`;
    if (found.has(key)) return;
    const fence = resolveThreadFenceInSnapshot(input.getSnapshot(shell.environmentId), shell);
    // The destination server cannot verify another environment’s lock.
    if (fence.fenced || shell.environmentId !== input.currentEnvironmentId) {
      found.set(key, {
        environmentId: shell.environmentId,
        threadId: shell.id,
        title: shell.title || fallbackTitle?.trim() || shell.id,
      });
    }
  };

  for (const record of input.records) {
    if (record.kind === "thread" && "threadId" in record && "environmentId" in record) {
      const shell = shellsByKey.get(`${record.environmentId}:${record.threadId}`);
      checkShell(
        shell,
        "title" in record && typeof record.title === "string" ? record.title : undefined,
      );
    } else if (record.kind === "response" && "citation" in record) {
      const citation = record.citation as { readonly threadId?: ThreadId | undefined };
      if (citation.threadId) {
        checkShell(shellsById.get(citation.threadId));
      }
      const subagents = (
        record as { readonly subagents?: ReadonlyArray<{ readonly threadId?: ThreadId }> }
      ).subagents;
      for (const sub of subagents ?? []) {
        if (sub.threadId) {
          checkShell(shellsById.get(sub.threadId));
        }
      }
    }
  }

  return [...found.values()];
}
