import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useProjects } from "../state/entities";
import {
  projectFenceStatus,
  setProjectFencedDetailed,
  useFencingSnapshots,
} from "../state/fencing";
import { useEnvironmentsWithScope } from "../state/session";

export type FenceableProjectGroup = {
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
};

export async function applyProjectRefsFence(
  refs: ReadonlyArray<ScopedProjectRef>,
  fenced: boolean,
): Promise<boolean> {
  const results = await Promise.all(
    refs.map(async (ref) => ({
      ref,
      outcome: await setProjectFencedDetailed(ref.environmentId, ref.projectId, fenced),
    })),
  );
  const failed = results.filter((entry) => !entry.outcome.ok);
  if (failed.length === 0) return true;
  const succeeded = results.filter((entry) => entry.outcome.ok);
  const failedSummary = failed
    .map((entry) =>
      entry.outcome.ok ? "" : `${entry.outcome.environmentLabel}: ${entry.outcome.error}`,
    )
    .join("; ");
  const succeededNames = succeeded.map((entry) => entry.outcome.environmentLabel);
  const m = await getMessages();
  const description =
    succeededNames.length > 0
      ? m(
          msg`Updated ${{ succeeded: succeededNames.join(", ") }}, but failed on ${{ failed: failedSummary }}`,
        )
      : failedSummary;
  toastManager.add({
    type: "error",
    title: fenced ? m(msg("Failed to fence project")) : m(msg("Failed to unfence project")),
    description,
    actionProps: {
      children: m(msg("Retry")),
      onClick: () => {
        void applyProjectRefsFence(
          failed.map((entry) => entry.ref),
          fenced,
        );
      },
    },
  });
  return false;
}

export function useProjectFence() {
  const projects = useProjects();
  const environmentIds = [...new Set(projects.map((project) => project.environmentId))];
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const snapshotsByEnv = useFencingSnapshots(environmentIds);

  const getProjectFenceStatus = (group: FenceableProjectGroup) =>
    projectFenceStatus(group.memberProjectRefs, (id) => snapshotsByEnv[id]);

  const canFenceProjectGroup = (group: FenceableProjectGroup) =>
    group.memberProjectRefs.length > 0 &&
    getProjectFenceStatus(group) !== "unknown" &&
    group.memberProjectRefs.every((ref) => operableEnvironmentIds.has(ref.environmentId));

  const isProjectGroupFenced = (group: FenceableProjectGroup) =>
    getProjectFenceStatus(group) === "all";

  const setProjectGroupFenced = (group: FenceableProjectGroup, fenced: boolean) =>
    applyProjectRefsFence(group.memberProjectRefs, fenced);

  return {
    getProjectFenceStatus,
    canFenceProjectGroup,
    isProjectGroupFenced,
    setProjectGroupFenced,
    toggleProjectGroupFence: (group: FenceableProjectGroup) =>
      setProjectGroupFenced(group, !isProjectGroupFenced(group)),
  };
}
