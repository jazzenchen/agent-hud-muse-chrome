#!/usr/bin/env node
/**
 * Agent HUD for Meta Muse — Local Control CLI
 *
 * Talks to the live Native Messaging host over `~/.agent-hud/bridges/muse-ctl.sock`.
 *
 * Examples:
 *   node scripts/ctl.mjs status
 *   node scripts/ctl.mjs focus
 *   node scripts/ctl.mjs quota
 *   node scripts/ctl.mjs send "Summarize this page" --session muse-abc123
 *   node scripts/ctl.mjs start "Hello Muse" --title "Quick test"
 *   node scripts/ctl.mjs interrupt
 */

import net from "node:net";
import os from "node:os";
import path from "node:path";

const CTL_SOCK = path.join(os.homedir(), ".agent-hud", "bridges", "muse-ctl.sock");

function usage() {
  console.log(`Usage: node scripts/ctl.mjs <command> [args] [options]

Commands:
  status                          Show bridge & Agent HUD connection status
  send <text> [--session <id>]    Send a message to an active Muse tab
  start [text] [--title <title>]  Start a new Muse chat (optionally send initial text)
  interrupt [--session <id>]      Stop the current Muse generation
  focus [--session <id>]          Bring the Muse tab to front
  quota [--session <id>]          Trigger Muse usage quota sync`);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--session" || arg === "-s") {
      flags.session = argv[++i] || "";
    } else if (arg === "--title" || arg === "-t") {
      flags.title = argv[++i] || "";
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function sendRequest(payload) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(CTL_SOCK);
    let buf = "";
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      client.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    client.setTimeout(22000, () => {
      finish(new Error("Timed out waiting for muse-ctl.sock response"));
    });

    client.on("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });

    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(new Error(`Invalid JSON response: ${err.message}`));
        }
      }
    });

    client.on("error", (err) => {
      finish(
        new Error(
          `Cannot connect to ${CTL_SOCK} (${err.code || err.message}). Is the Chrome extension loaded and connected?`,
        ),
      );
    });

    client.on("end", () => {
      if (!settled) {
        finish(new Error("Connection closed before response"));
      }
    });
  });
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || flags.help) {
    usage();
    process.exit(cmd ? 0 : 1);
  }

  let payload;
  switch (cmd) {
    case "status":
      payload = { type: "status" };
      break;
    case "send": {
      const text = positional.slice(1).join(" ").trim();
      if (!text) {
        console.error("Error: send requires message text.");
        process.exit(1);
      }
      payload = {
        type: "command",
        action: "send_message",
        session_id: flags.session || "",
        text,
      };
      break;
    }
    case "start": {
      const text = positional.slice(1).join(" ").trim();
      payload = {
        type: "command",
        action: "start_session",
        text,
        title: flags.title || "",
      };
      break;
    }
    case "interrupt":
      payload = {
        type: "command",
        action: "interrupt",
        session_id: flags.session || "",
      };
      break;
    case "focus":
      payload = {
        type: "command",
        action: "focus",
        session_id: flags.session || "",
      };
      break;
    case "quota":
      payload = {
        type: "command",
        action: "sync_quota",
        session_id: flags.session || "",
      };
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }

  try {
    const res = await sendRequest(payload);
    console.log(JSON.stringify(res, null, 2));
    if (res && res.ok === false) {
      process.exit(1);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

void main();
