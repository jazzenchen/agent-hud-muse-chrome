/**
 * Agent HUD for Meta Muse — MV3 Service Worker
 *
 * Bridges Meta Muse content scripts (`https://muse.ai/*`) with Agent HUD:
 * 1. Primary (zero-config): connects to Agent HUD's built-in unified Native Messaging host
 *    `app.agenthud.bridge` and sends protocol v1 `hello` for auto-discovery.
 * 2. Fallback (legacy): if `app.agenthud.bridge` is unavailable, falls back to the standalone
 *    `app.agenthud.muse` Node.js bridge (`scripts/install.sh`).
 *
 * MV3 rules:
 * - Persistent state is stored in `chrome.storage.session` (survives SW sleep/restart).
 * - Timers use `chrome.alarms` instead of `setTimeout`/`setInterval`.
 * - Strictly `async`/`await` (no promise `.then` chains).
 */

const PRIMARY_HOST_NAME = "app.agenthud.bridge";
const FALLBACK_HOST_NAME = "app.agenthud.muse";
const ALARM_RECONNECT = "muse-native-reconnect";
const ALARM_HEALTH = "muse-native-health";
const MUSE_ORIGIN = "https://muse.ai/";
const MUSE_URL_PATTERN = "https://muse.ai/*";

const AGENT_ID = "custom-muse";
const AGENT_NAME = "Muse";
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

const HUD_CALL_TIMEOUT_MS = 20000;

const STORAGE_KEYS = {
  STATUS: "bridgeStatus",
  SESSIONS: "museSessions",
  LAST_QUOTA: "lastQuota",
  ICON_DATA_URL: "iconDataUrl",
};

/** Live non-serializable Chrome Native Messaging Port handle. */
let nativePort = null;

/** Ephemeral in-flight hud_call promise resolvers (cleared on disconnect/timeout). */
const pendingHudCalls = new Map();

function rejectAllPendingHudCalls(reason) {
  for (const [id, entry] of pendingHudCalls) {
    clearTimeout(entry.timer);
    entry.resolve({
      type: "hud_result",
      id,
      ok: false,
      error: reason,
    });
  }
  pendingHudCalls.clear();
}

async function sendHudCall(method, args = {}) {
  const connected = await ensureNativeConnection(false);
  const id = `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (!connected || !nativePort) {
    return {
      type: "hud_result",
      id,
      ok: false,
      error: "Agent HUD bridge is not connected",
    };
  }

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHudCalls.delete(id);
      resolve({
        type: "hud_result",
        id,
        ok: false,
        error: `Timed out waiting for Agent HUD response to ${method}`,
      });
    }, HUD_CALL_TIMEOUT_MS);

    pendingHudCalls.set(id, { resolve, timer });
    const sent = sendToNative({
      type: "hud_call",
      id,
      method,
      arguments: args && typeof args === "object" ? args : {},
    });
    if (!sent) {
      clearTimeout(timer);
      pendingHudCalls.delete(id);
      resolve({
        type: "hud_result",
        id,
        ok: false,
        error: "Failed to send hud_call to Agent HUD",
      });
    }
  });
}

function formatHudContextPrompt(listResult) {
  const sessions = Array.isArray(listResult?.sessions)
    ? listResult.sessions
    : Array.isArray(listResult)
      ? listResult
      : [];
  const lines = [
    "[Agent HUD Context]",
    "You can control local AI agents via Agent HUD by outputting a fenced ```agenthud JSON block. The user will click 'Run in Agent HUD' to approve and execute it.",
    "",
    "Supported methods:",
    '- `list_sessions`: `{"method":"list_sessions","arguments":{"scope":"recent"}}`',
    '- `send_message`: `{"method":"send_message","arguments":{"to":"<session_id>","text":"..."}}`',
    '- `start_session`: `{"method":"start_session","arguments":{"agent":"<agent>","cwd":"<path>","text":"..."}}`',
    '- `get_message`: `{"method":"get_message","arguments":{"id":"<message_id>"}}`',
    '- `list_models`: `{"method":"list_models","arguments":{}}`',
    "",
  ];
  if (sessions.length > 0) {
    lines.push("Active / recent Agent HUD sessions:");
    for (const s of sessions.slice(0, 12)) {
      const id = s.id || s.session_id || s.sessionId || "unknown";
      const agent = s.agent?.name || s.agent?.id || s.agent || "";
      const title = (s.title || s.name || "").replace(/\s+/g, " ").trim();
      const status = s.delivery?.status || s.status || "";
      const parts = [id, agent, title, status ? `(${status})` : ""].filter(Boolean);
      lines.push(`- ${parts.join(" · ")}`);
    }
  } else {
    lines.push("No recent Agent HUD sessions reported yet (you can run `list_sessions` or `start_session`).");
  }
  lines.push("");
  return lines.join("\n");
}

