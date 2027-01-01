import { useAtomValue } from "@effect/atom-react";
import { agentChat, botDraft } from "@t3tools/client-runtime/state/agent-home";
import { sendBotDraft } from "@t3tools/client-runtime/state/mcp-apps";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { ComposerEditor } from "../../ui/ComposerEditor.tsx";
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
  const [height, setHeight] = useState(44);
  const theme = useTheme();
  const { key, deliveryAtom, elapsedAtom } = botDraft(thread);
  const ready = useComposerDraftsReady();
  const [text, setText] = useState(() => readComposerDraft(key).text);

  const delivery = useAtomValue(deliveryAtom);
  const busy = delivery === "pending";
  const seconds = useAtomValue(elapsedAtom);
  const problem = chat?.feedback(delivery, seconds);
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  if (!chat || !ready) return null;
  const editable = allowed && !busy && !chat.paused;
  const submit = async () => {
    if (!editable) return;
    await sendBotDraft(appAtomRegistry, command, deliveryAtom, chat, text, "mobile", () => {
      if (readComposerDraft(key).text === text) setComposerDraftText(key, "");
    });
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
                placeholder={chat.placeholder}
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
                  const restore = () => {
                    const saved = readComposerDraft(key).text;
                    setText(saved);
                    handle.setDocument(
                      { text: saved, selectionStart: saved.length, selectionEnd: saved.length },
                      [],
                    );
                  };
                  restore();
                  return appAtomRegistry.subscribe(deliveryAtom, (status) => {
                    if (status !== "pending") restore();
                  });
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
