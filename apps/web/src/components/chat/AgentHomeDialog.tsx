import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createBotThread } from "@t3tools/client-runtime/state/mcp-apps";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { projectEnvironment } from "~/state/projects";
import { randomUUID } from "~/lib/utils";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isTailscaleHttpsEndpoint } from "@t3tools/client-runtime/environment-access";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { desktopNetworkAccessStateAtom } from "~/state/desktopNetworkAccess";
import { useEnvironmentQuery } from "~/state/query";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  agentHomeMcpUrl,
  suggestedBotAddress,
  privateBotAddress,
  automaticRepliesOff,
  botRoutine,
  botConnection,
  botSetupHint,
  workspaceBotHint,
  agentWebhookChange,
  agentHomeReadCommand,
  agentHomeReportCommand,
  agentHomeSetupOptions,
  type NewBotTarget,
  prepareAgentHomeSetup,
  suggestedAgentName,
  agentHomePauseReason,
  agentHomeStatusSummary,
  buildAgentHomeBindCommand,
  buildAgentHomeDisableCommand,
  buildAgentHomeListCommand,
  buildAgentHomePostCommand,
  getAgentHome,
  slugifyAgentHomeSlot,
} from "@t3tools/client-runtime/state/agent-home";
import type { AgentHome, BotRoutine } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  TerminalIcon,
  CloudIcon,
  BotIcon,
  ChevronRightIcon,
  LockIcon,
} from "lucide-react";
import { useId, useState, useContext, type ReactNode } from "react";

import { useCloudLinkState } from "~/cloud/cloudLinkState";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { useAtomCommand } from "~/state/use-atom-command";
import { usePrimarySettings } from "~/hooks/useSettings";
import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import {
  usePrimaryEnvironment,
  useEnvironmentHttpBaseUrl,
  useRelayEnvironmentDiscovery,
  useEnvironmentConnected,
  useEnvironmentLabel,
} from "~/state/environments";
import { useQuietThreadShell } from "~/state/entities";
import {
  isProjectFencedInSnapshot,
  resolveThreadFenceInSnapshot,
  useFencingSnapshot,
} from "~/state/fencing";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { useCopyToClipboard, namedClipboardTarget } from "~/hooks/useCopyToClipboard";
import { MCP_APPS } from "../mcp/mcpApps";
import { DiscoveryList, DiscoveryListRow } from "../ui/discovery-list";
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
import { toastManager } from "../ui/toast";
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

function Webhook({
  threadRef,
  bindingId,
  webhook,
}: {
  threadRef: ScopedThreadRef;
  bindingId: string;
  webhook: AgentHome["webhook"];
}) {
  const host = webhook?.host;
  const gt = useGT();
  const configure = useAtomCommand(mcpAppEnvironment.configureAgentHome);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const formId = useId();
  const submit = async (form: HTMLFormElement) => {
    if (busy) return;
    const fields = new FormData(form);
    setBusy(true);
    const result = await configure({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        change: webhook
          ? { type: "webhook", bindingId, previousId: webhook.id, endpoint: null }
          : agentWebhookChange(bindingId, String(fields.get("url")), String(fields.get("key"))),
      },
    });
    setBusy(false);
    setFailed(result._tag !== "Success");
    if (result._tag === "Success") form.reset();
  };
  return (
    <div className="border-t pt-3 text-sm">
      <Disclosure label={host ? gt`Webhook · ${{ host }}` : gt`Add webhook`}>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          {!host && (
            <>
              <p className="text-sm text-muted-foreground">{gt`Paste the webhook URL from your bot’s routine.`}</p>
              <div className="space-y-1.5">
                <Label htmlFor={formId}>{gt`Webhook URL`}</Label>
                <Input
                  id={formId}
                  name="url"
                  type="url"
                  dir="ltr"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://…"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={formId + "-key"}>{gt`Bearer key`}</Label>
                <Input
                  id={formId + "-key"}
                  name="key"
                  type="password"
                  dir="ltr"
                  autoComplete="new-password"
                  placeholder={gt`Leave blank if the webhook needs no key.`}
                />
              </div>
            </>
          )}
          {failed && (
            <p
              role="alert"
              className="text-sm text-destructive"
            >{gt`Check the webhook URL and try again.`}</p>
          )}
          <Button type="submit" disabled={busy} variant={host ? "outline" : "default"}>
            {host ? gt`Remove webhook` : gt`Save`}
          </Button>
        </form>
      </Disclosure>
    </div>
  );
}

