import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { FencingSnapshot } from "../../state/fencing";
import {
  fanoutPrivacy,
  filterPrivateFanoutSelections,
  findMixedThreadGroupChanges,
  resolvePrivateModelSelectionForFencedDraft,
  resolveThreadGroupFenceStatus,
  wouldMixThreadGroupFencing,
  type FencableGroupMember,
} from "./threadGroupFencing.logic";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const GROUP_1: ThreadGroup = { id: "g-1", name: "Taxes" };
const GROUP_2: ThreadGroup = { id: "g-2", name: "Public Docs" };

function makeSnapshot(
  overrides: Partial<FencingSnapshot["state"]> = {},
  corrupt = false,
): FencingSnapshot {
  return {
    state: {
      privateProviderInstanceIds: [],
      cloudProviderInstanceIds: [],
      fencedProjectIds: [],
      fencedThreadIds: [],
      unfencedThreadIds: [],
      ...overrides,
    },
    defaultPrivateProviderInstanceIds: [],
    ...(corrupt ? { corrupt: true } : {}),
  };
}

function makeThread(id: string, opts: Partial<FencableGroupMember> = {}): FencableGroupMember {
  return {
    id,
    environmentId: ENV_A,
    projectId: "proj-1",
    group: null,
    archivedAt: null,
    ...opts,
  };
}

describe("resolveThreadGroupFenceStatus", () => {
  it("returns none for empty or completely unfenced groups", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot()]]);
    expect(resolveThreadGroupFenceStatus([], (env) => snapshots.get(env))).toEqual({
      status: "none",
      fencedCount: 0,
      unfencedCount: 0,
      totalCount: 0,
    });
    expect(
      resolveThreadGroupFenceStatus([makeThread("t-1"), makeThread("t-2")], (env) =>
        snapshots.get(env),
      ),
    ).toEqual({
      status: "none",
      fencedCount: 0,
      unfencedCount: 2,
      totalCount: 2,
    });
  });

  it("returns all when every member is fenced via thread, project, or private provider", () => {
    const snapshots = new Map([
      [
        ENV_A,
        makeSnapshot({
          fencedThreadIds: ["t-thread"],
          fencedProjectIds: ["proj-fenced"],
          privateProviderInstanceIds: ["ollama-local"],
        }),
      ],
    ]);
    expect(
      resolveThreadGroupFenceStatus(
        [
          makeThread("t-thread"),
          makeThread("t-project", { projectId: "proj-fenced" }),
          makeThread("t-provider", {
            modelSelection: { instanceId: "ollama-local" },
          }),
        ],
        (env) => snapshots.get(env),
      ),
    ).toEqual({
      status: "all",
      fencedCount: 3,
      unfencedCount: 0,
      totalCount: 3,
    });
  });

  it("returns mixed across multiple environments", () => {
    const snapshots = new Map([
      [ENV_A, makeSnapshot({ fencedThreadIds: ["t-a"] })],
      [ENV_B, makeSnapshot()],
    ]);
    expect(
      resolveThreadGroupFenceStatus(
        [makeThread("t-a", { environmentId: ENV_A }), makeThread("t-b", { environmentId: ENV_B })],
        (env) => snapshots.get(env),
      ),
    ).toEqual({
      status: "mixed",
      fencedCount: 1,
      unfencedCount: 1,
      totalCount: 2,
    });
  });

  it("fails closed when an environment snapshot is corrupt", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({}, true)]]);
    expect(resolveThreadGroupFenceStatus([makeThread("t-1")], (env) => snapshots.get(env))).toEqual(
      {
        status: "unknown",
        fencedCount: 1,
        unfencedCount: 0,
        totalCount: 1,
      },
    );
  });
});

describe("wouldMixThreadGroupFencing", () => {
  it("detects mixing in either direction and allows same-fence additions", () => {
    const snapshots = new Map([
      [ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced", "t-fenced-2"] })],
    ]);
    const getSnapshot = (env: EnvironmentId) => snapshots.get(env);

    expect(
      wouldMixThreadGroupFencing([makeThread("t-fenced")], [makeThread("t-open")], getSnapshot),
    ).toBe(true);
    expect(
      wouldMixThreadGroupFencing([makeThread("t-open")], [makeThread("t-fenced")], getSnapshot),
    ).toBe(true);
    expect(
      wouldMixThreadGroupFencing([makeThread("t-fenced")], [makeThread("t-fenced-2")], getSnapshot),
    ).toBe(false);
    expect(
      wouldMixThreadGroupFencing([makeThread("t-open")], [makeThread("t-open-2")], getSnapshot),
    ).toBe(false);
  });
});

describe("findMixedThreadGroupChanges", () => {
  it("flags adding an unfenced thread into a fenced group", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced"] })]]);
    const fenced = makeThread("t-fenced", { group: GROUP_1 });
    const unfenced = makeThread("t-open");

    expect(
      findMixedThreadGroupChanges(
        [fenced, unfenced],
        [{ thread: unfenced, group: GROUP_1 }],
        (env) => snapshots.get(env),
      ),
    ).toEqual([{ group: GROUP_1, fencedCount: 1, unfencedCount: 1 }]);
  });

  it("flags creating a new group from a mixed selection of threads", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced"] })]]);
    const fenced = makeThread("t-fenced");
    const unfenced = makeThread("t-open");

    expect(
      findMixedThreadGroupChanges(
        [fenced, unfenced],
        [
          { thread: fenced, group: GROUP_2 },
          { thread: unfenced, group: GROUP_2 },
        ],
        (env) => snapshots.get(env),
      ),
    ).toEqual([{ group: GROUP_2, fencedCount: 1, unfencedCount: 1 }]);
  });

  it("ignores renaming or ungrouping an already-mixed group", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced"] })]]);
    const fenced = makeThread("t-fenced", { group: GROUP_1 });
    const unfenced = makeThread("t-open", { group: GROUP_1 });
    const renamed: ThreadGroup = { id: GROUP_1.id, name: "Renamed Taxes" };

    expect(
      findMixedThreadGroupChanges(
        [fenced, unfenced],
        [
          { thread: fenced, group: renamed },
          { thread: unfenced, group: renamed },
        ],
        (env) => snapshots.get(env),
      ),
    ).toEqual([]);

    expect(
      findMixedThreadGroupChanges(
        [fenced, unfenced],
        [
          { thread: fenced, group: null },
          { thread: unfenced, group: null },
        ],
        (env) => snapshots.get(env),
      ),
    ).toEqual([]);
  });

  it("ignores archived threads when checking existing group members", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({ fencedThreadIds: ["t-archived"] })]]);
    const archivedFenced = makeThread("t-archived", {
      group: GROUP_1,
      archivedAt: "2026-12-01T00:00:00.000Z",
    });
    const unfenced = makeThread("t-open");

    expect(
      findMixedThreadGroupChanges(
        [archivedFenced, unfenced],
        [{ thread: unfenced, group: GROUP_1 }],
        (env) => snapshots.get(env),
      ),
    ).toEqual([]);
  });
});