function detectBrowserName() {
  const ua = globalThis.navigator?.userAgent || "";
  if (/Edg\//i.test(ua)) return "Edge";
  if (/OPR\//i.test(ua)) return "Opera";
  if (/Brave/i.test(ua)) return "Brave";
  if (/Chrome\//i.test(ua)) return "Chrome";
  return "Chromium";
}

async function loadIconDataUrl() {
  const cached = await readSessionStorage(STORAGE_KEYS.ICON_DATA_URL, null);
  if (typeof cached === "string" && cached.startsWith("data:image/png;base64,")) {
    return cached;
  }
  try {
    const resp = await fetch(chrome.runtime.getURL("icons/icon-48.png"));
    if (!resp.ok) return undefined;
    const buf = new Uint8Array(await resp.arrayBuffer());
    let binary = "";
    for (let i = 0; i < buf.length; i++) {
      binary += String.fromCharCode(buf[i]);
    }
    const dataUrl = `data:image/png;base64,${btoa(binary)}`;
    await writeSessionStorage({ [STORAGE_KEYS.ICON_DATA_URL]: dataUrl });
    return dataUrl;
  } catch (err) {
    console.warn("[agent-hud-muse] failed to load icon-48.png:", err);
    return undefined;
  }
}

async function buildHelloPayload() {
  const icon = await loadIconDataUrl();
  return {
    type: "hello",
    agent_id: AGENT_ID,
    name: AGENT_NAME,
    ...(icon ? { icon } : {}),
    version: PROTOCOL_VERSION,
    browser: detectBrowserName(),
    extension_id: chrome.runtime.id,
    capabilities: CAPABILITIES,
  };
}

async function readSessionStorage(key, fallback) {
  try {
    const res = await chrome.storage.session.get(key);
    return res[key] !== undefined ? res[key] : fallback;
  } catch (err) {
    console.warn("[agent-hud-muse] storage.session.get failed:", err);
    return fallback;
  }
}

async function writeSessionStorage(patch) {
  try {
    await chrome.storage.session.set(patch);
  } catch (err) {
    console.warn("[agent-hud-muse] storage.session.set failed:", err);
  }
}

async function getBridgeStatus() {
  return await readSessionStorage(STORAGE_KEYS.STATUS, {
    nativeConnected: false,
    hudConnected: false,
    enabled: false,
    hostName: null,
    fallbackMode: false,
    socketPath: null,
    lastError: null,
    lastPingAt: null,
    updatedAt: null,
  });
}

async function updateBridgeStatus(partial) {
  const current = await getBridgeStatus();
  const next = {
    ...current,
    ...partial,
    updatedAt: Date.now(),
  };
  await writeSessionStorage({ [STORAGE_KEYS.STATUS]: next });
  await refreshBadge(next);
  return next;
}

async function refreshBadge(status) {
  try {
    if (status.nativeConnected && status.hudConnected && status.enabled) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    } else if (status.nativeConnected && status.hudConnected && !status.enabled) {
      await chrome.action.setBadgeText({ text: "NEW" });
      await chrome.action.setBadgeBackgroundColor({ color: "#38bdf8" });
    } else if (status.nativeConnected) {
      await chrome.action.setBadgeText({ text: "HK" });
      await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
    } else {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
    }
  } catch (err) {
    console.warn("[agent-hud-muse] badge update failed:", err);
  }
}

async function getSessionsMap() {
  return await readSessionStorage(STORAGE_KEYS.SESSIONS, {});
}

async function upsertSession(tabId, info) {
  const sessions = await getSessionsMap();
  const key = String(tabId);
  sessions[key] = {
    ...(sessions[key] || {}),
    ...info,
    tabId,
    updatedAt: Date.now(),
  };
  await writeSessionStorage({ [STORAGE_KEYS.SESSIONS]: sessions });
  return sessions[key];
}

async function removeSession(tabId) {
  const sessions = await getSessionsMap();
  const key = String(tabId);
  const removed = sessions[key] || null;
  if (removed) {
    delete sessions[key];
    await writeSessionStorage({ [STORAGE_KEYS.SESSIONS]: sessions });
  }
  return removed;
}

async function scheduleReconnect(delayMinutes = 0.25) {
  try {
    await chrome.alarms.create(ALARM_RECONNECT, { delayInMinutes: delayMinutes });
  } catch (err) {
    console.warn("[agent-hud-muse] alarm create failed:", err);
  }
}

async function ensureHealthAlarm() {
  try {
    const existing = await chrome.alarms.get(ALARM_HEALTH);
    if (!existing) {
      await chrome.alarms.create(ALARM_HEALTH, { periodInMinutes: 1 });
    }
  } catch (err) {
    console.warn("[agent-hud-muse] health alarm setup failed:", err);
  }
}

async function connectToHost(hostName, allowFallback) {
  try {
    const port = chrome.runtime.connectNative(hostName);
    nativePort = port;
    let receivedAnyMessage = false;

    port.onMessage.addListener((message) => {
      receivedAnyMessage = true;
      void handleNativeMessage(message, hostName);
    });

    port.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
      if (nativePort === port) {
        nativePort = null;
        rejectAllPendingHudCalls(errMsg);
      }
      void (async () => {
        if (allowFallback && hostName === PRIMARY_HOST_NAME && !receivedAnyMessage) {
          // Built-in Agent HUD host not installed/running; fall back to standalone host.
          await connectToHost(FALLBACK_HOST_NAME, false);
          return;
        }
        await updateBridgeStatus({
          nativeConnected: false,
          hudConnected: false,
          enabled: false,
          hostName: null,
          lastError: errMsg,
        });
        await scheduleReconnect(0.25);
      })();
    });

    await chrome.alarms.clear(ALARM_RECONNECT);
    await updateBridgeStatus({
      nativeConnected: true,
      hostName,
      lastError: null,
    });

    if (hostName === PRIMARY_HOST_NAME) {
      // Built-in Agent HUD relay expects protocol v1 `hello` immediately.
      sendToNative(await buildHelloPayload());
    } else {
      // Standalone Node bridge handles `hello` itself and responds to `ping`.
      sendToNative({ type: "ping", ts: Date.now() });
    }
    return true;
  } catch (err) {
    nativePort = null;
    if (allowFallback && hostName === PRIMARY_HOST_NAME) {
      return await connectToHost(FALLBACK_HOST_NAME, false);
    }
    await updateBridgeStatus({
      nativeConnected: false,
      hudConnected: false,
      enabled: false,
      hostName: null,
      lastError: String(err?.message || err),
    });
    await scheduleReconnect(0.25);
    return false;
  }
}

