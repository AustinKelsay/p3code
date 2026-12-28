import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { agentSettingsRows } from "@t3tools/client-runtime/state/agent-home";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, Platform, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText } from "../../components/ui/AppText";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { SearchField } from "../../components/ui/SearchField";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useDestinationThreadShells, useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useThreadSearch } from "../../state/queries";
import { openAgentHomeCommandPrompt } from "../threads/agentHomePrompt";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function SettingsBotsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const { selectedTargets, selectedIds, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const menu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const threads = useDestinationThreadShells();
  const projects = useProjects();
  const [query, setQuery] = useState<string | null>(null);
  const adding = query !== null;
  const members =
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((g) => g.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []);
  const description = gt`Choose a dedicated thread for your bot’s messages and reports.`;
  const input = useRef<TextInputInstance>(null);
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
    <SettingsScreen
      title={gt`Bots`}
      menus={[menu]}
      actions={
        adding
          ? [{ accessibilityLabel: gt`Cancel`, icon: "xmark", onPress: () => setQuery(null) }]
          : []
      }
    >
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        keyExtractor={(row) => row.key}
        estimatedItemSize={68}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 16) + 16,
        }}
        ListHeaderComponent={
          adding ? (
            <View className="mb-4 gap-3">
              <AppText className="px-1 text-sm text-foreground-muted">{description}</AppText>
              <View className="flex-row">
                <SearchField
                  inputRef={input}
                  autoFocus={false}
                  value={query}
                  onChangeText={setQuery}
                  accessibilityLabel={gt`Search threads`}
                  placeholder={gt`Search threads`}
                  clearAccessibilityLabel={gt`Clear thread search`}
                />
              </View>
            </View>
          ) : (
            <NavigationRow
              title={gt`Add agent`}
              subtitle={description}
              className="mb-4 rounded-2xl"
              onPress={() => setQuery("")}
              disabled={!selectedTargets.length}
            />
          )
        }
        ListEmptyComponent={
          adding ? (
            <AppText className="p-5 text-center text-sm text-foreground-muted">
              {query
                ? gt`No matching threads`
                : gt`Start a thread first, then come back to connect your bot.`}
            </AppText>
          ) : null
        }
        renderItem={({ item, index }) => (
          <NavigationRow
            className={cn(
              index === 0 ? "rounded-t-2xl" : "border-t border-border-subtle",
              index === rows.length - 1 && "rounded-b-2xl",
              !item.ready && "opacity-100",
            )}
            titleClassName={item.ready ? "text-foreground" : "text-foreground-muted"}
            title={item.title}
            subtitle={item.detail}
            disabled={!item.ready}
            onPress={() => {
              Keyboard.dismiss();
              setQuery(null);
              openAgentHomeCommandPrompt(item.thread, m);
            }}
          />
        )}
      />
    </SettingsScreen>
  );
}
