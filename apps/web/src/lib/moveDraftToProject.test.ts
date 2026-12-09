import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { FencingSnapshot } from "../state/fencing";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { moveDraftToProject } from "./moveDraftToProject";

const destinationWorkspace = vi.hoisted(() => ({
  read: null as Promise<{ envMode?: "local" | "worktree" }> | null,
}));
const voiceInput = vi.hoisted(() => ({ ownerKey: null as string | null }));
const fencingSnapshots = vi.hoisted(() => new Map<string, FencingSnapshot>());
vi.mock("../state/fencing", async () => {
  const actual = await vi.importActual<typeof import("../state/fencing")>("../state/fencing");
  return {
    ...actual,
    readFencingSnapshot: (envId: EnvironmentId) =>
      fencingSnapshots.get(envId) ?? actual.readFencingSnapshot(envId),
  };
});
vi.mock("../speech/voiceInputSession", () => ({
  hasActiveVoiceInput: (ownerKey: string) => voiceInput.ownerKey === ownerKey,
}));
vi.mock("./retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: () => destinationWorkspace.read ?? Promise.resolve({}),
}));

const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function makeProject(name: string): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot: `/work/${name}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);

beforeEach(() => {
  destinationWorkspace.read = null;
  voiceInput.ownerKey = null;
  fencingSnapshots.clear();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore.getState().setProjectDraftThreadId(currentRef, draftId);
});

describe("moveDraftToProject", () => {
  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("keeps the draft's multiple-model selections when the project is on another machine", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    const threadId = store.getDraftSession(draftId)!.threadId;
    const remote = { ...added, environmentId: EnvironmentId.make("environment-remote") };
    const selectionsOn = (id: EnvironmentId) =>
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, threadId)));
    const selections = ["model-a", "model-b"].map((model) =>
      createModelSelection(ProviderInstanceId.make("codex"), model),
    );
    appAtomRegistry.set(selectionsOn(remote.environmentId), null);
    appAtomRegistry.set(selectionsOn(environmentId), selections);

    moveDraftToProject(draftId, remote);

    expect(store.getDraftSession(draftId)?.environmentId).toBe(remote.environmentId);
    expect(appAtomRegistry.get(selectionsOn(remote.environmentId))).toEqual(selections);
  });

  it("clears cloud fanout selections when moving a draft to a fenced project on another machine", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Sensitive private task");
    const threadId = store.getDraftSession(draftId)!.threadId;
    const remoteEnv = EnvironmentId.make("environment-remote-fenced");
    const remote = { ...added, environmentId: remoteEnv };
    const selectionsOn = (id: EnvironmentId) =>
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, threadId)));
    const cloudSelections = [
      createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"),
      createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6"),
    ];
    fencingSnapshots.set(remoteEnv, {
      state: {
        privateProviderInstanceIds: ["ollama-local"],
        cloudProviderInstanceIds: ["codex", "claudeAgent"],
        fencedProjectIds: [remote.id],
        fencedThreadIds: [],
        unfencedThreadIds: [],
      },
      defaultPrivateProviderInstanceIds: ["ollama-local"],
    });
    appAtomRegistry.set(selectionsOn(remoteEnv), null);
    appAtomRegistry.set(selectionsOn(environmentId), cloudSelections);

    moveDraftToProject(draftId, remote);

    expect(appAtomRegistry.get(selectionsOn(remoteEnv))).toBeNull();
  });

  it("strips cloud fanout selections when moving a draft to a fenced project on the same machine while keeping private fanout", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Sensitive private task");
    const threadId = store.getDraftSession(draftId)!.threadId;
    const selectionsAtom = draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(environmentId, threadId)),
    );
    const cloudSel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4");
    const privateA = createModelSelection(ProviderInstanceId.make("ollama-a"), "qwen3-coder");
    const privateB = createModelSelection(ProviderInstanceId.make("ollama-b"), "llama-4");
    fencingSnapshots.set(environmentId, {
      state: {
        privateProviderInstanceIds: ["ollama-a", "ollama-b"],
        cloudProviderInstanceIds: ["codex"],
        fencedProjectIds: [added.id],
        fencedThreadIds: [],
        unfencedThreadIds: [],
      },
      defaultPrivateProviderInstanceIds: ["ollama-a", "ollama-b"],
    });
    appAtomRegistry.set(selectionsAtom, [cloudSel, privateA, privateB]);

    moveDraftToProject(draftId, added);

    expect(appAtomRegistry.get(selectionsAtom)).toEqual([privateA, privateB]);
  });

  it("applies the destination's workspace default, which a send waits for", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { envMode: "local" });
    const read = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
    destinationWorkspace.read = read.promise;

    moveDraftToProject(draftId, added);
    const sendWaits = readPendingWorkspaceDefault(draftId);
    expect(sendWaits).not.toBeNull();

    read.resolve({ envMode: "worktree" });
    await sendWaits;
    expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
  });
});
