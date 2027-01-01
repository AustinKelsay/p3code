import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  readComposerDraftPrompt,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { agentChat, botDraft } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useMessages } from "gt-react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { composerSubmissionIntentForKey } from "../../composer-logic";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import type { ChatComposerProps } from "./ChatComposer";
import { useContext, useRef, useState, type ReactNode } from "react";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { sendBotDraft } from "@t3tools/client-runtime/state/mcp-apps";
import { Button } from "../ui/button";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { openAgentHomeDialog } from "./agentHomeDialogState";

export function ThreadComposerSlot({
  thread,
  children,
  editorRef,
  getShortcutContext,
}: {
  thread: EnvironmentThreadShell | null;
  children: ReactNode;
  editorRef?: React.RefObject<ComposerPromptEditorHandle | null>;
  getShortcutContext?: ChatComposerProps["getShortcutContext"];
}) {
  return (
    <div className="relative">
      {thread?.source.hermesHome?.chat ? (
        <AgentChatComposer
          key={thread.source.hermesHome.bindingId}
          thread={thread}
          editorRef={editorRef}
          getShortcutContext={getShortcutContext}
        />
      ) : (
        children
      )}
    </div>
  );
}

function AgentChatComposer({
  editorRef,
  thread,
  getShortcutContext,
}: {
  thread: EnvironmentThreadShell;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null> | undefined;
  getShortcutContext: ChatComposerProps["getShortcutContext"] | undefined;
}) {
  const chat = agentChat(thread, useMessages());
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(thread.environmentId);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const localEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const editor = editorRef ?? localEditorRef;
  const { ref, deliveryAtom, elapsedAtom } = botDraft(thread);
  const draft = useComposerThreadDraft(ref).prompt;
  const setDraft = (text: string) => useComposerDraftStore.getState().setPrompt(ref, text);
  const [cursor, setCursor] = useState(draft.length);
  const delivery = useAtomValue(deliveryAtom);
  const busy = delivery === "pending";
  const seconds = useAtomValue(elapsedAtom);
  const problem = chat?.feedback(delivery, seconds);
  if (!chat) return null;
  const disabled = !allowed || chat.paused;
  const submit = async () => {
    const text = editor.current?.readSnapshot().value ?? draft;
    if (disabled || busy) return;
    await sendBotDraft(registry, command, deliveryAtom, chat, text, "web", () => {
      if (readComposerDraftPrompt(ref) !== text) return;
      setDraft("");
      setCursor(0);
    });
  };
  return (
    <ComposerSurface.Shell>
      <ComposerSurface.Host>
        <form
          data-chat-composer-main-surface="true"
          className={composerMainSurfaceClassName()}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ComposerSurface.Body>
            <ComposerPromptEditorTiptap
              draftKey={chat.bindingId}
              editorRef={editor}
              ariaLabel={chat.placeholder}
              placeholder={chat.placeholder}
              value={draft}
              cursor={cursor}
              contextRecords={new Map()}
              skills={[]}
              disabled={disabled || busy}
              richTextEnabled={settings.composerRichTextEnabled}
              onChange={(text, nextCursor) => {
                setDraft(text);
                setCursor(nextCursor);
              }}
              onPaste={() => {}}
              onCommandKeyDown={(key, event, inList) => {
                if (key !== "Enter" || (inList && !event.metaKey && !event.ctrlKey)) return false;
                if (
                  !composerSubmissionIntentForKey({
                    event,
                    keybindings,
                    context: getShortcutContext?.(event.target) ?? {},
                    isSoftwareKeyboardOpen,
                    hasSoftwareKeyboard,
                    isDraftThread: false,
                    sendShortcut: settings.sendShortcut,
                    prompt: draft,
                  })
                )
                  return false;
                void submit();
                return true;
              }}
            />
          </ComposerSurface.Body>
          <ComposerSurface.Footer>
            <div className="min-w-0 flex-1 ps-2 text-xs text-muted-foreground" role="status">
              {problem || (chat.paused ? chat.status : null)}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => openAgentHomeDialog(scopeThreadRef(thread.environmentId, thread.id))}
            >
              {chat.setupLabel ?? <bdi className="max-w-40 truncate">{chat.name}</bdi>}
            </Button>
            <div className="ms-2">
              <ComposerPrimaryActions
                compact={false}
                canOperateThread={!disabled}
                pendingAction={null}
                isRunning={false}
                canInterrupt={false}
                isSendBusy={busy}
                sendDisabledReason={null}
                isEnvironmentUnavailable={false}
                isPreparingWorktree={false}
                hasSendableContent={!!draft.trim()}
                onPreviousPendingQuestion={() => {}}
                onInterrupt={() => {}}
              />
            </div>
          </ComposerSurface.Footer>
        </form>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}