async function ensureNativeConnection(force = false) {
  if (nativePort && !force) {
    return true;
  }
  if (nativePort && force) {
    try {
      nativePort.disconnect();
    } catch {
      // ignore
    }
    nativePort = null;
  }

  return await connectToHost(PRIMARY_HOST_NAME, true);
}

function sendToNative(payload) {
  if (!nativePort) {
    return false;
  }
  try {
    nativePort.postMessage(payload);
    return true;
  } catch (err) {
    console.warn("[agent-hud-muse] postMessage to native host failed:", err);
    nativePort = null;
    void (async () => {
      await updateBridgeStatus({
        nativeConnected: false,
        hudConnected: false,
        enabled: false,
        hostName: null,
        lastError: String(err?.message || err),
      });
      await scheduleReconnect(0.25);
    })();
    return false;
  }
}

async function sendUpstream(payload) {
  const connected = await ensureNativeConnection(false);
  if (!connected) {
    return false;
  }
  return sendToNative(payload);
}

async function handleNativeMessage(message, hostName) {
  if (!message || typeof message !== "object") return;

  switch (message.type) {
    case "hello_ack": {
      const ok = Boolean(message.ok);
      const enabled = message.enabled !== undefined ? Boolean(message.enabled) : ok;
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected: ok,
        enabled,
        hostName,
        fallbackMode: false,
        lastPingAt: Date.now(),
        lastError: ok ? null : message.error || "Handshake rejected by Agent HUD",
      });
      break;
    }
    case "status": {
      if (message.enabled !== undefined) {
        await updateBridgeStatus({
          nativeConnected: true,
          hudConnected: true,
          enabled: Boolean(message.enabled),
          hostName,
          lastError: null,
        });
      }
      break;
    }
    case "bridge_status": {
      const hudConnected = Boolean(message.hud_connected);
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected,
        enabled: message.enabled !== undefined ? Boolean(message.enabled) : hudConnected,
        hostName,
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastError: message.error || null,
      });
      break;
    }
    case "pong": {
      const hudConnected = Boolean(message.hud_connected);
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected,
        enabled: message.enabled !== undefined ? Boolean(message.enabled) : hudConnected,
        hostName,
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastPingAt: Date.now(),
        lastError: null,
      });
      break;
    }
    case "hud_result": {
      const id = message.id;
      const pending = id ? pendingHudCalls.get(id) : null;
      if (pending) {
        pendingHudCalls.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
      break;
    }
    case "command": {
      const result = await executeDownstreamCommand(message);
      await sendUpstream(result);
      break;
    }
    default:
      break;
  }
}

