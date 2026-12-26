import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

const LEGACY_HOME_DIR_NAME = "hermes-home";
const AGENT_HOMES_DIR_NAME = "agent-homes";
export const BINDING_FILENAME = "binding.json";
export const REPORT_FILENAME_PATTERN = /^\d+-[a-f0-9]{32}\.json$/;

const AgentHomeSlot = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));

const AgentHomeBinding = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  threadId: ThreadId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type AgentHomeBinding = typeof AgentHomeBinding.Type;

const AgentHomeReport = Schema.Struct({
  text: TrimmedNonEmptyString,
});

export const decodeAgentHomeBinding = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentHomeBinding),
);
const encodeAgentHomeBinding = Schema.encodeEffect(Schema.fromJsonString(AgentHomeBinding));
export const decodeAgentHomeReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentHomeReport),
);
const encodeAgentHomeReport = Schema.encodeEffect(Schema.fromJsonString(AgentHomeReport));

export class AgentHomeStoreError extends Schema.TaggedError<AgentHomeStoreError>()(
  "AgentHomeStoreError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface DiscoveredBindingDir {
  readonly slot: string;
  readonly source: "legacy" | "slot";
  readonly directory: string;
  readonly bindingPath: string;
}

export type ListedAgentHome =
  | {
      readonly slot: string;
      readonly source: "legacy" | "slot";
      readonly directory: string;
      readonly binding: AgentHomeBinding;
      readonly queuedCount: number;
      readonly invalidCount: number;
    }
  | {
      readonly slot: string;
      readonly source: "legacy" | "slot";
      readonly directory: string;
      readonly error: string;
    };

const isAgentHomeSlot = Schema.is(AgentHomeSlot);

