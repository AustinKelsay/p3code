import { describe, expect, it } from "vite-plus/test";

import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteItems";

const NOW = Date.UTC(2026, 9, 23);

function item(
  key: string,
  title: string,
  kind: CommandPaletteItem["kind"],
  searchTerms: string[] = [],
): CommandPaletteItem {
  return {
    key,
    title,
    kind,
    searchTerms,
    ...(kind === "thread" ? { threadSearch: { title, activityAt: NOW } } : {}),
    run: () => {},
  };
}

const items = [
  item("new", "New thread in…", "action", ["project", "create"]),
  item("settings", "Open settings", "action", ["preferences"]),
  item("project", "Mobile app", "project", ["/workspaces/mobile", "new thread"]),
  item("siva:one", "Keyboard shortcuts", "thread"),
  item("mac:one", "Mobile app layout", "thread"),
];
const keys = (results: ReadonlyArray<{ readonly key: string }>) =>
  results.map((entry) => entry.key);

describe("filterCommandPaletteItems", () => {
  it("ranks like the web palette, whole words first, with every token required", () => {
    // A thread active today outranks a project that matches as well, but not
    // one whose whole name was typed.
    expect(keys(filterCommandPaletteItems(items, "mobile", [], NOW))).toEqual([
      "mac:one",
      "project",
    ]);
    expect(keys(filterCommandPaletteItems(items, " MOBILE app ", [], NOW))).toEqual([
      "project",
      "mac:one",
    ]);
    expect(keys(filterCommandPaletteItems(items, "keyboard short", [], NOW))).toEqual(["siva:one"]);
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
