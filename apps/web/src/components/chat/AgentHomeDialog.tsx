import { useAtomValue } from "@effect/atom-react";
import {
  agentHomePauseReason,
  agentHomeStatusSummary,
  buildAgentHomeBindCommand,
  buildAgentHomeDisableCommand,
  buildAgentHomeListCommand,
  buildAgentHomePostCommand,
  getAgentHome,
  slugifyAgentHomeSlot,
} from "@t3tools/client-runtime/state/agent-home";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { BotIcon, ChevronRightIcon, LockIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { useEnvironmentConnected, useEnvironmentLabel } from "~/state/environments";
import { useQuietThreadShell } from "~/state/entities";
import { resolveThreadFenceInSnapshot, useFencingSnapshot } from "~/state/fencing";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { CommandBlock } from "../CommandBlock";
import { DialogWindow } from "../DialogWindow";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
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
import { Label } from "../ui/label";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { TimelineRowTimestamp } from "./TimelineRowParts";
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

function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger render={<InlineButton tone="muted" />} className="group">
        <ChevronRightIcon aria-hidden className="size-3.5 group-data-panel-open:rotate-90" />
        {label}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="space-y-3 pt-3">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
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
  const m = useMessages();
  const formId = useId();
  const thread = useQuietThreadShell(threadRef);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(threadRef.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(threadRef.environmentId));
  const machine = useEnvironmentLabel(threadRef.environmentId);
  const connected = useEnvironmentConnected(threadRef.environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const fencingSnapshot = useFencingSnapshot(threadRef.environmentId);
  const isFenced = thread
    ? resolveThreadFenceInSnapshot(fencingSnapshot, thread).fenced
    : fencingSnapshot.corrupt === true;
  const home = getAgentHome(thread);
  const pauseReason = agentHomePauseReason(agentHomeStatusSummary(thread));

  const initialName = home?.name ?? thread?.title ?? "Agent";
  const [name, setName] = useState(initialName);
  const [slot, setSlot] = useState<string | null>(home?.slot ?? null);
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
  const entries = deriveProviderInstanceEntries(providers);
  const instanceId = home?.instanceId ?? thread.providerInstanceId;
  const provider = (settings ? brandProviderInstanceEntries(entries, settings) : entries).find(
    (entry) => entry.instanceId === instanceId,
  );
  const agentName = name.trim() || thread.title;
  const defaultSlot = slugifyAgentHomeSlot(agentName);
  const directory = (
    <div className="space-y-1.5">
      <Label htmlFor={`${formId}-directory`}>{gt`Custom data directory`}</Label>
      <Input
        id={`${formId}-directory`}
        font="mono"
        dir="ltr"
        value={baseDir}
        onChange={(event) => setBaseDir(event.target.value)}
        placeholder="~/.t3"
      />
    </div>
  );
  const disableCommand =
    home &&
    buildAgentHomeDisableCommand({
      slot: home.slot,
      bindingId: home.bindingId,
      baseDir: trimmedBaseDir,
    });
  const testReport = (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        {gt`Export the three variables from t3 agent bind in your bot’s environment, then run this command.`}
      </p>
      <CommandBlock command={buildAgentHomePostCommand()} wrap />
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{home ? gt`Manage Agent Home` : gt`Set up Agent Home`}</DialogTitle>
          {!home && (
            <DialogDescription>
              {gt`Get reports from your bot in this thread. Your replies still use the same provider.`}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 empty:hidden" role="status">
              {home && <bdi className="wrap-anywhere text-sm font-medium">{home.name}</bdi>}
              {home &&
                (pauseReason ? (
                  <Badge variant="warning">{gt`Reports paused`}</Badge>
                ) : connected ? (
                  <Badge variant="success">{gt`Active`}</Badge>
                ) : (
                  <Badge variant="secondary">{gt`Offline`}</Badge>
                ))}
              {isFenced && (
                <Badge variant="outline">
                  <LockIcon aria-hidden />
                  {gt`Fenced`}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
              {provider ? (
                <ProviderInstanceIcon
                  driverKind={provider.driverKind}
                  displayName={provider.displayName}
                  accentColor={provider.accentColor}
                  acpRegistryAgentId={provider.acpRegistryAgentId}
                  acpRegistryIconUrl={provider.acpRegistryIconUrl}
                  size="compact"
                />
              ) : (
                <BotIcon aria-hidden className="size-3.5" />
              )}
              <bdi className="wrap-anywhere">{provider?.displayName ?? instanceId}</bdi>
              {machine && (
                <>
                  · <bdi className="wrap-anywhere">{machine}</bdi>
                </>
              )}
            </div>
            {pauseReason && <p className="text-sm text-warning-foreground">{m(pauseReason)}</p>}
            {home?.deliveredAt && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {gt`Last report`}
                <TimelineRowTimestamp
                  createdAt={home.deliveredAt}
                  timestampFormat={timestampFormat}
                  alwaysVisible
                />
              </div>
            )}
          </div>
          {home ? (
            <>
              {!pauseReason && (
                <div className="space-y-1.5">
                  <h3 className="text-sm font-medium">{gt`Send a test report`}</h3>
                  {testReport}
                </div>
              )}
              <div className="border-t pt-3 text-sm">
                <Disclosure
                  key={home.bindingId ?? home.slot ?? "legacy"}
                  label={gt`Disconnect Agent Home`}
                >
                  <p className="text-sm text-muted-foreground">
                    {disableCommand
                      ? gt`Run this on the bot’s machine to stop reports. Your conversation stays here.`
                      : gt`Run this on the bot’s machine to find the slot to disconnect.`}
                  </p>
                  {home.slot && (
                    <div className="flex gap-2 text-xs text-muted-foreground">
                      {gt`Host slot`}{" "}
                      <bdi dir="ltr" className="wrap-anywhere font-mono">
                        {home.slot}
                      </bdi>
                    </div>
                  )}
                  {directory}
                  <CommandBlock
                    wrap
                    command={disableCommand ?? buildAgentHomeListCommand(trimmedBaseDir)}
                  />
                </Disclosure>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2">
                <Label htmlFor={`${formId}-name`}>{gt`Sidebar name`}</Label>
                <Input
                  id={`${formId}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={thread.title}
                />
                <div className="text-sm">
                  <Disclosure label={gt`Advanced`}>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${formId}-slot`}>{gt`Host slot`}</Label>
                      <Input
                        id={`${formId}-slot`}
                        font="mono"
                        dir="ltr"
                        value={slot ?? defaultSlot}
                        placeholder={defaultSlot}
                        onChange={(event) => setSlot(event.target.value)}
                        onBlur={() => setSlot(slot?.trim() ? slugifyAgentHomeSlot(slot) : null)}
                      />
                    </div>
                    {directory}
                  </Disclosure>
                </div>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-medium">{gt`Run on the machine that hosts your bot`}</h3>
                <CommandBlock
                  wrap
                  command={buildAgentHomeBindCommand({
                    slot: slot?.trim() || defaultSlot,
                    name: agentName,
                    threadId: thread.id,
                    projectId: thread.projectId,
                    instanceId: thread.providerInstanceId,
                    baseDir: trimmedBaseDir,
                  })}
                />
                <p className="text-xs text-muted-foreground">{gt`This window updates when the thread is linked.`}</p>
              </div>
              <div className="text-sm">
                <Disclosure label={gt`Send a test report`}>{testReport}</Disclosure>
              </div>
            </>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>{gt`Done`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
