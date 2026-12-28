import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  AgentHomeStoreError,
  bindAgentHome,
  disableAgentHome,
  listAgentHomes,
  postAgentHomeReport,
  postBoundAgentReport,
  type ListedAgentHome,
} from "../orchestration-v2/AgentHomeStore.ts";
import { baseDirFlag } from "./config.ts";
import { resolveSettingsPaths } from "./theme.ts";

const envHomeDir = Config.String("P3_HOME_DIR").pipe(Config.option);
const envHomeChannel = Config.String("P3_HOME_CHANNEL").pipe(Config.option);
const envHomeBinding = Config.String("P3_HOME_BINDING").pipe(Config.option);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonPretty = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const mapStoreError = <A, E, R>(effect: Effect.Effect<A, E | AgentHomeStoreError, R>) =>
  effect.pipe(
    Effect.catchIf(Schema.is(AgentHomeStoreError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
  );

const readMessageArgument = Effect.fn("cli.agent.readMessage")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : argument;
  if (text.trim().length === 0) {
    return yield* new AgentHomeStoreError({ detail: "Report text cannot be empty." });
  }
  return text;
});

const formatListedHomes = (homes: ReadonlyArray<ListedAgentHome>) =>
  homes.length === 0
    ? "No Agent Home bindings configured.\n"
    : `${homes
        .map((entry) => {
          if ("error" in entry) {
            return `${entry.slot} (${entry.source})\n  status: invalid (${entry.error})\n  dir: ${entry.directory}`;
          }
          const state = entry.binding.enabled ? "enabled" : "disabled";
          return [
            `${entry.slot} (${entry.source}): ${entry.binding.name}`,
            `  status: ${state}, queued: ${entry.queuedCount}, invalid: ${entry.invalidCount}`,
            `  thread: ${entry.binding.threadId}`,
            `  provider: ${entry.binding.instanceId}`,
            `  dir: ${entry.directory}`,
          ].join("\n");
        })
        .join("\n\n")}\n`;

const agentBindCommand = Command.make("bind", {
  baseDir: baseDirFlag,
  slot: Argument.String("slot").pipe(
    Argument.withDescription("Host-local slot name for this bot (e.g. studio, openclaw)."),
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("Display name shown under Agents in the sidebar."),
  ),
  thread: Flag.String("thread").pipe(Flag.withDescription("Existing dedicated thread ID to bind.")),
  project: Flag.String("project").pipe(
    Flag.withDescription("Project ID currently owning the thread."),
  ),
  chat: Flag.Boolean("chat").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Let the bot read and answer messages here instead of starting provider turns.",
    ),
  ),
  instance: Flag.String("instance").pipe(
    Flag.withDescription("Provider instance ID assigned to the thread."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Bind a host-local Agent Home mailbox to an existing P3 thread."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { stateDir } = yield* resolveSettingsPaths(flags.baseDir);
      const created = yield* bindAgentHome({
        stateDir,
        slot: flags.slot,
        chat: flags.chat,
        name: flags.name,
        threadId: ThreadId.make(flags.thread.trim()),
        projectId: ProjectId.make(flags.project.trim()),
        instanceId: ProviderInstanceId.make(flags.instance.trim()),
      });
      if (flags.json) {
        yield* Console.log(
          yield* encodeJson({
            slot: created.slot,
            directory: created.directory,
            channel: created.binding.threadId,
            binding: created.binding,
            env: {
              P3_HOME_DIR: created.directory,
              P3_HOME_CHANNEL: created.binding.threadId,
              P3_HOME_BINDING: created.binding.id,
            },
          }),
        );
        return;
      }
      yield* Console.log(
        `P3_HOME_DIR=${created.directory}\nP3_HOME_CHANNEL=${created.binding.threadId}\nP3_HOME_BINDING=${created.binding.id}`,
      );
    }).pipe(mapStoreError),
  ),
);

const agentListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List configured Agent Home bindings on this host."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { stateDir } = yield* resolveSettingsPaths(flags.baseDir);
      const homes = yield* listAgentHomes(stateDir);
      yield* Console.log(flags.json ? yield* encodeJsonPretty(homes) : formatListedHomes(homes));
    }).pipe(mapStoreError),
  ),
);

const postReport = Effect.fn("cli.agent.postReport")(function* (
  flags: { readonly binding: Option.Option<string>; readonly baseDir: Option.Option<string> },
  text: string,
) {
  if (Option.isSome(flags.binding)) {
    const { stateDir } = yield* resolveSettingsPaths(flags.baseDir);
    return yield* postBoundAgentReport({
      stateDir,
      bindingId: flags.binding.value.trim(),
      text,
    });
  }
  const homeDir = Option.getOrUndefined(yield* envHomeDir)?.trim();
  const channel = Option.getOrUndefined(yield* envHomeChannel)?.trim();
  const bindingId = Option.getOrUndefined(yield* envHomeBinding)?.trim();
  if (!homeDir || !channel || !bindingId) {
    return yield* new AgentHomeStoreError({
      detail:
        "Set P3_HOME_DIR, P3_HOME_CHANNEL, and P3_HOME_BINDING from `t3 agent bind` before posting.",
    });
  }
  return yield* postAgentHomeReport({ homeDir, channel, bindingId, text });
});

const agentPostCommand = Command.make("post", {
  baseDir: baseDirFlag,
  binding: Flag.String("binding").pipe(
    Flag.withDescription(
      "Post to this active binding on the local host instead of reading P3_HOME_*.",
    ),
    Flag.optional,
  ),
  message: Argument.String("message").pipe(
    Argument.withDescription("Report text to queue, or `-` to read from stdin."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Queue a report with --binding or the P3_HOME_DIR, P3_HOME_CHANNEL and P3_HOME_BINDING environment variables.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const text = yield* readMessageArgument(flags.message);
      const posted = yield* postReport(flags, text);
      if (flags.json) {
        yield* Console.log(
          yield* encodeJson({
            queued: true,
            messageId: posted.messageId,
            threadId: posted.binding.threadId,
          }),
        );
        return;
      }
      yield* Console.log(`Queued report ${posted.messageId}`);
    }).pipe(mapStoreError),
  ),
);

const agentDisableCommand = Command.make("disable", {
  baseDir: baseDirFlag,
  slot: Argument.String("slot").pipe(
    Argument.withDescription(
      'Slot name to disable (or "hermes-home" for a legacy Hermes binding). Optional when --binding is given.',
    ),
    Argument.optional,
  ),
  binding: Flag.String("binding").pipe(
    Flag.withDescription("Expected binding UUID to verify (or locate) before disabling."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Disable an Agent Home binding. History and queued files are kept on disk.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { stateDir } = yield* resolveSettingsPaths(flags.baseDir);
      const disabled = yield* disableAgentHome({
        stateDir,
        slot: Option.getOrUndefined(flags.slot),
        bindingId: Option.getOrUndefined(flags.binding),
      });
      if (flags.json) {
        yield* Console.log(
          yield* encodeJson({
            slot: disabled.slot,
            directory: disabled.directory,
            binding: disabled.binding,
          }),
        );
        return;
      }
      yield* Console.log(
        `Disabled Agent Home "${disabled.slot}" (${disabled.binding.id}). A running P3 server will remove the shortcut automatically; history and outbox files are kept.`,
      );
    }).pipe(mapStoreError),
  ),
);

export const agentCommand = Command.make("agent").pipe(
  Command.withDescription("Bind, list, disable, and post reports to host-local Agent Homes."),
  Command.withSubcommands([
    agentBindCommand,
    agentListCommand,
    agentPostCommand,
    agentDisableCommand,
  ]),
);
