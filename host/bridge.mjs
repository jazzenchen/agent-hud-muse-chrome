#!/usr/bin/env node
/**
 * Agent HUD for Meta Muse — Chrome Native Messaging Host Bridge
 *
 * Zero-dependency Node.js (>=20) bridge:
 * - Speaks Chrome Native Messaging (4-byte UInt32LE length-prefixed UTF-8 JSON) on stdin/stdout.
 * - Connects to Agent HUD's Unix domain socket `<data_dir>/custom-bridge.sock` (NDJSON protocol v1).
 * - Falls back to `~/.agent-hud/bin/agent-hud hook custom-muse` for upstream events when socket is offline.
 * - Exposes `~/.agent-hud/bridges/muse-ctl.sock` for local CLI testing via `scripts/ctl.mjs`.
 */

import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const AGENT_ID = "custom-muse";
const AGENT_NAME = "Muse";
const EXTENSION_ID = "fhbefaecagbbaejnpobgiclkadmmmcfa";
const BROWSER_NAME = "Chrome";
const PROTOCOL_VERSION = 1;
const CAPABILITIES = {
  send: true,
  start: true,
  interrupt: true,
  focus: true,
  quota: true,
  hud_call: true,
  files: true,
  downloads: true,
};

function loadExtensionIconDataUrl() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const iconPath = path.resolve(here, "../extension/icons/icon-48.png");
    const bytes = fs.readFileSync(iconPath);
    if (bytes.length > 0 && bytes.length <= 32 * 1024) {
      return `data:image/png;base64,${bytes.toString("base64")}`;
    }
  } catch {
    // optional
  }
  return undefined;
}

const AGENT_ICON = loadExtensionIconDataUrl();

const HOME = os.homedir();
const CTL_DIR = path.join(HOME, ".agent-hud", "bridges");
const CTL_SOCK = path.join(CTL_DIR, "muse-ctl.sock");
const HOOK_BIN_CANDIDATES = [
  process.env.AGENT_HUD_BIN,
  path.join(HOME, ".agent-hud", "bin", "agent-hud"),
].filter(Boolean);

const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 15000;
const CMD_TIMEOUT_MS = 20000;

let hudSocket = null;
let hudConnected = false;
let currentSocketPath = null;
let hudBuffer = "";
let reconnectDelayMs = RECONNECT_INITIAL_MS;
let reconnectTimer = null;
let shuttingDown = false;

/** Pending commands originated from `muse-ctl.sock`, keyed by command id. */
const pendingCtlCommands = new Map();

function logErr(...args) {
  if (process.env.AGENT_HUD_MUSE_DEBUG === "1") {
    process.stderr.write(`[muse-bridge] ${args.join(" ")}\n`);
  }
}

// --- Data Directory & Socket Resolution ---

function candidateDataDirs() {
  const dirs = [];
  if (process.env.AGENTHUD_DATA_DIR) dirs.push(process.env.AGENTHUD_DATA_DIR);
  if (process.env.AGENT_HUD_DATA_DIR) dirs.push(process.env.AGENT_HUD_DATA_DIR);

  if (process.platform === "darwin") {
    const appSupport = path.join(HOME, "Library", "Application Support");
    dirs.push(
      path.join(appSupport, "app.agenthud.mac"),
      path.join(appSupport, "app.agenthud.next"),
      path.join(appSupport, "AgentHUD"),
      path.join(appSupport, "AgentHUDPrivate"),
    );
  } else {
    const xdgData = process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share");
    dirs.push(
      path.join(xdgData, "app.agenthud.linux"),
      path.join(xdgData, "agent-hud"),
      path.join(HOME, ".agent-hud"),
    );
  }

  return [...new Set(dirs)];
}

function findHudSocketPath() {
  for (const dir of candidateDataDirs()) {
    const sock = path.join(dir, "custom-bridge.sock");
    try {
      const stat = fs.statSync(sock);
      if (stat.isSocket()) {
        return sock;
      }
    } catch {
      // not present
    }
  }
  return null;
}

function findHookBinary() {
  for (const bin of HOOK_BIN_CANDIDATES) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      // not executable
    }
  }
  return null;
}

// --- Chrome Native Messaging Framing (stdin / stdout) ---

