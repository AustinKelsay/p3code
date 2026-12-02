import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;

export function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

export const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");

export const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);

export const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);

const T3_CONNECT_TRUTHY = new Set(["1", "true", "yes", "on", "y"]);

export const T3_CONNECT_DISABLED_MESSAGE =
  "T3 Connect third-party cloud relay is disabled by default in P3 Code. Pair over Tailscale HTTPS (`t3 pair --tailscale`), LAN (`t3 up --lan`), or SSH instead, or set P3CODE_ENABLE_T3_CONNECT=1 to opt in.";

/**
 * P3 Code disables T3 Connect's third-party cloud relay by default.
 * Users must explicitly set P3CODE_ENABLE_T3_CONNECT=1 to opt in.
 */
export function isT3ConnectEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.P3CODE_ENABLE_T3_CONNECT?.trim().toLowerCase();
  return raw !== undefined && T3_CONNECT_TRUTHY.has(raw);
}

export function isCloudPublicConfigEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback: {
    readonly relayUrl?: string;
    readonly clerkPublishableKey?: string;
    readonly clerkCliOAuthClientId?: string;
  } = {
    relayUrl: buildTimeRelayUrl,
    clerkPublishableKey: buildTimeClerkPublishableKey,
    clerkCliOAuthClientId: buildTimeClerkCliOAuthClientId,
  },
): boolean {
  if (!isT3ConnectEnabled(env)) {
    return false;
  }
  const relayUrl = normalizeSecureRelayUrl(env.T3CODE_RELAY_URL ?? "") ?? fallback.relayUrl ?? "";
  const clerkPublishableKey =
    env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() || fallback.clerkPublishableKey || "";
  const clerkCliOAuthClientId =
    env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || fallback.clerkCliOAuthClientId || "";
  return Boolean(relayUrl && clerkPublishableKey && clerkCliOAuthClientId);
}

export const hasCloudPublicConfig = isCloudPublicConfigEnabled();
