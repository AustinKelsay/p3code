import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { latestResultCompletedAt } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Redacted from "effect/Redacted";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  agentHomeMcpUrl,
  promptAgentHome,
  type AgentHomePromptUI,
  agentHomeReportCommand,
  buildAgentHomeSetupMessage,
  agentHomeHasDuplicateNames,
  agentHomeStatusSummary,
  buildAgentHomeBindCommand,
  buildAgentHomeDisableCommand,
  buildAgentHomeListCommand,
  buildAgentHomePostCommand,
  canShareAgentHomeThreadWithGuest,
  getAgentHome,
  isActiveAgentHome,
  isAgentHomeThread,
  isAgentHomeUnread,
  selectAgentHomeThreads,
  slugifyAgentHomeSlot,
} from "./agentHome.ts";
import { threadCanMoveNow } from "./peerLinks.ts";
import { canMarkThreadUnread } from "./threadSelection.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const projA = ProjectId.make("proj-a");
const projB = ProjectId.make("proj-b");
const botA = ProviderInstanceId.make("bot-a");
const botB = ProviderInstanceId.make("bot-b");

const makeThread = (overrides: {
  environmentId?: EnvironmentId;
  id?: string;
  projectId?: ProjectId;
  providerInstanceId?: ProviderInstanceId;
  archivedAt?: string | null;
  lastVisitedAt?: string | null;
  home?: {
    name: string;
    instanceId: ProviderInstanceId;
    deliveredAt: string | null;
    bindingId?: string;
  };
}) =>
  ({
    environmentId: overrides.environmentId ?? envA,
    id: ThreadId.make(overrides.id ?? "thread-1"),
    projectId: overrides.projectId ?? projA,
    providerInstanceId: overrides.providerInstanceId ?? botA,
    archivedAt: overrides.archivedAt ?? null,
    lastVisitedAt: overrides.lastVisitedAt ?? null,
    latestRun: null,
    runtime: null,
    handoff: null,
    pendingBackgroundTasks: [],
    source: {
      latestRunQuiet: false,
      lastResultAt: null,
      latestRunCompletedAt: null,
      ...(overrides.home ? { hermesHome: overrides.home } : {}),
    },
  }) as const;

