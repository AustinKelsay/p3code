import * as FiberMap from "effect/FiberMap";
import type { SessionStore } from "../auth/SessionStore.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { FencingService } from "../fencing/FencingService.ts";
import type { AgentHome, BotRoutine } from "@t3tools/contracts/orchestrationV2";
import type { AgentHomeConfiguration, AgentHomeSend } from "@t3tools/contracts/rpc";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { AuthSessionId, CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { ServerConfig } from "../config.ts";
import {
  BINDING_FILENAME,
  REPORT_FILENAME_PATTERN,
  decodeAgentHomeBinding,
  decodeAgentHomeReport,
  discoverBindingDirs,
  discoverRetiredBindings,
  withStateDirLock,
  type AgentHomeBinding,
} from "./AgentHomeStore.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const MAX_REPORTS_PER_TICK = 25;

// A pickup that started before Retry must not advance the cursor after the reset.
export const withInboxLock = Semaphore.makeUnsafe(1).withPermits(1);

export const agentReplyPrefix = (bindingId: string) => `home:report:${bindingId}:reply:`;

// A watched reply uses the incoming message ID as its dispatch receipt. Repeated
// reads never consume a message, and a retried post cannot add a second answer.
export const readAgentInbox = Effect.fn("AgentHome.readInbox")(function* (
  threadId: ThreadId,
  bindingId: string,
  beforeSequence?: number,
  claimedThrough?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff =
    beforeSequence === undefined
      ? sql``
      : sql`AND EXISTS (
    SELECT 1 FROM orchestration_command_receipts sent
    WHERE sent.command_id = m.message_id AND sent.result_sequence < ${beforeSequence}
  )`;
  return yield* sql<{ readonly id: string; readonly text: string }>`
    SELECT m.message_id AS id, json_extract(m.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages m
    WHERE m.thread_id = ${threadId} AND m.role = 'user'
      AND m.message_id GLOB ${`home:message:${bindingId}:*`}
      ${cutoff}
      ${
        claimedThrough
          ? sql`AND m.rowid > (
        SELECT rowid FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId} AND message_id = ${claimedThrough}
      )`
          : sql``
      }
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages reply
        WHERE reply.thread_id = m.thread_id
          AND reply.message_id = ${agentReplyPrefix(bindingId)} || m.message_id
      )
    ORDER BY m.rowid
  `;
});

const Endpoint = Schema.fromJsonString(Schema.Struct({ url: Schema.String, key: Schema.String }));
const decodeEndpoint = Schema.decodeUnknownEffect(Endpoint);
const encodeEndpoint = Schema.encodeEffect(Endpoint);
const encoder = new TextEncoder();
const secretName = (id: string) => `agent-home-hook-${id}`;

const failed = () =>
  new OrchestrationDispatchCommandError({
    message: "Check the Agent Home connection, thread permissions and webhook settings.",
  });

type Hook = NonNullable<AgentHome["webhook"]>;
type Destination = { threadId: ThreadId; bindingId: string };
type Pairing = Destination & {
  expires: number;
  finish: (sessionId: string) => Effect.Effect<void, OrchestrationDispatchCommandError>;
};

// A replacement only takes over after the new routine calls back over its own MCP sign-in.
type Activity = {
  bindingId: string;
  sessionId: string;
  conversation: string;
  record: (name: string) => Effect.Effect<void>;
};
export class BotPairings extends Context.Service<
  BotPairings,
  {
    pending: Map<string, Pairing>;
    activity: Map<string, Activity>;
  }
>()("t3/orchestration-v2/AgentHome/BotPairings") {}
export const botPairingsLayer = Layer.sync(BotPairings, () => ({
  pending: new Map<string, Pairing>(),
  activity: new Map<string, Activity>(),
}));

type Receipt = Destination & {
  webhookId: string;
  expires: number;
  messages: ReadonlySet<string> | null;
};
export const BotRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("verify") }),
  Schema.Struct({ action: Schema.Literal("inbox") }),
  Schema.Struct({ action: Schema.Literal("reply"), replyTo: Schema.String, text: Schema.Trim }),
]);

