import { useAtomValue } from "@effect/atom-react";
import {
  agentHomeStatusSummary,
  buildAgentHomeBindCommand,
  buildAgentHomeDisableCommand,
  buildAgentHomeListCommand,
  buildAgentHomePostCommand,
  getAgentHome,
  slugifyAgentHomeSlot,
} from "@t3tools/client-runtime/state/agent-home";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT } from "gt-react";
import { BotIcon, CheckIcon, CopyIcon, LockIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useQuietThreadShell } from "~/state/entities";
import { resolveThreadFenceInSnapshot, useFencingSnapshot } from "~/state/fencing";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { agentHomeDialog } from "./agentHomeDialogState";

export function AgentHomeDialogHost() {
  const request = useAtomValue(agentHomeDialog.atom);
  if (request === null) return null;
  const close = () => agentHomeDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <AgentHomeDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function CopyableCommand({ label, command }: { readonly label: string; readonly command: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "agent home command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    },
  });
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void copyToClipboard(command)}
          aria-label={isCopied ? gt`Copied` : gt`Copy command`}
        >
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
      </div>
      <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-xs leading-relaxed text-foreground select-all">
        <code>{command}</code>
      </pre>
    </div>
  );
}

function AgentHomeDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef);
  const fencingSnapshot = useFencingSnapshot(threadRef.environmentId);
  const isFenced = thread
    ? resolveThreadFenceInSnapshot(fencingSnapshot, thread).fenced
    : fencingSnapshot.corrupt === true;
  const home = getAgentHome(thread);
  const status = agentHomeStatusSummary(thread);

  const initialName = home?.name ?? thread?.title ?? "Agent";
  const [name, setName] = useState(initialName);
  const [slot, setSlot] = useState(() => slugifyAgentHomeSlot(initialName));
  const [slotEdited, setSlotEdited] = useState(false);
  const [baseDir, setBaseDir] = useState("");

  if (!thread) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Agent Home`}</DialogTitle>
            <DialogDescription>{gt`This thread is no longer available.`}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {gt`Close`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }

  const trimmedBaseDir = baseDir.trim() || undefined;
  const effectiveSlot = slugifyAgentHomeSlot(slot);
  const bindCommand = buildAgentHomeBindCommand({
    slot: effectiveSlot,
    name: name.trim() || thread.title,
    threadId: thread.id,
    projectId: thread.projectId,
    instanceId: thread.providerInstanceId,
    baseDir: trimmedBaseDir,
  });
  const postCommand = buildAgentHomePostCommand();
  const disableCommand = home
    ? buildAgentHomeDisableCommand({
        slot: home.slot,
        bindingId: home.bindingId,
        baseDir: trimmedBaseDir,
      })
    : null;
  const listCommand = buildAgentHomeListCommand(trimmedBaseDir);

  const statusLabel =
    status === "active"
      ? gt`Active`
      : status === "paused_provider_mismatch"
        ? gt`Paused: provider mismatch`
        : status === "paused_archived"
          ? gt`Paused: thread archived`
          : gt`Not bound`;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <BotIcon className="size-4 shrink-0" />
              {home ? gt`Manage Agent Home` : gt`Set up Agent Home`}
            </span>
          </DialogTitle>
          <DialogDescription>
            {gt`Bind a host-local mailbox to this thread so any bot can post proactive reports here while replies keep using this thread's provider.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-medium text-foreground">
                {statusLabel}
              </span>
              <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-muted-foreground">
                {thread.providerInstanceId}
              </span>
              {isFenced ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-muted-foreground">
                  <LockIcon className="size-3" />
                  {gt`Fenced`}
                </span>
              ) : null}
            </div>

            {status === "paused_provider_mismatch" && home ? (
              <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="space-y-1">
                  <p className="font-medium">{gt`Delivery is paused because this thread's provider changed.`}</p>
                  <p className="text-muted-foreground">
                    {gt`Switch this thread back to its bound provider (${{ provider: home.instanceId }}) to resume, or disable and rebind on the bot host to transfer ownership.`}
                  </p>
                </div>
              </div>
            ) : null}

            {status === "paused_archived" ? (
              <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                <p>{gt`Delivery is paused while this thread is archived. Unarchive it to resume receiving reports.`}</p>
              </div>
            ) : null}

            {home ? (
              <div className="space-y-4">
                <div className="rounded-md border border-border bg-muted/30 p-3 text-xs space-y-1">
                  <div>
                    <span className="text-muted-foreground">{gt`Bound name:`} </span>
                    <span className="font-medium text-foreground">{home.name}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">{gt`Bound provider:`} </span>
                    <span className="font-mono text-foreground">{home.instanceId}</span>
                  </div>
                  {home.slot ? (
                    <div>
                      <span className="text-muted-foreground">{gt`Host slot:`} </span>
                      <span className="font-mono text-foreground">{home.slot}</span>
                    </div>
                  ) : null}
                  {home.deliveredAt ? (
                    <div>
                      <span className="text-muted-foreground">{gt`Last report:`} </span>
                      <span className="font-mono text-foreground">{home.deliveredAt}</span>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-muted-foreground">
                    {gt`Host base directory (optional)`}
                  </label>
                  <Input
                    value={baseDir}
                    onChange={(event) => setBaseDir(event.target.value)}
                    placeholder="~/.t3"
                  />
                </div>

                <CopyableCommand
                  label={gt`Send a test report from the bot host`}
                  command={postCommand}
                />

                {disableCommand ? (
                  <CopyableCommand
                    label={gt`Disable this binding on the bot host`}
                    command={disableCommand}
                  />
                ) : (
                  <CopyableCommand
                    label={gt`Inspect bindings on the bot host before disabling`}
                    command={listCommand}
                  />
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-muted-foreground">
                      {gt`Sidebar name`}
                    </label>
                    <Input
                      value={name}
                      onChange={(event) => {
                        const nextName = event.target.value;
                        setName(nextName);
                        if (!slotEdited) setSlot(slugifyAgentHomeSlot(nextName));
                      }}
                      placeholder="OpenClaw"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-muted-foreground">
                      {gt`Host slot`}
                    </label>
                    <Input
                      value={slot}
                      onChange={(event) => {
                        setSlot(event.target.value);
                        setSlotEdited(true);
                      }}
                      placeholder="openclaw"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-muted-foreground">
                    {gt`Host base directory (optional)`}
                  </label>
                  <Input
                    value={baseDir}
                    onChange={(event) => setBaseDir(event.target.value)}
                    placeholder="~/.t3"
                  />
                </div>

                <CopyableCommand
                  label={gt`1. Run on the bot host to bind this thread`}
                  command={bindCommand}
                />

                <CopyableCommand
                  label={gt`2. Export the printed P3_HOME_DIR, P3_HOME_CHANNEL, and P3_HOME_BINDING, then test posting`}
                  command={postCommand}
                />

                <p className="text-xs text-muted-foreground">
                  {gt`Bindings stay host-local so paired clients cannot redirect a local bot's mailbox. A running P3 server picks up new bindings automatically within a few seconds.`}
                </p>
              </div>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {gt`Done`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
