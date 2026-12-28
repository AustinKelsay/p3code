import { useAtomValue } from "@effect/atom-react";
import { agentChat, botDraft } from "@t3tools/client-runtime/state/agent-home";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { msg } from "gt-i18n";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import {
  readComposerDraft,
  setComposerDraftText,
  useComposerDraftsReady,
} from "../../state/composerDrafts.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { openAgentHomeCommandPrompt } from "./agentHomePrompt.ts";
import { ComposerSurface, RoundButton, useComposerChrome } from "./Composer.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AgentChatComposer({
  thread,
  bottomInset,
}: {
  thread: EnvironmentThreadShell;
  bottomInset: number;
}) {
  const m = useMessages();
  const chat = agentChat(thread, m);
  const { uiFonts } = useAppearanceTypography();
  const { outerLayout, pillContainerLayout, pillRadius, usesLargeControls } =
    useComposerChrome(bottomInset);
  const { composerEnterBehavior } = useAtomValue(preferencesAtom);
  const editor = useRef<ComposerEditorHandle | null>(null);
  const [height, setHeight] = useState(44);
  const theme = useTheme();
  const { key } = botDraft(thread);
  const ready = useComposerDraftsReady();
  const [text, setText] = useState(() => readComposerDraft(key).text);

  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  if (!chat || !ready) return null;
  const editable = allowed && !busy && !chat.paused;
  const submit = async () => {
    if (!editable || !text.trim()) return;
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, command, chat.request(text, "mobile"));
    if (result._tag === "Success" && readComposerDraft(key).text === text) {
      setComposerDraftText(key, "");
      setText("");
      editor.current?.setDocument({ text: "", selectionStart: 0, selectionEnd: 0 }, []);
    }
    setProblem(chat.feedback(result._tag === "Success" ? result.value.delivery : "failed"));
    setBusy(false);
  };
  return (
    <View layout={outerLayout}>
      {problem || chat.paused ? (
        <Text fontSize={13} color={theme.muted}>
          {problem || chat.status}
        </Text>
      ) : null}
      {chat.setupLabel ? (
        <Button label={chat.setupLabel} onPress={() => openAgentHomeCommandPrompt(thread, m)} />
      ) : null}
      <ComposerSurface radius={pillRadius}>
        <View layout={pillContainerLayout}>
          <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 2 }}>
            <View layout={{ flex: 1, height, marginLeft: 14 }}>
              <ComposerEditor
                layout={{ flex: 1 }}
                placeholder={m(msg("Ask anything"))}
                textColor={theme.foreground}
                placeholderColor={theme.secondary}
                fontSize={16}
                font={uiFonts.regular}
                lineHeight={23}
                contentInsetVertical={10.5}
                editable={editable}
                scrollEnabled={height >= 140}
                enterBehavior={composerEnterBehavior}
                submitTitle={chat.sendLabel}
                alternateSubmitTitle={chat.sendLabel}
                textPasteThresholdBytes={0}
                maxInputChars={0}
                onAttach={(handle) => {
                  editor.current = handle;
                  const saved = readComposerDraft(key).text;
                  setText(saved);
                  handle.setDocument(
                    { text: saved, selectionStart: saved.length, selectionEnd: saved.length },
                    [],
                  );
                  return () => {
                    editor.current = null;
                  };
                }}
                onChange={(state) => {
                  setText(state.text);
                  setComposerDraftText(key, state.text);
                }}
                onSelectionChange={() => {}}
                onContentSizeChange={(_, h) => setHeight(Math.min(140, Math.max(44, h + 21)))}
                onSubmit={() => void submit()}
              />
            </View>
            <RoundButton
              icon="arrow.up"
              title={chat.sendLabel}
              onPress={() => void submit()}
              large={usesLargeControls}
              enabled={editable && !!text.trim()}
              busy={busy}
              filled
            />
          </View>
        </View>
      </ComposerSurface>
    </View>
  );
}