// Chat-only hooks exchange tickets. Workspace hooks wake an already authenticated MCP client.
export const makeMessaging = Effect.fn("AgentHome.makeMessaging")(function* (
  sessions: Pick<SessionStore["Service"], "verifyActive" | "awaitInvalidation">,
  fencing?: Pick<FencingService["Service"], "resolveThreadFence">,
  makeTransport: typeof McpWebhookTransport.make = McpWebhookTransport.make,
) {
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;

  const sql = yield* SqlClient.SqlClient;
  const { pending: pairings, activity } = yield* BotPairings;
  const lifetime = yield* Effect.scope;
  const watches = yield* FiberMap.make<string>();
  const setups = new Map<
    string,
    Destination & {
      expires: number;
      routine?: BotRoutine | undefined;
      previousId?: string | undefined;
    }
  >();
  const receipts = new Map<string, Receipt>();
  const inbox = (target: Destination, beforeSequence?: number) =>
    readAgentInbox(target.threadId, target.bindingId, beforeSequence).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(failed),
    );
  const release = (bindingId: string) => {
    for (const [id, entry] of activity) if (entry.bindingId === bindingId) activity.delete(id);
  };
  const revoke = (bindingId: string, now: number) => {
    for (const [challenge, pending] of pairings) {
      if (pending.bindingId === bindingId || pending.expires <= now) pairings.delete(challenge);
    }
    for (const [code, setup] of setups) {
      if (setup.bindingId === bindingId || setup.expires <= now) setups.delete(code);
    }
  };
  const issue = Effect.fn("AgentHome.issueSetup")(function* (
    threadId: ThreadId,
    bindingId: string,
    routine?: BotRoutine,
    previousId?: string,
  ) {
    const code = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    revoke(bindingId, now);
    setups.set(code, { threadId, bindingId, routine, previousId, expires: now + 15 * 60_000 });
    return { bindingId, routine, setupCode: Redacted.make(code) };
  });
  const transport = makeTransport(yield* McpWebhookTransport.allowedHosts.pipe(Effect.orDie));
  const isGrokWebhook = (url: URL) =>
    url.origin === "https://api2.cursor.sh" && url.pathname.startsWith("/automations/webhook/");
  const parseEndpoint = Effect.fn("AgentHome.parseEndpoint")(function* (
    url: string,
    routine = false,
  ) {
    const parsed = URL.parse(url);
    if (
      !parsed ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      (routine && !isGrokWebhook(parsed)) ||
      (parsed.protocol !== "https:" &&
        !(parsed.protocol === "http:" && transport.allowsPlaintext(parsed)))
    )
      return yield* failed();
    return parsed;
  });
  const remove = (id: string) => store.remove(secretName(id)).pipe(Effect.mapError(failed));

  // Host mailboxes and MCP connections are disjoint. A paired client cannot
  // select or change a local mailbox even if it knows the binding ID.
  const configure = Effect.fn("AgentHome.configure")(function* (
    { threadId, change }: AgentHomeConfiguration,
    registration?: {
      code: string;
      workspaceClient?: string;
      routine?: BotRoutine | undefined;
      previousId?: string | undefined;
    },
  ) {
    const thread = yield* orchestrator.getThreadShell(threadId).pipe(Effect.mapError(failed));
    if (!thread || thread.deletedAt) return yield* failed();
    const home = thread.hermesHome;
    const common = {
      type: "agent.home" as const,
      chat: "mcp" as const,
      threadId,
      projectId: thread.projectId,
    };
    if (change.type === "connect") {
      if (change.routine && !change.watch) return yield* failed();
      if (home || (fencing && (yield* fencing.resolveThreadFence(thread)).fenced))
        return yield* failed();
      const bindingId = yield* random.uuidV4();
      yield* orchestrator
        .dispatch({
          ...common,
          bindingId,
          instanceId: thread.providerInstanceId,
          name: change.name,
          commandId: CommandId.make(`home:bind:${bindingId}`),
          action: { type: "bind", watch: change.watch, routine: change.routine },
        })
        .pipe(Effect.mapError(failed));
      if (change.watch) return yield* issue(threadId, bindingId, change.routine);
      return { bindingId };
    }
    if (home?.chat !== "mcp" || change.bindingId !== home.bindingId) return yield* failed();
    const bindingId = change.bindingId;
    if (change.type === "approve" || change.type === "retry") {
      const hook = home.webhook;
      if (
        !hook ||
        change.webhookId !== hook.id ||
        (!hook.phase && !(hook.workspaceClient && change.type === "retry"))
      )
        return yield* failed();
      const target = { threadId, bindingId };
      if (change.type === "approve") {
        if (hook.phase !== "approve") return yield* failed();
        // Sends committed after approval already notify the routine individually.
        const approval = yield* advance(target, hook.id, "active");
        if (
          !approval.replayed &&
          !(yield* wake(target, { ...hook, phase: "active" }, approval.sequence))
        )
          return { bindingId, delivery: "unconfirmed" as const };
      } else {
        if (hook.workspaceClient) {
          yield* orchestrator
            .dispatch({
              ...common,
              bindingId,
              name: home.name,
              instanceId: home.instanceId,
              commandId: CommandId.make(`home:retry:${yield* random.uuidV4()}`),
              action: { type: "webhook", webhook: hook, previousId: hook.id },
            })
            .pipe(
              Effect.mapError(failed),
              Effect.map(() => release(bindingId)),
              withInboxLock,
            );
        }
        if (hook.phase === "approve" || !(yield* wake(target, hook))) return yield* failed();
      }
      return { bindingId };
    }
    if (change.type === "setup" || registration) {
      const request = change.type === "setup" ? change : registration;
      if (home.workspaceAccess && request?.routine !== "workspace") return yield* failed();
      if (
        request?.previousId !== home.webhook?.id ||
        (home.webhook && !request?.routine) ||
        (request?.routine === "webhook" && home.routine !== "webhook") ||
        (home.routine &&
          request?.routine !== home.routine &&
          !(home.routine === "grok" && request?.routine === "workspace"))
      )
        return yield* failed();
      if (
        !home.watch ||
        thread.archivedAt ||
        thread.providerInstanceId !== home.instanceId ||
        (fencing && (yield* fencing.resolveThreadFence(thread)).fenced)
      )
        return yield* failed();
      if (change.type === "setup")
        return yield* issue(threadId, bindingId, change.routine, change.previousId);
    }
    if (
      (change.type === "disconnect" || change.type === "webhook") &&
      !registration &&
      (change.previousId !== undefined || home.routine) &&
      (change.previousId ?? null) !== (home.webhook?.id ?? null)
    )
      return yield* failed();
    const target = { ...common, bindingId, name: home.name, instanceId: home.instanceId };
    if (change.type === "disconnect") {
      yield* orchestrator
        .dispatch({
          ...target,
          commandId: CommandId.make(`home:unbind:${bindingId}`),
          action: { type: "unbind", previousId: home.webhook?.id ?? null },
        })
        .pipe(Effect.mapError(failed));
    } else if (change.type === "webhook") {
      const id = yield* random.uuidV4();
      let webhook: Hook | null = null;
      if (change.endpoint) {
        if (home.routine && !registration) return yield* failed();
        if (fencing && (yield* fencing.resolveThreadFence(thread)).fenced) return yield* failed();
        const address = Redacted.value(change.endpoint.url);
        const url = yield* parseEndpoint(
          address,
          registration !== undefined && registration.routine !== "webhook",
        );
        yield* transport.check(url).pipe(Effect.mapError(failed));
        const key = Redacted.value(change.endpoint.key)
          .trim()
          .replace(/^(?:Authorization:\s*)?Bearer\s+/i, "");
        if (/[\r\n]/.test(key)) return yield* failed();
        if (registration) {
          const now = yield* Clock.currentTimeMillis;
          const ticket = setups.get(registration.code);
          if (
            (!key && registration.routine !== "webhook") ||
            !ticket ||
            ticket.expires <= now ||
            ticket.bindingId !== bindingId ||
            ticket.threadId !== threadId
          )
            return yield* failed();
          setups.delete(registration.code);
        }
        const secret = yield* encodeEndpoint({ url: url.href, key }).pipe(Effect.mapError(failed));
        yield* store.create(secretName(id), encoder.encode(secret)).pipe(Effect.mapError(failed));
        webhook = {
          id,
          host: url.host,
          ...(registration?.workspaceClient
            ? { workspaceClient: registration.workspaceClient }
            : registration?.routine
              ? { phase: "checking" as const }
              : {}),
          ...(registration ? { wakeOnly: true as const } : {}),
        };
      }
      yield* orchestrator
        .dispatch({
          ...target,
          commandId: CommandId.make(`home:hook:${id}`),
          action: { type: "webhook", webhook, previousId: home.webhook?.id ?? null },
        })
        .pipe(
          Effect.mapError(failed),
          Effect.tapError(() => (webhook ? remove(id) : Effect.void)),
        );
    }
    release(bindingId);
    revoke(bindingId, yield* Clock.currentTimeMillis);
    if (home.webhook) {
      for (const [token, receipt] of receipts)
        if (receipt.webhookId === home.webhook.id) receipts.delete(token);
      yield* remove(home.webhook.id);
    }
    if (
      home.webhook?.workspaceClient &&
      !registration &&
      Option.getOrUndefined(yield* FiberMap.get(watches, bindingId)) !== (yield* Effect.fiber)
    )
      yield* FiberMap.remove(watches, bindingId);
    return { bindingId };
  });

  const watchAccess = Effect.fn("AgentHome.watchAccess")(function* ({
    threadId,
    bindingId,
  }: Destination) {
    const thread = yield* orchestrator.getThreadShell(threadId).pipe(Effect.mapError(failed));
    const hook = thread?.hermesHome?.webhook;
    if (!hook?.workspaceClient || thread?.hermesHome?.bindingId !== bindingId) return;
    yield* FiberMap.run(
      watches,
      bindingId,
    )(
      sessions.awaitInvalidation(AuthSessionId.make(hook.workspaceClient)).pipe(
        Effect.andThen(() =>
          configure({
            threadId,
            change: { type: "webhook", bindingId, previousId: hook.id, endpoint: null },
          }),
        ),
        Effect.ignore,
      ),
    );
  });
  const connected = yield* sql<Destination>`
    SELECT thread_id AS threadId, json_extract(payload_json,'$.hermesHome.bindingId') AS bindingId
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_extract(payload_json,'$.hermesHome.webhook.workspaceClient') IS NOT NULL
  `.pipe(Effect.orDie);
  yield* Effect.forEach(connected, (target) => watchAccess(target).pipe(Effect.ignore), {
    discard: true,
  });

  const register = Effect.fn("AgentHome.register")(function* (
    code: string,
    url: string,
    key: string,
  ) {
    const setup = setups.get(code);
    if (!setup || setup.expires <= (yield* Clock.currentTimeMillis)) return yield* failed();
    const save = (workspaceClient?: string) =>
      configure(
        {
          threadId: setup.threadId,
          change: {
            type: "webhook",
            bindingId: setup.bindingId,
            endpoint: { url: Redacted.make(url), key: Redacted.make(key) },
          },
        },
        {
          code,
          routine: setup.routine,
          previousId: setup.previousId,
          ...(workspaceClient ? { workspaceClient } : {}),
        },
      );
    if (setup.routine === "workspace") {
      key = key.trim().replace(/^(?:Authorization:\s*)?Bearer\s+/i, "");
      if (!key || /[\r\n]/.test(key)) return yield* failed();
      const thread = yield* orchestrator
        .getThreadShell(setup.threadId)
        .pipe(Effect.mapError(failed));
      if (
        !thread ||
        thread.deletedAt ||
        thread.archivedAt ||
        thread.hermesHome?.bindingId !== setup.bindingId ||
        (fencing && (yield* fencing.resolveThreadFence(thread)).fenced)
      )
        return yield* failed();
      const destination = yield* parseEndpoint(url, true);
      const client = yield* transport.prepare(destination).pipe(Effect.mapError(failed));
      const challenge = yield* random.uuidV4();
      const now = yield* Clock.currentTimeMillis;
      if (setups.get(code) !== setup || setup.expires <= now) return yield* failed();
      for (const pair of pairings.values())
        if (pair.bindingId === setup.bindingId) return yield* failed();
      pairings.set(challenge, {
        ...setup,
        finish: (id) => save(id).pipe(Effect.andThen(() => watchAccess(setup))),
      });
      yield* Effect.sleep(setup.expires - now).pipe(
        Effect.andThen(
          Effect.sync(() => {
            pairings.delete(challenge);
            setups.delete(code);
          }),
        ),
        Effect.forkIn(lifetime),
      );
      const sent = yield* HttpClient.execute(
        HttpClientRequest.post(destination.href).pipe(
          HttpClientRequest.bodyJsonUnsafe({ event: "test", challenge }),
          HttpClientRequest.bearerToken(key),
        ),
      ).pipe(
        Effect.provide(client),
        Effect.timeout("10 seconds"),
        Effect.map((response) => response.status >= 200 && response.status < 300),
        Effect.orElseSucceed(() => false),
      );
      return { bindingId: setup.bindingId, routine: setup.routine, sent };
    }
    const result = yield* save();
    let sent = false;
    if (setup.routine) {
      const current = yield* orchestrator
        .getThreadShell(setup.threadId)
        .pipe(Effect.mapError(failed));
      const hook = current?.hermesHome?.webhook;
      if (hook?.phase === "checking" && current?.hermesHome?.bindingId === setup.bindingId)
        sent = yield* wake(setup, hook);
    }
    return { ...result, routine: setup.routine, sent };
  });

  const send = Effect.fn("AgentHome.send")(function* (input: AgentHomeSend) {
    const { threadId, bindingId, text, creationSource, webhookId } = input;
    const thread = yield* orchestrator.getThreadShell(threadId).pipe(Effect.mapError(failed));
    const home = thread?.hermesHome;
    if (
      !thread ||
      !home?.chat ||
      home.bindingId !== bindingId ||
      (home.webhook?.id ?? null) !== webhookId ||
      (fencing && (yield* fencing.resolveThreadFence(thread)).fenced)
    )
      return yield* failed();
    const messageId = CommandId.make(`home:message:${bindingId}:${yield* random.uuidV4()}`);
    const { storedEvents } = yield* orchestrator
      .dispatch({
        type: "agent.home",
        commandId: messageId,
        chat: home.chat,
        name: home.name,
        bindingId,
        threadId,
        projectId: thread.projectId,
        instanceId: home.instanceId,
        action: { type: "send", text, creationSource, webhookId },
      })
      .pipe(Effect.mapError(failed));
    // Approval can commit while this send is waiting. Use the phase saved with the message.
    const metadata = storedEvents.find(
      ({ event }) => event.type === "thread.metadata-updated",
    )?.event;
    const hook =
      metadata?.type === "thread.metadata-updated"
        ? metadata.payload.hermesHome?.webhook
        : undefined;
    if (!hook || (hook.phase && hook.phase !== "active")) return { delivery: "inbox" as const };
    const notified = yield* notify(hook, { threadId, bindingId, messageId, text }).pipe(
      Effect.withTracerEnabled(false),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => false),
    );
    return { delivery: notified ? ("notified" as const) : ("unconfirmed" as const) };
  });

  const notify = Effect.fn("AgentHome.notify")(function* (
    hook: Hook,
    payload: {
      threadId: AgentHomeSend["threadId"];
      bindingId: string;
      messageId: string;
      text: string;
      pending?: ReadonlySet<string>;
    },
  ) {
    const raw = yield* store.get(secretName(hook.id));
    if (Option.isNone(raw)) return false;
    const { url, key } = yield* decodeEndpoint(new TextDecoder().decode(raw.value));

    const destination = yield* parseEndpoint(url);
    if (destination.host !== hook.host) return false;
    const client = yield* transport.prepare(destination);
    if (hook.workspaceClient)
      yield* sessions.verifyActive(AuthSessionId.make(hook.workspaceClient));
    // Address resolution can outlast a disconnect or a change to the thread fence.
    const latest = yield* orchestrator.getThreadShell(payload.threadId);
    if (
      !latest ||
      latest.deletedAt ||
      (latest.handoff && latest.handoff.state !== "failed") ||
      latest.archivedAt ||
      latest.hermesHome?.webhook?.id !== hook.id ||
      latest.hermesHome.webhook.phase !== hook.phase ||
      latest.hermesHome.bindingId !== payload.bindingId ||
      latest.hermesHome.instanceId !== latest.providerInstanceId ||
      (hook.wakeOnly && latest.hermesHome.routine !== "webhook" && !isGrokWebhook(destination)) ||
      (fencing && (yield* fencing.resolveThreadFence(latest)).fenced)
    )
      return false;
    let body: unknown = hook.wakeOnly ? { event: "message" } : payload;
    if (hook.phase) {
      const now = yield* Clock.currentTimeMillis;
      for (const [token, receipt] of receipts) if (receipt.expires <= now) receipts.delete(token);
      const ticket = yield* random.uuidV4();
      const test = hook.phase === "checking";
      receipts.set(ticket, {
        threadId: payload.threadId,
        bindingId: payload.bindingId,
        webhookId: hook.id,
        expires: now + 15 * 60_000,
        messages: test ? null : (payload.pending ?? new Set([payload.messageId])),
      });
      body = { event: test ? "test" : "message", ticket };
    }
    const request = HttpClientRequest.post(destination.href).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
      HttpClientRequest.setHeader(
        "Idempotency-Key",
        hook.wakeOnly ? payload.messageId.slice(-36) : payload.messageId,
      ),
    );
    const response = yield* HttpClient.execute(
      key ? HttpClientRequest.bearerToken(request, key) : request,
    ).pipe(Effect.provide(client));
    return response.status >= 200 && response.status < 300;
  });
  const wake = Effect.fn("AgentHome.wake")(
    function* (target: Destination, hook: Hook, beforeSequence?: number) {
      const pending = new Set<string>();
      if (hook.phase === "active" || hook.workspaceClient) {
        for (const row of yield* inbox(target, beforeSequence)) pending.add(row.id);
        if (pending.size === 0) return true;
      }
      const messageId = yield* random.uuidV4();
      return yield* notify(hook, {
        threadId: target.threadId,
        bindingId: target.bindingId,
        messageId,
        pending,
        text: "",
      });
    },
    Effect.withTracerEnabled(false),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => false),
  );

  const current = Effect.fn("AgentHome.current")(function* (
    target: Destination,
    webhookId: string,
  ) {
    const thread = yield* orchestrator
      .getThreadShell(target.threadId)
      .pipe(Effect.mapError(failed));
    const home = thread?.hermesHome;
    if (
      !thread ||
      thread.deletedAt ||
      thread.archivedAt ||
      (thread.handoff && thread.handoff.state !== "failed") ||
      home?.chat !== "mcp" ||
      home.bindingId !== target.bindingId ||
      home.instanceId !== thread.providerInstanceId ||
      home.webhook?.id !== webhookId ||
      !home.webhook.phase ||
      (fencing && (yield* fencing.resolveThreadFence(thread)).fenced)
    )
      return yield* failed();
    return {
      threadId: target.threadId,
      bindingId: target.bindingId,
      instanceId: home.instanceId,
      name: home.name,
      projectId: thread.projectId,
      type: "agent.home" as const,
      chat: "mcp" as const,
      hook: home.webhook,
    };
  });

  const advance = Effect.fn("AgentHome.advance")(function* (
    target: Destination,
    webhookId: string,
    phase: "approve" | "active",
  ) {
    const { hook, ...common } = yield* current(target, webhookId);
    if (hook.phase !== (phase === "approve" ? "checking" : "approve")) return yield* failed();
    return yield* orchestrator
      .dispatch({
        ...common,
        commandId: CommandId.make(`home:${phase}:${hook.id}`),
        action: { type: "webhook", previousId: hook.id, webhook: { ...hook, phase } },
      })
      .pipe(Effect.mapError(failed));
  });
  const respond = Effect.fn("AgentHome.respond")(function* (
    ticket: string,
    request: typeof BotRequest.Type,
  ) {
    const receipt = receipts.get(ticket);
    if (!receipt || receipt.expires <= (yield* Clock.currentTimeMillis)) return yield* failed();
    const ids = receipt.messages;
    if (!ids) {
      if (request.action !== "verify") return yield* failed();
      yield* advance(receipt, receipt.webhookId, "approve");
      receipts.delete(ticket);
      return { verified: true };
    }
    if (request.action === "verify") return yield* failed();
    const messages = (yield* inbox(receipt)).filter((row) => ids.has(row.id));
    const { hook, ...common } = yield* current(receipt, receipt.webhookId);
    if (
      hook.phase !== "active" ||
      receipts.get(ticket) !== receipt ||
      receipt.expires <= (yield* Clock.currentTimeMillis)
    )
      return yield* failed();
    if (request.action === "inbox") return { messages };
    if (!request.text || !messages.some((m) => m.id === request.replyTo)) return yield* failed();
    yield* orchestrator
      .dispatch({
        ...common,
        commandId: CommandId.make(agentReplyPrefix(receipt.bindingId) + request.replyTo),
        action: { type: "deliver", text: request.text, webhookId: hook.id },
      })
      .pipe(Effect.mapError(failed));
    return { delivered: true };
  });
  return {
    configure: (input: AgentHomeConfiguration) => configure(input),
    send,
    register,
    respond,
  };
});

