import { useAtomValue } from "@effect/atom-react";
import { agentSettingsRows } from "@t3tools/client-runtime/state/agent-home";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { openAgentHomeCommandPrompt } from "../thread/agentHomePrompt.ts";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

const botThreadsAtom = quietThreadShellList(environmentThreadShells.threadShellsAtom);

export function BotsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const { selectedTargets, selectedIds, selectedProjectKey, projectGroups } =
    useSettingsScopeFilter();
  const threads = useAtomValue(botThreadsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [query, setQuery] = useState<string | null>(null);
  const adding = query !== null;
  const members =
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((g) => g.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []);
  useThreadSearch(adding ? selectedTargets.map((e) => e.environmentId) : [], query ?? "", {
    titlesOnly: true,
  });
  const rows = agentSettingsRows(
    threads,
    { environments, selectedIds, projects, members },
    query,
    m,
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Bots")) }}
        {...(adding && {
          search: { placeholder: m(msg("Search threads")), onChange: setQuery, debounceMs: 150 },
        })}
      />
      <SettingsPage lazy>
        <GroupedSection key="add">
          <ActionRow
            icon={adding ? "xmark" : "plus"}
            title={adding ? m(msg("Cancel")) : m(msg("Add agent"))}
            disabled={!adding && !selectedTargets.length}
            onPress={() => setQuery(adding ? null : "")}
          />
        </GroupedSection>
        <Note key="help">
          {m(msg("Choose a dedicated thread for your bot’s messages and reports."))}
        </Note>
        {adding && !rows.length ? (
          <Note key="empty">
            {query
              ? m(msg("No matching threads"))
              : m(msg("Start a thread first, then come back to connect your bot."))}
          </Note>
        ) : null}
        {rows.map(({ key, title, detail, thread, ready }) => (
          <GroupedSection key={key}>
            <ActionRow
              icon={adding ? "text.bubble" : "bubble.left.and.bubble.right"}
              title={title}
              line={detail}
              disabled={!ready}
              onPress={() => {
                dismissKeyboard();
                setQuery(null);
                openAgentHomeCommandPrompt(thread, m);
              }}
            />
          </GroupedSection>
        ))}
      </SettingsPage>
    </View>
  );
}
