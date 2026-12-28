import { useAtomValue } from "@effect/atom-react";
import { agentChat } from "@t3tools/client-runtime/state/agent-home";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AgentChatComposer({
  thread,
  bottomInset,
}: {
  thread: EnvironmentThreadShell;
  bottomInset: number;
}) {
  const chat = agentChat(thread, useMessages());
  const theme = useTheme();
  const [text, setText] = useState("");
  const [revision, reset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const command = mcpAppEnvironment.sendAgentMessage;
  const allowed = useAtomValue(command.permissionAtom(thread.environmentId));
  if (!chat) return null;
  const editable = allowed && !busy && !chat.paused;
  const submit = async () => {
    if (!editable || !text.trim()) return;
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, command, chat.request(text, "mobile"));
    if (result._tag === "Success") {
      setText("");
      reset((value) => value + 1);
    }
    setProblem(chat.feedback(result._tag === "Success" ? result.value.delivery : "failed"));
    setBusy(false);
  };
  return (
    <View
      layout={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: bottomInset + 8, gap: 8 }}
    >
      {problem || chat.status ? (
        <Text fontSize={13} color={theme.muted}>
          {problem || chat.status}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <TextInput
            key={revision}
            defaultValue=""
            placeholder={chat.placeholder}
            multiline
            onBeforeTextChange={(edit) => (editable ? edit.proposedText : edit.text)}
            onTextChanged={(change) => setText(change.text)}
          />
        </View>
        <Button
          label={chat.sendLabel}
          tone="primary"
          disabled={!editable || !text.trim()}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}
