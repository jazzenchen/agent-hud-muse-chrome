/**
 * Agent HUD for Meta Muse — MV3 Service Worker
 *
 * Bridges Meta Muse content scripts (`https://muse.ai/*`) with the local
 * Chrome Native Messaging host (`app.agenthud.muse`).
 *
 * MV3 rules:
 * - State is persisted in `chrome.storage.session` (survives SW sleep/restart).
 * - Timers use `chrome.alarms` instead of `setTimeout`/`setInterval`.
 * - Strictly `async`/`await` (no `.then()` chains).
 */

const NATIVE_HOST_NAME = "app.agenthud.muse";
const ALARM_RECONNECT = "muse-native-reconnect";
const ALARM_HEALTH = "muse-native-health";
const MUSE_ORIGIN = "https://muse.ai/";
const MUSE_URL_PATTERN = "https://muse.ai/*";

const STORAGE_KEYS = {
  STATUS: "bridgeStatus",
  SESSIONS: "museSessions",
  LAST_QUOTA: "lastQuota",
};

/** Live non-serializable Chrome Native Messaging Port handle. */
let nativePort = null;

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
    if (status.nativeConnected && status.hudConnected) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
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

  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;

    port.onMessage.addListener((message) => {
      void handleNativeMessage(message);
    });

    port.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
      if (nativePort === port) {
        nativePort = null;
      }
      void (async () => {
        await updateBridgeStatus({
          nativeConnected: false,
          hudConnected: false,
          lastError: errMsg,
        });
        await scheduleReconnect(0.25);
      })();
    });

    await chrome.alarms.clear(ALARM_RECONNECT);
    await updateBridgeStatus({
      nativeConnected: true,
      lastError: null,
    });

    // Ask native host for current HUD connection state
    sendToNative({ type: "ping", ts: Date.now() });
    return true;
  } catch (err) {
    nativePort = null;
    await updateBridgeStatus({
      nativeConnected: false,
      hudConnected: false,
      lastError: String(err?.message || err),
    });
    await scheduleReconnect(0.25);
    return false;
  }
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

async function handleNativeMessage(message) {
  if (!message || typeof message !== "object") return;

  switch (message.type) {
    case "bridge_status": {
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected: Boolean(message.hud_connected),
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastError: message.error || null,
      });
      break;
    }
    case "pong": {
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected: Boolean(message.hud_connected),
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastPingAt: Date.now(),
        lastError: null,
      });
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

async function resolveTargetTab(sessionId) {
  const tabs = await findMuseTabs();
  if (!tabs.length) return null;

  if (sessionId) {
    const sessions = await getSessionsMap();
    for (const tab of tabs) {
      const rec = sessions[String(tab.id)];
      if (rec && rec.sessionId === sessionId) {
        return tab;
      }
      if (tab.url && tab.url.includes(sessionId)) {
        return tab;
      }
    }
  }

  // Prefer active tab in last focused window, else most recently updated tracked tab
  const activeTab = tabs.find((t) => t.active);
  if (activeTab) return activeTab;

  const sessions = await getSessionsMap();
  const sorted = [...tabs].sort((a, b) => {
    const ta = sessions[String(a.id)]?.updatedAt || 0;
    const tb = sessions[String(b.id)]?.updatedAt || 0;
    return tb - ta;
  });
  return sorted[0] || tabs[0];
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
    return {
      ok: false,
      error: `Failed to reach Muse tab ${tabId}: ${err?.message || err}`,
    };
  }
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
      let tab = await resolveTargetTab(cmd.session_id);
      let createdNewTab = false;
      if (!tab) {
        tab = await chrome.tabs.create({ url: MUSE_ORIGIN, active: true });
        createdNewTab = true;
        await waitForTabComplete(tab.id);
      }

      const resp = await sendTabCommand(tab.id, {
        type: "muse_command",
        action: "start_session",
        text: cmd.text || "",
        title: cmd.title || "",
        freshTab: createdNewTab,
      });

      if (resp.ok && resp.session_id) {
        await upsertSession(tab.id, {
          sessionId: resp.session_id,
          title: resp.title || cmd.title || tab.title || "Muse",
          url: resp.url || tab.url || MUSE_ORIGIN,
        });
      }

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || "",
        error: resp.ok ? undefined : resp.error || "start_session failed",
      };
    }

    if (
      action === "send_message" ||
      action === "interrupt" ||
      action === "sync_quota"
    ) {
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

      const resp = await sendTabCommand(tab.id, {
        type: "muse_command",
        action,
        session_id: cmd.session_id || "",
        text: cmd.text || "",
        title: cmd.title || "",
      });

      if (action === "sync_quota" && resp.ok && resp.quota) {
        await writeSessionStorage({ [STORAGE_KEYS.LAST_QUOTA]: resp.quota });
        await sendUpstream({
          type: "quota",
          provider: "muse",
          quota: resp.quota,
        });
      }

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || cmd.session_id || "",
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
      await ensureNativeConnection(false);
      if (nativePort) {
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

      // Messages from popup UI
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
        if (ok) {
          sendToNative({ type: "ping", ts: Date.now() });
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