let lastReportNs = 0n;
const nextReportKey = Effect.gen(function* () {
  const nowNs = BigInt(yield* Clock.currentTimeMillis) * 1_000_000n;
  lastReportNs = nowNs > lastReportNs ? nowNs : lastReportNs + 1n;
  const bytes = yield* (yield* SecureRandom.SecureRandom).randomBytes(16);
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${lastReportNs.toString()}-${hex}`;
});

export const discoverBindingDirs = Effect.fn("AgentHomeStore.discoverBindingDirs")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const discovered: DiscoveredBindingDir[] = [];

  const legacyDir = path.join(stateDir, LEGACY_HOME_DIR_NAME);
  const legacyBindingPath = path.join(legacyDir, BINDING_FILENAME);
  if (yield* fs.exists(legacyBindingPath)) {
    discovered.push({
      slot: LEGACY_HOME_DIR_NAME,
      source: "legacy",
      directory: legacyDir,
      bindingPath: legacyBindingPath,
    });
  }

  const slotsRoot = path.join(stateDir, AGENT_HOMES_DIR_NAME);
  if (yield* fs.exists(slotsRoot)) {
    const entries = (yield* fs.readDirectory(slotsRoot)).sort();
    for (const entry of entries) {
      const directory = path.join(slotsRoot, entry);
      const bindingPath = path.join(directory, BINDING_FILENAME);
      if (yield* fs.exists(bindingPath)) {
        discovered.push({
          slot: entry,
          source: "slot",
          directory,
          bindingPath,
        });
      }
    }
  }

  return discovered;
});

export const bindAgentHome = Effect.fn("AgentHomeStore.bindAgentHome")(function* (input: {
  readonly stateDir: string;
  readonly slot: string;
  readonly name: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const trimmedSlot = input.slot.trim();
  if (trimmedSlot === LEGACY_HOME_DIR_NAME || !isAgentHomeSlot(trimmedSlot)) {
    return yield* new AgentHomeStoreError({
      detail: `Invalid slot "${input.slot}". Use lowercase letters, digits, hyphens, or underscores (1-64 chars, not "${LEGACY_HOME_DIR_NAME}").`,
    });
  }
  const trimmedName = input.name.trim();
  if (trimmedName.length === 0) {
    return yield* new AgentHomeStoreError({ detail: "Agent name cannot be empty." });
  }

  const resolvedStateDir = path.resolve(input.stateDir);
  if (!(yield* fs.exists(path.join(resolvedStateDir, "statev2.sqlite")))) {
    return yield* new AgentHomeStoreError({
      detail: `Expected a P3 state directory containing statev2.sqlite at ${resolvedStateDir}.`,
    });
  }

  const slotDir = path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME, trimmedSlot);
  const bindingPath = path.join(slotDir, BINDING_FILENAME);
  if (yield* fs.exists(bindingPath)) {
    return yield* new AgentHomeStoreError({
      detail: `Slot "${trimmedSlot}" already has a binding. Disable and retire it, or choose another slot.`,
    });
  }

  const existing = yield* discoverBindingDirs(resolvedStateDir);
  for (const entry of existing) {
    const decoded = yield* Effect.result(
      fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
    );
    if (
      decoded._tag === "Success" &&
      decoded.success.enabled &&
      decoded.success.threadId === input.threadId
    ) {
      return yield* new AgentHomeStoreError({
        detail: `Thread ${input.threadId} already has an active Agent Home binding in slot "${entry.slot}".`,
      });
    }
  }

  const binding: AgentHomeBinding = {
    id: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
    name: trimmedName,
    threadId: input.threadId,
    projectId: input.projectId,
    instanceId: input.instanceId,
    enabled: true,
  };

  const homesRoot = path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME);
  yield* fs.makeDirectory(homesRoot, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(slotDir, { recursive: true, mode: 0o700 });
  const outbox = path.join(slotDir, binding.id);
  yield* fs.makeDirectory(outbox, { mode: 0o700 });
  yield* writeFileStringAtomically({
    filePath: bindingPath,
    contents: yield* encodeAgentHomeBinding(binding),
  });

  return { slot: trimmedSlot, directory: slotDir, outbox, binding };
});

export const disableAgentHome = Effect.fn("AgentHomeStore.disableAgentHome")(function* (input: {
  readonly stateDir: string;
  readonly slot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmedSlot = input.slot.trim();
  const resolvedStateDir = path.resolve(input.stateDir);
  const directory =
    trimmedSlot === LEGACY_HOME_DIR_NAME
      ? path.join(resolvedStateDir, LEGACY_HOME_DIR_NAME)
      : isAgentHomeSlot(trimmedSlot)
        ? path.join(resolvedStateDir, AGENT_HOMES_DIR_NAME, trimmedSlot)
        : null;
  if (directory === null) {
    return yield* new AgentHomeStoreError({ detail: `Invalid slot "${input.slot}".` });
  }
  const bindingPath = path.join(directory, BINDING_FILENAME);
  if (!(yield* fs.exists(bindingPath))) {
    return yield* new AgentHomeStoreError({
      detail: `No Agent Home binding found for slot "${trimmedSlot}".`,
    });
  }
  const binding = yield* fs.readFileString(bindingPath).pipe(
    Effect.flatMap(decodeAgentHomeBinding),
    Effect.mapError(
      (cause) =>
        new AgentHomeStoreError({
          detail: `Binding file for slot "${trimmedSlot}" is invalid JSON or schema.`,
          cause,
        }),
    ),
  );
  const updated: AgentHomeBinding = { ...binding, enabled: false };
  yield* writeFileStringAtomically({
    filePath: bindingPath,
    contents: yield* encodeAgentHomeBinding(updated),
  });
  return { slot: trimmedSlot, directory, binding: updated };
});

export const listAgentHomes = Effect.fn("AgentHomeStore.listAgentHomes")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const discovered = yield* discoverBindingDirs(path.resolve(stateDir));
  const results: ListedAgentHome[] = [];
  for (const entry of discovered) {
    const decoded = yield* Effect.result(
      fs.readFileString(entry.bindingPath).pipe(Effect.flatMap(decodeAgentHomeBinding)),
    );
    if (decoded._tag === "Failure") {
      results.push({
        slot: entry.slot,
        source: entry.source,
        directory: entry.directory,
        error: String(decoded.failure),
      });
      continue;
    }
    const binding = decoded.success;
    const outbox = path.join(entry.directory, binding.id);
    const entries = (yield* fs.exists(outbox))
      ? yield* fs
          .readDirectory(outbox)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
      : [];
    let queuedCount = 0;
    let invalidCount = 0;
    for (const file of entries) {
      if (REPORT_FILENAME_PATTERN.test(file)) queuedCount += 1;
      else if (file.endsWith(".invalid")) invalidCount += 1;
    }
    results.push({
      slot: entry.slot,
      source: entry.source,
      directory: entry.directory,
      binding,
      queuedCount,
      invalidCount,
    });
  }
  return results;
});

export const postAgentHomeReport = Effect.fn("AgentHomeStore.postAgentHomeReport")(
  function* (input: { readonly homeDir: string; readonly channel: string; readonly text: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (!path.isAbsolute(input.homeDir)) {
      return yield* new AgentHomeStoreError({ detail: "P3_HOME_DIR must be an absolute path." });
    }
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new AgentHomeStoreError({ detail: "Report text cannot be empty." });
    }

    const bindingPath = path.join(input.homeDir, BINDING_FILENAME);
    if (!(yield* fs.exists(bindingPath))) {
      return yield* new AgentHomeStoreError({
        detail: `No Agent Home binding found at ${bindingPath}.`,
      });
    }
    const binding = yield* fs.readFileString(bindingPath).pipe(
      Effect.flatMap(decodeAgentHomeBinding),
      Effect.mapError(
        (cause) =>
          new AgentHomeStoreError({ detail: `Binding at ${bindingPath} is invalid.`, cause }),
      ),
    );
    if (!binding.enabled || binding.threadId !== input.channel) {
      return yield* new AgentHomeStoreError({
        detail: "Inactive Agent Home or P3_HOME_CHANNEL does not match the configured binding.",
      });
    }

    const outbox = path.join(input.homeDir, binding.id);
    const outboxInfo = yield* Effect.result(fs.stat(outbox));
    if (outboxInfo._tag === "Failure" || outboxInfo.success.type !== "Directory") {
      return yield* new AgentHomeStoreError({
        detail: `Agent Home outbox directory is missing at ${outbox}.`,
      });
    }

    const messageId = yield* nextReportKey;
    const filePath = path.join(outbox, `${messageId}.json`);
    yield* writeFileStringAtomically({
      filePath,
      contents: yield* encodeAgentHomeReport({ text: trimmedText }),
    });

    return { messageId, binding, filePath };
  },
);
