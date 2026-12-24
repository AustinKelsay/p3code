import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { contextThreadReferences } from "@t3tools/shared/fencingPolicy";
import { describe, expect, it, vi } from "vite-plus/test";

import { responseContextRecord } from "../../lib/composerContextRecords";
import * as localApi from "../../localApi";
import * as entities from "../../state/entities";
import * as fencing from "../../state/fencing";
import {
  classifyContextReferences,
  prepareContextReferenceApprovals,
} from "./fencedContextReferences.logic";

const local = EnvironmentId.make("env-a");
const remote = EnvironmentId.make("env-b");
const cloud = ProviderInstanceId.make("cloud");
const privateProvider = ProviderInstanceId.make("private");
const current = { environmentId: local, threadId: ThreadId.make("same") };
const linked = { environmentId: remote, threadId: current.threadId };
const destination = { currentEnvironmentId: local, currentThreadId: current.threadId };

function makeSnapshot(
  overrides: Partial<fencing.FencingSnapshot["state"]> = {},
): fencing.FencingSnapshot {
  return {
    state: {
      privateProviderInstanceIds: [privateProvider],
      cloudProviderInstanceIds: [],
      fencedProjectIds: [],
      fencedThreadIds: [],
      unfencedThreadIds: [],
      ...overrides,
    },
    defaultPrivateProviderInstanceIds: [],
  };
}

function shell(ref: ScopedThreadRef, title = String(ref.threadId)): EnvironmentThreadShell {
  return {
    id: ref.threadId,
    environmentId: ref.environmentId,
    projectId: "proj-1",
    title,
  } as EnvironmentThreadShell;
}