async function findMuseTabs() {
  try {
    return await chrome.tabs.query({ url: MUSE_URL_PATTERN });
  } catch (err) {
    console.warn("[agent-hud-muse] tabs.query failed:", err);
    return [];
  }
}

function isLikelyLandingPage(tab, rec) {
  const title = (rec?.title || tab?.title || "").trim();
  return /Your Personal AI Agent from Meta|Sign in|Log in|登录|登入/i.test(title);
}

async function rankMuseTabs(sessionId) {
  const tabs = await findMuseTabs();
  if (!tabs.length) return [];

  const sessions = await getSessionsMap();
  const specificId = sessionId && sessionId !== "default" ? sessionId : "";

  const scored = tabs.map((tab) => {
    const rec = sessions[String(tab.id)] || null;
    let score = 0;

    if (specificId) {
      if (rec && rec.sessionId === specificId) score += 1000;
      else if (tab.url && tab.url.includes(specificId)) score += 900;
    }

    if (isLikelyLandingPage(tab, rec)) {
      score -= 500;
    } else {
      score += 200;
    }

    const title = (rec?.title || tab.title || "").trim();
    if (/^Chat\b|Muse/i.test(title) && !isLikelyLandingPage(tab, rec)) {
      score += 100;
    }
    if (rec?.sessionId) score += 50;
    if (tab.active) score += 25;

    return { tab, score, updatedAt: rec?.updatedAt || 0 };
  });

  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.map((entry) => entry.tab);
}

async function resolveTargetTab(sessionId) {
  const ranked = await rankMuseTabs(sessionId);
  return ranked[0] || null;
}

function isRetryableTabError(errorText) {
  return /Could not find visible Muse message composer|Failed to (?:inject\/)?reach Muse tab|Empty response from Muse tab|No active generation/i.test(
    String(errorText || ""),
  );
}

async function dispatchAcrossMuseTabs(sessionId, payload) {
  const ranked = await rankMuseTabs(sessionId);
  if (!ranked.length) {
    return {
      tab: null,
      resp: { ok: false, error: "No open Meta Muse tab found" },
    };
  }

  let lastResult = { tab: ranked[0], resp: { ok: false, error: "No open Meta Muse tab found" } };
  for (const tab of ranked) {
    const resp = await sendTabCommand(tab.id, payload);
    lastResult = { tab, resp };
    if (resp?.ok) {
      return lastResult;
    }
    if (!isRetryableTabError(resp?.error)) {
      return lastResult;
    }
  }
  return lastResult;
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") {
        return tab;
      }
    } catch {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

async function sendTabCommand(tabId, payload) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, payload);
    return resp || { ok: false, error: "Empty response from Muse tab" };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content/muse-adapter.js"],
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const retryResp = await chrome.tabs.sendMessage(tabId, payload);
        return retryResp || { ok: false, error: "Empty response from Muse tab after inject" };
      } catch (injectErr) {
        return {
          ok: false,
          error: `Failed to inject/reach Muse tab ${tabId}: ${injectErr?.message || injectErr}`,
        };
      }
    }
    return {
      ok: false,
      error: `Failed to reach Muse tab ${tabId}: ${msg}`,
    };
  }
}

