import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FencingService from "./FencingService.ts";

const FENCING_HTTP_PATH = "/api/fencing";

const FencingMutationSchema = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("set_provider_private"),
    providerInstanceId: Schema.String,
    isPrivate: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("set_native_tool_trust"),
    providerInstanceId: Schema.String,
    trusted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("set_project_fenced"),
    projectId: Schema.String,
    fenced: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("set_thread_fenced"),
    threadId: Schema.String,
    fenced: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("reset_thread_fence"),
    threadId: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("set_private_text_generation_model"),
    modelSelection: Schema.NullOr(ModelSelection),
  }),
  Schema.Struct({
    action: Schema.Literal("set_mcp_server_private"),
    serverId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    isPrivate: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("recover_corrupt_state"),
  }),
]);

const decodeMutation = Schema.decodeUnknownEffect(FencingMutationSchema);

const authenticateFencingRoute = Effect.fnUntraced(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
});

const getFencingRoute = HttpRouter.add(
  "GET",
  FENCING_HTTP_PATH,
  Effect.gen(function* () {
    yield* authenticateFencingRoute(AuthOrchestrationReadScope);
    const fencing = yield* FencingService.FencingService;
    const snapshot = yield* fencing.getSnapshot;
    return HttpServerResponse.jsonUnsafe(snapshot, {
      headers: { "cache-control": "private, no-store" },
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

const postFencingRoute = HttpRouter.add(
  "POST",
  FENCING_HTTP_PATH,
  Effect.gen(function* () {
    yield* authenticateFencingRoute(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => null));
    const mutation = yield* decodeMutation(rawBody).pipe(Effect.orElseSucceed(() => null));
    if (mutation === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_fencing_mutation", message: "Invalid fencing mutation payload." },
        { status: 400 },
      );
    }
    const fencing = yield* FencingService.FencingService;
    const snapshot = yield* (function () {
      switch (mutation.action) {
        case "set_provider_private":
          return fencing.setProviderPrivate(mutation.providerInstanceId, mutation.isPrivate);
        case "set_native_tool_trust":
          return fencing.setNativeToolTrust(mutation.providerInstanceId, mutation.trusted);
        case "set_project_fenced":
          return fencing.setProjectFenced(mutation.projectId, mutation.fenced);
        case "set_thread_fenced":
          return fencing.setThreadFenced(mutation.threadId, mutation.fenced);
        case "reset_thread_fence":
          return fencing.resetThreadFence(mutation.threadId);
        case "set_private_text_generation_model":
          return fencing.setPrivateTextGenerationModelSelection(mutation.modelSelection);
        case "set_mcp_server_private":
          return fencing.setMcpServerPrivate(mutation.serverId, mutation.isPrivate);
        case "recover_corrupt_state":
          return fencing.recoverCorruptState;
      }
    })();
    const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
    if (Option.isSome(mcpGateway)) {
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
      const currentSettings = Option.isSome(serverSettings)
        ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      if (currentSettings !== undefined && Option.isSome(projections)) {
        yield* mcpGateway.value
          .policyChanged(currentSettings)
          .pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections.value));
      } else {
        // Fail closed if settings or projections are unavailable: invalidate HTTP relays and close stdio routes.
        yield* mcpGateway.value.policyChanged(DEFAULT_SERVER_SETTINGS).pipe(
          Effect.provideService(
            ProjectionStore.ProjectionStoreV2,
            ProjectionStore.ProjectionStoreV2.of({
              getThreadShell: () => Effect.succeed(null),
            } as never),
          ),
        );
      }
    }
    return HttpServerResponse.jsonUnsafe(snapshot, {
      headers: { "cache-control": "private, no-store" },
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      PrivateModelProviderRequired: () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error: "private_provider_required",
              message: "The selected provider is not private. Kept the existing selection.",
            },
            { status: 409, headers: { "cache-control": "private, no-store" } },
          ),
        ),
      FencingPersistenceError: (error) =>
        Effect.logWarning(error.message, { filePath: error.filePath, cause: error.cause }).pipe(
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              {
                error:
                  error.operation === "read"
                    ? "fencing_state_corrupt"
                    : "fencing_persistence_failed",
                message:
                  error.operation === "read" && typeof error.cause === "string"
                    ? error.cause
                    : error.message,
              },
              {
                status: error.operation === "read" ? 409 : 500,
                headers: { "cache-control": "private, no-store" },
              },
            ),
          ),
        ),
    }),
  ),
);

export const layer = Layer.mergeAll(getFencingRoute, postFencingRoute);
