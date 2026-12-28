import { useAtomValue } from "@effect/atom-react";
import { agentChat } from "@t3tools/client-runtime/state/agent-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { Button } from "../../components/ui/Button";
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
  const chat = agentChat(thread, useMessages());
  const [text, setText] = useState("");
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
    if (result._tag === "Success") setText("");
    setProblem(chat.feedback(result._tag === "Success" ? result.value.delivery : "failed"));
    setBusy(false);
  };
  return (
    <View
      className="gap-2 bg-screen px-4 pt-2"
      style={{ paddingBottom: bottomInset + 8 }}
      onLayout={(event) => onHeightChange(event.nativeEvent.layout.height)}
    >
      {problem || chat.status ? (
        <AppText className="text-xs text-foreground-secondary">{problem || chat.status}</AppText>
      ) : null}
      <View className="flex-row items-end gap-2">
        <TextInput
          className="min-h-[44px] android:min-h-[48px] max-h-32 flex-1 rounded-2xl bg-surface px-3 py-3 text-foreground"
          placeholder={chat.placeholder}
          value={text}
          onChangeText={setText}
          multiline
          editable={editable}
        />
        <Button
          label={chat.sendLabel}
          tone="primary"
          loading={busy}
          disabled={!editable || !text.trim()}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}