function sanitizePathSegment(raw, fallback) {
  const cleaned = String(raw || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .replace(/_{2,}/g, "_")
    .slice(0, 80);
  return cleaned || fallback;
}

function waitForDownloadComplete(downloadId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve({ ok, error: err });
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === "complete") {
        finish(true, null);
      } else if (delta.state?.current === "interrupted") {
        finish(false, delta.error?.current || "Download interrupted");
      }
    };

    const timer = setTimeout(() => {
      finish(false, "Download timed out");
    }, timeoutMs);

    chrome.downloads.onChanged.addListener(onChanged);

    void (async () => {
      try {
        const [item] = await chrome.downloads.search({ id: downloadId });
        if (item?.state === "complete") {
          finish(true, null);
        } else if (item?.state === "interrupted") {
          finish(false, item.error || "Download interrupted");
        }
      } catch {
        // ignore; wait for onChanged or timeout
      }
    })();
  });
}

async function downloadMediaDescriptors(mediaList, sessionId) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) {
    return [];
  }
  const safeSession = sanitizePathSegment(sessionId, "default");
  const downloaded = [];

  for (const entry of mediaList.slice(0, 8)) {
    if (!entry || typeof entry.url !== "string") continue;
    if (!/^(?:https?:|data:)/i.test(entry.url)) continue;

    const safeName = sanitizePathSegment(entry.name, `media_${Date.now()}`);
    const relPath = `agent-hud/${AGENT_ID}/${safeSession}/${safeName}`;

    try {
      const downloadId = await chrome.downloads.download({
        url: entry.url,
        filename: relPath,
        saveAs: false,
        conflictAction: "uniquify",
      });
      if (typeof downloadId !== "number") continue;

      const outcome = await waitForDownloadComplete(downloadId, 30000);
      if (!outcome.ok) continue;

      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item?.filename) {
        downloaded.push({
          path: item.filename,
          name: safeName,
          mime: item.mime || entry.mime || undefined,
          kind: entry.kind || "file",
        });
      }
    } catch (err) {
      console.warn("[agent-hud-muse] media download failed:", err);
    }
  }

  return downloaded;
}

