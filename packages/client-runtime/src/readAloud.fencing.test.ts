import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import {
  createEnvironmentReadAloud,
  createReadAloudController,
  type ReadAloudFencingContext,
  type RunEnvironmentSpeech,
  type SpeechPlayback,
} from "./readAloud.ts";
import type { PreparedConnection } from "./connection/model.ts";

const envId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadId = ThreadId.make("thread-1");

it("blocks cloud environment read aloud on fenced threads before contacting the environment", async () => {
  const run = vi.fn();
  const connection = vi.fn(() => ({ httpBaseUrl: "http://127.0.0.1:3773" }) as PreparedConnection);
  const envReadAloud = createEnvironmentReadAloud({ connection, run });

  await expect(
    envReadAloud.start(
      "Secret thread reply",
      { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "elevenlabs", environmentId: envId },
      new AbortController().signal,
      undefined,
      { fenced: true, projectId, threadId },
    ),
  ).rejects.toThrow(/Cloud read aloud is blocked on fenced threads/i);

  expect(connection).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("preserves fencing context across toggle, jump, seek, and setSpeed", async () => {
  const seen: Array<ReadAloudFencingContext | undefined> = [];
  let finishCurrent = () => {};
  const controller = createReadAloudController(
    async (_text, _settings, _signal, _from, fencing) => {
      seen.push(fencing);
      const finished = new Promise<void>((resolve) => {
        finishCurrent = resolve;
      });
      const playback: SpeechPlayback = {
        play: async () => {},
        pause: () => {},
        stop: () => finishCurrent(),
        finished,
      };
      return playback;
    },
  );

  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  const fencing: ReadAloudFencingContext = { fenced: true, projectId, threadId };

  const run1 = controller.toggle(
    "m1",
    "First paragraph.\n\nSecond paragraph.",
    settings,
    undefined,
    fencing,
  );
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  expect(seen).toEqual([fencing]);

  const run2 = controller.jump("m1", 18);
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(seen[1]).toEqual(fencing);

  const run3 = controller.setSpeed(1.25);
  await vi.waitFor(() => expect(seen).toHaveLength(3));
  expect(seen[2]).toEqual(fencing);

  controller.stop();
  await Promise.all([run1, run2, run3]);
});

it("allows local environment read aloud on fenced threads", async () => {
  let calls = 0;
  const run: RunEnvironmentSpeech = async () => {
    calls += 1;
    return (
      calls === 1
        ? {
            provider: "local",
            defaultModel: "kokoro",
            models: [],
            wordTimings: "estimated",
          }
        : {
            url: "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok",
            token: "tok",
          }
    ) as never;
  };
  const envReadAloud = createEnvironmentReadAloud({
    connection: () => ({ httpBaseUrl: "http://127.0.0.1:3773" }) as PreparedConnection,
    run,
  });

  const result = await envReadAloud.start(
    "Local speech on a fenced thread",
    { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local", environmentId: envId },
    new AbortController().signal,
    undefined,
    { fenced: true, projectId, threadId },
  );

  expect(result.url).toContain("token=tok");
  expect(calls).toBe(2);
});

it("blocks cloud read aloud on fenced threads at non-default speed before calling bufferedChunkSize", async () => {
  const bufferedChunkSize = vi.fn(async () => 1200);
  const prepare = vi.fn(async (_text, settings, _signal, _from, fencing) => {
    if (settings.provider !== "local" && fencing?.fenced === true) {
      throw new Error("Cloud read aloud is blocked on fenced threads.");
    }
    throw new Error("unexpected");
  });
  const controller = createReadAloudController(prepare, undefined, undefined, {
    bufferedChunkSize,
  });

  await controller.toggle(
    "m-fast",
    "Secret fenced text",
    { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "elevenlabs", speed: 1.5, environmentId: envId },
    undefined,
    { fenced: true, projectId, threadId },
  );

  expect(bufferedChunkSize).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot().error).toMatch(/Cloud read aloud is blocked on fenced threads/i);
});