describe("resolvePrivateModelSelectionForFencedDraft", () => {
  const providers: ReadonlyArray<ServerProvider> = [
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-08T00:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("ollama-private"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-08T00:00:00.000Z",
      models: [
        {
          slug: "qwen3-coder",
          name: "Qwen3 Coder",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ];

  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      "ollama-private": {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        displayName: "Local Ollama",
        config: {},
      },
    },
  };

  it("keeps a candidate selection that is already private", () => {
    const snapshot = makeSnapshot({ privateProviderInstanceIds: ["ollama-private"] });
    const candidate = {
      instanceId: ProviderInstanceId.make("ollama-private"),
      model: "qwen3-coder",
    };
    expect(
      resolvePrivateModelSelectionForFencedDraft({
        providers,
        settings,
        projectId: ProjectId.make("proj-1"),
        snapshot,
        candidateSelection: candidate,
      }),
    ).toEqual(candidate);
  });

  it("switches a cloud candidate selection to an available private provider", () => {
    const snapshot = makeSnapshot({ privateProviderInstanceIds: ["ollama-private"] });
    expect(
      resolvePrivateModelSelectionForFencedDraft({
        providers,
        settings,
        projectId: ProjectId.make("proj-1"),
        snapshot,
        candidateSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("ollama-private"),
      model: "qwen3-coder",
    });
  });

  it("returns null when no private provider exists", () => {
    const snapshot = makeSnapshot();
    expect(
      resolvePrivateModelSelectionForFencedDraft({
        providers,
        settings,
        projectId: ProjectId.make("proj-1"),
        snapshot,
        candidateSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      }),
    ).toBeNull();
  });
});

describe("filterPrivateFanoutSelections", () => {
  const cloudA = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
  const cloudB = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const privateA = { instanceId: ProviderInstanceId.make("ollama-a"), model: "qwen3-coder" };
  const privateB = { instanceId: ProviderInstanceId.make("ollama-b"), model: "llama-4" };

  it("clears fanout when moving cloud selections into a fenced workspace leaves fewer than two private models", () => {
    const snapshot = makeSnapshot({ privateProviderInstanceIds: ["ollama-a"] });
    expect(filterPrivateFanoutSelections([cloudA, cloudB], snapshot)).toBeNull();
    expect(filterPrivateFanoutSelections([cloudA, privateA], snapshot)).toBeNull();
  });

  it("retains private-only fanout selections when at least two private models remain", () => {
    const snapshot = makeSnapshot({ privateProviderInstanceIds: ["ollama-a", "ollama-b"] });
    expect(filterPrivateFanoutSelections([cloudA, privateA, privateB], snapshot)).toEqual([
      privateA,
      privateB,
    ]);
  });

  it("fails closed on a corrupt fencing snapshot", () => {
    const snapshot = makeSnapshot({ privateProviderInstanceIds: ["ollama-a", "ollama-b"] }, true);
    expect(filterPrivateFanoutSelections([privateA, privateB], snapshot)).toBeNull();
  });
});

it("checks actual fanout recipients after moving a draft or changing its project lock", () => {
  const ids = ["cloud", "private", "cloud"];
  const state = makeSnapshot({
    privateProviderInstanceIds: ["private"],
    fencedProjectIds: ["destination"],
  });
  expect(fanoutPrivacy(null, "destination", false, ids)).toBeNull();
  expect(fanoutPrivacy({ ...state, corrupt: true }, "destination", false, ids)).toBeNull();
  expect(fanoutPrivacy(state, "open", false, ids)?.cloud.size).toBe(0);
  expect(fanoutPrivacy(state, "destination", false, ids)?.cloud).toEqual(new Set(["cloud"]));
  expect(fanoutPrivacy(state, "open", true, ids)?.cloud).toEqual(new Set(["cloud"]));
});
