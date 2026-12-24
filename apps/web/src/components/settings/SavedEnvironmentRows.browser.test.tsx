import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { isManagedTunnelActive } from "@t3tools/client-runtime/t3-connect-state";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { CloudLinkControls, CloudLinkRow } from "./SavedEnvironmentRows";

const environmentId = EnvironmentId.make("connect-settings");

function makeLinkState(answer = Promise.resolve()) {
  const server = { managedTunnelActive: false, started: 0, interrupted: 0 };
  const atom = Atom.make(
    Effect.gen(function* () {
      server.started += 1;
      yield* Effect.promise(() => answer);
      return {
        linked: true,
        cloudUserId: "account-1",
        relayUrl: "https://relay.example.com",
        relayIssuer: "https://relay.example.com",
        managedTunnelActive: server.managedTunnelActive,
        publishAgentActivity: false,
      } satisfies EnvironmentCloudLinkStateResult;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  );
  return { server, atom };
}

type LinkState = ReturnType<typeof makeLinkState>["atom"];

function OnboardingReader({ atom }: { readonly atom: LinkState }) {
  return AsyncResult.isSuccess(useAtomValue(atom)) ? <p>Startup read done</p> : null;
}

function AccessRow({ atom }: { readonly atom: LinkState }) {
  const result = useAtomValue(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  return (
    <CloudLinkControls
      environmentId={environmentId}
      canManageRelay
      connectDeviceApproval={null}
      turnOn={{ kind: "here" }}
      tunnelUsage={null}
      openAuthPrompt={() => {
        throw new Error("Unexpected sign-in");
      }}
      controller={{
        isSignedIn: true,
        linkState: {
          data,
          error: null,
          isPending: result.waiting,
          refresh: () => appAtomRegistry.refresh(atom),
          target: { environmentId },
        },
        linked: data?.linked ?? false,
        linkRevoked: false,
        managedTunnelActive: data !== null && isManagedTunnelActive(data, undefined),
        managedTunnelOutOfSync: false,
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
        operationError: null,
        tunnelLimit: null,
        needsRelayConfiguration: () => false,
        reconcileCloudState: async () => {
          throw new Error("Unexpected relay change");
        },
      }}
    />
  );
}

describe("CloudLinkRow", () => {
  it("shows a tunnel that started after the app's first read", async () => {
    const { server, atom } = makeLinkState();
    await using onboarding = await render(
      <AppAtomRegistryProvider>
        <OnboardingReader atom={atom} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(onboarding.getByText("Startup read done")).toBeVisible();

    server.managedTunnelActive = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <AccessRow atom={atom} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("switch", { name: "Enable T3 Connect" })).toBeChecked();
    expect(server.started).toBe(2);
  });

  it("leaves a first read that is still running to answer", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { server, atom } = makeLinkState(promise);
    server.managedTunnelActive = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <AccessRow atom={atom} />
      </AppAtomRegistryProvider>,
    );
    const toggle = screen.getByRole("switch", { name: "Enable T3 Connect" });
    await expect.element(toggle).toBeDisabled();
    resolve();
    await expect.element(toggle).toBeChecked();
    expect(server).toMatchObject({ started: 1, interrupted: 0 });
  });

  it("shows the P3 Code disabled notice when T3 Connect is off by default", async () => {
    vi.stubEnv("VITE_P3CODE_ENABLE_T3_CONNECT", "");
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <CloudLinkRow
            environmentId={environmentId}
            canReadRelay
            canManageRelay
            connectDeviceApproval={null}
          />
        </AppAtomRegistryProvider>,
      );
      await expect.element(screen.getByText("T3 Connect (third-party cloud relay)")).toBeVisible();
      await expect.element(screen.getByText("Disabled in P3 Code")).toBeVisible();
      await expect
        .element(screen.getByRole("switch", { name: "Enable T3 Connect" }))
        .not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
