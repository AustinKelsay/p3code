#!/usr/bin/env node
// Minimal ACP v1 stdio bridge for OpenClaw (`openclaw agent`).

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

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
  if (config.sessionKey) {
    args.push("--session-key", config.sessionKey);
  } else {
    args.push("--session-id", sessionId);
  }
  args.push(...config.extraArgs, "--message-file", "-");
  return args;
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
    stdio: ["pipe", "pipe", "pipe"],
  });

  const turn = {
    child,
    cancelled: false,
    killTimer: null,
  };
  activeTurns.set(sessionId, turn);

  let stderr = "";
  let settled = false;

  const finish = (cb) => {
    if (settled) return;
    settled = true;
    if (turn.killTimer) clearTimeout(turn.killTimer);
    if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
    cb();
  };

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

  child.on("close", (code, signal) => {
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
  turn.child.kill("SIGTERM");
  turn.killTimer = setTimeout(() => {
    turn.child.kill("SIGKILL");
  }, 2000);
  turn.killTimer.unref();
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
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "openclaw-p3-bridge", version: "0.1.0" },
      });
      return;
    }
    case "authenticate": {
      sendResult(id, {});
      return;
    }
    case "session/new": {
      const sessionId = config.sessionKey || `openclaw-${NodeCrypto.randomUUID()}`;
      const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
      sessions.set(sessionId, { cwd });
      sendResult(id, { sessionId });
      return;
    }
    case "session/load": {
      const sessionId =
        typeof params?.sessionId === "string" && params.sessionId
          ? params.sessionId
          : config.sessionKey || `openclaw-${NodeCrypto.randomUUID()}`;
      const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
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