function BotChoices({
  options,
  onSelect,
}: {
  options: ReturnType<typeof agentHomeSetupOptions>;
  onSelect: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <DiscoveryList>
      {options.map((option) => {
        const logo = MCP_APPS.find((app) => app.id === option.id)?.logo;
        return (
          <DiscoveryListRow
            key={option.id}
            title={option.name}
            icon={
              logo ? (
                <img src={logo} className="size-7 rounded-lg" alt="" />
              ) : option.mcp ? (
                <CloudIcon className="size-7 text-muted-foreground" />
              ) : (
                <TerminalIcon className="size-7 text-muted-foreground" />
              )
            }
            description={
              botRoutine(option.id) === "workspace"
                ? gt`Workspace access`
                : botRoutine(option.id)
                  ? gt`Chat only`
                  : option.mcp
                    ? gt`Connect with MCP`
                    : gt`Run a local command`
            }
            action={<ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />}
            onClick={() => onSelect(option.id)}
          />
        );
      })}
    </DiscoveryList>
  );
}

function ConnectionActions({
  home,
  threadRef,
  showStatus = false,
}: {
  home: AgentHome;
  threadRef: ScopedThreadRef;
  showStatus?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const connection = botConnection(home, m);
  const configure = useAtomCommand(mcpAppEnvironment.configureAgentHome);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  if (!connection) return null;
  const approve = connection.change.type === "approve";
  const click = async () => {
    if (pending) return;
    setPending(true);
    const result = await configure({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, change: connection.change },
    }).catch(() => null);
    setPending(false);
    if (result?._tag === "Success" && result.value.delivery === "unconfirmed")
      toastManager.add({
        type: "warning",
        title: gt`Check for pending messages`,
        description: gt`Saved in this thread. The webhook did not confirm delivery.`,
      });
    setFeedback(
      result?._tag === "Success"
        ? approve
          ? undefined
          : gt`Request sent`
        : gt`Check the connection and try again.`,
    );
  };
  return (
    <div className="space-y-2" role="status">
      {showStatus && <p className="text-sm font-medium">{connection.status}</p>}
      <p className="text-sm text-muted-foreground">{connection.hint}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={approve ? "default" : "outline"}
          disabled={pending}
          onClick={click}
        >
          {connection.action}
        </Button>
        {feedback && <span className="text-xs text-muted-foreground">{feedback}</span>}
      </div>
    </div>
  );
}

