#!/usr/bin/env node
// Standalone CLI: promote a headless gador daemon to a display-capable runtime
// (visible AgentViewWindow mounting) without losing shared spaces/pages.
import { promoteDaemon } from "../protocol/daemon-promote.mjs";

function printUsage() {
  const usage = `gador-promote — promote a headless gador daemon to display-capable mode

Usage:
  gador-promote [--desktop] [--no-restore] [--launcher <path>] [--user-data-dir <dir>]
                [--agent-socket <path>] [--timeout <ms>] [--help]

Flags:
  --desktop              Promote to the full desktop browser (default: display-capable daemon)
  --no-restore           Do not recreate the snapshotted shared spaces/pages
  --launcher <path>      gador launcher binary (default: GADOR_LAUNCHER_BIN / installed bin)
  --user-data-dir <dir>  gador profile dir (default: GADOR_DATA_DIR / \$XDG_CONFIG_HOME/gador)
  --agent-socket <path>  control UDS (default: AGENT_KERNEL_SOCKET / \$XDG_RUNTIME_DIR/gador/ctl.sock)
  --timeout <ms>         readiness timeout in ms (default: 15000)
  --help                 Show this help

Notes:
  - Private (OTR) spaces are never restored: their in-memory cookies die with the daemon.
  - If no usable Wayland/X11 display is detected, nothing is stopped and the command fails
    with ERR_VIEW_MOUNT_UNAVAILABLE (data.promoteBlockedReason = "no_display").
`;
  process.stdout.write(usage);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function str(flags, key) {
  return typeof flags[key] === "string" ? flags[key] : undefined;
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printUsage();
    return;
  }

  const result = await promoteDaemon({
    target: flags.desktop ? "desktop" : "daemon",
    restoreShared: !flags["no-restore"],
    includeHostPages: true,
    launcherBin: str(flags, "launcher"),
    dataDir: str(flags, "user-data-dir"),
    socketPath: str(flags, "agent-socket") || str(flags, "socket"),
    timeoutMs: str(flags, "timeout") !== undefined ? Number(str(flags, "timeout")) : undefined,
  });

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(
    JSON.stringify(
      {
        error: err?.message || String(err),
        code: err?.code || "ERR_PROMOTE_FAILED",
        ...(err?.data ? { data: err.data } : {}),
      },
      null,
      2
    ) + "\n"
  );
  process.exit(1);
});