function writeNativeMessage(obj) {
  try {
    const json = Buffer.from(JSON.stringify(obj), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(json.length, 0);
    process.stdout.write(Buffer.concat([header, json]));
  } catch (err) {
    logErr("writeNativeMessage failed:", err.message);
  }
}

let stdinBuf = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  stdinBuf = Buffer.concat([stdinBuf, chunk]);
  while (stdinBuf.length >= 4) {
    const msgLen = stdinBuf.readUInt32LE(0);
    if (msgLen === 0 || msgLen > 4 * 1024 * 1024) {
      logErr("Invalid Native Messaging frame length:", msgLen);
      shutdown(1);
      return;
    }
    if (stdinBuf.length < 4 + msgLen) {
      break;
    }
    const payload = stdinBuf.subarray(4, 4 + msgLen).toString("utf8");
    stdinBuf = stdinBuf.subarray(4 + msgLen);
    try {
      const msg = JSON.parse(payload);
      handleExtensionMessage(msg);
    } catch (err) {
      logErr("Failed to parse Native Messaging JSON:", err.message);
    }
  }
});

process.stdin.on("end", () => {
  shutdown(0);
});

process.stdin.on("error", () => {
  shutdown(1);
});

// --- Agent HUD Unix Socket Connection ---

function sendStatusToExtension(error = null) {
  writeNativeMessage({
    type: "bridge_status",
    hud_connected: hudConnected,
    fallback_mode: !hudConnected && Boolean(findHookBinary()),
    socket_path: currentSocketPath,
    error,
  });
}

function sendHudLine(obj) {
  if (!hudSocket || !hudConnected) {
    return false;
  }
  try {
    hudSocket.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch (err) {
    logErr("sendHudLine failed:", err.message);
    return false;
  }
}

function scheduleHudReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectHudSocket();
  }, delay);
}

function connectHudSocket() {
  if (shuttingDown || hudSocket) return;

  const sockPath = findHudSocketPath();
  if (!sockPath) {
    hudConnected = false;
    currentSocketPath = null;
    sendStatusToExtension(null);
    scheduleHudReconnect();
    return;
  }

  currentSocketPath = sockPath;
  const socket = net.createConnection(sockPath);
  hudSocket = socket;
  hudBuffer = "";

  socket.on("connect", () => {
    hudConnected = true;
    reconnectDelayMs = RECONNECT_INITIAL_MS;
    sendHudLine({
      type: "hello",
      agent_id: AGENT_ID,
      name: AGENT_NAME,
      ...(AGENT_ICON ? { icon: AGENT_ICON } : {}),
      version: PROTOCOL_VERSION,
      browser: BROWSER_NAME,
      extension_id: EXTENSION_ID,
      capabilities: CAPABILITIES,
    });
    sendStatusToExtension(null);
  });

  socket.on("data", (chunk) => {
    hudBuffer += chunk.toString("utf8");
    let nl = hudBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = hudBuffer.slice(0, nl).trim();
      hudBuffer = hudBuffer.slice(nl + 1);
      if (line) {
        try {
          const msg = JSON.parse(line);
          handleHudMessage(msg);
        } catch (err) {
          logErr("Invalid NDJSON from Agent HUD:", err.message);
        }
      }
      nl = hudBuffer.indexOf("\n");
    }
  });

  socket.on("error", (err) => {
    logErr("HUD socket error:", err.message);
  });

  socket.on("close", () => {
    if (hudSocket === socket) {
      hudSocket = null;
    }
    hudConnected = false;
    sendStatusToExtension(null);
    scheduleHudReconnect();
  });
}

function handleHudMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (
    msg.type === "command" ||
    msg.type === "hud_result" ||
    msg.type === "status" ||
    msg.type === "hello_ack"
  ) {
    writeNativeMessage(msg);
  }
}

// --- Fallback Hook Invocation (`agent-hud hook custom-muse`) ---

function sendEventViaHookFallback(eventObj) {
  const hookBin = findHookBinary();
  if (!hookBin || !eventObj || typeof eventObj !== "object") {
    return false;
  }
  try {
    const child = spawn(hookBin, ["hook", AGENT_ID], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", (err) => {
      logErr("Fallback hook spawn error:", err.message);
    });
    child.stdin.end(JSON.stringify(eventObj));
    return true;
  } catch (err) {
    logErr("Fallback hook failed:", err.message);
    return false;
  }
}

