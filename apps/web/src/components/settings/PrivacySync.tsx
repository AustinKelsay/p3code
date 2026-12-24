import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { textGeneratorForSelection } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  type EnvironmentPresentation,
  readEnvironment,
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import {
  type FencingMutation,
  isProviderPrivateInSnapshot,
  mutateFencingDetailed,
  readFencingSnapshot,
  useFencingSnapshots,
} from "../../state/fencing";
import { providersByEnvironmentIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { SettingLayersTrigger } from "./SettingInheritance";
import { isConnectedWithConfig } from "./scopedSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import {
  knownPrivacy,
  matchingPrivacyValue,
  privateModelAvailability,
  privateModelGroups,
  type PrivacyTarget,
  type PrivacyToggle,
} from "./privacySync.logic";

function usePrivacyTargets(environments: readonly EnvironmentPresentation[]): PrivacyTarget[] {
  const write = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const operate = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const providers = useEnvironmentProvidersIgnoringCheckedAt();
  const snapshots = useFencingSnapshots(environments.map((env) => env.environmentId));
  return environments.flatMap((env) => {
    const { environmentId, serverConfig } = env;
    const snapshot = snapshots[environmentId];
    if (!serverConfig || !snapshot) return [];
    return [
      {
        environmentId,
        label: settingsScopeEnvironmentLabel(env, environments),
        writable: write.has(environmentId) && operate.has(environmentId),
        settings: serverConfig.settings,
        providers: providers.get(environmentId) ?? [],
        snapshot,
      },
    ];
  });
}

function currentTarget(environmentId: EnvironmentId): PrivacyTarget | undefined {
  const env = readEnvironment(environmentId);
  if (!env?.serverConfig || !isConnectedWithConfig(env)) return undefined;
  return {
    environmentId,
    label: env.label,
    writable:
      readEnvironmentScope(environmentId, AuthSettingsWriteScope) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    settings: env.serverConfig.settings,
    providers:
      appAtomRegistry.get(providersByEnvironmentIgnoringCheckedAtAtom).get(environmentId) ?? [],
    snapshot: readFencingSnapshot(environmentId),
  };
}

function usePrivacySave() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const save = async (
    targets: readonly PrivacyTarget[],
    mutation: FencingMutation,
    validate: (target: PrivacyTarget) => Promise<string | undefined>,
    showSuccess = true,
  ) => {
    if (busy || !targets.length) return;
    setBusy(true);
    const results = await Promise.all(
      targets.map(async ({ environmentId, label, writable, snapshot }) => {
        try {
          const result = await mutateFencingDetailed(environmentId, mutation, async () => {
            const target = currentTarget(environmentId);
            if (!knownPrivacy(snapshot) || !target || !knownPrivacy(target.snapshot))
              return gt`Privacy status unavailable`;
            if (!writable || !target.writable)
              return gt`This connection lacks permission to change these settings.`;
            return validate(target);
          });
          if (!result.ok) return { label, error: result.error };
          if (!knownPrivacy(result.snapshot))
            return { label, error: gt`Privacy status unavailable` };
          if (mutation.action === "set_native_tool_trust") {
            const trusted = result.snapshot.state.trustedNativeToolProviderIds ?? [];
            if (trusted.includes(mutation.providerInstanceId) !== mutation.trusted) {
              return { label, error: gt`Privacy status unavailable` };
            }
          }
          return { label, error: undefined };
        } catch (error) {
          return { label, error: error instanceof Error ? error.message : gt`Request failed.` };
        }
      }),
    );
    setBusy(false);
    const saved = results.filter((r) => !r.error).map((r) => r.label);
    const failed = results.flatMap(({ label, error }) =>
      error ? [gt`Could not save on ${{ label }}: ${{ message: error }}`] : [],
    );
    const summary = gt`Saved on ${{ environments: saved.join(", ") }}.`;
    if (failed.length) {
      toastManager.add({
        type: "error",
        title: saved.length ? gt`Setting saved on some environments` : gt`Setting not saved`,
        description: [...failed, ...(saved.length ? [summary] : [])].join("\n"),
      });
    } else if (showSuccess) {
      toastManager.add({ type: "success", title: summary });
    }
  };
  return { busy, save };
}

