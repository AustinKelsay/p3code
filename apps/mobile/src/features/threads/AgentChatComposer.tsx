import { useAtomValue } from "@effect/atom-react";
import { agentChat, botDraft } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react-native";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useState } from "react";
import { View, Pressable } from "react-native";
import {
  ComposerSurface,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { ComposerEditor } from "../../components/ComposerEditor";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import { openAgentHomeCommandPrompt } from "./agentHomePrompt";

import { AppText } from "../../components/ui/AppText";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { useAtomCommand } from "../../state/use-atom-command";

export function AgentChatComposer({
  thread,
  bottomInset,
  onHeightChange,
}: {
  thread: EnvironmentThreadShell;
  bottomInset: number;
  onHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const chat = agentChat(thread, m);
  const { paddingVertical, borderRadius, controlSize } = useComposerChrome();
  const [height, setHeight] = useState(0);
  const body = useComposerTextRole();
  const textStyle = useComposerTextStyle(body);
  const { key } = botDraft(thread);
  const { text } = useComposerDraft(key);
  const setText = (value: string) => setComposerDraftText(key, value);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  const send = useAtomCommand(command);
  if (!chat) return null;
  const editable = allowed && !busy && !chat.paused;
  const submit = async () => {
    if (!editable || !text.trim()) return;
    setBusy(true);
    const result = await send(chat.request(text, "mobile"));
    if (result._tag === "Success" && getComposerDraftSnapshot(key).text === text) setText("");
    setProblem(chat.feedback(result._tag === "Success" ? result.value.delivery : "failed"));
    setBusy(false);
  };
  return (
    <View
      className="gap-1 px-3"
      style={{ paddingBottom: bottomInset }}
      onLayout={(event) => onHeightChange(event.nativeEvent.layout.height)}
    >
      {problem || chat.paused ? (
        <AppText className="px-3 text-xs text-foreground-secondary">
          {problem || chat.status}
        </AppText>
      ) : null}
      {chat.setupLabel ? (
        <Pressable
          accessibilityRole="button"
          className="self-start px-3 py-3"
          onPress={() => openAgentHomeCommandPrompt(thread, m)}
        >
          <AppText className="text-sm text-foreground">{chat.setupLabel}</AppText>
        </Pressable>
      ) : null}
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius, borderCurve: "circular", overflow: "hidden", paddingVertical }}
      >
        <View className="flex-row items-end ps-4 pe-1">
          <View className="min-w-0 flex-1">
            <ComposerEditor
              value={text}
              placeholder={gt`Ask anything`}
              textStyle={textStyle}
              style={{ height: Math.max(44, Math.min(height + 20, body.lineHeight * 4 + 20)) }}
              contentInsetVertical={10}
              onContentSizeChange={(size) => setHeight(size.height)}
              onChangeText={setText}
              multiline
              editable={editable}
              submitTitle={chat.sendLabel}
              alternateSubmitTitle={chat.sendLabel}
              onSubmit={() => void submit()}
            />
          </View>
          <ComposerActionButton
            size={controlSize}
            variant="primary"
            icon="arrow.up"
            accessibilityLabel={chat.sendLabel}
            disabled={!editable || !text.trim()}
            onPress={() => void submit()}
          />
        </View>
      </ComposerSurface>
    </View>
  );
}