// --- Extension -> Bridge Message Handling ---

function handleExtensionMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "ping") {
    writeNativeMessage({
      type: "pong",
      ts: Date.now(),
      hud_connected: hudConnected,
      fallback_mode: !hudConnected && Boolean(findHookBinary()),
      socket_path: currentSocketPath,
    });
    if (!hudConnected) {
      connectHudSocket();
    }
    return;
  }

  if (msg.type === "command_result") {
    const pending = msg.id ? pendingCtlCommands.get(msg.id) : null;
    if (pending) {
      pendingCtlCommands.delete(msg.id);
      clearTimeout(pending.timer);
      try {
        pending.socket.end(`${JSON.stringify(msg)}\n`);
      } catch {
        // ignore
      }
      return;
    }
    sendHudLine(msg);
    return;
  }

  if (msg.type === "event") {
    if (!sendHudLine(msg)) {
      sendEventViaHookFallback(msg.event);
    }
    return;
  }

  if (msg.type === "quota") {
    sendHudLine(msg);
    return;
  }

  if (msg.type === "hud_call") {
    if (!sendHudLine(msg)) {
      writeNativeMessage({
        type: "hud_result",
        id: msg.id || "",
        ok: false,
        error: "Agent HUD socket is not connected",
      });
    }
    return;
  }
}

// --- Local Control Socket (`~/.agent-hud/bridges/muse-ctl.sock`) ---

let ctlServer = null;

function startCtlServer() {
  try {
    fs.mkdirSync(CTL_DIR, { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(CTL_SOCK);
    } catch {
      // ignore if missing
    }

    ctlServer = net.createServer((client) => {
      let buf = "";
      client.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) return;

        let req;
        try {
          req = JSON.parse(line);
        } catch (err) {
          client.end(
            `${JSON.stringify({ ok: false, error: `Invalid JSON: ${err.message}` })}\n`,
          );
          return;
        }

        if (req.type === "status") {
          client.end(
            `${JSON.stringify({
              ok: true,
              agent_id: AGENT_ID,
              name: AGENT_NAME,
              hud_connected: hudConnected,
              fallback_mode: !hudConnected && Boolean(findHookBinary()),
              socket_path: currentSocketPath,
              ctl_socket: CTL_SOCK,
              pid: process.pid,
            })}\n`,
          );
          return;
        }

        if (req.type === "command") {
          const id = req.id || `ctl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const cmd = { ...req, id };
          const waitMs = req.require_reply
            ? Math.max(CMD_TIMEOUT_MS, (typeof req.timeout_ms === "number" ? req.timeout_ms : 120000) + 5000)
            : CMD_TIMEOUT_MS;
          const timer = setTimeout(() => {
            pendingCtlCommands.delete(id);
            try {
              client.end(
                `${JSON.stringify({
                  type: "command_result",
                  id,
                  ok: false,
                  error: "Timed out waiting for Chrome extension response",
                })}\n`,
              );
            } catch {
              // ignore
            }
          }, waitMs);

          pendingCtlCommands.set(id, { socket: client, timer });
          client.on("close", () => {
            const entry = pendingCtlCommands.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              pendingCtlCommands.delete(id);
            }
          });
          writeNativeMessage(cmd);
          return;
        }

        client.end(
          `${JSON.stringify({ ok: false, error: `Unsupported ctl request: ${req.type}` })}\n`,
        );
      });
    });

    ctlServer.on("error", (err) => {
      logErr("ctl server error:", err.message);
    });

    ctlServer.listen(CTL_SOCK, () => {
      try {
        fs.chmodSync(CTL_SOCK, 0o600);
      } catch {
        // ignore
      }
    });
  } catch (err) {
    logErr("Failed to start ctl server:", err.message);
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  for (const [, entry] of pendingCtlCommands) {
    clearTimeout(entry.timer);
    try {
      entry.socket.destroy();
    } catch {
      // ignore
    }
  }
  pendingCtlCommands.clear();

  if (hudSocket) {
    try {
      hudSocket.destroy();
    } catch {
      // ignore
    }
    hudSocket = null;
  }

  if (ctlServer) {
    try {
      ctlServer.close();
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(CTL_SOCK);
    } catch {
      // ignore
    }
  }

  process.exit(code);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

// --- Boot ---
startCtlServer();
connectHudSocket();
