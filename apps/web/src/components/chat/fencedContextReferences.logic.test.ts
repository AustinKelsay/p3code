import { EnvironmentId, ThreadId, type ComposerContextRecord } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import type { FencingSnapshot } from "../../state/fencing";
import { findFencedContextReferences } from "./fencedContextReferences.logic";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

function makeSnapshot(overrides: Partial<FencingSnapshot["state"]> = {}): FencingSnapshot {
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
  };
}

function makeShell(id: string, environmentId = ENV_A, title = id): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId,
    projectId: "proj-1",
    title,
  } as unknown as EnvironmentThreadShell;
}

describe("findFencedContextReferences", () => {
  it("detects fenced thread references across environments and ignores unfenced or self references", () => {
    const snapshots = new Map([
      [ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced"] })],
      [ENV_B, makeSnapshot({ fencedThreadIds: ["t-remote-fenced"] })],
    ]);
    const records: ComposerContextRecord[] = [
      {
        contextId: "thread:t-fenced",
        kind: "thread",
        environmentId: ENV_A,
        threadId: ThreadId.make("t-fenced"),
        title: "Tax Prep",
      } as unknown as ComposerContextRecord,
      {
        contextId: "thread:t-open",
        kind: "thread",
        environmentId: ENV_A,
        threadId: ThreadId.make("t-open"),
        title: "Public Docs",
      } as unknown as ComposerContextRecord,
      {
        contextId: "thread:t-remote-fenced",
        kind: "thread",
        environmentId: ENV_B,
        threadId: ThreadId.make("t-remote-fenced"),
        title: "Remote Secret",
      } as unknown as ComposerContextRecord,
    ];
    expect(
      findFencedContextReferences({
        currentEnvironmentId: ENV_A,
        currentThreadId: ThreadId.make("t-current"),
        records,
        allShells: [
          makeShell("t-fenced", ENV_A, "Tax Prep"),
          makeShell("t-open", ENV_A, "Public Docs"),
          makeShell("t-remote-fenced", ENV_B, "Remote Secret"),
        ],
        getSnapshot: (env) => snapshots.get(env),
      }),
    ).toEqual([
      { environmentId: ENV_A, threadId: ThreadId.make("t-fenced"), title: "Tax Prep" },
      { environmentId: ENV_B, threadId: ThreadId.make("t-remote-fenced"), title: "Remote Secret" },
    ]);
  });

  it("includes remote threads the receiving server cannot verify, even with matching local IDs", () => {
    const remote = makeShell("same", ENV_B, "Remote");
    const local = makeShell("same", ENV_A, "Local");
    expect(
      findFencedContextReferences({
        currentEnvironmentId: ENV_A,
        currentThreadId: local.id,
        records: [
          {
            kind: "thread",
            contextId: "thread:same",
            environmentId: ENV_B,
            threadId: remote.id,
            title: "Wrong title",
          } as unknown as ComposerContextRecord,
        ],
        allShells: [local, remote],
        getSnapshot: () => makeSnapshot(),
      }),
    ).toEqual([{ environmentId: ENV_B, threadId: remote.id, title: "Remote" }]);
  });

  it("detects fenced response citations", () => {
    const snapshots = new Map([[ENV_A, makeSnapshot({ fencedThreadIds: ["t-fenced"] })]]);
    const records: ComposerContextRecord[] = [
      {
        contextId: "response:1",
        kind: "response",
        citation: { threadId: ThreadId.make("t-fenced"), text: "secret quote" },
      } as unknown as ComposerContextRecord,
    ];
    expect(
      findFencedContextReferences({
        currentEnvironmentId: ENV_A,
        currentThreadId: ThreadId.make("t-current"),
        records,
        allShells: [makeShell("t-fenced", ENV_A, "Private Notes")],
        getSnapshot: (env) => snapshots.get(env),
      }),
    ).toEqual([
      { environmentId: ENV_A, threadId: ThreadId.make("t-fenced"), title: "Private Notes" },
    ]);
  });
});