function inferStateDirForHome(path: Path.Path, directory: string): string {
  const parent = path.dirname(directory);
  if (path.basename(parent) === "agent-homes") return path.dirname(parent);
  if (path.basename(directory) === "hermes-home") return parent;
  return directory;
}

// Both processes run under the host's service account. Only the local binding,
// never a report, chooses the destination. Each Home has its own UUID spool so
// rebinding cannot route pending mail to a different conversation.
const drainBinding = Effect.fn("AgentHome.drainBinding")(function* (
  directory: string,
  binding: AgentHomeBinding,
  options?: {
    readonly stateDir?: string | undefined;
    readonly slot?: string | undefined;
    readonly maxReports?: number | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ProjectionStoreV2;
  const { threadId, projectId, instanceId, name, id } = binding;
  const slot = options?.slot ?? path.basename(directory);
  const stateDir = options?.stateDir ?? inferStateDirForHome(path, directory);
  const bindingPath = path.join(directory, BINDING_FILENAME);
  const destination = {
    type: "agent.home" as const,
    bindingId: id,
    ...(binding.chat ? { chat: "local" as const } : {}),
    slot,
    threadId,
    projectId,
    instanceId,
    name,
  };
  const outbox = path.join(directory, id);

  const isStillActiveBinding = Effect.gen(function* () {
    const currentBinding = yield* Effect.result(
      fs.readFileString(bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
    );
    return (
      currentBinding._tag === "Success" &&
      currentBinding.success.enabled &&
      currentBinding.success.id === id
    );
  });

  const files = binding.enabled
    ? (yield* fs.readDirectory(outbox))
        .filter((entry) => REPORT_FILENAME_PATTERN.test(entry))
        .sort()
    : [];
  const thread = yield* store.findThread(threadId);
  if (!thread || thread.deletedAt) {
    return yield* Effect.fail("Home thread not found or deleted" as const);
  }
  if (binding.enabled && thread.archivedAt) {
    return yield* Effect.fail("Home thread is archived" as const);
  }
  if (binding.enabled && thread.providerInstanceId !== instanceId) {
    return yield* Effect.fail("Home thread provider does not match binding" as const);
  }
  if (
    thread.hermesHome &&
    thread.hermesHome.bindingId !== undefined &&
    thread.hermesHome.bindingId !== id
  ) {
    return yield* Effect.fail("Home is bound to another mailbox" as const);
  }
  if (!binding.enabled) {
    if (thread.hermesHome) {
      yield* orchestrator.dispatch({
        ...destination,
        commandId: CommandId.make(`home:unbind:${id}`),
        action: { type: "unbind" },
      });
    }
    return;
  }
  if (!thread.hermesHome) {
    const bound = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;
        yield* orchestrator.dispatch({
          ...destination,
          commandId: CommandId.make(`home:bind:${id}`),
          action: { type: "bind" },
        });
        return true;
      }),
    );
    if (!bound) return;
  } else if (thread.hermesHome.bindingId === undefined || thread.hermesHome.slot !== slot) {
    // Legacy Hermes Homes already consumed `home:bind:<id>` before bindingId/slot
    // existed, so adoption uses a distinct idempotent receipt key.
    const adopted = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;
        yield* orchestrator.dispatch({
          ...destination,
          commandId: CommandId.make(`home:adopt:${id}`),
          action: { type: "bind" },
        });
        return true;
      }),
    );
    if (!adopted) return;
  }
  const batch = options?.maxReports === undefined ? files : files.slice(0, options.maxReports);
  for (const entry of batch) {
    // Serialize the final binding check and report commit with `disableAgentHome` so
    // no report can commit after `t3 agent disable` returns.
    const shouldContinue = yield* withStateDirLock(
      stateDir,
      Effect.gen(function* () {
        if (!(yield* isStillActiveBinding)) return false;

        const report = path.join(outbox, entry);
        const rawReport = yield* Effect.result(fs.readFileString(report));
        if (rawReport._tag === "Failure") {
          if (rawReport.failure.reason._tag === "NotFound") return true;
          return yield* rawReport.failure;
        }
        const decoded = yield* Effect.result(decodeAgentHomeReport(rawReport.success));
        if (decoded._tag === "Failure") {
          // Retain a damaged report for recovery without blocking later mail.
          yield* fs.rename(report, report + ".invalid");
          yield* Effect.logWarning("Set aside an invalid Agent Home report", { entry });
          return true;
        }
        const { text } = decoded.success;
        // The command receipt and transcript commit together. A restart after
        // commit but before removal replays the receipt without a second message.
        yield* orchestrator.dispatch({
          ...destination,
          commandId: CommandId.make(`home:report:${id}:${entry}`),
          action: { type: "deliver", text },
        });
        yield* fs.remove(report);
        return true;
      }),
    );
    if (!shouldContinue) break;
  }
});

