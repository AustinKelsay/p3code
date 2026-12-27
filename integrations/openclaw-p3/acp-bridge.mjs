#!/usr/bin/env node
// Minimal ACP v1 stdio bridge for OpenClaw (`openclaw agent`).

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";

// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone zero-dependency Node bridge outside the workspace runtime
const isPosix = NodeOS.platform() !== "win32";
const GENERATED_SESSION_PATTERN = /^openclaw-[0-9a-f-]{36}$/;

function parseArgs(argv) {
  const config = {
    bin: process.env.OPENCLAW_BIN || "openclaw",
    agent: process.env.OPENCLAW_AGENT || "",
    sessionKey: process.env.OPENCLAW_SESSION_KEY || "",
    extraArgs: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bin" && argv[i + 1]) {
      config.bin = argv[++i];
    } else if (arg === "--agent" && argv[i + 1]) {
      config.agent = argv[++i];
    } else if (arg === "--session-key" && argv[i + 1]) {
      config.sessionKey = argv[++i];
    } else if (arg === "--extra-arg" && argv[i + 1]) {
      config.extraArgs.push(argv[++i]);
    }
  }
  return config;
}

const config = parseArgs(process.argv.slice(2));
const sessions = new Map();
const activeTurns = new Map();

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function sendSessionUpdate(sessionId, update) {
  writeMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  const parts = [];
  for (const block of prompt) {
    if (
      block &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n\n").trim();
}

function buildAgentArgs(sessionId) {
  const args = ["agent"];
  if (config.agent) {
    args.push("--agent", config.agent);
  }
  if (config.sessionKey && sessionId === config.sessionKey) {
    args.push("--session-key", config.sessionKey);
  } else {
    args.push("--session-id", sessionId);
  }
  args.push(...config.extraArgs, "--message-file", "-");
  return args;
}

function signalProcessTree(child, signal) {
  if (typeof child.pid === "number" && isPosix) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child if no process group exists.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already-exited child errors.
  }
}

function destroyChildStreams(child) {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function runPrompt(id, params) {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
  if (!sessionId || !sessions.has(sessionId)) {
    sendError(id, -32602, `Unknown session: ${sessionId}`);
    return;
  }
  if (activeTurns.has(sessionId)) {
    sendError(id, -32000, `Session ${sessionId} already has an active prompt`);
    return;
  }

  const promptText = extractPromptText(params?.prompt);
  if (!promptText) {
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  const cwd = sessions.get(sessionId)?.cwd || process.cwd();
  const child = NodeChildProcess.spawn(config.bin, buildAgentArgs(sessionId), {
    cwd,
    env: process.env,
    detached: isPosix,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  let settled = false;
  let exitOutcome = null;

  const turn = {
    child,
    cancelled: false,
    killTimer: null,
    exitDrainTimer: null,
    settleCancelled: () => {},
  };

  const finish = (cb) => {
    if (settled) return;
    settled = true;
    if (turn.killTimer) clearTimeout(turn.killTimer);
    if (turn.exitDrainTimer) clearTimeout(turn.exitDrainTimer);
    if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
    cb();
  };

  const completeFromExit = (code, signal) => {
    finish(() => {
      if (turn.cancelled) {
        sendResult(id, { stopReason: "cancelled" });
        return;
      }
      if (code === 0) {
        sendResult(id, { stopReason: "end_turn" });
        return;
      }
      const detail = stderr.trim() || (signal ? `terminated by ${signal}` : `exit code ${code}`);
      sendError(id, -32000, `OpenClaw exited with an error: ${detail}`);
    });
  };

  turn.settleCancelled = () => {
    destroyChildStreams(child);
    finish(() => {
      sendResult(id, { stopReason: "cancelled" });
    });
  };

  activeTurns.set(sessionId, turn);

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (turn.cancelled || !chunk) return;
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: chunk },
    });
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 8192) stderr = stderr.slice(-8192);
  });

  child.on("error", (err) => {
    finish(() => {
      if (turn.cancelled) {
        sendResult(id, { stopReason: "cancelled" });
      } else {
        sendError(id, -32000, `Failed to start ${config.bin}: ${err.message}`);
      }
    });
  });

  child.on("exit", (code, signal) => {
    exitOutcome = { code, signal };
    if (turn.cancelled) {
      turn.settleCancelled();
      return;
    }
    // Bound pipe drain after the direct child exits so a grandchild holding stdio cannot hang turns.
    turn.exitDrainTimer = setTimeout(() => {
      destroyChildStreams(child);
      completeFromExit(code, signal);
    }, 250);
    turn.exitDrainTimer.unref();
  });

  child.on("close", (code, signal) => {
    const finalCode = exitOutcome ? exitOutcome.code : code;
    const finalSignal = exitOutcome ? exitOutcome.signal : signal;
    completeFromExit(finalCode, finalSignal);
  });

  child.stdin.on("error", () => {
    // Ignore EPIPE when child exits before reading stdin.
  });
  child.stdin.end(promptText);
}

function cancelTurn(sessionId) {
  const turn = activeTurns.get(sessionId);
  if (!turn || turn.cancelled) return;
  turn.cancelled = true;
  signalProcessTree(turn.child, "SIGTERM");
  turn.killTimer = setTimeout(() => {
    signalProcessTree(turn.child, "SIGKILL");
    turn.settleCancelled();
  }, 1500);
  turn.killTimer.unref();
}

function canResumeSessionId(sessionId) {
  if (sessions.has(sessionId)) return true;
  if (config.sessionKey) return sessionId === config.sessionKey;
  return GENERATED_SESSION_PATTERN.test(sessionId);
}

function handleMessage(message) {
  if (!message || typeof message !== "object" || typeof message.method !== "string") return;
  const { id, method, params } = message;

  if (method === "session/cancel") {
    if (typeof params?.sessionId === "string") cancelTurn(params.sessionId);
    return;
  }

  if (id === undefined) return;

  switch (method) {
    case "initialize": {
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        agentInfo: { name: "openclaw-p3-bridge", version: "0.2.0" },
      });
      return;
    }
    case "authenticate": {
      sendResult(id, {});
      return;
    }
    case "session/new": {
      if (config.sessionKey && sessions.has(config.sessionKey)) {
        sendError(
          id,
          -32000,
          `Fixed --session-key "${config.sessionKey}" is already bound to an active session. Omit --session-key to isolate multiple P3 threads.`,
        );
        return;
      }
      const sessionId = config.sessionKey || `openclaw-${NodeCrypto.randomUUID()}`;
      const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
      sessions.set(sessionId, { cwd });
      sendResult(id, { sessionId });
      return;
    }
    case "session/resume": {
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      if (!sessionId || !canResumeSessionId(sessionId)) {
        sendError(id, -32602, `Cannot resume unknown session: ${sessionId}`);
        return;
      }
      const cwd =
        typeof params?.cwd === "string" && params.cwd
          ? params.cwd
          : sessions.get(sessionId)?.cwd || process.cwd();
      sessions.set(sessionId, { cwd });
      sendResult(id, {});
      return;
    }
    case "session/prompt": {
      runPrompt(id, params);
      return;
    }
    default: {
      sendError(id, -32601, `Method not supported: ${method}`);
    }
  }
}

const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`openclaw-p3-bridge: ignored malformed JSON line: ${err.message}\n`);
    return;
  }
  handleMessage(parsed);
});

rl.on("close", () => {
  for (const sessionId of activeTurns.keys()) {
    cancelTurn(sessionId);
  }
});
