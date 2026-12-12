import { describe, expect, it } from "vite-plus/test";
import {
  resolveFencedToolMode,
  resolveThreadFenceInState,
  type FenceRules,
} from "./fencingPolicy.ts";

const rules: FenceRules = {
  privateProviderInstanceIds: ["hermes", "opencode", "isolated", "revoked"],
  cloudProviderInstanceIds: ["revoked"],
  trustedNativeToolProviderIds: ["hermes", "opencode", "revoked", "cloud"],
  fencedProjectIds: ["vault"],
  fencedThreadIds: ["locked"],
  unfencedThreadIds: ["exception"],
};

describe("privacy policy", () => {
  it("keeps corrupt or unavailable state protected, including explicit exceptions", () => {
    const thread = { id: "exception", projectId: "vault", providerInstanceHistory: ["hermes"] };
    expect(resolveThreadFenceInState(rules, thread)).toEqual({ fenced: false, reason: "unfenced" });
    expect(resolveThreadFenceInState(undefined, thread)).toEqual({
      fenced: true,
      reason: "unknown",
    });
    expect(resolveThreadFenceInState(rules, thread, true)).toEqual({
      fenced: true,
      reason: "corrupt",
    });
  });
  it("protects current selection, runtime, and past private providers", () => {
    const thread = { id: "t", projectId: "open" };
    for (const field of [
      { providerInstanceId: "hermes" },
      { modelSelection: { instanceId: "hermes" } },
      { providerInstanceHistory: ["cloud", "hermes"] },
    ]) {
      expect(resolveThreadFenceInState(rules, { ...thread, ...field })).toEqual({
        fenced: true,
        reason: "provider",
      });
    }
    expect(resolveThreadFenceInState(rules, thread).fenced).toBe(false);
    expect(resolveThreadFenceInState(rules, { ...thread, projectId: "vault" }).reason).toBe(
      "project",
    );
    expect(
      resolveThreadFenceInState(rules, { ...thread, id: "locked", projectId: "vault" }).reason,
    ).toBe("thread");
  });
  it("requires private status before native tool trust and prefers managed isolation", () => {
    for (const id of ["opencode", "hermes"]) {
      expect(resolveFencedToolMode(rules, id, false)).toBe("trusted");
      expect(resolveFencedToolMode(rules, id, true)).toBe("managed");
    }
    expect(resolveFencedToolMode(rules, "isolated", false)).toBeNull();
    for (const id of ["cloud", "revoked", "new-driver"]) {
      expect(resolveFencedToolMode(rules, id, false)).toBeNull();
      expect(resolveFencedToolMode(rules, id, true)).toBeNull();
    }
  });
});
