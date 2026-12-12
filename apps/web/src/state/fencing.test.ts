import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import {
  isMcpServerPrivateInSnapshot,
  isProjectFencedInSnapshot,
  isProviderPrivateInSnapshot,
  projectFenceStatus,
  refreshFencingSnapshot,
  threadFenceMenuState,
  readFencingSnapshot,
  resolveThreadFenceInSnapshot,
  setMcpServerPrivateDetailed,
  setPrivateTextGenerationModelSelection,
  setProjectFenced,
  setProjectFencedDetailed,
} from "./fencing";

const primaryEnv = EnvironmentId.make("env-primary");
const remoteEnv = EnvironmentId.make("env-remote");

describe("web fencing state", () => {
  it("never labels an unknown or partially protected group as fully fenced", () => {
    const refs = [primaryEnv, remoteEnv].map((environmentId) => ({
      environmentId,
      projectId: "p",
    }));
    const snapshot = (locked: boolean) => ({
      defaultPrivateProviderInstanceIds: [],
      state: {
        privateProviderInstanceIds: [],
        cloudProviderInstanceIds: [],
        fencedProjectIds: locked ? ["p"] : [],
        fencedThreadIds: [],
        unfencedThreadIds: [],
      },
    });
    expect(projectFenceStatus(refs, () => snapshot(true))).toBe("all");
    expect(projectFenceStatus(refs, () => snapshot(false))).toBe("none");
    expect(projectFenceStatus(refs, (id) => snapshot(id === primaryEnv))).toBe("mixed");
    expect(projectFenceStatus(refs, () => undefined)).toBe("unknown");
    expect(projectFenceStatus(refs, () => ({ ...snapshot(true), corrupt: true }))).toBe("unknown");
    expect(resolveThreadFenceInSnapshot(undefined, { id: "t", projectId: "p" })).toEqual({
      fenced: true,
      reason: "unknown",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires explicit opt-in before treating any provider or text generator as private", () => {
    expect(isProviderPrivateInSnapshot(undefined, "codex_local", "Codex Local", "codex")).toBe(
      false,
    );
    expect(isProviderPrivateInSnapshot(undefined, "claudeAgent_2", "plus", "claudeAgent")).toBe(
      false,
    );
    expect(
      isProviderPrivateInSnapshot(undefined, "antigravity", "Antigravity", "antigravity"),
    ).toBe(false);
    expect(isProviderPrivateInSnapshot(undefined, "maple_work", "Maple Work", "acpRegistry")).toBe(
      false,
    );
    expect(isProviderPrivateInSnapshot(undefined, "applepi", "ApplePi", "pi")).toBe(false);
    expect(
      isProviderPrivateInSnapshot(
        undefined,
        "gen-local",
        "Ollama",
        null,
        "http://127.0.0.1:11434/v1",
      ),
    ).toBe(false);

    const snapshot = {
      state: {
        privateProviderInstanceIds: ["maple_work", "gen-local"],
        cloudProviderInstanceIds: [],
        fencedProjectIds: [],
        fencedThreadIds: [],
        unfencedThreadIds: [],
      },
      defaultPrivateProviderInstanceIds: [],
    };
    expect(isProviderPrivateInSnapshot(snapshot, "maple_work", "Maple Work", "acpRegistry")).toBe(
      true,
    );
    expect(
      isProviderPrivateInSnapshot(
        snapshot,
        "gen-local",
        "Ollama",
        null,
        "http://127.0.0.1:11434/v1",
      ),
    ).toBe(true);
    expect(isProviderPrivateInSnapshot(snapshot, "codex_local", "Codex Local", "codex")).toBe(
      false,
    );
  });

  it("uses the remote environment bearer and never sends the primary desktop bearer to a remote origin", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          state: {
            privateProviderInstanceIds: [],
            cloudProviderInstanceIds: [],
            fencedProjectIds: ["proj-remote"],
            fencedThreadIds: [],
            unfencedThreadIds: [],
          },
          defaultPrivateProviderInstanceIds: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const getLocalToken = vi.fn().mockResolvedValue("primary-secret-token");
    vi.stubGlobal("window", {
      location: { origin: "http://127.0.0.1:5733" },
      desktopBridge: { getLocalEnvironmentBearerToken: getLocalToken },
    });

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) => {
      if (atom === primaryEnvironmentIdAtom) return primaryEnv;
      if (atom === environmentSession.preparedConnectionValueAtom(remoteEnv)) {
        return Option.some({
          environmentId: remoteEnv,
          label: "Remote VPS",
          httpBaseUrl: "https://remote.example.test",
          socketUrl: "wss://remote.example.test/ws",
          httpAuthorization: { _tag: "Bearer", token: "remote-env-token" },
          target: { kind: "remote" },
        });
      }
      return Option.none();
    });

    await setProjectFenced(remoteEnv, "proj-remote", true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://remote.example.test/api/fencing");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer remote-env-token");
    expect(getLocalToken).not.toHaveBeenCalled();
    // Once the server stops answering, a cached lock cannot be presented as verified.
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await refreshFencingSnapshot(remoteEnv);
    const unknown = resolveThreadFenceInSnapshot(readFencingSnapshot(remoteEnv), {
      id: "t",
      projectId: "proj-remote",
    });
    expect(unknown.reason).toBe("unknown");
    expect(threadFenceMenuState(unknown)).toEqual({});
    expect(threadFenceMenuState({ fenced: true, reason: "corrupt" })).toEqual({});
    expect(threadFenceMenuState({ fenced: true, reason: "thread" })).toEqual({ isFenced: true });
  });

  it("runs overlapping fencing mutations in order so a late response cannot drop a newer fence", async () => {
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) =>
      atom === environmentSession.preparedConnectionValueAtom(remoteEnv)
        ? Option.some({
            environmentId: remoteEnv,
            httpBaseUrl: "https://remote.example.test",
            httpAuthorization: { _tag: "Bearer", token: "remote-env-token" },
          })
        : null,
    );
    const saved: string[] = [];
    let releaseFirst = () => {};
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        saved.push(JSON.parse(String(init.body)).projectId);
        const response = Response.json({
          state: {
            privateProviderInstanceIds: [],
            cloudProviderInstanceIds: [],
            fencedProjectIds: [...saved],
            fencedThreadIds: [],
            unfencedThreadIds: [],
          },
          defaultPrivateProviderInstanceIds: [],
        });
        if (saved.length === 1) await firstHeld;
        return response;
      }),
    );

    const first = setProjectFenced(remoteEnv, "proj-a", true);
    const second = setProjectFenced(remoteEnv, "proj-b", true);
    releaseFirst();

    await Promise.all([first, second]);
    expect(readFencingSnapshot(remoteEnv).state.fencedProjectIds).toEqual(["proj-a", "proj-b"]);
  });

  it("refuses to send the primary desktop bearer to a remote DPoP environment", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const getLocalToken = vi.fn().mockResolvedValue("primary-secret-token");
    vi.stubGlobal("window", {
      location: { origin: "http://127.0.0.1:5733" },
      desktopBridge: { getLocalEnvironmentBearerToken: getLocalToken },
    });

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) => {
      if (atom === primaryEnvironmentIdAtom) return primaryEnv;
      if (atom === environmentSession.preparedConnectionValueAtom(remoteEnv)) {
        return Option.some({
          environmentId: remoteEnv,
          label: "Remote DPoP",
          httpBaseUrl: "https://dpop.example.test",
          socketUrl: "wss://dpop.example.test/ws",
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "dpop-token",
            expiresAtEpochMs: Date.now() + 60_000,
          },
          target: { kind: "remote" },
        });
      }
      return Option.none();
    });

    const result = await setProjectFenced(remoteEnv, "proj-remote", true);
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getLocalToken).not.toHaveBeenCalled();
  });

  it("sends set_private_text_generation_model mutation to /api/fencing", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          state: {
            privateProviderInstanceIds: [],
            cloudProviderInstanceIds: [],
            fencedProjectIds: [],
            fencedThreadIds: [],
            unfencedThreadIds: [],
            privateTextGenerationModelSelection: {
              instanceId: "local-ollama",
              model: "qwen3-8b",
            },
          },
          defaultPrivateProviderInstanceIds: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) =>
      atom === environmentSession.preparedConnectionValueAtom(remoteEnv)
        ? Option.some({
            environmentId: remoteEnv,
            httpBaseUrl: "https://remote.example.test",
            httpAuthorization: { _tag: "Bearer", token: "remote-env-token" },
          })
        : Option.none(),
    );

    const snapshot = await setPrivateTextGenerationModelSelection(remoteEnv, {
      instanceId: ProviderInstanceId.make("local-ollama"),
      model: "qwen3-8b",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      action: "set_private_text_generation_model",
      modelSelection: { instanceId: "local-ollama", model: "qwen3-8b" },
    });
    expect(snapshot?.state.privateTextGenerationModelSelection).toEqual({
      instanceId: "local-ollama",
      model: "qwen3-8b",
    });
  });

  it("surfaces server error messages and environment labels on failed fence mutations and fails closed on corrupt snapshots", async () => {
    const corruptSnapshot = {
      state: {
        privateProviderInstanceIds: ["maple_work"],
        cloudProviderInstanceIds: [],
        fencedProjectIds: [],
        fencedThreadIds: [],
        unfencedThreadIds: ["thread-1"],
      },
      defaultPrivateProviderInstanceIds: [],
      corrupt: true,
    };
    expect(isProviderPrivateInSnapshot(corruptSnapshot, "maple_work")).toBe(false);
    expect(isProjectFencedInSnapshot(corruptSnapshot, "proj-any")).toBe(true);
    expect(
      resolveThreadFenceInSnapshot(corruptSnapshot, { id: "thread-1", projectId: "proj-any" }),
    ).toEqual({ fenced: true, reason: "corrupt" });

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "fencing_state_corrupt",
          message: "fencing.json is corrupt or unreadable.",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) =>
      atom === environmentSession.preparedConnectionValueAtom(remoteEnv)
        ? Option.some({
            environmentId: remoteEnv,
            label: "Remote VPS",
            httpBaseUrl: "https://remote.example.test",
            httpAuthorization: { _tag: "Bearer", token: "remote-env-token" },
          })
        : Option.none(),
    );

    const outcome = await setProjectFencedDetailed(remoteEnv, "proj-remote", true);
    expect(outcome).toEqual({
      ok: false,
      environmentId: remoteEnv,
      environmentLabel: "Remote VPS",
      error: "fencing.json is corrupt or unreadable.",
    });
  });

  it("defaults MCP servers to cloud, fails closed when corrupt, and posts set_mcp_server_private", async () => {
    expect(
      isMcpServerPrivateInSnapshot(
        {
          state: {
            privateProviderInstanceIds: [],
            cloudProviderInstanceIds: [],
            fencedProjectIds: [],
            fencedThreadIds: [],
            unfencedThreadIds: [],
            privateMcpServerIds: ["a".repeat(64)],
          },
          defaultPrivateProviderInstanceIds: [],
        },
        "a".repeat(64),
      ),
    ).toBe(true);
    expect(
      isMcpServerPrivateInSnapshot(
        {
          state: {
            privateProviderInstanceIds: [],
            cloudProviderInstanceIds: [],
            fencedProjectIds: [],
            fencedThreadIds: [],
            unfencedThreadIds: [],
            privateMcpServerIds: ["a".repeat(64)],
          },
          defaultPrivateProviderInstanceIds: [],
          corrupt: true,
        },
        "a".repeat(64),
      ),
    ).toBe(false);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        state: {
          privateProviderInstanceIds: [],
          cloudProviderInstanceIds: [],
          fencedProjectIds: [],
          fencedThreadIds: [],
          unfencedThreadIds: [],
          privateMcpServerIds: ["a".repeat(64)],
        },
        defaultPrivateProviderInstanceIds: [],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom: unknown) =>
      atom === environmentSession.preparedConnectionValueAtom(remoteEnv)
        ? Option.some({
            environmentId: remoteEnv,
            label: "Remote VPS",
            httpBaseUrl: "https://remote.example.test",
            httpAuthorization: { _tag: "Bearer", token: "remote-env-token" },
          })
        : Option.none(),
    );

    const outcome = await setMcpServerPrivateDetailed(remoteEnv, "a".repeat(64), true);
    expect(outcome.ok).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      action: "set_mcp_server_private",
      serverId: "a".repeat(64),
      isPrivate: true,
    });
  });
});
