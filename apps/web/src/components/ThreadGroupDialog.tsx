import { FenceBadge } from "./FenceBadge";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { ThreadGroup } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon, LockIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { readLocalApi } from "../localApi";
import {
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
  useThreadShells,
  useDelegatedUnderParent,
} from "../state/entities";
import { readFencingSnapshot, useFencingSnapshots } from "../state/fencing";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  findMixedThreadGroupChanges,
  resolveThreadGroupFenceStatus,
  wouldMixThreadGroupFencing,
} from "./sidebar/threadGroupFencing.logic";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ThreadGroupDialog request={request} close={close} />
    </DialogWindow>
  );
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each group that does not hold all of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return [...threadGroups(filterVisibleThreadListThreads(readThreadShells())).values()]
    .map((members) => members[0]!.group!)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]): Promise<boolean> => {
    const mixedGroups = findMixedThreadGroupChanges(
      readThreadShells(),
      changes,
      readFencingSnapshot,
    );
    if (mixedGroups.length > 0) {
      const groupNames = mixedGroups.map((entry) => `"${entry.group.name}"`).join(", ");
      const promptText = gt`Mixing fenced and unfenced threads in ${{ groups: groupNames }} shares the group name across every thread in the group, including unfenced threads that cloud models can see. Continue?`;
      const api = readLocalApi();
      const confirmed = await (api
        ? api.dialogs.confirm(promptText)
        : Promise.resolve(typeof window !== "undefined" ? window.confirm(promptText) : false));
      if (!confirmed) return false;
    }
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
    return true;
  };
}

function ThreadGroupDialog({ request, close }: { request: Request; close: () => void }) {
  const gt = useGT();
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  const membersByGroupId = threadGroups(all);
  const groups = [...membersByGroupId.values()].map((members) => members[0]!.group!);
  const fencingEnvironmentIds = [
    ...new Set([
      ...all.map((thread) => thread.environmentId),
      ...request.threads.map((thread) => thread.environmentId),
    ]),
  ];
  const fencingSnapshots = useFencingSnapshots(fencingEnvironmentIds);
  const getFencingSnapshot = (environmentId: Thread["environmentId"]) =>
    fencingSnapshots[environmentId];
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  const [busy, setBusy] = useState(false);
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  // Typing an existing name joins that group. Two groups with one name are hard to tell apart.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;
  const showsMixedWarning =
    request.kind === "add" &&
    (namedGroup
      ? wouldMixThreadGroupFencing(
          membersByGroupId.get(namedGroup.id) ?? [],
          request.threads,
          getFencingSnapshot,
        )
      : resolveThreadGroupFenceStatus(request.threads, getFencingSnapshot).status === "mixed");

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? request.threads
        : shells.filter((thread) => thread.group?.id === request.group.id);
    const applied = await setGroups(targets.map((thread) => ({ thread, group: target })));
    if (applied) {
      close();
    } else {
      setBusy(false);
    }
  };

  const title =
    request.kind === "rename"
      ? gt`Rename group`
      : removing
        ? gt`Ungroup threads`
        : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (!name.trim()) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: name.trim() }
        : (namedGroup ?? { id: randomUUID(), name: name.trim() }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {removing ? null : (
              <Input
                aria-label={gt`Group name`}
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {showsMixedWarning ? (
              <div
                className="mt-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs text-warning-foreground"
                role="alert"
              >
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span>
                  <T>
                    This mixes fenced and unfenced threads. The group name is saved on every member
                    thread and can be seen by cloud models on unfenced threads.
                  </T>
                </span>
              </div>
            ) : null}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes(name.trim().toLowerCase()),
                  )
                  .map((g) => {
                    const groupMembers = membersByGroupId.get(g.id) ?? [];
                    const fenceSummary = resolveThreadGroupFenceStatus(
                      groupMembers,
                      getFencingSnapshot,
                    );
                    return (
                      <button
                        key={g.id}
                        type="button"
                        disabled={busy}
                        onClick={() => void apply(g)}
                        className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                      >
                        <ListTreeIcon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{g.name}</span>
                        {fenceSummary.status === "unknown" ? (
                          <FenceBadge reason="unknown" />
                        ) : fenceSummary.status === "all" ? (
                          <Tooltip>
                            <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                              <LockIcon
                                aria-label={gt`Fenced group`}
                                className="size-3.5 shrink-0 text-warning"
                              />
                            </TooltipTrigger>
                            <TooltipPopup side="top">
                              {gt`All threads in this group are fenced`}
                            </TooltipPopup>
                          </Tooltip>
                        ) : fenceSummary.status === "mixed" ? (
                          <Tooltip>
                            <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                              <ShieldAlertIcon
                                aria-label={gt`Mixed fenced and unfenced group`}
                                className="size-3.5 shrink-0 text-warning"
                              />
                            </TooltipTrigger>
                            <TooltipPopup side="top">
                              {gt`Mixed group: ${{ fenced: fenceSummary.fencedCount }} fenced and ${{ unfenced: fenceSummary.unfencedCount }} unfenced`}
                            </TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </button>
                    );
                  })}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || (!removing && !name.trim())}>
              {removing
                ? title
                : request.kind === "rename"
                  ? gt`Save`
                  : namedGroup
                    ? gt`Add to group`
                    : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