describe("composer reference privacy", () => {
  it("separates confirmation from remote authorization and skips only local self and open threads", () => {
    const locked = { environmentId: local, threadId: ThreadId.make("locked") };
    const open = { environmentId: local, threadId: ThreadId.make("open") };
    const refs = [current, locked, open, linked, linked];
    const result = classifyContextReferences({
      ...destination,
      references: contextThreadReferences(refs.map((ref) => threadContextRecord(ref, "Quoted"))),
      allShells: refs.map((ref) => shell(ref)),
      getSnapshot: (id) =>
        id === local
          ? makeSnapshot({ fencedThreadIds: [locked.threadId, current.threadId] })
          : makeSnapshot(),
    });
    expect(result.warnings).toEqual([{ ...locked, title: "locked" }]);
    expect(result.approvals).toEqual([locked, linked]);
  });

  it("checks the cited environment and both inherited and explicit subagent environments", () => {
    const child = { threadId: ThreadId.make("child"), title: "Child" };
    const localChild = { ...child, environmentId: local, title: "Local child" };
    const reply = responseContextRecord({
      citation: {
        version: 1,
        ...linked,
        messageId: MessageId.make("msg"),
        text: "Quote",
        start: 0,
        end: 5,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item"),
      subagents: [child, localChild],
    });
    const remoteChild = { ...child, environmentId: remote };
    const result = classifyContextReferences({
      ...destination,
      references: contextThreadReferences([reply]),
      allShells: [shell(linked, "Remote"), shell(remoteChild, child.title), shell(localChild)],
      getSnapshot: (id) =>
        id === remote ? makeSnapshot({ fencedProjectIds: ["proj-1"] }) : makeSnapshot(),
    });
    expect(result.warnings).toEqual([{ ...linked, title: "Remote" }, remoteChild]);
    expect(result.approvals).toEqual([linked, { environmentId: remote, threadId: child.threadId }]);
  });

  it("warns for missing shells and missing, unavailable or corrupt snapshots in either environment", () => {
    for (const environmentId of [local, remote]) {
      const ref = { environmentId, threadId: ThreadId.make("other") };
      const known = [shell(ref, "Known")];
      for (const { snapshot, allShells } of [
        { snapshot: undefined, allShells: known },
        { snapshot: { ...makeSnapshot(), unavailable: true }, allShells: known },
        { snapshot: { ...makeSnapshot(), corrupt: true }, allShells: known },
        { snapshot: makeSnapshot(), allShells: [] },
      ]) {
        const result = classifyContextReferences({
          ...destination,
          references: [{ ...ref, title: "Fallback" }],
          allShells,
          getSnapshot: () => snapshot,
        });
        expect(result.warnings).toEqual([
          { ...ref, title: allShells.length ? "Known" : "Fallback" },
        ]);
        expect(result.approvals).toEqual([ref]);
      }
    }
  });

  it("waits for a cold remote snapshot and authorizes only verified remote pairs for cloud providers", async () => {
    const api = localApi.createLocalApi();
    using _api = vi.spyOn(localApi, "readLocalApi").mockReturnValue(api);
    using confirm = vi.spyOn(api.dialogs, "confirm").mockResolvedValue(false);
    using _shells = vi.spyOn(entities, "readThreadShells").mockReturnValue([shell(linked)]);
    using _read = vi
      .spyOn(fencing, "readFencingSnapshot")
      .mockImplementation((id) =>
        id === remote ? { ...makeSnapshot(), unavailable: true } : makeSnapshot(),
      );
    const load = Promise.withResolvers<fencing.FencingSnapshot>();
    using refresh = vi.spyOn(fencing, "refreshFencingSnapshot").mockReturnValue(load.promise);
    const sending = prepareContextReferenceApprovals({
      ...destination,
      records: [threadContextRecord(linked, "Remote")],
      providerInstanceIds: [cloud, privateProvider],
    });
    expect(refresh).toHaveBeenCalledWith(remote, { userInitiated: true });
    load.resolve(makeSnapshot());
    expect(await sending).toEqual(
      new Map([[cloud, { providerInstanceId: cloud, references: [linked] }]]),
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("never uses a cached open result after a failed refresh or when the shell is missing", async () => {
    const api = localApi.createLocalApi();
    using _api = vi.spyOn(localApi, "readLocalApi").mockReturnValue(api);
    using confirm = vi.spyOn(api.dialogs, "confirm").mockResolvedValue(false);
    using _read = vi.spyOn(fencing, "readFencingSnapshot").mockReturnValue(makeSnapshot());
    using _shells = vi
      .spyOn(entities, "readThreadShells")
      .mockReturnValueOnce([shell(linked)])
      .mockReturnValue([]);
    using _refresh = vi
      .spyOn(fencing, "refreshFencingSnapshot")
      .mockResolvedValueOnce(null)
      .mockResolvedValue(makeSnapshot());
    const input = {
      ...destination,
      records: [threadContextRecord(linked, "Remote")],
      providerInstanceIds: [cloud],
    };
    expect(await prepareContextReferenceApprovals(input)).toBeNull();
    expect(await prepareContextReferenceApprovals(input)).toBeNull();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("rechecks warm remote state, cancels on decline and limits fanout consent to the listed cloud providers", async () => {
    const api = localApi.createLocalApi();
    using _api = vi.spyOn(localApi, "readLocalApi").mockReturnValue(api);
    using confirm = vi
      .spyOn(api.dialogs, "confirm")
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const history = { environmentId: local, threadId: ThreadId.make("history") };
    const open = { environmentId: remote, threadId: ThreadId.make("open") };
    using _shells = vi
      .spyOn(entities, "readThreadShells")
      .mockReturnValue([
        shell(linked, "Remote secret"),
        { ...shell(history), providerInstanceHistory: [privateProvider] },
        shell(open),
      ]);
    using _read = vi.spyOn(fencing, "readFencingSnapshot").mockReturnValue(makeSnapshot());
    using _refresh = vi
      .spyOn(fencing, "refreshFencingSnapshot")
      .mockResolvedValue(makeSnapshot({ fencedThreadIds: [linked.threadId] }));
    const otherCloud = ProviderInstanceId.make("other-cloud");
    const input = {
      ...destination,
      records: [linked, history, open].map((ref) => threadContextRecord(ref, "Quoted")),
      providerInstanceIds: [cloud, privateProvider, otherCloud, cloud],
    };
    expect(await prepareContextReferenceApprovals(input)).toBeNull();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("(Remote secret, history)"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("(cloud, other-cloud)"));
    expect(await prepareContextReferenceApprovals(input)).toEqual(
      new Map(
        [cloud, otherCloud].map((providerInstanceId) => [
          providerInstanceId,
          { providerInstanceId, references: [linked, history, open] },
        ]),
      ),
    );
  });
});
