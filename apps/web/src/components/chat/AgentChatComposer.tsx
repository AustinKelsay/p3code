import { useAtomValue } from "@effect/atom-react";
import { agentChat } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useMessages } from "gt-react";
import { ArrowUpIcon, BotIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  ComposerSurface,
  composerMainSurfaceClassName,
  composerSendButtonClassName,
} from "./ComposerSurface";
import { openAgentHomeDialog } from "./agentHomeDialogState";

export function ThreadComposerSlot({
  thread,
  children,
}: {
  thread: EnvironmentThreadShell | null;
  children: ReactNode;
}) {
  return (
    <div className="relative">
      {thread?.source.hermesHome?.chat ? (
        <AgentChatComposer key={thread.source.hermesHome.bindingId} thread={thread} />
      ) : (
        children
      )}
    </div>
  );
}

function AgentChatComposer({ thread }: { thread: EnvironmentThreadShell }) {
  const m = useMessages();
  const chat = agentChat(thread, m);
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  const send = useAtomCommand(command);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (!chat) return null;
  const disabled = busy || !allowed || chat.paused;
  const submit = async () => {
    if (disabled || !draft.trim()) return;
    setBusy(true);
    const result = await send(chat.request(draft, "web"));
    if (result._tag === "Success") setDraft("");
    setProblem(chat.feedback(result._tag === "Success" ? result.value.delivery : "failed"));
    setBusy(false);
  };
  return (
    <ComposerSurface.Shell>
      <ComposerSurface.Host>
        <div className={composerMainSurfaceClassName()}>
          <textarea
            dir="auto"
            rows={1}
            value={draft}
            className="block field-sizing-content max-h-64 min-h-12 w-full resize-none bg-transparent px-4 pt-3 pb-2 text-base wrap-anywhere outline-none placeholder:text-muted-foreground sm:text-sm"
            aria-label={chat.placeholder}
            placeholder={chat.placeholder}
            readOnly={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <div className="flex items-center gap-2 px-2 pb-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openAgentHomeDialog(scopeThreadRef(thread.environmentId, thread.id))}
            >
              <BotIcon />
              <bdi className="max-w-40 truncate">{chat.name}</bdi>
            </Button>
            <div role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
              {problem || chat.status}
            </div>
            <button
              type="button"
              className={composerSendButtonClassName()}
              disabled={disabled || !draft.trim()}
              aria-label={chat.sendLabel}
              onClick={submit}
            >
              <ArrowUpIcon aria-hidden className="size-4" />
            </button>
          </div>
        </div>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}