describe("agentHome client-runtime state", () => {
  it("waits for a valid setup address before creating and binding a named Grok chat", async () => {
    const choose = vi.fn<AgentHomePromptUI["choose"]>();
    const prompt = vi.fn<AgentHomePromptUI["prompt"]>();
    const create = vi.fn(async () => makeThread({ id: "new-home" }));
    const configure = vi.fn(async () => ({
      bindingId: "binding",
      setupCode: Redacted.make("test-code"),
      routine: "grok" as const,
    }));
    const copy = vi.fn();
    const useExisting = vi.fn();
    const start = () =>
      promptAgentHome(
        { environmentId: envA, project: null, label: "Laptop", useExisting },
        mSource,
        null,
        { choose, prompt, create, configure, alert: vi.fn(), copy, rename: vi.fn() },
      );
    start();
    const options = choose.mock.calls[0]![1];
    options.find((item) => item.text === "Use existing thread")!.onPress();
    expect(useExisting).toHaveBeenCalledOnce();
    const enterName = () => {
      start();
      choose.mock.lastCall![1].find((item) => item.text === "Grok Bot")!.onPress();
      prompt.mock.lastCall![1]("  Chief  ");
    };
    enterName();
    await prompt.mock.lastCall![1]("http://localhost");
    expect(create).not.toHaveBeenCalled();
    enterName();
    expect(create).not.toHaveBeenCalled();
    await prompt.mock.lastCall![1]("https://example.org");
    expect(create).toHaveBeenCalledExactlyOnceWith("Chief");
    expect(configure).toHaveBeenCalledWith("new-home", {
      type: "connect",
      name: "Chief",
      watch: true,
      routine: "grok",
    });
    expect(copy).toHaveBeenCalledWith(
      expect.stringContaining("https://example.org/api/agent-home/chat"),
      expect.any(Function),
    );
  });

  it("limits the setup message to the server endpoint and the selected report destination", () => {
    const url = "https://p3.example.org:8443/pair?token=privateToken#secretFragment";
    expect(agentHomeMcpUrl(url)).toBe("https://p3.example.org:8443/mcp");
    for (const bad of [
      "http://p3.example.org",
      "https://localhost",
      "https://127.0.0.1",
      "https://me:pw@p3.example.org",
      "",
    ]) {
      expect(agentHomeMcpUrl(bad)).toBeNull();
    }
    const setup = buildAgentHomeSetupMessage({
      threadId: "thread-one",
      bindingId: "home-two",
      url,
    });
    expect(setup).toContain("https://p3.example.org:8443/mcp");
    expect(setup).toContain('t3_agent_post with {"threadId":"thread-one","bindingId":"home-two"');
    expect(setup).not.toContain("privateToken");
    expect(setup).toContain("t3_thread_read");
    expect(setup).toContain("once per messageId");
    expect(setup).not.toContain("secretFragment");
    const watch = buildAgentHomeSetupMessage({
      threadId: "thread-one",
      bindingId: "home-two",
      url,
      watch: true,
      setupCode: Redacted.make("one-time-code"),
      routine: "grok",
    });
    expect(watch).toContain("home-two");
    expect(watch).toContain("https://p3.example.org:8443/api/agent-home/chat");
    expect(watch).toContain('{"action":"verify"}');
    expect(watch).not.toMatch(/OAuth|t3_agent_inbox|thread-one/);
    expect(watch).toContain("https://p3.example.org:8443/api/agent-home/setup");
    expect(watch).toContain("replyTo");
    expect(watch).toContain("one-time-code");
    expect(watch).toContain("secure fill");
    expect(
      buildAgentHomeSetupMessage({
        url,
        threadId: "thread-one",
        bindingId: "home-two",
        watch: true,
      }),
    ).toBeNull();
    expect(watch).not.toContain("\n");
    expect(watch).not.toMatch(/privateToken|secretFragment/i);
  });

  it("routes local reports to one binding even on a custom host directory", () => {
    const command = agentHomeReportCommand("home-two", "/path with spaces");
    expect(command).toBe("t3 agent post --binding home-two --base-dir '/path with spaces' -");
    expect(buildAgentHomePostCommand("home-two", "/path with spaces")).toContain("| " + command);
  });
  it("selects active Agent Homes, filters by environment/project, and sorts stably", () => {
    const activeA = makeThread({
      environmentId: envB,
      id: "t-2",
      home: { name: "Studio", instanceId: botA, deliveredAt: null },
    });
    const activeB = makeThread({
      environmentId: envA,
      id: "t-1",
      home: { name: "Studio", instanceId: botA, deliveredAt: "2026-10-01T10:00:00Z" },
    });
    const activeC = makeThread({
      environmentId: envA,
      id: "t-3",
      projectId: projB,
      home: { name: "Alpha", instanceId: botA, deliveredAt: null },
    });
    const mismatched = makeThread({
      id: "t-mismatch",
      providerInstanceId: botB,
      home: { name: "Broken", instanceId: botA, deliveredAt: null },
    });
    const archived = makeThread({
      id: "t-archived",
      archivedAt: "2026-10-01T00:00:00Z",
      home: { name: "Archived", instanceId: botA, deliveredAt: null },
    });
    const ordinary = makeThread({ id: "t-normal" });

    const all = selectAgentHomeThreads([activeA, activeB, activeC, mismatched, archived, ordinary]);
    expect(all.map((t) => `${t.environmentId}:${t.id}`)).toEqual([
      `${envA}:t-3`,
      `${envA}:t-1`,
      `${envB}:t-2`,
    ]);
    expect(agentHomeHasDuplicateNames(all)).toEqual(new Set(["Studio"]));

    expect(
      selectAgentHomeThreads([activeA, activeB, activeC], { environmentId: envB }).map((t) => t.id),
    ).toEqual([ThreadId.make("t-2")]);

    expect(
      selectAgentHomeThreads([activeA, activeB, activeC], {
        scopedProjectKeys: new Set([`${envA}:${projB}`]),
      }).map((t) => t.id),
    ).toEqual([ThreadId.make("t-3")]);
  });

  it("gates guest sharing and cross-machine moves for any bound Home, including provider-mismatched threads", () => {
    const mismatched = makeThread({
      providerInstanceId: botB,
      home: { name: "Studio", instanceId: botA, deliveredAt: null },
    });
    const ordinary = makeThread({ id: "t-plain" });

    expect(isAgentHomeThread(mismatched)).toBe(true);
    expect(isActiveAgentHome(mismatched)).toBe(false);
    expect(canShareAgentHomeThreadWithGuest(mismatched, true)).toBe(false);
    expect(canShareAgentHomeThreadWithGuest(ordinary, true)).toBe(true);
    expect(threadCanMoveNow(mismatched as never)).toBe(false);
    expect(threadCanMoveNow(ordinary as never)).toBe(true);
  });

  it("supports unread detection and mark-unread on report-only Homes without completed runs", () => {
    const deliveredAt = "2026-10-01T12:00:00.000Z";
    const reportOnly = makeThread({
      id: "t-report-only",
      lastVisitedAt: "2026-10-01T11:00:00.000Z",
      home: { name: "Studio", instanceId: botA, deliveredAt },
    });
    const neverDelivered = makeThread({
      id: "t-empty-home",
      home: { name: "Studio", instanceId: botA, deliveredAt: null },
    });

    expect(getAgentHome(reportOnly)?.name).toBe("Studio");
    expect(isAgentHomeUnread(reportOnly, null)).toBe(true);
    expect(isAgentHomeUnread(reportOnly, `${envA}:t-report-only`)).toBe(false);
    expect(canMarkThreadUnread(reportOnly as never)).toBe(true);
    expect(canMarkThreadUnread(neverDelivered as never)).toBe(false);
    expect(latestResultCompletedAt(reportOnly.source as never)?.epochMilliseconds).toBe(
      Date.parse(deliveredAt),
    );
  });

  it("derives status summaries, safe slot slugs, and copyable host commands", () => {
    const active = makeThread({
      home: { name: "OpenClaw Ops", instanceId: botA, deliveredAt: null },
    });
    const mismatched = makeThread({
      providerInstanceId: botB,
      home: { name: "OpenClaw Ops", instanceId: botA, deliveredAt: null },
    });
    const archived = makeThread({
      archivedAt: "2026-10-01T00:00:00Z",
      home: { name: "OpenClaw Ops", instanceId: botA, deliveredAt: null },
    });
    const unbound = makeThread({});

    expect(agentHomeStatusSummary(active)).toBe("active");
    expect(agentHomeStatusSummary(mismatched)).toBe("paused_provider_mismatch");
    expect(agentHomeStatusSummary(archived)).toBe("paused_archived");
    expect(agentHomeStatusSummary(unbound)).toBe("unbound");

    expect(slugifyAgentHomeSlot("OpenClaw Ops!")).toBe("openclaw-ops");
    expect(slugifyAgentHomeSlot("hermes-home")).toBe("agent");
    expect(slugifyAgentHomeSlot("   ")).toBe("agent");

    expect(
      buildAgentHomeBindCommand({
        slot: "OpenClaw Ops",
        name: "Bob's Bot",
        threadId: "thread:1",
        projectId: "project:1",
        instanceId: "openclaw",
      }),
    ).toBe(
      "t3 agent bind openclaw-ops --name 'Bob'\\''s Bot' --thread thread:1 --project project:1 --instance openclaw",
    );
    expect(buildAgentHomePostCommand()).toContain("t3 agent post -");
    expect(
      buildAgentHomeDisableCommand({
        slot: "hermes-home",
        bindingId: "11111111-1111-4111-8111-111111111111",
        baseDir: "/var/lib/t3-bot",
      }),
    ).toBe(
      "t3 agent disable hermes-home --binding 11111111-1111-4111-8111-111111111111 --base-dir /var/lib/t3-bot",
    );
    expect(
      buildAgentHomeDisableCommand({ bindingId: "11111111-1111-4111-8111-111111111111" }),
    ).toBe("t3 agent disable --binding 11111111-1111-4111-8111-111111111111");
    expect(buildAgentHomeDisableCommand({})).toBeNull();
    expect(buildAgentHomeListCommand("/var/lib/t3-bot")).toBe(
      "t3 agent list --base-dir /var/lib/t3-bot",
    );
  });

  it("excludes cancelled and interrupted runs from latestResultCompletedAt so report-backed Homes stay unread", () => {
    const reportIso = "2026-10-01T10:00:00.000Z";
    const cancelledIso = "2026-10-01T12:00:00.000Z";
    const shell = {
      status: "cancelled" as const,
      latestRunQuiet: false,
      lastResultAt: null,
      latestRunCompletedAt: { epochMilliseconds: Date.parse(cancelledIso) },
      hermesHome: { name: "Studio", instanceId: botA, deliveredAt: reportIso },
    };
    const resultAt = latestResultCompletedAt(shell as never);
    expect(resultAt?.epochMilliseconds).toBe(Date.parse(reportIso));
    const rewoundVisitedAt = DateTime.formatIso(DateTime.subtract(resultAt!, { milliseconds: 1 }));
    expect(
      hasUnseenCompletion({
        latestRun: { status: "cancelled", completedAt: cancelledIso } as never,
        lastVisitedAt: rewoundVisitedAt,
        source: shell as never,
      }),
    ).toBe(true);

    // Quiet scheduled run with no prior result must also rewind to before the report, not the quiet run.
    const quietIso = "2026-10-01T13:00:00.000Z";
    const quietShell = {
      status: "idle" as const,
      latestRunQuiet: true,
      lastResultAt: null,
      latestRunCompletedAt: { epochMilliseconds: Date.parse(quietIso) },
      hermesHome: { name: "Studio", instanceId: botA, deliveredAt: reportIso },
    };
    const quietResultAt = latestResultCompletedAt(quietShell as never);
    expect(quietResultAt?.epochMilliseconds).toBe(Date.parse(reportIso));
    const quietRewound = DateTime.formatIso(DateTime.subtract(quietResultAt!, { milliseconds: 1 }));
    expect(
      hasUnseenCompletion({
        latestRun: { status: "completed", completedAt: quietIso } as never,
        lastVisitedAt: quietRewound,
        source: quietShell as never,
      }),
    ).toBe(true);
  });
});
