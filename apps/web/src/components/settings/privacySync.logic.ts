import { isProviderSnapshotPickerReady } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveReportedProviderEnabled,
  textGeneratorForSelection,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mcpServerIdentity } from "@t3tools/shared/agentTools";
import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import {
  isMcpServerPrivateInSnapshot,
  isProviderPrivateInSnapshot,
  type FencingSnapshot,
} from "../../state/fencing";

export interface PrivacyTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly writable: boolean;
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly snapshot: FencingSnapshot;
}

export type PrivacyToggle =
  | {
      readonly kind: "provider" | "tools";
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
    }
  | { readonly kind: "mcp"; readonly serverId: string };

export function knownPrivacy(snapshot: FencingSnapshot | undefined): snapshot is FencingSnapshot {
  return !!snapshot && !snapshot.corrupt && !snapshot.unavailable;
}

// Undefined means this machine isn't a target. Never interpret missing information as Cloud.
export function matchingPrivacyValue(
  { settings, providers, snapshot, writable }: PrivacyTarget,
  toggle: PrivacyToggle,
): boolean | undefined {
  if (!writable || !knownPrivacy(snapshot)) return undefined;
  if (toggle.kind === "mcp") {
    if (
      !toggle.serverId ||
      !Object.values(settings.mcpServers).some(
        (server) => mcpServerIdentity(server.transport) === toggle.serverId,
      )
    )
      return undefined;
    return isMcpServerPrivateInSnapshot(snapshot, toggle.serverId);
  }
  const { instanceId, driver } = toggle;
  const config = settings.providerInstances[instanceId];
  const live = providers.find((provider) => provider.instanceId === instanceId);
  if (
    (!config && !live) ||
    (config && config.driver !== driver) ||
    (live && live.driver !== driver)
  )
    return undefined;
  const isPrivate = isProviderPrivateInSnapshot(snapshot, instanceId);
  if (toggle.kind === "provider") return isPrivate;
  if (!isPrivate || driver === "claudeAgent" || driver === "pi") return undefined;
  return snapshot.state.trustedNativeToolProviderIds?.includes(instanceId) === true;
}

export function privateModelGroups(targets: readonly PrivacyTarget[]) {
  const groups = new Map<
    string,
    { selection: ModelSelection | null | undefined; members: PrivacyTarget[] }
  >();
  for (const target of targets) {
    const selection = knownPrivacy(target.snapshot)
      ? (target.snapshot.state.privateTextGenerationModelSelection ?? null)
      : undefined;
    const key = selection
      ? JSON.stringify([selection.instanceId, selection.model])
      : String(selection);
    const group = groups.get(key);
    if (group) group.members.push(target);
    else groups.set(key, { selection, members: [target] });
  }
  return [...groups.values()];
}

export function privateModelAvailability(
  { settings, providers, snapshot, writable }: PrivacyTarget,
  { instanceId, model }: ModelSelection,
): "provider" | "generator" | undefined {
  if (!writable || !isProviderPrivateInSnapshot(snapshot, instanceId)) return undefined;
  const generator = textGeneratorForSelection(settings, instanceId);
  if (generator) return generator.enabled ? "generator" : undefined;
  const provider = providers.find((item) => item.instanceId === instanceId);
  const configured = settings.providerInstances[instanceId];
  if (
    !provider?.enabled ||
    !provider.installed ||
    !isProviderSnapshotPickerReady(provider) ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.availability === "unavailable" ||
    provider.auth.status === "unauthenticated" ||
    (configured && configured.driver !== provider.driver) ||
    !resolveReportedProviderEnabled(settings, null, provider)
  )
    return undefined;
  // Do not append the saved selection as a synthetic picker option.
  const options = getTextGenerationModelOptionsByInstance(
    mergeEnvironmentSettings(settings, getClientSettings()),
    [provider],
  ).get(instanceId);
  const option = options?.find((item) => item.slug === model);
  if (!option || option.isUnavailable) return undefined;
  if (
    option.subProvider &&
    provider.subProviders?.some(
      (sub) => sub.name === option.subProvider && sub.unavailableReason !== undefined,
    )
  )
    return undefined;
  return "provider";
}
