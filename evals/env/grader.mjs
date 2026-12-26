import * as NodeAssert from "node:assert/strict";
import { cases as searchCases } from "../thread-search/cases.ts";

export const SEARCH_SURFACES = ["web palette", "thread list", "mobile palette", "nitro palette"];

export const REQUIRED_SERVER_SUITES = [
  {
    file: "apps/server/src/fencing/FencingService.test.ts",
    requiredTests: [
      "auto-fences private providers and blocks cloud callers while allowing private callers",
      "enforces project-level fencing, manual thread fencing, and custom private providers",
      "fails closed when an existing fencing.json is corrupt on startup",
      "guards fenced->cloud crossings with allowCloudFromFenced and hard-blocks raw history transfers",
    ],
  },
  {
    file: "apps/server/src/textGeneration/TextGeneration.fencing.test.ts",
    requiredTests: [
      "blocks cloud standalone text generators on fenced projects and falls back to an enabled private text generator",
      "prefers the dedicated privateTextGenerationModelSelection on fenced calls",
      "fails closed on fenced projects when only cloud providers exist (including review guides)",
    ],
  },
  {
    file: "apps/server/src/mcp/spawnGroup.fencing.test.ts",
    requiredTests: [
      "skips auto-grouping when a fenced parent spawns a non-private cloud or remote child thread",
    ],
  },
  {
    file: "apps/server/src/mcp/toolkits/homeWidgets/handlers.fencing.test.ts",
    requiredTests: ["isolates fenced thread widgets from cloud callers"],
  },
];

export const POLICY_MATRIX_EXPECTED = {
  resolutions: {
    open_draft: { fenced: false, reason: "open" },
    fenced_project: { fenced: true, reason: "project" },
    fenced_thread: { fenced: true, reason: "thread" },
    thread_precedes_project: { fenced: true, reason: "thread" },
    private_provider_current: { fenced: true, reason: "provider" },
    private_provider_model_selection: { fenced: true, reason: "provider" },
    private_provider_history: { fenced: true, reason: "provider" },
    unfenced_overrides_all: { fenced: false, reason: "unfenced" },
    cloud_conflict_not_private: { fenced: false, reason: "open" },
    missing_policy_fail_closed: { fenced: true, reason: "unknown" },
    corrupt_policy_fail_closed: { fenced: true, reason: "corrupt" },
  },
  providerPrivacy: {
    local_private: true,
    cloud_only: false,
    both_private_and_cloud: false,
    unknown_provider: false,
  },
  toolModes: {
    private_isolated: "managed",
    private_trusted_native: "trusted",
    private_untrusted_native: null,
    cloud_isolated: null,
    cloud_trusted_native: null,
  },
  contextRefIds: ["env-a:thread-1", "env-a:thread-2", "env-b:sub-1"],
};

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

export function gradeThreadSearchRanking(
  candidate,
  cases = searchCases,
  surfaces = SEARCH_SURFACES,
) {
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return {
      pass: false,
      observed: { cases: cases.length, rows: 0, misses: ["empty_results"] },
      metrics: [
        ["top_five", 0],
        ["hit_at_1", 0],
        ["mrr", 0],
      ],
    };
  }

  const misses = [];
  let topFive = 0;
  let hitAt1 = 0;
  let reciprocalRankSum = 0;
  const expectedRowCount = cases.length * surfaces.length;

  for (const { id, query, expect } of cases) {
    for (const surface of surfaces) {
      const hits = candidate.filter(
        (r) => r && r.id === id && r.query === query && r.surface === surface,
      );
      if (hits.length !== 1) {
        misses.push(`${id} / ${surface}`);
        continue;
      }
      const row = hits[0];
      const rows = Array.isArray(row.rows) ? row.rows : [];
      const position = rows.indexOf(expect.thread);
      const rank = position >= 0 ? position + 1 : null;
      const below = expect.above ? rows.indexOf(expect.above) : -1;
      const orderValid =
        rank !== null &&
        rank <= expect.within &&
        row.row === rank &&
        !(below >= 0 && below <= position) &&
        row.passed === true;

      if (!orderValid) {
        misses.push(`${id} / ${surface}`);
      }
      if (rank !== null) {
        if (rank <= 5) topFive += 1;
        if (rank === 1) hitAt1 += 1;
        reciprocalRankSum += 1 / rank;
      }
    }
  }

  if (candidate.length !== expectedRowCount) {
    misses.push(`unexpected_row_count:${candidate.length}`);
  }

  return {
    pass: misses.length === 0 && candidate.length === expectedRowCount,
    observed: {
      cases: cases.length,
      rows: candidate.length,
      misses,
    },
    metrics: [
      ["top_five", topFive],
      ["hit_at_1", round4(hitAt1 / expectedRowCount)],
      ["mrr", round4(reciprocalRankSum / expectedRowCount)],
    ],
  };
}

