/**
 * Agent HUD for Meta Muse — Popup Controller
 * Strictly async/await, no inline handlers.
 */

const overallBadge = document.getElementById("overall-badge");
const nativeStatusEl = document.getElementById("native-status");
const hudStatusEl = document.getElementById("hud-status");
const errorRowEl = document.getElementById("error-row");
const errorTextEl = document.getElementById("error-text");
const tabCountEl = document.getElementById("tab-count");
const sessionsListEl = document.getElementById("sessions-list");
const quotaUpdatedEl = document.getElementById("quota-updated");
const quotaBodyEl = document.getElementById("quota-body");
const toastEl = document.getElementById("toast");

const btnInjectContext = document.getElementById("btn-inject-context");
const btnSyncQuota = document.getElementById("btn-sync-quota");
const btnFocus = document.getElementById("btn-focus");
const btnPing = document.getElementById("btn-ping");
const btnReconnect = document.getElementById("btn-reconnect");

function showToast(text) {
  toastEl.textContent = text;
}

function formatTime(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "—";
  }
}

function renderStatus(data) {
  const status = data?.status || {};
  const tabs = data?.tabs || [];
  const quota = data?.lastQuota || null;

  if (status.nativeConnected && status.hudConnected && status.enabled) {
    overallBadge.textContent = "Connected";
    overallBadge.className = "pill pill-ok";
  } else if (status.nativeConnected && status.hudConnected && !status.enabled) {
    overallBadge.textContent = "Pending Enable";
    overallBadge.className = "pill pill-warn";
  } else if (status.nativeConnected) {
    overallBadge.textContent = status.fallbackMode ? "Hook Fallback" : "Host Ready";
    overallBadge.className = "pill pill-warn";
  } else {
    overallBadge.textContent = "Disconnected";
    overallBadge.className = "pill pill-muted";
  }

  nativeStatusEl.textContent = status.nativeConnected
    ? status.hostName === "app.agenthud.bridge"
      ? "Built-in Bridge"
      : "Standalone Host"
    : "Offline";
  if (status.hudConnected && status.enabled) {
    hudStatusEl.textContent = "Enabled & Connected";
  } else if (status.hudConnected && !status.enabled) {
    hudStatusEl.textContent = "Enable in HUD Settings";
  } else if (status.fallbackMode) {
    hudStatusEl.textContent = "CLI Hook Fallback";
  } else {
    hudStatusEl.textContent = "Waiting for Agent HUD";
  }

  if (status.lastError) {
    errorRowEl.hidden = false;
    errorTextEl.textContent = status.lastError;
  } else {
    errorRowEl.hidden = true;
    errorTextEl.textContent = "";
  }

  tabCountEl.textContent = String(tabs.length);
  sessionsListEl.textContent = "";

  if (!tabs.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No open muse.ai tabs";
    sessionsListEl.appendChild(li);
  } else {
    for (const tab of tabs) {
      const li = document.createElement("li");
      li.className = "session-item";

      const meta = document.createElement("div");
      meta.className = "session-meta";

      const title = document.createElement("div");
      title.className = "session-title";
      title.textContent = tab.title || "Meta Muse";

      const sid = document.createElement("div");
      sid.className = "session-id";
      sid.textContent = tab.sessionId || tab.url;

      const state = document.createElement("span");
      state.className = "session-state";
      state.textContent = tab.active ? `${tab.state} · active` : tab.state;

      meta.appendChild(title);
      meta.appendChild(sid);
      li.appendChild(meta);
      li.appendChild(state);

      li.addEventListener("click", () => {
        void focusTab(tab.tabId);
      });
      sessionsListEl.appendChild(li);
    }
  }

  if (quota && typeof quota.week === "number") {
    quotaUpdatedEl.textContent = formatTime(quota.at);
    const parts = [`Weekly: ${quota.week}% used`];
    if (typeof quota.extra === "number") {
      const rem =
        quota.amount && quota.unit ? ` (≈ ${quota.amount}${quota.unit} left)` : "";
      parts.push(`Extra: ${quota.extra}%${rem}`);
    }
    if (quota.weekReset) {
      parts.push(`Resets: ${new Date(quota.weekReset).toLocaleString()}`);
    }
    quotaBodyEl.textContent = parts.join(" · ");
  } else {
    quotaUpdatedEl.textContent = "—";
    quotaBodyEl.textContent = "Not synced yet";
  }
}

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_get_status" });
    if (res?.ok) {
      renderStatus(res);
    } else {
      showToast(res?.error || "Failed to load status");
    }
  } catch (err) {
    showToast(String(err?.message || err));
  }
}

async function focusTab(tabId) {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "popup_focus_tab",
      tabId,
    });
    showToast(res?.ok ? "Focused Muse tab" : res?.error || "Focus failed");
  } catch (err) {
    showToast(String(err?.message || err));
  }
}

btnInjectContext.addEventListener("click", () => {
  void (async () => {
    btnInjectContext.disabled = true;
    showToast("Fetching Agent HUD sessions…");
    try {
      const res = await chrome.runtime.sendMessage({
        type: "popup_inject_hud_context",
      });
      if (!res?.ok) {
        showToast(res?.error || "Failed to fetch HUD context");
        return;
      }
      if (res.text && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(res.text);
        } catch {
          // clipboard write is best-effort
        }
      }
      if (res.injected) {
        showToast("Injected HUD context into Muse composer (also copied)");
      } else {
        showToast("Copied HUD context to clipboard (open muse.ai to inject)");
      }
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnInjectContext.disabled = false;
    }
  })();
});

btnSyncQuota.addEventListener("click", () => {
  void (async () => {
    btnSyncQuota.disabled = true;
    showToast("Reading Muse usage quota…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup_sync_quota" });
      if (res?.ok) {
        showToast("Quota synced to Agent HUD");
      } else {
        showToast(res?.error || "Quota sync failed");
      }
      await refresh();
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnSyncQuota.disabled = false;
    }
  })();
});

btnFocus.addEventListener("click", () => {
  void focusTab(undefined);
});

btnPing.addEventListener("click", () => {
  void (async () => {
    btnPing.disabled = true;
    showToast("Pinging native host…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup_ping" });
      showToast(res?.ok ? "Ping sent" : res?.error || "Native host offline");
      await new Promise((r) => setTimeout(r, 250));
      await refresh();
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnPing.disabled = false;
    }
  })();
});

btnReconnect.addEventListener("click", () => {
  void (async () => {
    btnReconnect.disabled = true;
    showToast("Reconnecting native host…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup_reconnect" });
      showToast(res?.ok ? "Reconnected" : res?.error || "Reconnect failed");
      await refresh();
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnReconnect.disabled = false;
    }
  })();
});

void refresh();
