#!/usr/bin/env node
// Minimal ACP v1 stdio bridge for OpenClaw (`openclaw agent`).

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone zero-dependency Node bridge outside the workspace runtime
const isPosix = NodeOS.platform() !== "win32";
const GENERATED_SESSION_PATTERN =
  /^openclaw-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EPHEMERAL_CLIENT_NAMES = new Set([
  "t3-code-provider-test",
  "t3-code-provider-auth",
  "t3-code-session-manager",
]);
const POSIX_GATE_SCRIPT = 'IFS= read -r go <&3 && [ "$go" = "GO" ] && exec 3<&- && exec "$@"';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 25;
const LOCK_MAX_ATTEMPTS = 120;
const OWNER_FILE_PREFIX = "owner-";
const DEFAULT_CANCEL_GRACE_MS = 1500;
const GROUP_POLL_MS = 25;
const LEASE_RELEASE_RETRY_MS = 100;
const LEASE_RELEASE_MAX_RETRIES = 30;

function createNullMap() {
  return Object.create(null);
}

function defaultStateFile() {
  const openClawDir =
    (process.env.OPENCLAW_STATE_DIR || "").trim() || NodePath.join(NodeOS.homedir(), ".openclaw");
  return NodePath.join(openClawDir, "p3-acp-sessions.json");
}

function isCanonicalSelector(rawKey) {
  const lower = rawKey.trim().toLowerCase();
  if (lower === "global") return true;
  if (!lower.startsWith("agent:")) return false;
  const parts = lower.split(":");
  const agentPart = (parts[1] || "").trim();
  const restPart = parts.slice(2).join(":").trim();
  return parts.length >= 3 && agentPart.length > 0 && restPart.length > 0;
}

function selectorTail(canonicalKey) {
  if (!canonicalKey.startsWith("agent:")) return null;
  const parts = canonicalKey.split(":");
  return parts.length >= 3 ? parts.slice(2).join(":") : null;
}

// Preserve OpenClaw's distinct "global" and explicit "agent:<id>:<key>" selectors; bare keys
// require an explicit --agent so implicit gateway defaults are never guessed.
function canonicalizeSessionKey(agent, rawKey) {
  const trimmed = (rawKey || "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "global") return "global";
  if (lower.startsWith("agent:")) {
    if (!isCanonicalSelector(lower)) {
      throw new Error(
        `Invalid OpenClaw --session-key "${trimmed}". Expected "agent:<agentId>:<key>" or "global".`,
      );
    }
    return lower;
  }
  const explicitAgent = (agent || "").trim().toLowerCase();
  if (!explicitAgent) {
    throw new Error(
      `Bare --session-key "${trimmed}" requires --agent <id>, or pass a fully scoped key like "agent:<agentId>:${trimmed}" (or "global").`,
    );
  }
  return `agent:${explicitAgent}:${lower}`;
}

function parseArgs(argv) {
  const envGrace = Number(process.env.OPENCLAW_CANCEL_GRACE_MS);
  const config = {
    bin: process.env.OPENCLAW_BIN || "openclaw",
    agent: process.env.OPENCLAW_AGENT || "",
    sessionKey: process.env.OPENCLAW_SESSION_KEY || "",
    stateFile: (process.env.OPENCLAW_P3_STATE_FILE || "").trim() || defaultStateFile(),
    cancelGraceMs: Number.isFinite(envGrace) && envGrace >= 50 ? envGrace : DEFAULT_CANCEL_GRACE_MS,
    extraArgs: [],
    canonicalSessionKey: "",
    configError: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bin" && argv[i + 1]) {
      config.bin = argv[++i];
    } else if (arg === "--agent" && argv[i + 1]) {
      config.agent = argv[++i];
    } else if (arg === "--session-key" && argv[i + 1]) {
      config.sessionKey = argv[++i];
    } else if (arg === "--state-file" && argv[i + 1]) {
      config.stateFile = argv[++i];
    } else if (arg === "--cancel-grace-ms" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 50) config.cancelGraceMs = parsed;
    } else if (arg === "--extra-arg" && argv[i + 1]) {
      config.extraArgs.push(argv[++i]);
    }
  }
  try {
    config.canonicalSessionKey = canonicalizeSessionKey(config.agent, config.sessionKey);
  } catch (err) {
    config.configError = err instanceof Error ? err.message : String(err);
  }
  return config;
}

const config = parseArgs(process.argv.slice(2));
const sessions = new Map();
const activeTurns = new Map();
const pendingDeletes = new Map();
const pendingGroupCleanups = new Set();
let isEphemeralClient = false;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Treat only confirmed ESRCH as dead; EPERM, EACCES, or other errors keep the lock intact.
    return err?.code !== "ESRCH";
  }
}