function ConnectApp({
  environmentId,
  destination,
  name,
  bindingId,
  routine,
  previousId,
}: {
  environmentId: EnvironmentId;
  destination: () => Promise<ThreadId | null>;
  routine: BotRoutine | undefined;
  previousId?: string | undefined;
  name: string;
  bindingId: string | undefined;
}) {
  const configure = useAtomCommand(mcpAppEnvironment.configureAgentHome);
  const [busy, setBusy] = useState(false);
  const watch = !!routine;
  const [createdBinding, setCreatedBinding] = useState<string>();
  const [failed, setFailed] = useState<"clipboard" | "connect" | null>(null);
  const host = useCloudLinkState(environmentId).data?.tunnelHostname;
  const gt = useGT();
  const m = useMessages();
  const primary = usePrimaryEnvironment();
  const network = useEnvironmentQuery(
    window.desktopBridge &&
      !isLocalEnvironmentDisabled() &&
      primary?.environmentId === environmentId
      ? desktopNetworkAccessStateAtom
      : null,
    m,
  );
  const tailnet = network.data?.advertisedEndpoints.find(
    (endpoint) => isTailscaleHttpsEndpoint(endpoint) && endpoint.status === "available",
  )?.httpBaseUrl;
  const base = useEnvironmentHttpBaseUrl(environmentId);
  const relay =
    useRelayEnvironmentDiscovery().environments.get(environmentId)?.environment.endpoint
      .httpBaseUrl;
  const [address, setAddress] = useState<string | null>(null);
  const suggested =
    suggestedBotAddress(relay, host ? "https://" + host : null, base, tailnet) ?? "";
  const showAddress = !watch || !suggested;
  const url = address ?? (watch && suggested ? new URL(suggested).origin : suggested);
  const valid = agentHomeMcpUrl(url) !== null;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(gt`Copy setup message`),
    onError: () => setFailed("clipboard"),
  });
  const copy = async () => {
    if (!valid || busy || !name.trim()) return;
    setBusy(true);
    setFailed(null);
    try {
      const threadId = await destination();
      if (threadId) {
        const message = await prepareAgentHomeSetup(
          {
            threadId,
            name,
            bindingId: bindingId ?? createdBinding,
            url,
            watch,
            routine,
            previousId,
          },
          async (change) => {
            const result = await configure({
              environmentId,
              input: { threadId, change },
            });
            if (result._tag !== "Success") return null;
            setCreatedBinding(result.value.bindingId);
            return result.value;
          },
        );
        if (message) await copyToClipboard(message, undefined);
        else setFailed("connect");
      }
    } catch {
      setFailed("connect");
    }
    setBusy(false);
  };
  const id = useId();
  const addressField = (
    <div className="space-y-2">
      <Label htmlFor={id}>{watch ? gt`Server URL` : gt`MCP server URL`}</Label>
      <Input
        id={id}
        dir="ltr"
        type="url"
        value={url}
        onChange={(e) => setAddress(e.target.value)}
        placeholder={watch ? "https://…" : "https://…/mcp"}
      />
    </div>
  );
  return (
    <div className="space-y-3">
      {showAddress && addressField}
      <p className="text-sm text-muted-foreground">
        {valid
          ? watch
            ? routine === "workspace"
              ? workspaceBotHint(m)
              : botSetupHint(m)
            : gt`Paste this into your bot and approve access. Add a webhook in Manage Agent Home to notify it when you send.`
          : gt`Enter this machine’s HTTPS address that your bot can reach.`}
      </p>
      {watch && valid && privateBotAddress(url) && (
        <p className="text-xs text-muted-foreground">{gt`Your bot needs access to this private network.`}</p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {failed === "clipboard"
            ? gt`Failed to copy ${{ target: gt`Copy setup message` }} to the clipboard.`
            : gt`Check your connection. Bot chat requires an unfenced thread.`}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Button disabled={!valid || busy || !name.trim()} onClick={copy}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          {isCopied ? gt`Copied` : gt`Copy setup message`}
        </Button>
        {!showAddress && <Disclosure label={gt`Advanced`}>{addressField}</Disclosure>}
      </div>
    </div>
  );
}

export function AddBotDialog({
  target,
  existing,
  onClose,
}: {
  target: NewBotTarget;
  existing: ReactNode;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, project, label: machine } = target;
  const allowed = useAtomValue(mcpAppEnvironment.configureAgentHome.permissionAtom(environmentId));
  const canCreate = useAtomValue(mcpAppEnvironment.sendAgentMessage.permissionAtom(environmentId));
  const connected = useEnvironmentConnected(environmentId);
  const snapshot = useFencingSnapshot(environmentId);
  const options = agentHomeSetupOptions(m).filter((option) => !option.mcp || allowed);
  const [selected, setSelected] = useState<string | null>(null);
  const choice = options.find((o) => o.id === selected);
  const [name, setName] = useState("");
  const [commandId] = useState(() => randomUUID());
  const [created, setCreated] = useState<Awaited<ReturnType<typeof createBotThread>>>(null);
  const createdRef = created ? scopeThreadRef(environmentId, created.id) : null;
  const createdHome = getAgentHome(useQuietThreadShell(createdRef));
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState<"create" | "clipboard" | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  const [baseDir, setBaseDir] = useState("");
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(gt`Copy command`),
    onError: () => setFailed("clipboard"),
    onCopy: () => setFailed(null),
  });
  const create = async () => {
    if (created) return created;
    if (creating || !name.trim()) return null;
    setCreating(true);
    setFailed(null);
    const thread = await createBotThread({
      registry,
      environmentId,
      project,
      name,
      commandId,
      preset: choice?.id,
      config: registry.get(serverEnvironment.configValueAtom(environmentId)),
      source: "web",
      openScratch: projectEnvironment.openScratch,
      launch: mcpAppEnvironment.launchBotThread,
    }).catch(() => null);
    setCreated(thread);
    setFailed(thread ? null : "create");
    setCreating(false);
    return thread;
  };
  const copyCommand = async () => {
    const thread = await create();
    if (!thread) return;
    copyToClipboard(
      buildAgentHomeBindCommand({
        name,
        slot: slot?.trim() || slugifyAgentHomeSlot(name),
        baseDir,
        chat: choice?.id === "local",
        threadId: thread.id,
        projectId: thread.projectId,
        instanceId: thread.providerInstanceId,
      }),
      undefined,
    );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !creating && onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {createdHome ? createdHome.name : (choice?.name ?? gt`Add bot`)}
          </DialogTitle>
          <DialogDescription>
            {created ? machine : gt`P3 will create a new chat on ${{ machine }}.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!connected ? (
            <p role="alert">{gt`Offline`}</p>
          ) : !canCreate ? (
            <p role="alert">{gt`You don’t have permission to manage connections.`}</p>
          ) : !choice ? (
            <BotChoices
              options={options}
              onSelect={(id) => {
                setSelected(id);
                setSlot(null);
                setName(suggestedAgentName(id, ""));
                setFailed(null);
              }}
            />
          ) : (
            <>
              {!createdHome && (
                <div className="space-y-1.5">
                  <Label htmlFor={formId}>{gt`Bot name`}</Label>
                  <Input
                    id={formId}
                    value={name}
                    disabled={creating || !!created}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
              )}
              {choice.mcp ? (
                project && isProjectFencedInSnapshot(snapshot, project.id) ? (
                  <p
                    role="alert"
                    className="text-sm text-muted-foreground"
                  >{gt`Use an unfenced thread for bot chat.`}</p>
                ) : createdRef &&
                  (createdHome?.webhook?.phase || createdHome?.webhook?.workspaceClient) ? (
                  <ConnectionActions
                    showStatus
                    key={createdHome.webhook.id + createdHome.webhook.phase}
                    home={createdHome}
                    threadRef={createdRef}
                  />
                ) : (
                  <ConnectApp
                    environmentId={environmentId}
                    destination={async () => (await create())?.id ?? null}
                    name={name.trim()}
                    bindingId={createdHome?.bindingId}
                    routine={botRoutine(choice.id)}
                  />
                )
              ) : (
                <div className="space-y-3">
                  <p className="text-sm text-muted-foreground">{gt`Run this on the P3 host, then open Manage Agent Home for connection instructions.`}</p>
                  <Disclosure label={gt`Advanced`}>
                    <Label htmlFor={formId + "-slot"}>{gt`Host slot`}</Label>
                    <Input
                      id={formId + "-slot"}
                      font="mono"
                      dir="ltr"
                      value={slot ?? slugifyAgentHomeSlot(name)}
                      onChange={(event) => setSlot(event.target.value)}
                    />
                    <Label htmlFor={formId + "-dir"}>{gt`Custom data directory`}</Label>
                    <Input
                      id={formId + "-dir"}
                      font="mono"
                      dir="ltr"
                      value={baseDir}
                      onChange={(event) => setBaseDir(event.target.value)}
                      placeholder="~/.t3"
                    />
                  </Disclosure>
                  <Button disabled={!name.trim() || creating} onClick={copyCommand}>
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                    {isCopied ? gt`Copied` : gt`Copy command`}
                  </Button>
                </div>
              )}
              {failed && (
                <p role="alert" className="text-sm text-destructive">
                  {failed === "clipboard"
                    ? gt`Failed to copy command to the clipboard.`
                    : gt`Could not create the bot chat.`}
                </p>
              )}
            </>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {!choice
            ? existing
            : !created && (
                <Button
                  variant="ghost"
                  disabled={creating}
                  onClick={() => setSelected(null)}
                >{gt`Back`}</Button>
              )}
          <Button variant="outline" disabled={creating} onClick={onClose}>
            {created ? (automaticRepliesOff(createdHome) ? gt`Close` : gt`Done`) : gt`Cancel`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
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

  const allowed = useAtomValue(
    mcpAppEnvironment.configureAgentHome.permissionAtom(threadRef.environmentId),
  );
  const configure = useAtomCommand(mcpAppEnvironment.configureAgentHome);
  const options = agentHomeSetupOptions(m).filter((option) => !option.mcp || allowed);
  const [selected, setSelected] = useState<string | null>(null);
  const choice = options.find((o) => o.id === selected);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const [savingName, setSavingName] = useState(false);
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

  if (!home && !choice)
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Add agent`}</DialogTitle>
            <DialogDescription>{gt`Connect a bot to this thread for chat or reports.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <BotChoices
              options={options}
              onSelect={(id) => {
                setSelected(id);
                setName(suggestedAgentName(id, thread.title));
                setSlot(null);
              }}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    );
  const trimmedBaseDir = baseDir.trim() || undefined;
  const entries = deriveProviderInstanceEntries(providers);
  const instanceId = home?.instanceId ?? thread.providerInstanceId;
  const provider = (settings ? brandProviderInstanceEntries(entries, settings) : entries).find(
    (entry) => entry.instanceId === instanceId,
  );
  const agentName = name.trim() || thread.title;
  const connection = botConnection(home, m);
  const setup = (
    <ConnectApp
      routine={
        home
          ? home.watch && (!home.webhook || home.webhook.wakeOnly)
            ? (home.routine ?? "grok")
            : undefined
          : botRoutine(choice?.id)
      }
      environmentId={threadRef.environmentId}
      destination={async () => threadRef.threadId}
      bindingId={home?.bindingId}
      previousId={home?.webhook?.id}
      name={home?.name ?? agentName}
    />
  );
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
  const testReport = home?.bindingId ? (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{gt`Pipe text or Markdown into this command on the host.`}</p>
      <CommandBlock wrap command={agentHomeReportCommand(home.bindingId, trimmedBaseDir)} />
      <Disclosure label={gt`Send a test report`}>
        <CommandBlock wrap command={buildAgentHomePostCommand(home.bindingId, trimmedBaseDir)} />
      </Disclosure>
    </div>
  ) : (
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
          <DialogTitle>
            {home ? gt`Manage Agent Home` : choice?.id === "grok-bot" ? choice.name : gt`Add agent`}
          </DialogTitle>
          {!home && !botRoutine(choice?.id) && (
            <DialogDescription>
              {choice?.mcp
                ? gt`Chat directly with your bot. MCP clients with write access can reply here.`
                : choice?.id === "local"
                  ? gt`Your bot reads messages when it checks this thread.`
                  : gt`Get reports from your bot in this thread. Your replies still use the same provider.`}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-1.5">
            {!home && (
              <div className="truncate text-sm font-medium" dir="auto">
                {thread.title}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 empty:hidden" role="status">
              {home && <bdi className="wrap-anywhere text-sm font-medium">{home.name}</bdi>}
              {home &&
                (pauseReason || (home.chat && isFenced) ? (
                  <Badge variant="warning">{gt`Reports paused`}</Badge>
                ) : connected && automaticRepliesOff(home) ? (
                  <Badge variant="warning">{connection?.status ?? gt`Automatic replies off`}</Badge>
                ) : connected && home.chat && !home.deliveredAt && !connection ? (
                  <Badge variant="secondary">{gt`Waiting for first reply`}</Badge>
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
              {home?.chat || (!home && choice?.mcp) ? (
                <BotIcon aria-hidden className="size-3.5" />
              ) : provider ? (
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
              <bdi className="wrap-anywhere">
                {home?.routine === "workspace" || (!home && botRoutine(choice?.id) === "workspace")
                  ? gt`Workspace access`
                  : connection || home?.routine || (!home && botRoutine(choice?.id))
                    ? gt`Chat only`
                    : home?.chat === "mcp" || (!home && choice?.mcp)
                      ? "MCP"
                      : home?.chat === "local" || choice?.id === "local"
                        ? gt`Other local bot`
                        : (provider?.displayName ?? instanceId)}
              </bdi>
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
          {(home ? home.chat === "mcp" : choice?.mcp) ? (
            !allowed ? (
              <p className="text-sm text-muted-foreground">{gt`You don’t have permission to manage connections.`}</p>
            ) : (
              <>
                {home ? (
                  <form
                    className="space-y-1.5"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const title = name.trim();
                      if (!title || title === home.name || savingName) return;
                      setSavingName(true);
                      const result = await updateMetadata({
                        environmentId: threadRef.environmentId,
                        input: { threadId: thread.id, title },
                      });
                      setSavingName(false);
                      if (result._tag === "Success") setName(title);
                    }}
                  >
                    <Label htmlFor={formId}>{gt`Bot name`}</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id={formId}
                        value={name}
                        readOnly={savingName}
                        onChange={(event) => setName(event.target.value)}
                      />
                      <Button
                        variant="outline"
                        type="submit"
                        disabled={savingName || !name.trim() || name.trim() === home.name}
                      >{gt`Save`}</Button>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor={formId}>{gt`Sidebar name`}</Label>
                    <Input
                      id={formId}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={thread.title}
                    />
                  </div>
                )}
                {isFenced ? (
                  <p className="text-sm text-muted-foreground">{gt`Use an unfenced thread for bot chat.`}</p>
                ) : (
                  !pauseReason &&
                  (home?.webhook?.wakeOnly ? (
                    <>
                      {connection && (
                        <ConnectionActions
                          key={home.webhook.id + home.webhook.phase}
                          threadRef={threadRef}
                          home={home}
                        />
                      )}
                      {home.routine === "grok" && (
                        <Disclosure label={gt`Connect to workspace`}>
                          <ConnectApp
                            routine="workspace"
                            environmentId={threadRef.environmentId}
                            destination={async () => threadRef.threadId}
                            bindingId={home.bindingId}
                            previousId={home.webhook.id}
                            name={home.name}
                          />
                        </Disclosure>
                      )}
                      <Disclosure key={home.webhook.id} label={gt`Reconnect`}>
                        {setup}
                      </Disclosure>
                    </>
                  ) : (
                    setup
                  ))
                )}
                {home?.bindingId && (!home.routine || home.webhook) && (
                  <Webhook
                    key={home.webhook?.id ?? home.bindingId}
                    bindingId={home.bindingId}
                    webhook={home.webhook}
                    threadRef={threadRef}
                  />
                )}
                {home?.bindingId && (
                  <div className="border-t pt-3 text-sm">
                    <Disclosure label={gt`Disconnect Agent Home`}>
                      <Button
                        variant="outline"
                        onClick={async () => {
                          if (!home.bindingId) return;
                          const result = await configure({
                            environmentId: threadRef.environmentId,
                            input: {
                              threadId: thread.id,
                              change: {
                                type: "disconnect",
                                bindingId: home.bindingId,
                                previousId: home.webhook?.id ?? null,
                              },
                            },
                          });
                          if (result._tag === "Success") onClose();
                        }}
                      >{gt`Disconnect`}</Button>
                    </Disclosure>
                  </div>
                )}
              </>
            )
          ) : home ? (
            <>
              {home.chat === "local" && !pauseReason && (
                <div className="space-y-1.5">
                  <h3 className="text-sm font-medium">{gt`Read messages`}</h3>
                  <CommandBlock wrap command={agentHomeReadCommand(thread.id, trimmedBaseDir)} />
                </div>
              )}
              {!pauseReason && (
                <div className="space-y-1.5">
                  <h3 className="text-sm font-medium">
                    {home.bindingId ? gt`Local reports` : gt`Send a test report`}
                  </h3>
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
                <h3 className="text-sm font-medium">{gt`Run once on the P3 host`}</h3>
                <CommandBlock
                  wrap
                  command={buildAgentHomeBindCommand({
                    chat: choice?.id === "local",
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
            </>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {!home && <Button variant="ghost" onClick={() => setSelected(null)}>{gt`Back`}</Button>}
          <Button variant="outline" onClick={onClose}>{gt`Done`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
