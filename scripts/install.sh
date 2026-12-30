#!/usr/bin/env bash
set -euo pipefail

# Agent HUD for Meta Muse — Native Messaging Host & Custom Agent Installer (macOS / Linux)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BRIDGE_JS="${REPO_DIR}/host/bridge.mjs"
WRAPPER_SH="${REPO_DIR}/host/run-bridge.sh"
HOST_NAME="app.agenthud.muse"
AGENT_ID="custom-muse"
AGENT_DISPLAY_NAME="Muse"

EXTENSION_ID=""
BROWSER="chrome"

usage() {
  cat <<EOF
Usage: $(basename "$0") [--id <CHROME_EXTENSION_ID>] [--browser chrome|chromium|brave|arc|edge]

Installs the Chrome Native Messaging host manifest (${HOST_NAME}.json)
and registers "${AGENT_ID}" in Agent HUD's custom-agents.json.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --id)
      EXTENSION_ID="${2:-}"
      shift 2
      ;;
    --browser)
      BROWSER="${2:-chrome}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ -z "${EXTENSION_ID}" ]]; then
        EXTENSION_ID="$1"
        shift
      else
        echo "Unknown argument: $1" >&2
        usage >&2
        exit 1
      fi
      ;;
  esac
done

if [[ -z "${EXTENSION_ID}" ]]; then
  echo "Load the unpacked extension from: ${REPO_DIR}/extension"
  echo "Then copy the 32-character Extension ID from chrome://extensions"
  read -r -p "Chrome Extension ID: " EXTENSION_ID
fi

EXTENSION_ID="$(echo "${EXTENSION_ID}" | tr -d '[:space:]')"
if [[ -z "${EXTENSION_ID}" ]]; then
  echo "Error: Extension ID cannot be empty." >&2
  exit 1
fi

if [[ ! "${EXTENSION_ID}" =~ ^[a-p]{32}$ ]]; then
  echo "Warning: '${EXTENSION_ID}' does not match the standard 32-char Chrome extension ID format ([a-p]{32}). Continuing anyway..." >&2
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js (>=20) is required but 'node' was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p "process.versions.node.split('.')[0]")"
if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "Error: Node.js >=20 is required (found v${NODE_MAJOR})." >&2
  exit 1
fi

chmod +x "${BRIDGE_JS}"

# Generate a thin launcher with the resolved absolute Node binary path,
# because Chrome launches Native Messaging hosts with a minimal PATH on macOS.
cat > "${WRAPPER_SH}" <<EOF
#!/usr/bin/env bash
exec "${NODE_BIN}" "${BRIDGE_JS}" "\$@"
EOF
chmod +x "${WRAPPER_SH}"

OS_NAME="$(uname -s)"
if [[ "${OS_NAME}" == "Darwin" ]]; then
  case "${BROWSER}" in
    chrome)   NMH_DIR="${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts" ;;
    chromium) NMH_DIR="${HOME}/Library/Application Support/Chromium/NativeMessagingHosts" ;;
    brave)    NMH_DIR="${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" ;;
    arc)      NMH_DIR="${HOME}/Library/Application Support/Arc/User Data/NativeMessagingHosts" ;;
    edge)     NMH_DIR="${HOME}/Library/Application Support/Microsoft Edge/NativeMessagingHosts" ;;
    *)
      echo "Unsupported browser: ${BROWSER}" >&2
      exit 1
      ;;
  esac
elif [[ "${OS_NAME}" == "Linux" ]]; then
  case "${BROWSER}" in
    chrome)   NMH_DIR="${HOME}/.config/google-chrome/NativeMessagingHosts" ;;
    chromium) NMH_DIR="${HOME}/.config/chromium/NativeMessagingHosts" ;;
    brave)    NMH_DIR="${HOME}/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts" ;;
    edge)     NMH_DIR="${HOME}/.config/microsoft-edge/NativeMessagingHosts" ;;
    *)
      echo "Unsupported browser: ${BROWSER}" >&2
      exit 1
      ;;
  esac
else
  echo "Unsupported OS: ${OS_NAME}" >&2
  exit 1
fi

mkdir -p "${NMH_DIR}"
MANIFEST_PATH="${NMH_DIR}/${HOST_NAME}.json"

"${NODE_BIN}" -e '
const fs = require("node:fs");
const [manifestPath, hostName, wrapperPath, extId] = process.argv.slice(1);
const manifest = {
  name: hostName,
  description: "Agent HUD Native Messaging Host for Meta Muse",
  path: wrapperPath,
  type: "stdio",
  allowed_origins: [`chrome-extension://${extId}/`],
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
' "${MANIFEST_PATH}" "${HOST_NAME}" "${WRAPPER_SH}" "${EXTENSION_ID}"

echo "Wrote Native Messaging manifest: ${MANIFEST_PATH}"

# Register custom-muse in Agent HUD's custom-agents.json if not already present.
resolve_data_dir() {
  if [[ -n "${AGENTHUD_DATA_DIR:-}" ]]; then
    echo "${AGENTHUD_DATA_DIR}"
    return
  fi
  if [[ -n "${AGENT_HUD_DATA_DIR:-}" ]]; then
    echo "${AGENT_HUD_DATA_DIR}"
    return
  fi
  if [[ "${OS_NAME}" == "Darwin" ]]; then
    local app_support="${HOME}/Library/Application Support"
    for candidate in "app.agenthud.mac" "app.agenthud.next" "AgentHUD" "AgentHUDPrivate"; do
      if [[ -d "${app_support}/${candidate}" ]]; then
        echo "${app_support}/${candidate}"
        return
      fi
    done
    echo "${app_support}/app.agenthud.mac"
  else
    local xdg="${XDG_DATA_HOME:-${HOME}/.local/share}"
    echo "${xdg}/app.agenthud.linux"
  fi
}

DATA_DIR="$(resolve_data_dir)"
mkdir -p "${DATA_DIR}"
REGISTRY_PATH="${DATA_DIR}/custom-agents.json"

"${NODE_BIN}" -e '
const fs = require("node:fs");
const [registryPath, agentId, agentName] = process.argv.slice(1);
let data = {};
if (fs.existsSync(registryPath)) {
  try {
    data = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  } catch (err) {
    console.error(`Warning: could not parse ${registryPath}: ${err.message}`);
    process.exit(1);
  }
}
if (!(agentId in data)) {
  data[agentId] = agentName;
  fs.writeFileSync(registryPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  console.log(`Registered "${agentId}": "${agentName}" in ${registryPath}`);
} else {
  console.log(`"${agentId}" already registered in ${registryPath}`);
}
' "${REGISTRY_PATH}" "${AGENT_ID}" "${AGENT_DISPLAY_NAME}"

echo ""
echo "Done! Reload the extension in chrome://extensions and open https://muse.ai/."
