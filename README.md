# Agent HUD for Meta Muse (Chrome Extension)

将 [Meta Muse](https://muse.ai/) 浏览器标签页以**零配置、无端口、原生消息（Native Messaging）**方式接入 Agent HUD 标准插件体系（`custom-muse`）：安装扩展后自动向 Agent HUD 上报，在 **Settings → Experimental → Custom agents** 中一键启用，即可实时同步会话与轮次状态、远程发消息/新开对话/中断/聚焦标签页，并同步 Muse 周限额与额外额度。

Connects [Meta Muse](https://muse.ai/) browser tabs to Agent HUD's standard `custom-muse` plugin system with **zero-config auto-discovery** (no terminal script and no Node.js required when using Agent HUD's built-in `app.agenthud.bridge` host): live session/turn reporting, remote control (`send_message`, `start_session`, `interrupt`, `focus`), and on-demand Muse usage quota sync.

Fixed Chrome Extension ID: `fhbefaecagbbaejnpobgiclkadmmmcfa`

---

## 零配置安装 / Zero-Config Quick Install (Recommended)

### 1. 在 Chrome 加载扩展 / Load Unpacked Extension

1. 打开 `chrome://extensions`（Open `chrome://extensions`）。
2. 开启右上角 **开发者模式**（Enable **Developer mode**）。
3. 点击 **加载已解压的扩展程序**（Click **Load unpacked**），选择本仓库的 `extension/` 目录。
4. 扩展内置固定公钥（ID：`fhbefaecagbbaejnpobgiclkadmmmcfa`），会自动连接 Agent HUD 内置原生宿主 `app.agenthud.bridge`。

### 2. 在 Agent HUD 中一键启用 / One-Click Enable in Agent HUD

1. 打开 Agent HUD 的 **Settings → Experimental → Custom agents**。
2. 在 **Browser extensions / Connected bridges** 列表中看到 **Muse**，点击 **Enable** 即可立即生效。
3. 打开或刷新 `https://muse.ai/` 即可开始使用。

---

## 架构 / Architecture

```text
https://muse.ai/* (Content Script: muse-adapter.js)
        │  chrome.runtime messages
        ▼
MV3 Service Worker (background.js)
        │  1. Primary: chrome.runtime.connectNative("app.agenthud.bridge")  [Agent HUD built-in relay]
        │  2. Fallback: chrome.runtime.connectNative("app.agenthud.muse")   [Optional Node.js host/bridge.mjs]
        ▼
<Agent HUD data_dir>/custom-bridge.sock  (NDJSON v1 bidirectional)
```

---

## 传统独立宿主安装（可选 / Legacy Standalone Fallback）

如果你的 Agent HUD 版本尚未内置 `app.agenthud.bridge`，或希望使用本地 `scripts/ctl.mjs` 调试 CLI，可以运行独立 Node.js（>=20）原生宿主安装脚本：

```bash
./scripts/install.sh --id fhbefaecagbbaejnpobgiclkadmmmcfa
```

可选指定浏览器（`chrome` | `chromium` | `brave` | `arc` | `edge`）：

```bash
./scripts/install.sh --id fhbefaecagbbaejnpobgiclkadmmmcfa --browser arc
```

### 本地调试 CLI / Local Control CLI (`scripts/ctl.mjs`)

仅在启用独立宿主 `host/bridge.mjs` 时可用，通过 `~/.agent-hud/bridges/muse-ctl.sock` 直接向扩展发送指令：

```bash
node scripts/ctl.mjs status
node scripts/ctl.mjs focus
node scripts/ctl.mjs quota
node scripts/ctl.mjs send "Hello from Agent HUD"
node scripts/ctl.mjs start "Explain MV3 service workers"
node scripts/ctl.mjs interrupt
```

---

## 协议说明 / Shared Protocol v1

- **Upstream** (Extension / Bridge → Agent HUD):
  - `{"type":"hello","agent_id":"custom-muse","name":"Muse","version":1,"browser":"Chrome","extension_id":"fhbefaecagbbaejnpobgiclkadmmmcfa","capabilities":{"send":true,"start":true,"interrupt":true,"focus":true,"quota":true}}`
  - `{"type":"event","event":{"type":"session.created"|"session.turn.started"|"session.turn.completed"|"session.turn.interrupted"|"session.waiting"|"session.ended",...}}`
  - `{"type":"quota","provider":"muse","quota":{"week":12,"extra":40,"amount":"1.20","unit":"亿","weekReset":1735689600000,"at":1735000000000}}`
  - `{"type":"command_result","id":"...","ok":true,"session_id":"...","error":"..."}`
- **Downstream** (Agent HUD → Extension / Bridge):
  - `{"type":"hello_ack","ok":true,"enabled":true}`
  - `{"type":"command","id":"...","action":"send_message"|"start_session"|"interrupt"|"focus"|"sync_quota","session_id":"...","text":"...","title":"..."}`

---

## 故障排查 / Troubleshooting

- **Popup 显示 `Pending Enable` / `Enable in HUD Settings`**：
  - 扩展已成功连接 Agent HUD，请在 **Settings → Experimental → Custom agents** 中点击 **Enable**。
- **Popup 显示 `Disconnected`**：
  - 确认 Agent HUD 已运行（内置 `app.agenthud.bridge` 会在启动时自动注册），或在 `chrome://extensions` 点击刷新扩展后点击 Popup 中的 **Reconnect**。
