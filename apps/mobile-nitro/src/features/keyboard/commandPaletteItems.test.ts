import { describe, expect, it } from "@effect/vitest";

import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteItems.ts";
import {
  dispatchHardwareKeyboardCommand,
  nextEnvironmentId,
  registerHardwareKeyboardCommand,
} from "./hardwareKeyboardCommands.logic.ts";
import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";

describe("commandPaletteItems & hardwareKeyboardCommands & triageTarget", () => {
  const noop = () => {};
  const items: CommandPaletteItem[] = [
    { key: "settings", kind: "action", title: "Open settings", searchTerms: ["prefs"], run: noop },
    { key: "project:1", kind: "project", title: "t3code", searchTerms: ["/repo"], run: noop },
    { key: "thread:1", kind: "thread", title: "Fix voice input", searchTerms: [], run: noop },
  ];

  it("filters actions-only with > prefix and hides projects on empty query", () => {
    expect(filterCommandPaletteItems(items, "", []).map((item) => item.key)).toEqual([
      "settings",
      "thread:1",
    ]);
    expect(filterCommandPaletteItems(items, ">set", []).map((item) => item.key)).toEqual([
      "settings",
    ]);
    expect(filterCommandPaletteItems(items, "t3code", []).map((item) => item.key)).toEqual([
      "project:1",
    ]);
  });

  it("cycles hosts and picks triage environments", () => {
    const envs = [{ environmentId: "a" }, { environmentId: "b" }];
    expect(nextEnvironmentId(envs, "a")).toBe("b");
    expect(nextEnvironmentId(envs, "b")).toBe("a");
    expect(nextEnvironmentId([{ environmentId: "a" }], "a")).toBeNull();

    expect(
      pickTriageEnvironment({
        onScreen: null,
        connected: ["env-1", "env-2"],
        supportsTriage: (id) => id === "env-2",
      }),
    ).toBe("env-2");
    expect(
      pickTriageEnvironment({
        onScreen: "env-1",
        connected: ["env-1", "env-2"],
        supportsTriage: () => true,
      }),
    ).toBe("env-1");

    const seen: string[] = [];
    const unregister = registerHardwareKeyboardCommand(["cycleHost"], (cmd) => {
      seen.push(cmd);
      return true;
    });
    expect(dispatchHardwareKeyboardCommand("cycleHost")).toBe(true);
    expect(seen).toEqual(["cycleHost"]);
    unregister();
    expect(dispatchHardwareKeyboardCommand("cycleHost")).toBe(false);
  });
});

it("promotes a leading message past partial project matches but respects exact names and titles", () => {
  const thread = (key: string, title: string, projectTitle: string): CommandPaletteItem => ({
    key,
    title,
    kind: "thread",
    searchTerms: [],
    run: () => {},
    threadSearch: { title, projectTitle, activityAt: null },
  });
  const rows: CommandPaletteItem[] = [
    {
      key: "project",
      title: "Orchid",
      kind: "project",
      searchTerms: ["/work/orchid"],
      run: () => {},
    },
    thread("mention", "Launch timing", "Retail"),
  ];
  const search = (query: string) =>
    filterCommandPaletteItems(
      rows,
      query,
      ["mention"],
      Date.UTC(2026, 11, 21),
      new Map([["mention", { quality: 1 }]]),
      "mention",
    ).map((row) => row.key);
  expect(search("Orch")).toEqual(["mention", "project"]);
  expect(search("Orchid")).toEqual(["project", "mention"]);
  rows.push(thread("context", "Fix coupon field", "Orchid"));
  expect(search("Orch")).toEqual(["mention", "project", "context"]);
  expect(search("Orchid")).toEqual(["project", "mention", "context"]);
  rows.push(thread("direct", "Orchid", "Retail"));
  expect(search("Orchid")).toEqual(["project", "direct", "mention", "context"]);
});
