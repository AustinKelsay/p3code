import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentSettingsRows,
  automaticRepliesOff,
  botConnection,
  newBotTarget,
  type NewBotTarget,
} from "@t3tools/client-runtime/state/agent-home";
import { useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { useDestinationThreadShells, useProjects } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { textDirection } from "../../textDirection";
import { AddBotDialog } from "../chat/AgentHomeDialog";
import { openAgentHomeDialog } from "../chat/agentHomeDialogState";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function BotsSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const projects = useProjects();
  const threads = useDestinationThreadShells(true);
  const [adding, setAdding] = useState<NewBotTarget | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const members = scope.kind === "project" || scope.kind === "checkout" ? scope.members : null;
  useThreadSearch(open ? connectedEnvironments.map((e) => e.environmentId) : [], query, {
    titlesOnly: true,
  });
  const selection = {
    environments: new Map(
      environments.map((environment) => [environment.environmentId, environment]),
    ),
    projects,
    members,
  };
  const target = newBotTarget(selection, environment?.environmentId);
  const homes = agentSettingsRows(threads, selection, null, m);
  const rows = open ? agentSettingsRows(threads, selection, query, m) : [];
  const items = rows.map((row) => row.key);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("bots")}
        variant={homes.length ? "grouped" : "plain"}
        description={gt`Connect a bot for chat or reports.`}
        headerAction={
          <Button variant="outline" size="sm" disabled={!target} onClick={() => setAdding(target)}>
            <PlusIcon />
            {gt`Add bot`}
          </Button>
        }
      >
        {homes.map(({ key, thread, title, detail, connected, ready }) => (
          <SettingsRow
            key={key}
            title={
              <span className="flex items-center gap-2">
                <span
                  role="img"
                  aria-label={
                    !connected
                      ? gt`Offline`
                      : automaticRepliesOff(thread.source.hermesHome)
                        ? (botConnection(thread.source.hermesHome, m)?.status ??
                          gt`Automatic replies off`)
                        : gt`Connected`
                  }
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    !connected
                      ? "bg-muted-foreground"
                      : automaticRepliesOff(thread.source.hermesHome)
                        ? "bg-warning-foreground"
                        : "bg-success",
                  )}
                />
                <bdi>{title}</bdi>
              </span>
            }
            description={detail}
            control={
              <Button
                variant="outline"
                size="sm"
                disabled={!ready}
                onClick={() => openAgentHomeDialog(scopeThreadRef(thread.environmentId, thread.id))}
              >
                {thread.source.hermesHome?.webhook?.phase === "approve" ? gt`Review` : gt`Manage`}
              </Button>
            }
          />
        ))}
      </SettingsSection>
      {adding && (
        <AddBotDialog
          target={adding}
          onClose={() => {
            changeOpen(false);
            setAdding(null);
          }}
          existing={
            <Combobox
              items={items}
              filteredItems={items}
              filter={null}
              value={null}
              autoHighlight
              open={open}
              onOpenChange={changeOpen}
              onValueChange={(key) => {
                const row = rows.find((item) => item.key === key);
                if (!row) return;
                changeOpen(false);
                setAdding(null);
                openAgentHomeDialog(scopeThreadRef(row.thread.environmentId, row.thread.id));
              }}
            >
              <ComboboxTrigger
                disabled={!connectedEnvironments.length}
                render={<Button variant="ghost" />}
              >
                {gt`Use existing thread`}
              </ComboboxTrigger>
              <ComboboxPopup align="end" className="w-96">
                <ComboboxSearchInput
                  aria-label={gt`Search threads`}
                  placeholder={gt`Search threads`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <ComboboxEmpty>{gt`No matching threads`}</ComboboxEmpty>
                <ComboboxList scrollAreaClassName="max-h-72">
                  {rows.map((row, index) => (
                    <ComboboxItem key={row.key} value={row.key} index={index}>
                      <div className="min-w-0">
                        <div className="truncate" dir={textDirection(row.title)}>
                          {row.title}
                        </div>
                        <div className="truncate text-xs text-muted-foreground" dir="auto">
                          {row.detail}
                        </div>
                      </div>
                    </ComboboxItem>
                  ))}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
          }
        />
      )}
    </SettingsPageContainer>
  );
}
