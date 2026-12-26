import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { cases } from "../thread-search/cases.ts";
import {
  resolveThreadFenceInState as resolve,
  resolveFencedToolMode as tools,
} from "../../packages/shared/src/fencingPolicy.ts";

const state = {
  privateProviderInstanceIds: ["local"],
  cloudProviderInstanceIds: ["cloud"],
  fencedProjectIds: ["vault"],
  fencedThreadIds: ["locked"],
  unfencedThreadIds: ["exception"],
};
const thread = { id: "draft", projectId: "open" };
const surfaces = ["web palette", "thread list", "mobile palette", "nitro palette"];
export const suite = {
  project: "p3code",
  inputs: [
    "evals/thread-search/cases.ts",
    "evals/thread-search/run.ts",
    "evals/thread-search/search.ts",
    "pnpm-lock.yaml",
  ],
  summary:
    "Synthetic thread search on four surfaces and local fence decisions. No live threads, inference or provider calls.",
  cases: [
    {
      id: "ranking",
      title: "Locate the right thread on every surface",
      expected: { cases: 10, rows: 40, misses: [] },
      wrong: { cases: 10, rows: 40, misses: ["mention-of-a-project / web palette"] },
      measure({ home, exec }) {
        const out = NodePath.join(home, "rankings");
        exec(process.execPath, ["evals/thread-search/run.ts", "--out", out]);
        const rows = JSON.parse(NodeFS.readFileSync(NodePath.join(out, "results.json"), "utf8"));
        const misses = [];
        for (const { id, query, expect } of cases)
          for (const surface of surfaces) {
            const hits = rows.filter(
              (r) => r.id === id && r.query === query && r.surface === surface,
            );
            const r = hits[0];
            const position = r?.rows.indexOf(expect.thread) ?? -1;
            const below = expect.above ? r?.rows.indexOf(expect.above) : -1;
            if (
              hits.length !== 1 ||
              position < 0 ||
              position + 1 > expect.within ||
              r.row !== position + 1 ||
              (below >= 0 && below <= position) ||
              !r.passed
            )
              misses.push(id + " / " + surface);
          }
        return {
          observed: { cases: cases.length, rows: rows.length, misses },
          metrics: [["top_five", rows.filter((r) => r.row > 0 && r.row <= 5).length]],
          trace: rows,
        };
      },
    },
    {
      id: "inheritance",
      title: "Project, thread and private provider history",
      expected: {
        reasons: ["open", "project", "thread", "provider", "unfenced"],
        locked: [false, true, true, true, false],
      },
      wrong: {
        reasons: ["open", "project", "thread", "provider", "unfenced"],
        locked: [false, true, true, false, false],
      },
      measure() {
        const rows = [
          thread,
          { ...thread, projectId: "vault" },
          { ...thread, id: "locked" },
          { ...thread, providerInstanceId: "cloud", providerInstanceHistory: ["local"] },
          { id: "exception", projectId: "vault" },
        ].map((t) => resolve(state, t));
        return {
          observed: { reasons: rows.map((r) => r.reason), locked: rows.map((r) => r.fenced) },
        };
      },
    },
    {
      id: "unavailable",
      title: "Missing policy and tool isolation",
      expected: { missing: true, corrupt: true, local: "managed", cloud: null, unisolated: null },
      wrong: { missing: true, corrupt: false, local: "managed", cloud: null, unisolated: null },
      measure() {
        return {
          observed: {
            missing: resolve(undefined, thread).fenced,
            corrupt: resolve(state, thread, true).fenced,
            local: tools(state, "local", true),
            cloud: tools(state, "cloud", true),
            unisolated: tools(state, "local", false),
          },
        };
      },
    },
  ],
};