async function executeDownstreamCommand(cmd) {
  const id = cmd.id || `cmd_${Date.now()}`;
  const action = cmd.action;

  try {
    if (action === "focus") {
      const tab = await resolveTargetTab(cmd.session_id);
      if (!tab) {
        return {
          type: "command_result",
          id,
          ok: false,
          session_id: cmd.session_id || "",
          error: "No open Meta Muse tab found",
        };
      }
      await chrome.tabs.update(tab.id, { active: true });
      if (typeof tab.windowId === "number") {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      const sessions = await getSessionsMap();
      const sid = sessions[String(tab.id)]?.sessionId || cmd.session_id || "";
      return {
        type: "command_result",
        id,
        ok: true,
        session_id: sid,
      };
    }

    if (action === "start_session") {
      const ranked = await rankMuseTabs(cmd.session_id);
      let tab = null;
      let resp = null;
      const startPayload = {
        type: "muse_command",
        action: "start_session",
        text: cmd.text || "",
        title: cmd.title || "",
        freshTab: false,
        require_reply: Boolean(cmd.require_reply),
        timeout_ms: typeof cmd.timeout_ms === "number" ? cmd.timeout_ms : undefined,
        attachments: Array.isArray(cmd.attachments) ? cmd.attachments : [],
      };

      if (ranked.length === 0) {
        tab = await chrome.tabs.create({ url: MUSE_ORIGIN, active: true });
        await waitForTabComplete(tab.id);
        resp = await sendTabCommand(tab.id, { ...startPayload, freshTab: true });
      } else {
        const res = await dispatchAcrossMuseTabs(cmd.session_id, startPayload);
        tab = res.tab;
        resp = res.resp;
      }

      if (tab && resp.ok && resp.session_id) {
        await upsertSession(tab.id, {
          sessionId: resp.session_id,
          title: resp.title || cmd.title || tab.title || "Muse",
          url: resp.url || tab.url || MUSE_ORIGIN,
        });
      }

      const files =
        resp.ok && Array.isArray(resp.media) && resp.media.length > 0
          ? await downloadMediaDescriptors(resp.media, resp.session_id || cmd.session_id || "default")
          : [];

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || "",
        ...(typeof resp.reply === "string" ? { reply: resp.reply } : {}),
        ...(files.length > 0 ? { files } : {}),
        error: resp.ok ? undefined : resp.error || "start_session failed",
      };
    }

    if (
      action === "send_message" ||
      action === "interrupt" ||
      action === "sync_quota"
    ) {
      const { tab, resp } = await dispatchAcrossMuseTabs(cmd.session_id, {
        type: "muse_command",
        action,
        session_id: cmd.session_id || "",
        text: cmd.text || "",
        title: cmd.title || "",
        require_reply: Boolean(cmd.require_reply),
        timeout_ms: typeof cmd.timeout_ms === "number" ? cmd.timeout_ms : undefined,
        attachments: Array.isArray(cmd.attachments) ? cmd.attachments : [],
      });

      if (!tab) {
        return {
          type: "command_result",
          id,
          ok: false,
          session_id: cmd.session_id || "",
          error: "No open Meta Muse tab found",
        };
      }

      if (action === "sync_quota" && resp.ok && resp.quota) {
        await writeSessionStorage({ [STORAGE_KEYS.LAST_QUOTA]: resp.quota });
        await sendUpstream({
          type: "quota",
          provider: "muse",
          quota: resp.quota,
        });
      }

      const files =
        resp.ok && Array.isArray(resp.media) && resp.media.length > 0
          ? await downloadMediaDescriptors(resp.media, resp.session_id || cmd.session_id || "default")
          : [];

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || cmd.session_id || "",
        ...(typeof resp.reply === "string" ? { reply: resp.reply } : {}),
        ...(files.length > 0 ? { files } : {}),
        error: resp.ok ? undefined : resp.error || `${action} failed`,
      };
    }

    return {
      type: "command_result",
      id,
      ok: false,
      session_id: cmd.session_id || "",
      error: `Unsupported action: ${String(action)}`,
    };
  } catch (err) {
    return {
      type: "command_result",
      id,
      ok: false,
      session_id: cmd.session_id || "",
      error: String(err?.message || err),
    };
  }
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureHealthAlarm();
    await ensureNativeConnection(false);
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureHealthAlarm();
    await ensureNativeConnection(false);
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    if (alarm.name === ALARM_RECONNECT || alarm.name === ALARM_HEALTH) {
      const status = await getBridgeStatus();
      await ensureNativeConnection(false);
      if (nativePort && status.hostName === FALLBACK_HOST_NAME) {
        sendToNative({ type: "ping", ts: Date.now() });
      }
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const removed = await removeSession(tabId);
    if (removed && removed.sessionId) {
      await sendUpstream({
        type: "event",
        event: {
          type: "session.ended",
          session_id: removed.sessionId,
          reason: "tab_closed",
        },
      });
    }
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (!message || typeof message !== "object") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }

      // Messages from content script
      if (message.type === "muse_event" && message.event) {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") {
          await upsertSession(tabId, {
            sessionId: message.event.session_id || "",
            title: message.event.title || sender.tab?.title || "Muse",
            url: sender.tab?.url || MUSE_ORIGIN,
            state: message.state || message.event.type,
          });
        }
        const forwarded = await sendUpstream({
          type: "event",
          event: message.event,
        });
        sendResponse({ ok: forwarded });
        return;
      }

      if (message.type === "muse_session_sync") {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") {
          await upsertSession(tabId, {
            sessionId: message.session_id || "",
            title: message.title || sender.tab?.title || "Muse",
            url: message.url || sender.tab?.url || MUSE_ORIGIN,
            state: message.state || "idle",
          });
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "muse_quota" && message.quota) {
        await writeSessionStorage({ [STORAGE_KEYS.LAST_QUOTA]: message.quota });
        const forwarded = await sendUpstream({
          type: "quota",
          provider: "muse",
          quota: message.quota,
        });
        sendResponse({ ok: forwarded });
        return;
      }

      if (message.type === "muse_download_media" && Array.isArray(message.media)) {
        const files = await downloadMediaDescriptors(
          message.media,
          message.session_id || "default",
        );
        sendResponse({ ok: true, files });
        return;
      }

      if (message.type === "muse_hud_call") {
        const res = await sendHudCall(message.method, message.arguments || {});
        sendResponse(res);
        return;
      }

      // Messages from popup UI
      if (message.type === "popup_inject_hud_context") {
        const res = await sendHudCall("list_sessions", { scope: "recent" });
        if (!res.ok) {
          sendResponse({
            ok: false,
            error: res.error || "Failed to list Agent HUD sessions",
          });
          return;
        }
        const text = formatHudContextPrompt(res.result);
        const { tab, resp: tabResp } = await dispatchAcrossMuseTabs(
          message.sessionId || "",
          {
            type: "muse_command",
            action: "inject_context",
            text,
          },
        );
        if (!tab) {
          sendResponse({
            ok: true,
            injected: false,
            text,
            error: "No open Meta Muse tab found",
          });
          return;
        }
        sendResponse({
          ok: true,
          injected: Boolean(tabResp?.ok),
          text,
          error: tabResp?.ok ? undefined : tabResp?.error,
        });
        return;
      }

      if (message.type === "popup_get_status") {
        await ensureNativeConnection(false);
        const [status, sessions, lastQuota, tabs] = await Promise.all([
          getBridgeStatus(),
          getSessionsMap(),
          readSessionStorage(STORAGE_KEYS.LAST_QUOTA, null),
          findMuseTabs(),
        ]);

        // Reconcile open Muse tabs with tracked sessions
        const activeTabs = tabs.map((tab) => {
          const rec = sessions[String(tab.id)] || {};
          return {
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            url: tab.url || MUSE_ORIGIN,
            title: rec.title || tab.title || "Meta Muse",
            sessionId: rec.sessionId || "",
            state: rec.state || "ready",
            updatedAt: rec.updatedAt || null,
          };
        });

        sendResponse({
          ok: true,
          status,
          tabs: activeTabs,
          lastQuota,
        });
        return;
      }

      if (message.type === "popup_reconnect") {
        const ok = await ensureNativeConnection(true);
        const status = await getBridgeStatus();
        sendResponse({ ok, status });
        return;
      }

      if (message.type === "popup_ping") {
        const ok = await ensureNativeConnection(false);
        const current = await getBridgeStatus();
        if (ok) {
          if (current.hostName === PRIMARY_HOST_NAME) {
            sendToNative(await buildHelloPayload());
          } else {
            sendToNative({ type: "ping", ts: Date.now() });
          }
        }
        const status = await getBridgeStatus();
        sendResponse({ ok, status });
        return;
      }

      if (message.type === "popup_focus_tab") {
        const tabId = message.tabId;
        if (typeof tabId === "number") {
          const tab = await chrome.tabs.update(tabId, { active: true });
          if (tab && typeof tab.windowId === "number") {
            await chrome.windows.update(tab.windowId, { focused: true });
          }
          sendResponse({ ok: true });
          return;
        }
        const res = await executeDownstreamCommand({
          id: `popup_focus_${Date.now()}`,
          action: "focus",
        });
        sendResponse(res);
        return;
      }

      if (message.type === "popup_sync_quota") {
        const res = await executeDownstreamCommand({
          id: `popup_quota_${Date.now()}`,
          action: "sync_quota",
          session_id: message.sessionId || "",
        });
        const lastQuota = await readSessionStorage(STORAGE_KEYS.LAST_QUOTA, null);
        sendResponse({ ...res, quota: lastQuota });
        return;
      }

      sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});

// Attempt initial connection when SW boots
void (async () => {
  await ensureHealthAlarm();
  await ensureNativeConnection(false);
})();
