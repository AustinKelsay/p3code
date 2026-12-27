#!/usr/bin/env node
// Zero-dependency Agent Home mailbox producer reading P3_HOME_DIR, P3_HOME_CHANNEL, and P3_HOME_BINDING.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function fail(message) {
  process.stderr.write(`${JSON.stringify({ success: false, error: message })}\n`);
  process.exit(1);
}

function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = NodeFS.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw new Error("Short write while publishing report");
    }
    offset += written;
  }
}

function syncDirectoryBestEffort(directory) {
  let dirFd = -1;
  try {
    dirFd = NodeFS.openSync(directory, "r");
    NodeFS.fsyncSync(dirFd);
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  } finally {
    if (dirFd !== -1) {
      try {
        NodeFS.closeSync(dirFd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

async function main() {
  const homeDir = (process.env.P3_HOME_DIR || "").trim();
  const channel = (process.env.P3_HOME_CHANNEL || "").trim();
  const expectedBindingId = (process.env.P3_HOME_BINDING || "").trim();
  if (!homeDir || !channel || !expectedBindingId) {
    fail(
      "Set P3_HOME_DIR, P3_HOME_CHANNEL, and P3_HOME_BINDING from `t3 agent bind` before posting.",
    );
  }
  if (!NodePath.isAbsolute(homeDir)) {
    fail("P3_HOME_DIR must be an absolute path.");
  }

  const arg = process.argv[2];
  const rawText =
    arg === undefined || arg === "-" ? await readStdin() : process.argv.slice(2).join(" ");
  const text = rawText.trim();
  if (!text) {
    fail("Report text cannot be empty.");
  }

  let binding;
  try {
    binding = JSON.parse(NodeFS.readFileSync(NodePath.join(homeDir, "binding.json"), "utf8"));
  } catch {
    fail("Could not read binding.json in P3_HOME_DIR.");
  }
  if (!binding?.enabled || binding.threadId !== channel || typeof binding.id !== "string") {
    fail("Inactive Agent Home or P3_HOME_CHANNEL does not match binding.json.");
  }
  if (binding.id !== expectedBindingId) {
    fail(
      "P3_HOME_BINDING does not match the active Agent Home binding. Re-export the variables from `t3 agent bind`.",
    );
  }

  const outbox = NodePath.join(homeDir, binding.id);
  let outboxStat;
  try {
    outboxStat = NodeFS.statSync(outbox);
  } catch {
    fail("Agent Home outbox directory does not exist.");
  }
  if (!outboxStat.isDirectory()) {
    fail("Agent Home outbox path is not a directory.");
  }

  const key = `${(BigInt(Date.now()) * 1_000_000n).toString()}-${NodeCrypto.randomBytes(16).toString("hex")}`;
  const tmpPath = NodePath.join(outbox, `.tmp-${key}.json`);
  const finalPath = NodePath.join(outbox, `${key}.json`);
  const payload = Buffer.from(JSON.stringify({ text }), "utf8");

  let fd = -1;
  try {
    fd = NodeFS.openSync(tmpPath, "wx", 0o600);
    writeAllSync(fd, payload);
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = -1;
    NodeFS.renameSync(tmpPath, finalPath);
    syncDirectoryBestEffort(outbox);
  } catch (err) {
    if (fd !== -1) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    fail(`Failed to queue report: ${err instanceof Error ? err.message : String(err)}`);
  }

  process.stdout.write(
    `${JSON.stringify({ success: true, queued: true, messageId: key, threadId: binding.threadId })}\n`,
  );
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
