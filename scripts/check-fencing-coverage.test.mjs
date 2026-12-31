import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { checkWiring, reviewPaths, unregisteredTests } from "./check-fencing-coverage.mjs";

// CI collects this file with Vitest. The release preflight runs it directly with node --test.
const { test } = import.meta.vitest ?? (await import("node:test"));

test("flags policy surfaces and newly introduced outbound calls in unfamiliar folders", () => {
  const changed = [
    "apps/server/src/mcp/new.ts",
    "apps/web/src/assistant/clip.tsx",
    "apps/server/src/mcp/new.test.ts",
    "apps/server/src/format.ts",
    "apps/web/README.md",
  ];
  NodeAssert.deepEqual(
    reviewPaths(changed, [changed[1], changed[2], changed[4]]),
    changed.slice(0, 2),
  );
});

test("detects a missing mandatory check even after a clean rebase", () => {
  const load = (file) => NodeFS.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  NodeAssert.deepEqual(checkWiring(load), []);
  const manager = "apps/server/src/orchestration-v2/ProviderSessionManager.ts";
  NodeAssert.deepEqual(
    checkWiring((file) =>
      file === manager
        ? load(file).replace(
            "yield* FencingService.FencingService",
            "yield* Effect.serviceOption(FencingService.FencingService)",
          )
        : load(file),
    ),
    [manager],
  );
});

test("requires new privacy suites in the release command", () => {
  const paths = [
    "apps/web/PrivacySettings.browser.test.tsx",
    "packages/shared/src/fencingPolicy.test.ts",
    "apps/server/src/Jobs.fencing.test.ts",
    "apps/web/format.test.ts",
  ];
  NodeAssert.deepEqual(unregisteredTests(paths, "vp test run " + paths[0]), paths.slice(1, 3));
});