function isProcessGroupAlive(pid) {
  if (typeof pid !== "number" || !isPosix) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function isLeaseAlive(entry) {
  const workerAlive =
    typeof entry.childPid === "number" &&
    (isPosix ? isProcessGroupAlive(entry.childPid) : isProcessAlive(entry.childPid));
  if (workerAlive) return true;
  if (entry.pid === process.pid) {
    const turn = activeTurns.get(entry.sessionId);
    return turn !== undefined && turn.leaseId === entry.leaseId;
  }
  return isProcessAlive(entry.pid);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = NodeFS.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("Short write while updating ACP session registry");
    offset += written;
  }
}

function writeFileAtomicallySync(filePath, contents) {
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = NodePath.join(
    dir,
    `.${NodePath.basename(filePath)}.tmp-${NodeCrypto.randomUUID()}`,
  );
  let fd = -1;
  try {
    fd = NodeFS.openSync(tmpPath, "wx", 0o600);
    writeAllSync(fd, Buffer.from(contents, "utf8"));
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = -1;
    NodeFS.renameSync(tmpPath, filePath);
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
    throw err;
  }
}

function withStateLockSync(stateFile, fn) {
  const dir = NodePath.dirname(stateFile);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockDir = `${stateFile}.lock`;
  const token = NodeCrypto.randomUUID();
  const ownerFileName = `${OWNER_FILE_PREFIX}${token}`;
  const tmpLockDir = `${lockDir}.tmp-${token}`;
  const tmpOwnerPath = NodePath.join(tmpLockDir, ownerFileName);

  NodeFS.mkdirSync(tmpLockDir, { mode: 0o700 });
  NodeFS.writeFileSync(
    tmpOwnerPath,
    JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }),
    { mode: 0o600 },
  );

  let acquired = false;
  try {
    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
      try {
        NodeFS.renameSync(tmpLockDir, lockDir);
        // Keep the published owner marker immutable so contenders never read a truncated file.
        acquired = true;
        break;
      } catch {
        // Lock directory already exists and is non-empty; inspect stale owners.
      }

      let entries;
      try {
        entries = NodeFS.readdirSync(lockDir);
      } catch {
        continue;
      }

      const now = Date.now();
      if (entries.length === 0) {
        try {
          const stat = NodeFS.statSync(lockDir);
          if (now - stat.mtimeMs > LOCK_STALE_MS) NodeFS.rmdirSync(lockDir);
        } catch {
          // Ignore race with another acquirer.
        }
        continue;
      }

      let reclaimed = false;
      for (const entry of entries) {
        const entryPath = NodePath.join(lockDir, entry);
        let isStale = false;
        try {
          if (entry.startsWith(OWNER_FILE_PREFIX)) {
            const parsed = JSON.parse(NodeFS.readFileSync(entryPath, "utf8"));
            if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              // Never reclaim a lock while its owning OS process is alive or indeterminate.
              isStale = !isProcessAlive(parsed.pid);
            } else {
              isStale =
                typeof parsed?.acquiredAt === "number" && now - parsed.acquiredAt > LOCK_STALE_MS;
            }
          } else {
            isStale = now - NodeFS.statSync(entryPath).mtimeMs > LOCK_STALE_MS;
          }
        } catch {
          try {
            isStale = now - NodeFS.statSync(entryPath).mtimeMs > LOCK_STALE_MS;
          } catch {
            isStale = false;
          }
        }
        if (!isStale) continue;
        try {
          NodeFS.unlinkSync(entryPath);
          reclaimed = true;
          try {
            NodeFS.rmdirSync(lockDir);
          } catch {
            // Non-empty directory belongs to another owner.
          }
        } catch {
          // Another contender already unlinked this stale marker.
        }
      }
      if (!reclaimed) sleepSync(LOCK_WAIT_MS);
    }

    if (!acquired) {
      throw new Error(`Timed out waiting for OpenClaw ACP state lock at ${lockDir}`);
    }
    return fn();
  } finally {
    if (acquired) {
      try {
        NodeFS.unlinkSync(NodePath.join(lockDir, ownerFileName));
        try {
          NodeFS.rmdirSync(lockDir);
        } catch {
          // Another owner already replaced the empty lock directory.
        }
      } catch {
        // Our owner marker was already reclaimed; leave the current owner's lock intact.
      }
    } else {
      try {
        NodeFS.rmSync(tmpLockDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

// Keep unresolved legacy bare keys intact instead of guessing which agent owned them;
// canonicalize only already-scoped selectors (`global`, `agent:<id>:<key>`).
function storedKeyNormalized(rawKey) {
  const trimmed = rawKey.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "global") return "global";
  if (lower.startsWith("agent:")) {
    if (!isCanonicalSelector(lower)) {
      throw new Error(`Invalid stored fixed key "${rawKey}" in OpenClaw ACP registry.`);
    }
    return lower;
  }
  return lower;
}

function readRegistrySync(stateFile) {
  let raw;
  try {
    raw = NodeFS.readFileSync(stateFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        version: 1,
        sessions: createNullMap(),
        fixedKeys: createNullMap(),
        activePrompts: createNullMap(),
        onDiskActivePrompts: createNullMap(),
      };
    }
    throw new Error(
      `Could not read OpenClaw ACP session registry at ${stateFile}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `OpenClaw ACP session registry at ${stateFile} contains invalid JSON; refusing to reset ownership.`,
      { cause: err },
    );
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== 1 ||
    !isPlainObject(parsed.sessions) ||
    !isPlainObject(parsed.fixedKeys) ||
    (parsed.activePrompts !== undefined && !isPlainObject(parsed.activePrompts))
  ) {
    throw new Error(
      `OpenClaw ACP session registry at ${stateFile} has an invalid schema; refusing to reset ownership.`,
    );
  }

  const normalizedSessions = createNullMap();
  for (const [sessionId, record] of Object.entries(parsed.sessions)) {
    if (!GENERATED_SESSION_PATTERN.test(sessionId) || !isPlainObject(record)) {
      throw new Error(
        `Invalid session record "${sessionId}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    if (
      typeof record.cwd !== "string" ||
      record.cwd.length === 0 ||
      typeof record.createdAt !== "number" ||
      !Number.isFinite(record.createdAt)
    ) {
      throw new Error(
        `Malformed metadata for session "${sessionId}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    let fixedKey = null;
    if (record.fixedKey !== null && record.fixedKey !== undefined) {
      if (typeof record.fixedKey !== "string" || record.fixedKey.trim().length === 0) {
        throw new Error(
          `Invalid fixedKey for session "${sessionId}" in OpenClaw ACP registry at ${stateFile}.`,
        );
      }
      fixedKey = storedKeyNormalized(record.fixedKey);
    }
    normalizedSessions[sessionId] = {
      cwd: record.cwd,
      createdAt: record.createdAt,
      fixedKey,
    };
  }

  const normalizedFixedKeys = createNullMap();
  for (const [rawKey, ownerId] of Object.entries(parsed.fixedKeys)) {
    if (
      rawKey.trim().length === 0 ||
      typeof ownerId !== "string" ||
      !GENERATED_SESSION_PATTERN.test(ownerId)
    ) {
      throw new Error(
        `Invalid fixed-key claim "${rawKey}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    const storedKey = storedKeyNormalized(rawKey);
    if (
      Object.hasOwn(normalizedFixedKeys, storedKey) &&
      normalizedFixedKeys[storedKey] !== ownerId
    ) {
      throw new Error(
        `Conflicting owners for fixed key "${storedKey}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    const ownerSession = Object.hasOwn(normalizedSessions, ownerId)
      ? normalizedSessions[ownerId]
      : undefined;
    if (!ownerSession || ownerSession.fixedKey !== storedKey) {
      throw new Error(
        `Inconsistent fixed-key ownership for "${storedKey}" -> "${ownerId}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    normalizedFixedKeys[storedKey] = ownerId;
  }

  for (const [sessionId, record] of Object.entries(normalizedSessions)) {
    if (record.fixedKey !== null && normalizedFixedKeys[record.fixedKey] !== sessionId) {
      throw new Error(
        `Session "${sessionId}" claims fixed key "${record.fixedKey}" without a matching fixedKeys entry in ${stateFile}.`,
      );
    }
  }

  const onDiskActivePrompts = createNullMap();
  for (const [rawLeaseKey, entry] of Object.entries(parsed.activePrompts || {})) {
    if (
      rawLeaseKey.trim().length === 0 ||
      !isPlainObject(entry) ||
      typeof entry.sessionId !== "string" ||
      !GENERATED_SESSION_PATTERN.test(entry.sessionId) ||
      (entry.leaseId !== undefined &&
        entry.leaseId !== null &&
        (typeof entry.leaseId !== "string" || !UUID_V4_PATTERN.test(entry.leaseId))) ||
      typeof entry.pid !== "number" ||
      !Number.isInteger(entry.pid) ||
      entry.pid <= 0 ||
      (entry.childPid !== undefined &&
        entry.childPid !== null &&
        (typeof entry.childPid !== "number" ||
          !Number.isInteger(entry.childPid) ||
          entry.childPid <= 0)) ||
      typeof entry.startedAt !== "number" ||
      !Number.isFinite(entry.startedAt) ||
      entry.startedAt <= 0
    ) {
      throw new Error(
        `Invalid active prompt entry for "${rawLeaseKey}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    const leaseKey = GENERATED_SESSION_PATTERN.test(rawLeaseKey)
      ? rawLeaseKey
      : storedKeyNormalized(rawLeaseKey);
    const ownerSession = Object.hasOwn(normalizedSessions, entry.sessionId)
      ? normalizedSessions[entry.sessionId]
      : undefined;
    if (!ownerSession) {
      throw new Error(
        `Active prompt lease "${leaseKey}" references nonexistent session "${entry.sessionId}" in ${stateFile}.`,
      );
    }
    const expectedLeaseKey = ownerSession.fixedKey ?? entry.sessionId;
    if (expectedLeaseKey !== leaseKey) {
      throw new Error(
        `Active prompt lease "${leaseKey}" does not match session "${entry.sessionId}" (expected "${expectedLeaseKey}") in ${stateFile}.`,
      );
    }
    if (Object.hasOwn(onDiskActivePrompts, leaseKey)) {
      throw new Error(
        `Duplicate active prompt lease for "${leaseKey}" in OpenClaw ACP registry at ${stateFile}.`,
      );
    }
    onDiskActivePrompts[leaseKey] = {
      ...(typeof entry.leaseId === "string" ? { leaseId: entry.leaseId } : {}),
      sessionId: entry.sessionId,
      pid: entry.pid,
      childPid: entry.childPid ?? null,
      startedAt: entry.startedAt,
    };
  }

  const activePrompts = createNullMap();
  for (const [leaseKey, entry] of Object.entries(onDiskActivePrompts)) {
    if (isLeaseAlive(entry)) {
      activePrompts[leaseKey] = entry;
    }
  }

  return {
    version: 1,
    sessions: normalizedSessions,
    fixedKeys: normalizedFixedKeys,
    activePrompts,
    onDiskActivePrompts,
  };
}

function serializeRegistry(registry) {
  return JSON.stringify(
    {
      version: 1,
      sessions: registry.sessions,
      fixedKeys: registry.fixedKeys,
      activePrompts: registry.activePrompts,
    },
    null,
    2,
  );
}

function createPersistentSession(cwd) {
  if (config.configError) {
    return { ok: false, error: config.configError };
  }
  return withStateLockSync(config.stateFile, () => {
    const registry = readRegistrySync(config.stateFile);
    if (config.canonicalSessionKey) {
      if (Object.hasOwn(registry.fixedKeys, config.canonicalSessionKey)) {
        const existingOwner = registry.fixedKeys[config.canonicalSessionKey];
        return {
          ok: false,
          error: `Fixed --session-key "${config.canonicalSessionKey}" is already bound to session "${existingOwner}". Omit --session-key to isolate multiple P3 threads.`,
        };
      }
      // Block conflicting allocation if an unresolved legacy bare key has the same trailing name.
      const tail = selectorTail(config.canonicalSessionKey);
      if (
        tail &&
        tail !== "global" &&
        !isCanonicalSelector(tail) &&
        Object.hasOwn(registry.fixedKeys, tail)
      ) {
        return {
          ok: false,
          error: `Unresolved legacy bare key "${tail}" already owns session "${registry.fixedKeys[tail]}". Resume or delete it before allocating "${config.canonicalSessionKey}".`,
        };
      }
    }
    const sessionId = `openclaw-${NodeCrypto.randomUUID()}`;
    const record = {
      cwd,
      createdAt: Date.now(),
      fixedKey: config.canonicalSessionKey || null,
    };
    registry.sessions[sessionId] = record;
    if (config.canonicalSessionKey) {
      registry.fixedKeys[config.canonicalSessionKey] = sessionId;
    }
    writeFileAtomicallySync(config.stateFile, serializeRegistry(registry));
    return { ok: true, sessionId, record };
  });
}

function resumePersistentSession(sessionId, requestedCwd) {
  if (config.configError) {
    return { ok: false, error: config.configError };
  }
  if (!GENERATED_SESSION_PATTERN.test(sessionId)) {
    return { ok: false, error: `Session not found: ${sessionId}` };
  }
  return withStateLockSync(config.stateFile, () => {
    const registry = readRegistrySync(config.stateFile);
    const existing = Object.hasOwn(registry.sessions, sessionId)
      ? registry.sessions[sessionId]
      : undefined;
    if (!existing) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }
    let effectiveRecord = existing;
    let migrated = false;
    if (config.canonicalSessionKey) {
      const exactMatch =
        existing.fixedKey === config.canonicalSessionKey &&
        registry.fixedKeys[config.canonicalSessionKey] === sessionId;
      const tail = selectorTail(config.canonicalSessionKey);
      const legacyBareMatch =
        !exactMatch &&
        existing.fixedKey !== null &&
        existing.fixedKey !== "global" &&
        !isCanonicalSelector(existing.fixedKey) &&
        tail !== null &&
        existing.fixedKey === tail &&
        registry.fixedKeys[tail] === sessionId &&
        !Object.hasOwn(registry.fixedKeys, config.canonicalSessionKey);
      if (!exactMatch && !legacyBareMatch) {
        return {
          ok: false,
          error: `Session "${sessionId}" does not own fixed --session-key "${config.canonicalSessionKey}".`,
        };
      }
      if (legacyBareMatch) {
        // Explicit resume by the owning session ID migrates its legacy bare key safely.
        delete registry.fixedKeys[existing.fixedKey];
        registry.fixedKeys[config.canonicalSessionKey] = sessionId;
        if (Object.hasOwn(registry.activePrompts, existing.fixedKey)) {
          registry.activePrompts[config.canonicalSessionKey] =
            registry.activePrompts[existing.fixedKey];
          delete registry.activePrompts[existing.fixedKey];
        }
        effectiveRecord = { ...existing, fixedKey: config.canonicalSessionKey };
        migrated = true;
      }
    } else if (existing.fixedKey !== null) {
      return {
        ok: false,
        error: `Session "${sessionId}" requires --session-key "${existing.fixedKey}".`,
      };
    }
    const cwd = requestedCwd || effectiveRecord.cwd || process.cwd();
    const record = { ...effectiveRecord, cwd };
    if (cwd !== existing.cwd || migrated) {
      registry.sessions[sessionId] = record;
      writeFileAtomicallySync(config.stateFile, serializeRegistry(registry));
    }
    return { ok: true, record };
  });
}

// On POSIX, spawn behind a 1-line fd-3 pre-exec gate so the target OpenClaw binary never starts
// until childPid has been durably published to the registry; a bridge SIGKILL before publish
// closes fd 3 with EOF and exits the gate without launching OpenClaw.
function spawnWorkerProcess(sessionId, session, gated) {
  const args = buildAgentArgs(sessionId, session);
  const cwd = session.cwd || process.cwd();
  if (isPosix && gated) {
    const child = NodeChildProcess.spawn(
      "/bin/sh",
      ["-c", POSIX_GATE_SCRIPT, "_", config.bin, ...args],
      {
        cwd,
        env: process.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    const gateStream = child.stdio[3];
    gateStream?.on("error", () => {
      // Ignore EPIPE if gate exits before receiving GO.
    });
    return {
      child,
      releaseGate: () => gateStream?.end("GO\n"),
      abortGate: () => gateStream?.destroy(),
    };
  }
  const child = NodeChildProcess.spawn(config.bin, args, {
    cwd,
    env: process.env,
    detached: isPosix,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { child, releaseGate: () => {}, abortGate: () => {} };
}

function acquirePersistentPromptAndSpawn(sessionId, cachedSession, promptText) {
  const configuredFixedKey = config.canonicalSessionKey || null;
  if (cachedSession.ephemeral) {
    if (!promptText) {
      return { ok: true, session: cachedSession, child: null, leaseKey: null, leaseId: null };
    }
    const spawned = spawnWorkerProcess(sessionId, cachedSession, false);
    return {
      ok: true,
      session: cachedSession,
      child: spawned.child,
      leaseKey: null,
      leaseId: null,
    };
  }
  return withStateLockSync(config.stateFile, () => {
    const registry = readRegistrySync(config.stateFile);
    const existing = Object.hasOwn(registry.sessions, sessionId)
      ? registry.sessions[sessionId]
      : undefined;
    if (!existing) {
      return {
        ok: false,
        code: -32602,
        error: `Session "${sessionId}" has been deleted and can no longer be prompted.`,
      };
    }
    if (existing.fixedKey !== cachedSession.fixedKey || existing.fixedKey !== configuredFixedKey) {
      return {
        ok: false,
        code: -32602,
        error: `Session "${sessionId}" ownership changed and no longer matches this bridge configuration.`,
      };
    }
    if (existing.fixedKey !== null && registry.fixedKeys[existing.fixedKey] !== sessionId) {
      return {
        ok: false,
        code: -32602,
        error: `Session "${sessionId}" no longer owns fixed --session-key "${existing.fixedKey}".`,
      };
    }
    const leaseKey = existing.fixedKey ?? sessionId;
    const active = Object.hasOwn(registry.activePrompts, leaseKey)
      ? registry.activePrompts[leaseKey]
      : undefined;
    if (active && isLeaseAlive(active)) {
      return {
        ok: false,
        code: -32000,
        error: `Session target "${leaseKey}" already has an active prompt.`,
      };
    }
    const session = { ...existing, cwd: cachedSession.cwd || existing.cwd };
    if (!promptText) {
      return { ok: true, session, child: null, leaseKey: null, leaseId: null };
    }

    const leaseId = NodeCrypto.randomUUID();
    const spawned = spawnWorkerProcess(sessionId, session, true);
    const childPid = typeof spawned.child.pid === "number" ? spawned.child.pid : null;
    try {
      registry.activePrompts[leaseKey] = {
        leaseId,
        sessionId,
        pid: process.pid,
        childPid,
        startedAt: Date.now(),
      };
      writeFileAtomicallySync(config.stateFile, serializeRegistry(registry));
      spawned.releaseGate();
    } catch (err) {
      spawned.abortGate();
      signalProcessTree(spawned.child, childPid, "SIGKILL");
      throw err;
    }
    return { ok: true, session, child: spawned.child, leaseKey, leaseId };
  });
}

function tryReleasePersistentPromptLease(leaseKey, leaseId) {
  if (!leaseKey || !leaseId) return true;
  try {
    withStateLockSync(config.stateFile, () => {
      const registry = readRegistrySync(config.stateFile);
      // Inspect on-disk leases (before in-memory pruning) so completed turns always flush removal.
      const diskEntry = Object.hasOwn(registry.onDiskActivePrompts, leaseKey)
        ? registry.onDiskActivePrompts[leaseKey]
        : undefined;
      if (!diskEntry || diskEntry.leaseId !== leaseId) {
        return;
      }
      delete registry.activePrompts[leaseKey];
      writeFileAtomicallySync(config.stateFile, serializeRegistry(registry));
    });
    return true;
  } catch {
    return false;
  }
}

function releasePersistentPromptLeaseRetryable(leaseKey, leaseId, state) {
  if (!leaseKey || !leaseId || state.released) return;
  if (tryReleasePersistentPromptLease(leaseKey, leaseId)) {
    state.released = true;
    return;
  }
  let attempts = 0;
  const retry = () => {
    if (state.released) return;
    attempts += 1;
    if (tryReleasePersistentPromptLease(leaseKey, leaseId)) {
      state.released = true;
      return;
    }
    if (attempts < LEASE_RELEASE_MAX_RETRIES) {
      const timer = setTimeout(retry, LEASE_RELEASE_RETRY_MS);
      timer.unref();
    }
  };
  const timer = setTimeout(retry, LEASE_RELEASE_RETRY_MS);
  timer.unref();
}

function deletePersistentSession(sessionId) {
  return withStateLockSync(config.stateFile, () => {
    const registry = readRegistrySync(config.stateFile);
    const existing = Object.hasOwn(registry.sessions, sessionId)
      ? registry.sessions[sessionId]
      : undefined;
    if (!existing) return { ok: true };
    const leaseKey = existing.fixedKey ?? sessionId;
    const active = Object.hasOwn(registry.activePrompts, leaseKey)
      ? registry.activePrompts[leaseKey]
      : undefined;
    if (active && active.sessionId === sessionId && isLeaseAlive(active)) {
      return {
        ok: false,
        error: `Cannot delete session "${sessionId}" while a prompt is active.`,
      };
    }
    delete registry.activePrompts[leaseKey];
    if (existing.fixedKey !== null && registry.fixedKeys[existing.fixedKey] === sessionId) {
      delete registry.fixedKeys[existing.fixedKey];
    }
    delete registry.sessions[sessionId];
    writeFileAtomicallySync(config.stateFile, serializeRegistry(registry));
    return { ok: true };
  });
}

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

function buildAgentArgs(sessionId, session) {
  const args = ["agent"];
  if (config.agent) {
    args.push("--agent", config.agent);
  }
  if (session?.fixedKey) {
    args.push("--session-key", session.fixedKey);
  } else {
    args.push("--session-id", sessionId);
  }
  args.push(...config.extraArgs, "--message-file", "-");
  return args;
}

function signalProcessTree(child, pid, signal) {
  if (typeof pid === "number" && isPosix) {
    try {
      process.kill(-pid, signal);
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

// Keep process-group cleanup independent of ACP turn settlement so a descendant that ignores
// SIGTERM or retains/detaches stdio still receives SIGKILL after the grace window.
function enforceGroupTermination(child, pid, graceMs, onGroupDead) {
  if (typeof pid !== "number") {
    onGroupDead?.();
    return;
  }
  const groupFinished = () =>
    (child.exitCode !== null || child.signalCode !== null) &&
    (!isPosix || !isProcessGroupAlive(pid));
  if (groupFinished()) {
    onGroupDead?.();
    return;
  }
  pendingGroupCleanups.add(pid);
  const deadline = Date.now() + graceMs;
  const timer = setInterval(() => {
    if (groupFinished()) {
      clearInterval(timer);
      pendingGroupCleanups.delete(pid);
      onGroupDead?.();
      return;
    }
    if (Date.now() >= deadline) {
      signalProcessTree(child, pid, "SIGKILL");
      if (groupFinished()) {
        clearInterval(timer);
        pendingGroupCleanups.delete(pid);
        onGroupDead?.();
      }
    }
  }, GROUP_POLL_MS);
}

function destroyChildStreams(child) {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function runPrompt(id, params) {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
  if (sessionId && pendingDeletes.has(sessionId)) {
    sendError(id, -32602, `Session "${sessionId}" is being deleted.`);
    return;
  }
  const cachedSession = sessionId ? sessions.get(sessionId) : undefined;
  if (!sessionId || !cachedSession) {
    sendError(id, -32602, `Unknown session: ${sessionId}`);
    return;
  }
  if (activeTurns.has(sessionId)) {
    sendError(id, -32000, `Session ${sessionId} already has an active prompt`);
    return;
  }

  const promptText = extractPromptText(params?.prompt);
  let acquired;
  try {
    acquired = acquirePersistentPromptAndSpawn(sessionId, cachedSession, promptText);
    if (!acquired.ok) {
      if (acquired.code === -32602) sessions.delete(sessionId);
      sendError(id, acquired.code || -32000, acquired.error);
      return;
    }
    sessions.set(sessionId, acquired.session);
  } catch (err) {
    sendError(
      id,
      -32000,
      `Failed to verify OpenClaw session ownership: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  if (!acquired.child) {
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  const child = acquired.child;
  const childPid = child.pid;
  const leaseKey = acquired.leaseKey;
  const leaseId = acquired.leaseId;
  const leaseState = { released: false };

  let resolveGroupDead;
  const whenGroupDead = new Promise((resolve) => {
    resolveGroupDead = resolve;
  });

  let stderr = "";
  let settled = false;
  let exitOutcome = null;

  const markGroupDeadAndReleaseLease = () => {
    releasePersistentPromptLeaseRetryable(leaseKey, leaseId, leaseState);
    resolveGroupDead();
  };

  const turn = {
    child,
    childPid,
    leaseKey,
    leaseId,
    leaseState,
    whenGroupDead,
    cancelled: false,
    groupCleanupStarted: false,
    cancelSettleTimer: null,
    exitDrainTimer: null,
    markGroupDeadAndReleaseLease,
    settleCancelled: () => {},
  };

  const cleanupLingeringGroup = () => {
    if (turn.groupCleanupStarted) return;
    if (!isProcessGroupAlive(childPid)) {
      markGroupDeadAndReleaseLease();
      return;
    }
    turn.groupCleanupStarted = true;
    signalProcessTree(child, childPid, "SIGTERM");
    enforceGroupTermination(child, childPid, config.cancelGraceMs, markGroupDeadAndReleaseLease);
  };

  const finish = (cb) => {
    if (settled) return;
    settled = true;
    if (turn.cancelSettleTimer) clearTimeout(turn.cancelSettleTimer);
    if (turn.exitDrainTimer) clearTimeout(turn.exitDrainTimer);
    if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
    if (!turn.groupCleanupStarted) {
      markGroupDeadAndReleaseLease();
    }
    cb();
  };

  const completeFromExit = (code, signal) => {
    if (!turn.cancelled) {
      cleanupLingeringGroup();
    }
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
    markGroupDeadAndReleaseLease();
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
    // Bound pipe drain after the direct child exits and terminate lingering descendants.
    turn.exitDrainTimer = setTimeout(() => {
      destroyChildStreams(child);
      cleanupLingeringGroup();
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

function cancelTurn(sessionId, immediateKill = false) {
  const turn = activeTurns.get(sessionId);
  if (!turn) return null;
  if (turn.cancelled) {
    if (immediateKill) signalProcessTree(turn.child, turn.childPid, "SIGKILL");
    return turn;
  }
  turn.cancelled = true;
  turn.groupCleanupStarted = true;
  if (immediateKill) {
    signalProcessTree(turn.child, turn.childPid, "SIGKILL");
    enforceGroupTermination(turn.child, turn.childPid, 0, turn.markGroupDeadAndReleaseLease);
    turn.settleCancelled();
    return turn;
  }
  signalProcessTree(turn.child, turn.childPid, "SIGTERM");
  enforceGroupTermination(
    turn.child,
    turn.childPid,
    config.cancelGraceMs,
    turn.markGroupDeadAndReleaseLease,
  );
  turn.cancelSettleTimer = setTimeout(() => {
    turn.settleCancelled();
  }, config.cancelGraceMs);
  turn.cancelSettleTimer.unref();
  return turn;
}

async function handleDeleteSession(id, params) {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
  if (sessionId && pendingDeletes.has(sessionId)) {
    const outcome = await pendingDeletes.get(sessionId);
    if (outcome.ok) sendResult(id, {});
    else sendError(id, -32000, outcome.error);
    return;
  }
  const existing = sessionId ? sessions.get(sessionId) : undefined;
  const work = (async () => {
    try {
      const cancelledTurn = sessionId ? cancelTurn(sessionId, true) : null;
      if (cancelledTurn) {
        // Await async reaping on the event loop so POSIX zombies are collected before deletion checks.
        await cancelledTurn.whenGroupDead;
      }
      if (!sessionId || existing?.ephemeral) {
        sessions.delete(sessionId);
        return { ok: true };
      }
      const deleted = deletePersistentSession(sessionId);
      if (!deleted.ok) {
        return { ok: false, error: deleted.error };
      }
      sessions.delete(sessionId);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to delete OpenClaw session: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  })();
  if (sessionId) pendingDeletes.set(sessionId, work);
  try {
    const outcome = await work;
    if (outcome.ok) sendResult(id, {});
    else sendError(id, -32000, outcome.error);
  } finally {
    if (sessionId && pendingDeletes.get(sessionId) === work) {
      pendingDeletes.delete(sessionId);
    }
  }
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
      const clientName = typeof params?.clientInfo?.name === "string" ? params.clientInfo.name : "";
      isEphemeralClient = EPHEMERAL_CLIENT_NAMES.has(clientName);
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, delete: {} } },
        agentInfo: { name: "openclaw-p3-bridge", version: "0.7.0" },
      });
      return;
    }
    case "authenticate": {
      sendResult(id, {});
      return;
    }
    case "session/new": {
      const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
      if (isEphemeralClient) {
        const sessionId = `openclaw-ephemeral-${NodeCrypto.randomUUID()}`;
        sessions.set(sessionId, { cwd, fixedKey: null, ephemeral: true });
        sendResult(id, { sessionId });
        return;
      }
      try {
        const created = createPersistentSession(cwd);
        if (!created.ok) {
          sendError(id, -32000, created.error);
          return;
        }
        sessions.set(created.sessionId, created.record);
        sendResult(id, { sessionId: created.sessionId });
      } catch (err) {
        sendError(
          id,
          -32000,
          `Failed to register OpenClaw session: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    case "session/resume": {
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      const requestedCwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : "";
      try {
        const resumed = resumePersistentSession(sessionId, requestedCwd);
        if (!resumed.ok) {
          sendError(id, -32602, resumed.error);
          return;
        }
        sessions.set(sessionId, resumed.record);
        sendResult(id, {});
      } catch (err) {
        sendError(
          id,
          -32000,
          `Failed to resume OpenClaw session: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    case "session/delete": {
      void handleDeleteSession(id, params);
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

function handleShutdownSignal(signal) {
  for (const turn of activeTurns.values()) {
    signalProcessTree(turn.child, turn.childPid, "SIGKILL");
    if (!isPosix || !isProcessGroupAlive(turn.childPid)) {
      tryReleasePersistentPromptLease(turn.leaseKey, turn.leaseId);
    }
  }
  for (const pid of pendingGroupCleanups) {
    if (isPosix) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Ignore already-exited process groups.
      }
    }
  }
  process.exit(signal === "SIGINT" ? 130 : 143);
}

process.on("SIGTERM", () => handleShutdownSignal("SIGTERM"));
process.on("SIGINT", () => handleShutdownSignal("SIGINT"));
