import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { DesktopHostRequestNotice } from "./HostRequests";

describe("DesktopHostRequestNotice", () => {
  it("does not poll the relay when T3 Connect cloud config is disabled", async () => {
    const previousSession = appAtomRegistry.get(managedRelaySessionAtom);
    using _restoreSession = {
      [Symbol.dispose]() {
        appAtomRegistry.set(managedRelaySessionAtom, previousSession);
      },
    };
    using fetchSpy = vi.spyOn(globalThis, "fetch");

    appAtomRegistry.set(managedRelaySessionAtom, {
      accountId: "account-1",
      email: "user@example.com",
      displayName: "User",
      avatarUrl: null,
    } as never);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <DesktopHostRequestNotice />
      </AppAtomRegistryProvider>,
    );

    expect(screen.container.innerHTML).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
