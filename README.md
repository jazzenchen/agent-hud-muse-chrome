# Agent HUD for Meta Muse (Chrome Extension + Native Bridge)

将 [Meta Muse](https://muse.ai/) 浏览器标签页以**无端口、原生消息（Native Messaging）**方式接入 Agent HUD 标准插件体系（`custom-muse`）：实时同步会话与轮次状态、支持从 Agent HUD 远程发消息/新开对话/中断/聚焦标签页，并支持同步 Muse 周限额与额外额度。

Connects [Meta Muse](https://muse.ai/) browser tabs to Agent HUD's standard `custom-muse` plugin system (port-free, via Chrome Native Messaging + Unix domain socket): live session/turn reporting, remote control (`send_message`, `start_session`, `interrupt`, `focus`), and on-demand Muse usage quota sync.

---

## 架构 / Architecture

```text
https://muse.ai/* (Content Script: muse-adapter.js)
        │  chrome.runtime messages
        ▼
MV3 Service Worker (background.js)
        │  Chrome Native Messaging (stdin/stdout 4-byte LE framing)
        ▼
host/bridge.mjs  (Node.js >= 20, zero dependencies)
   ├──▶ <Agent HUD data_dir>/custom-bridge.sock  (NDJSON v1 bidirectional)
   ├──▶ Fallback: ~/.agent-hud/bin/agent-hud hook custom-muse
   └──▶ Local test socket: ~/.agent-hud/bridges/muse-ctl.sock (scripts/ctl.mjs)
```

---

## 快速安装 / Quick Install

### 1. 在 Chrome 加载扩展 / Load Unpacked Extension

1. 打开 `chrome://extensions`（Open `chrome://extensions`）。
2. 开启右上角 **开发者模式**（Enable **Developer mode**）。
3. 点击 **加载已解压的扩展程序**（Click **Load unpacked**），选择本仓库的 `extension/` 目录。
4. 复制扩展卡片上显示的 32 位 **Extension ID**（Copy the 32-character Extension ID）。

### 2. 安装 Native Messaging Host 并注册 `custom-muse`

Requires **Node.js >= 20**.

```bash
./scripts/install.sh --id <YOUR_32_CHAR_EXTENSION_ID>
```

可选指定浏览器 / Optional browser flag (`chrome` | `chromium` | `brave` | `arc` | `edge`):

```bash
./scripts/install.sh --id <YOUR_32_CHAR_EXTENSION_ID> --browser arc
```

安装脚本会自动完成：
- 生成带 Node 绝对路径的 `host/run-bridge.sh`（避免 macOS Chrome 启动原生宿主时 `PATH` 缺少 Homebrew/nvm）。
- 写入 Chrome `NativeMessagingHosts/app.agenthud.muse.json`。
- 在 Agent HUD 的 `<data_dir>/custom-agents.json` 中注册 `"custom-muse": "Muse"`（若尚未注册）。

### 3. 刷新扩展并打开 Muse / Reload & Use

1. 在 `chrome://extensions` 点击本扩展的 **刷新** 按钮。
2. 打开或刷新 `https://muse.ai/`。
3. 点击扩展图标查看状态面板：
   - **Connected**：已通过 `custom-bridge.sock` 双向连接 Agent HUD。
   - **Hook Fallback**：Agent HUD 未开启 `custom-bridge.sock` 时，自动降级为调用 `~/.agent-hud/bin/agent-hud hook custom-muse` 上报事件。

---

## 本地调试 CLI / Local Control CLI (`scripts/ctl.mjs`)

可通过本地控制 socket `~/.agent-hud/bridges/muse-ctl.sock` 直接测试扩展指令：

```bash
# 查看桥接状态 / Check bridge status
node scripts/ctl.mjs status

# 聚焦 Muse 标签页 / Focus active Muse tab
node scripts/ctl.mjs focus

# 同步 Muse 用量配额 / Sync Muse usage quota
node scripts/ctl.mjs quota

# 发送消息到当前对话 / Send message to active Muse chat
node scripts/ctl.mjs send "Hello from Agent HUD"

# 新开对话并发送首条消息 / Start a new chat
node scripts/ctl.mjs start "Explain MV3 service workers"

# 停止当前生成 / Interrupt current generation
node scripts/ctl.mjs interrupt
```

---

## 协议说明 / Shared Protocol v1

- **Upstream** (Bridge → Agent HUD):
  - `{"type":"hello","agent_id":"custom-muse","name":"Muse","version":1,"capabilities":{"send":true,"start":true,"interrupt":true,"focus":true,"quota":true}}`
  - `{"type":"event","event":{"type":"session.created"|"session.turn.started"|"session.turn.completed"|"session.turn.interrupted"|"session.waiting"|"session.ended",...}}`
  - `{"type":"quota","provider":"muse","quota":{"week":12,"extra":40,"amount":"1.20","unit":"亿","weekReset":1735689600000,"at":1735000000000}}`
  - `{"type":"command_result","id":"...","ok":true,"session_id":"...","error":"..."}`
- **Downstream** (Agent HUD → Bridge):
  - `{"type":"command","id":"...","action":"send_message"|"start_session"|"interrupt"|"focus"|"sync_quota","session_id":"...","text":"...","title":"..."}`

---

## 故障排查 / Troubleshooting

- **Popup 显示 `Disconnected` / `Native host has exited`**：
  - 确认已运行 `./scripts/install.sh --id <Extension ID>` 且 ID 与 `chrome://extensions` 一致。
  - 开启调试日志可设置环境变量 `AGENT_HUD_MUSE_DEBUG=1`。
- **Agent HUD 未显示 `custom-muse` 会话**：
  - 检查 Agent HUD 数据目录（macOS 默认 `~/Library/Application Support/app.agenthud.mac/custom-agents.json`）中是否包含 `"custom-muse": "Muse"`。
  - 如使用自定义数据目录，请设置 `AGENTHUD_DATA_DIR`。
