import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { agentChat, botDraft } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMessages } from "gt-react-native";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useContext, useState } from "react";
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
import { sendBotDraft } from "@t3tools/client-runtime/state/mcp-apps";

export function AgentChatComposer({
  thread,
  bottomInset,
  onHeightChange,
}: {
  thread: EnvironmentThreadShell;
  bottomInset: number;
  onHeightChange: (height: number) => void;
}) {
  const m = useMessages();
  const chat = agentChat(thread, m);
  const { paddingVertical, borderRadius, controlSize } = useComposerChrome();
  const [height, setHeight] = useState(0);
  const body = useComposerTextRole();
  const textStyle = useComposerTextStyle(body);
  const { key, deliveryAtom, elapsedAtom } = botDraft(thread);
  const { text } = useComposerDraft(key);
  const setText = (value: string) => setComposerDraftText(key, value);
  const delivery = useAtomValue(deliveryAtom);
  const busy = delivery === "pending";
  const seconds = useAtomValue(elapsedAtom);
  const problem = chat?.feedback(delivery, seconds);
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  const registry = useContext(RegistryContext);
  if (!chat) return null;
  const editable = allowed && !busy && !chat.paused;
  const submit = async () => {
    if (!editable) return;
    await sendBotDraft(registry, command, deliveryAtom, chat, text, "mobile", () => {
      if (getComposerDraftSnapshot(key).text === text) setText("");
    });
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
              placeholder={chat.placeholder}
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