export const makeInbox = Effect.fn("AgentHome.makeInbox")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, BINDING_FILENAME);
  if (!(yield* fs.exists(file))) return;
  const binding = yield* decodeAgentHomeBinding(yield* fs.readFileString(file));
  const drain = Effect.fn("AgentHome.drain")(() => drainBinding(directory, binding));
  return { drain, enabled: binding.enabled, binding };
});

function formatCause(cause: unknown): string {
  return userFacingDispatchErrorMessage(cause) ?? String(cause);
}

export const makeReconciler = Effect.fn("AgentHome.makeReconciler")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const orchestrator = yield* OrchestratorV2;
  const store = yield* ProjectionStoreV2;
  const lastWarnings = new Map<string, string>();
  const settledDisabled = new Map<string, string>();

  const warnOnce = (key: string, message: string, details: Record<string, unknown>) => {
    const signature = `${message}:${JSON.stringify(details)}`;
    if (lastWarnings.get(key) === signature) return Effect.void;
    lastWarnings.set(key, signature);
    return Effect.logWarning(message, details);
  };

  const reconcileRetired = Effect.fn("AgentHome.reconcileRetired")(function* () {
    const retired = yield* discoverRetiredBindings(stateDir);
    for (const entry of retired) {
      const { binding, filePath } = entry;
      const thread = yield* store.findThread(binding.threadId);
      if (!thread || thread.deletedAt || !thread.hermesHome) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      if (thread.hermesHome.bindingId !== undefined && thread.hermesHome.bindingId !== binding.id) {
        // Already rebound to a newer mailbox; drop the obsolete tombstone.
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      if (thread.hermesHome.instanceId !== binding.instanceId) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
        continue;
      }
      const unbind = yield* Effect.result(
        orchestrator.dispatch({
          type: "agent.home",
          bindingId: binding.id,
          ...(binding.chat ? { chat: "local" as const } : {}),
          threadId: binding.threadId,
          projectId: binding.projectId,
          instanceId: binding.instanceId,
          name: binding.name,
          commandId: CommandId.make(`home:unbind:${binding.id}`),
          action: { type: "unbind" },
        }),
      );
      if (
        unbind._tag === "Success" ||
        formatCause(unbind.failure) === "Home is bound to another mailbox"
      ) {
        yield* fs.remove(filePath).pipe(Effect.ignore);
      }
    }
  });

  const tick = Effect.fn("AgentHome.tick")(function* () {
    yield* reconcileRetired();

    const { bindings: discovered, errors: discoveryErrors } = yield* discoverBindingDirs(stateDir);
    const activeKeys = new Set([
      ...discovered.map((entry) => entry.directory),
      ...discoveryErrors.map((entry) => entry.directory),
    ]);
    for (const key of lastWarnings.keys()) {
      if (!activeKeys.has(key)) lastWarnings.delete(key);
    }
    for (const key of settledDisabled.keys()) {
      if (!activeKeys.has(key)) settledDisabled.delete(key);
    }

    for (const error of discoveryErrors) {
      yield* warnOnce(error.directory, "Unable to inspect Agent Home directory.", {
        slot: error.slot,
        reason: error.reason,
      });
    }

    const loaded: Array<{
      readonly slot: string;
      readonly directory: string;
      readonly raw: string;
      readonly binding: AgentHomeBinding;
    }> = [];

    for (const entry of discovered) {
      const readResult = yield* Effect.result(
        fs
          .readFileString(entry.bindingPath)
          .pipe(
            Effect.flatMap((raw) =>
              decodeAgentHomeBinding(raw).pipe(Effect.map((binding) => ({ raw, binding }))),
            ),
          ),
      );
      if (readResult._tag === "Failure") {
        settledDisabled.delete(entry.directory);
        yield* warnOnce(entry.directory, "Unable to load Agent Home binding.", {
          slot: entry.slot,
          reason: formatCause(readResult.failure),
        });
        continue;
      }
      loaded.push({
        slot: entry.slot,
        directory: entry.directory,
        raw: readResult.success.raw,
        binding: readResult.success.binding,
      });
    }

    const dirsByBindingId = new Map<string, string[]>();
    const dirsByActiveThread = new Map<string, string[]>();
    for (const item of loaded) {
      const byId = dirsByBindingId.get(item.binding.id) ?? [];
      byId.push(item.directory);
      dirsByBindingId.set(item.binding.id, byId);
      if (item.binding.enabled) {
        const byThread = dirsByActiveThread.get(item.binding.threadId) ?? [];
        byThread.push(item.directory);
        dirsByActiveThread.set(item.binding.threadId, byThread);
      }
    }

    for (const item of loaded) {
      if ((dirsByBindingId.get(item.binding.id)?.length ?? 0) > 1) {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: "Duplicate Agent Home binding ID across mailboxes" },
        );
        continue;
      }
      if (
        item.binding.enabled &&
        (dirsByActiveThread.get(item.binding.threadId)?.length ?? 0) > 1
      ) {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: "Multiple active bindings target the same thread" },
        );
        continue;
      }
      if (!item.binding.enabled && settledDisabled.get(item.directory) === item.raw) {
        continue;
      }
      const outcome = yield* Effect.result(
        drainBinding(item.directory, item.binding, {
          stateDir,
          slot: item.slot,
          maxReports: MAX_REPORTS_PER_TICK,
        }),
      );
      if (outcome._tag === "Success") {
        lastWarnings.delete(item.directory);
        if (!item.binding.enabled) {
          settledDisabled.set(item.directory, item.raw);
        } else {
          settledDisabled.delete(item.directory);
        }
      } else {
        settledDisabled.delete(item.directory);
        yield* warnOnce(
          item.directory,
          "Agent Home delivery paused. Check the binding, thread and outbox.",
          { slot: item.slot, reason: formatCause(outcome.failure) },
        );
      }
    }
  });

  return { tick };
});

export const start = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const reconciler = yield* makeReconciler(stateDir);
  yield* reconciler.tick().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Unable to scan Agent Home bindings.", { reason: formatCause(cause) }),
    ),
    Effect.repeat(Schedule.spaced("3 seconds")),
    Effect.forkScoped,
  );
});