function PrivacyLayers({
  title,
  groups,
  busy,
}: {
  title: string;
  groups: readonly {
    value: string;
    members: readonly PrivacyTarget[];
    apply?: (() => void) | undefined;
  }[];
  busy: boolean;
}) {
  return (
    <Popover>
      <SettingLayersTrigger
        overrideSummary={title}
        state={groups.length > 1 ? "mixed" : "environment"}
      />
      <PopoverPopup align="start" width="md" padding="none">
        <div className="divide-y divide-border/60">
          {groups.map(({ value, members, apply }) => (
            <section key={members[0]?.environmentId} className="space-y-1.5 px-3 py-2.5">
              <h4 className="text-sm font-medium wrap-anywhere">{value}</h4>
              {members.map((member) => (
                <div
                  key={member.environmentId}
                  dir="auto"
                  className="text-xs wrap-anywhere text-muted-foreground"
                >
                  {member.label}
                </div>
              ))}
              {apply && (
                <Button size="xs" variant="outline" disabled={busy} onClick={apply}>
                  <T>Apply to all</T>
                </Button>
              )}
            </section>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function MatchingPrivacySync({
  environmentId,
  toggle,
  title,
  value,
}: {
  environmentId: EnvironmentId;
  toggle: PrivacyToggle;
  title: string;
  value: boolean;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const targets = usePrivacyTargets(environments.filter(isConnectedWithConfig));
  const { busy, save } = usePrivacySave();
  if (targets.length < 2) return null;
  const matching: PrivacyTarget[] = [];
  const differing: PrivacyTarget[] = [];
  for (const target of targets) {
    const current = matchingPrivacyValue(target, toggle);
    if (current === undefined) continue;
    (current === value ? matching : differing).push(target);
  }
  if (!differing.length || !matching.some((target) => target.environmentId === environmentId))
    return null;
  const label = (checked: boolean) =>
    toggle.kind === "tools" ? (checked ? gt`On` : gt`Off`) : checked ? gt`Private` : gt`Cloud`;
  const mutation: FencingMutation =
    toggle.kind === "mcp"
      ? { action: "set_mcp_server_private", serverId: toggle.serverId, isPrivate: value }
      : toggle.kind === "tools"
        ? { action: "set_native_tool_trust", providerInstanceId: toggle.instanceId, trusted: value }
        : {
            action: "set_provider_private",
            providerInstanceId: toggle.instanceId,
            isPrivate: value,
          };
  return (
    <PrivacyLayers
      title={title}
      busy={busy}
      groups={[
        {
          value: label(value),
          members: matching,
          apply: () =>
            void save(differing, mutation, async (target) =>
              matchingPrivacyValue(target, toggle) === !value
                ? undefined
                : gt`Privacy status unavailable`,
            ),
        },
        { value: label(!value), members: differing },
      ]}
    />
  );
}

export function usePrivateModelSync(
  environments: readonly EnvironmentPresentation[],
  primaryId: EnvironmentId | null,
  projectScoped: boolean,
) {
  const gt = useGT();
  const targets = usePrivacyTargets(environments);
  const primary = targets.find((target) => target.environmentId === primaryId);
  const groups = privateModelGroups(
    primary ? [primary, ...targets.filter((target) => target !== primary)] : targets,
  );
  const { busy, save } = usePrivacySave();
  const writable =
    !projectScoped && targets.some((target) => target.writable && knownPrivacy(target.snapshot));
  const hasOverride = groups.some((group) => !!group.selection);
  const update = (selection: ModelSelection | null, except?: readonly PrivacyTarget[]) => {
    if (!writable) return;
    void save(
      targets.filter((target) => !except?.includes(target)),
      { action: "set_private_text_generation_model", modelSelection: selection },
      async (target) => {
        if (!selection) return undefined;
        const availability = privateModelAvailability(target, selection);
        if (availability === "provider") return undefined;
        if (availability === "generator") {
          // The picker includes placeholder models for saved selections. Ask the target itself.
          const { environmentId } = target;
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.listTextGeneratorModels,
            { environmentId, input: { id: selection.instanceId } },
            { reportFailure: false },
          );
          const latest = currentTarget(environmentId);
          if (
            result._tag === "Success" &&
            result.value.models.some((model) => model.id === selection.model) &&
            latest &&
            privateModelAvailability(latest, selection) === "generator" &&
            Equal.equals(
              textGeneratorForSelection(latest.settings, selection.instanceId),
              textGeneratorForSelection(target.settings, selection.instanceId),
            )
          )
            return undefined;
        }
        return gt`Model unavailable or not private. Kept the existing selection.`;
      },
      !!except,
    );
  };
  const layers =
    targets.length > 1 || hasOverride ? (
      <PrivacyLayers
        title={gt`Private text generation model`}
        busy={busy}
        groups={groups.map(({ selection, members }) => ({
          value:
            selection === undefined
              ? gt`Privacy status unavailable`
              : selection === null
                ? gt`Automatic (private)`
                : `${selection.instanceId} · ${selection.model}`,
          members,
          apply:
            writable &&
            groups.length > 1 &&
            selection !== undefined &&
            (selection === null ||
              members.some(({ snapshot }) =>
                isProviderPrivateInSnapshot(snapshot, selection.instanceId),
              ))
              ? () =>
                  update(
                    selection && { instanceId: selection.instanceId, model: selection.model },
                    members,
                  )
              : undefined,
        }))}
      />
    ) : null;
  return {
    layers,
    busy,
    update,
    hasOverride,
    writable,
    snapshot: primary?.snapshot,
    mixed: groups.length > 1,
    selection: groups.length === 1 ? (groups[0]?.selection ?? null) : null,
  };
}