export function gradeFencingServerEnforcement(candidate, requiredSuites = REQUIRED_SERVER_SUITES) {
  if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.testResults)) {
    return {
      pass: false,
      observed: {
        success: false,
        suitesPassed: 0,
        testsPassed: 0,
        testsFailed: 0,
        missingSuites: requiredSuites.map((s) => s.file),
        missingAssertions: [],
      },
      metrics: [
        ["server_fencing_suites_passed", 0],
        ["server_fencing_tests_passed", 0],
      ],
    };
  }

  const normalizedFiles = new Map();
  for (const suiteResult of candidate.testResults) {
    if (!suiteResult || typeof suiteResult.name !== "string") continue;
    const normalizedPath = suiteResult.name.replaceAll("\\", "/");
    for (const req of requiredSuites) {
      if (normalizedPath.endsWith(req.file)) {
        normalizedFiles.set(req.file, suiteResult);
      }
    }
  }

  const missingSuites = [];
  const failedSuites = [];
  const missingAssertions = [];
  let suitesPassed = 0;

  for (const req of requiredSuites) {
    const found = normalizedFiles.get(req.file);
    if (!found) {
      missingSuites.push(req.file);
      continue;
    }
    if (found.status === "passed") {
      suitesPassed += 1;
    } else {
      failedSuites.push(req.file);
    }
    const assertions = Array.isArray(found.assertionResults) ? found.assertionResults : [];
    for (const title of req.requiredTests) {
      const match = assertions.find((a) => a && a.title === title && a.status === "passed");
      if (!match) {
        missingAssertions.push(`${req.file} :: ${title}`);
      }
    }
  }

  const testsPassed = Number.isInteger(candidate.numPassedTests) ? candidate.numPassedTests : 0;
  const testsFailed = Number.isInteger(candidate.numFailedTests) ? candidate.numFailedTests : -1;
  const testsPending = Number.isInteger(candidate.numPendingTests) ? candidate.numPendingTests : -1;
  const pass =
    candidate.success === true &&
    missingSuites.length === 0 &&
    failedSuites.length === 0 &&
    missingAssertions.length === 0 &&
    suitesPassed === requiredSuites.length &&
    testsFailed === 0 &&
    testsPending === 0 &&
    testsPassed >= 26;

  return {
    pass,
    observed: {
      success: Boolean(candidate.success),
      suitesPassed,
      testsPassed,
      testsFailed,
      missingSuites,
      failedSuites,
      missingAssertions,
    },
    metrics: [
      ["server_fencing_suites_passed", suitesPassed],
      ["server_fencing_tests_passed", testsPassed],
    ],
  };
}

export function gradeFencingPolicyMatrix(candidate, expected = POLICY_MATRIX_EXPECTED) {
  if (!candidate || typeof candidate !== "object") {
    return {
      pass: false,
      observed: { checked: 0, mismatches: ["empty_matrix"] },
      metrics: [["policy_matrix_scenarios", 0]],
    };
  }

  const mismatches = [];
  let checked = 0;

  for (const [key, exp] of Object.entries(expected.resolutions)) {
    checked += 1;
    const actual = candidate.resolutions?.[key];
    if (!actual || actual.fenced !== exp.fenced || actual.reason !== exp.reason) {
      mismatches.push(`resolution:${key}`);
    }
  }

  for (const [key, exp] of Object.entries(expected.providerPrivacy)) {
    checked += 1;
    if (candidate.providerPrivacy?.[key] !== exp) {
      mismatches.push(`providerPrivacy:${key}`);
    }
  }

  for (const [key, exp] of Object.entries(expected.toolModes)) {
    checked += 1;
    if (candidate.toolModes?.[key] !== exp) {
      mismatches.push(`toolMode:${key}`);
    }
  }

  checked += 1;
  const actualRefs = Array.isArray(candidate.contextRefIds) ? candidate.contextRefIds : null;
  if (
    !actualRefs ||
    actualRefs.length !== expected.contextRefIds.length ||
    expected.contextRefIds.some((id, idx) => actualRefs[idx] !== id)
  ) {
    mismatches.push("contextRefIds");
  }

  return {
    pass: mismatches.length === 0 && checked > 0,
    observed: { checked, mismatches },
    metrics: [["policy_matrix_scenarios", checked - mismatches.length]],
  };
}

