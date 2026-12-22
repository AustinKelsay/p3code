import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import {
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects } from "../state/entities";
import {
  type FencingSnapshot,
  isProjectFencedInSnapshot,
  isProviderPrivateInSnapshot,
  readFencingSnapshot,
} from "../state/fencing";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";

const isVerifiedFencedProject = (
  snapshot: FencingSnapshot | undefined,
  projectId: EnvironmentProject["id"],
): boolean =>
  snapshot !== undefined &&
  !snapshot.unavailable &&
  !snapshot.corrupt &&
  isProjectFencedInSnapshot(snapshot, projectId);

/**
 * Pure fencing-aware wrapper around `resolveNewThreadProject`:
 * - Fails closed (keeps `project`) if the source environment's fencing snapshot is unavailable or corrupt.
 * - Never redirects a fenced project to an unfenced checkout on another machine.
 * - Requires a ready *private* provider when evaluating readiness for any fenced checkout.
 */
export function resolveFencedNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly getFencingSnapshot: (environmentId: EnvironmentId) => FencingSnapshot | undefined;
  readonly isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
  readonly getServerConfig: (environmentId: EnvironmentId) => ServerConfig | undefined;
}): TProject {
  const {
    project,
    projects,
    settings,
    getFencingSnapshot,
    isEnvironmentConnected,
    getServerConfig,
  } = input;
  const sourceSnapshot = getFencingSnapshot(project.environmentId);
  if (!sourceSnapshot || sourceSnapshot.unavailable || sourceSnapshot.corrupt) {
    return project;
  }
  const sourceFenced = isProjectFencedInSnapshot(sourceSnapshot, project.id);
  const eligibleProjects = sourceFenced
    ? projects.filter(
        (candidate) =>
          candidate === project ||
          isVerifiedFencedProject(getFencingSnapshot(candidate.environmentId), candidate.id),
      )
    : projects;
  return resolveNewThreadProject({
    project,
    projects: eligibleProjects,
    settings,
    hasReadyProvider: ({ environmentId, id }) => {
      const config = getServerConfig(environmentId);
      const snapshot = getFencingSnapshot(environmentId);
      const candidateFenced = sourceFenced || isProjectFencedInSnapshot(snapshot, id);
      const effectiveConfig =
        candidateFenced && config !== undefined
          ? {
              ...config,
              providers: config.providers.filter((provider) =>
                isProviderPrivateInSnapshot(snapshot, provider.instanceId),
              ),
            }
          : config;
      return projectHasReadyProvider(isEnvironmentConnected(environmentId), effectiveConfig, id);
    },
  });
}

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  return resolveFencedNewThreadProject({
    project,
    projects: readProjects(),
    settings: selectProjectGroupingSettings(getClientSettings()),
    getFencingSnapshot: readFencingSnapshot,
    isEnvironmentConnected: (environmentId) =>
      connectedIds.includes(environmentId) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    getServerConfig: (environmentId) => configs.get(environmentId),
  });
}

export function readNewThreadProjectRef(projectRef: ScopedProjectRef): ScopedProjectRef {
  const project = readProject(projectRef);
  if (project === null) return projectRef;
  const target = readNewThreadProject(project);
  return target === project ? projectRef : scopeProjectRef(target.environmentId, target.id);
}
