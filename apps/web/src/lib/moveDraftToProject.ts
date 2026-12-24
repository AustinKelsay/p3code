import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolvePrivateModelSelectionForFencedDraft } from "../components/sidebar/threadGroupFencing.logic";
import { isProjectFencedInSnapshot, readFencingSnapshot } from "../state/fencing";
import { environmentServerConfigsAtom } from "../state/server";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should open the project's own
 * draft to avoid replacing it and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0) ||
    (!composerDraftHasUserContent(draft) &&
      countPreparingComposerImages(composerTargetKey(draftId)) === 0 &&
      !hasPendingKeys(composerTargetKey(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId, project.id);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  const fencingSnapshot = readFencingSnapshot(project.environmentId);
  if (isProjectFencedInSnapshot(fencingSnapshot, project.id)) {
    const draft = store.getComposerDraft(draftId);
    const currentSelection = draft?.activeProvider
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
    const serverConfig = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(project.environmentId);
    const privateSelection = resolvePrivateModelSelectionForFencedDraft({
      providers: serverConfig?.providers ?? [],
      settings: serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
      projectId: project.id,
      snapshot: fencingSnapshot,
      candidateSelection: currentSelection,
    });
    if (
      privateSelection &&
      (privateSelection.instanceId !== currentSelection?.instanceId ||
        privateSelection.model !== currentSelection?.model)
    ) {
      store.setModelSelection(draftId, privateSelection, { replaceOptions: true });
    }
  }
  return true;
}