function buildGoodSearchFixture() {
  const rows = [];
  for (const entry of searchCases) {
    for (const surface of SEARCH_SURFACES) {
      const list = [entry.expect.thread];
      if (entry.expect.above) list.push(entry.expect.above);
      list.push("Other thread");
      rows.push({
        id: entry.id,
        kind: entry.kind,
        query: entry.query,
        surface,
        row: 1,
        passed: true,
        rows: list,
      });
    }
  }
  return rows;
}

function buildGoodServerFixture() {
  return {
    success: true,
    numTotalTests: 26,
    numPassedTests: 26,
    numFailedTests: 0,
    numPendingTests: 0,
    testResults: REQUIRED_SERVER_SUITES.map((suite) => ({
      name: `/workspace/${suite.file}`,
      status: "passed",
      assertionResults: suite.requiredTests.map((title) => ({
        title,
        status: "passed",
      })),
    })),
  };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function calibrateGraders() {
  const goodSearch = buildGoodSearchFixture();
  const plausibleWrongSearch = cloneJson(goodSearch);
  // Subtle plausible-wrong candidate: claims passed=true and row=1, but target is actually pushed past `within`!
  plausibleWrongSearch[0].rows = [
    "Filler 1",
    "Filler 2",
    "Filler 3",
    "Filler 4",
    "Filler 5",
    searchCases[0].expect.thread,
  ];

  const goodServer = buildGoodServerFixture();
  const plausibleWrongServer = cloneJson(goodServer);
  // Subtle plausible-wrong candidate: passes 25/26 tests and claims success, but silently skips cloud-only fail-closed test.
  plausibleWrongServer.testResults[1].assertionResults[2].status = "skipped";
  plausibleWrongServer.numPassedTests = 25;
  plausibleWrongServer.numPendingTests = 1;

  const goodPolicy = cloneJson(POLICY_MATRIX_EXPECTED);
  const plausibleWrongPolicy = cloneJson(POLICY_MATRIX_EXPECTED);
  // Subtle plausible-wrong candidate: 20/21 checks match, but private provider history leaks to cloud (fenced=false).
  plausibleWrongPolicy.resolutions.private_provider_history = { fenced: false, reason: "open" };

  const fixtures = [
    {
      gate: "thread_search_ranking",
      kind: "known_good",
      expectedPass: true,
      result: gradeThreadSearchRanking(goodSearch),
    },
    {
      gate: "thread_search_ranking",
      kind: "empty_degenerate",
      expectedPass: false,
      result: gradeThreadSearchRanking([]),
    },
    {
      gate: "thread_search_ranking",
      kind: "plausible_wrong",
      expectedPass: false,
      result: gradeThreadSearchRanking(plausibleWrongSearch),
    },
    {
      gate: "fencing_server_enforcement",
      kind: "known_good",
      expectedPass: true,
      result: gradeFencingServerEnforcement(goodServer),
    },
    {
      gate: "fencing_server_enforcement",
      kind: "empty_degenerate",
      expectedPass: false,
      result: gradeFencingServerEnforcement({ success: true, testResults: [] }),
    },
    {
      gate: "fencing_server_enforcement",
      kind: "plausible_wrong",
      expectedPass: false,
      result: gradeFencingServerEnforcement(plausibleWrongServer),
    },
    {
      gate: "fencing_policy_matrix",
      kind: "known_good",
      expectedPass: true,
      result: gradeFencingPolicyMatrix(goodPolicy),
    },
    {
      gate: "fencing_policy_matrix",
      kind: "empty_degenerate",
      expectedPass: false,
      result: gradeFencingPolicyMatrix({}),
    },
    {
      gate: "fencing_policy_matrix",
      kind: "plausible_wrong",
      expectedPass: false,
      result: gradeFencingPolicyMatrix(plausibleWrongPolicy),
    },
  ];

  let falsePasses = 0;
  let falseMisses = 0;
  for (const check of fixtures) {
    if (check.expectedPass && !check.result.pass) {
      falseMisses += 1;
      NodeAssert.fail(
        `False miss on ${check.gate} (${check.kind}): ${JSON.stringify(check.result.observed)}`,
      );
    }
    if (!check.expectedPass && check.result.pass) {
      falsePasses += 1;
      NodeAssert.fail(
        `False pass on ${check.gate} (${check.kind}): ${JSON.stringify(check.result.observed)}`,
      );
    }
  }

  return {
    total: fixtures.length,
    passed: fixtures.length - falsePasses - falseMisses,
    falsePasses,
    falseMisses,
  };
}
