import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

/**
 * Exposes newline-delimited JSON over a local Unix socket or Windows named pipe.
 * A per-session JSON manifest lets Neovim discover all running pi processes.
 */

type Transport = "unix" | "pipe";

interface SessionManifest {
  id: string;
  transport: Transport;
  endpoint: string;
  cwd: string;
  pid: number;
  startedAt: string;
}

const IS_WINDOWS = process.platform === "win32";
const SESSION_DIR = IS_WINDOWS
  ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), "pi-nvim", "sessions")
  : path.join(os.tmpdir(), "pi-nvim-sessions");
const LEGACY_LATEST_LINK = path.join(os.tmpdir(), "pi-nvim-latest.sock");

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function removeStaleManifests(): void {
  try {
    for (const name of fs.readdirSync(SESSION_DIR)) {
      if (!name.endsWith(".json")) continue;
      const manifestPath = path.join(SESSION_DIR, name);
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as SessionManifest;
        if (!Number.isInteger(manifest.pid) || !processIsAlive(manifest.pid)) {
          fs.unlinkSync(manifestPath);
          if (manifest.transport === "unix") {
            try {
              fs.unlinkSync(manifest.endpoint);
            } catch {}
          }
        }
      } catch {
        try {
          fs.unlinkSync(manifestPath);
        } catch {}
      }
    }
  } catch {}
}

export default function (pi: ExtensionAPI) {
  let server: net.Server | null = null;
  let manifest: SessionManifest | null = null;
  let manifestPath: string | null = null;

  pi.on("session_start", async (_event, ctx) => {
    const id = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const transport: Transport = IS_WINDOWS ? "pipe" : "unix";
    const endpoint = IS_WINDOWS
      ? `\\\\.\\pipe\\pi-nvim-${id}`
      : path.join(SESSION_DIR, `${id}.sock`);

    try {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
      removeStaleManifests();
    } catch {}

    if (!IS_WINDOWS) {
      try {
        fs.unlinkSync(endpoint);
      } catch {}
    }

    manifest = {
      id,
      transport,
      endpoint,
      cwd: ctx.cwd,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    manifestPath = path.join(SESSION_DIR, `${id}.json`);

    server = net.createServer((conn) => {
      let buffer = "";
      conn.on("data", (data) => {
        buffer += data.toString();
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line) handleMessage(line, conn);
        }
      });
      conn.on("error", () => {});
    });

    server.listen(endpoint, () => {
      try {
        fs.writeFileSync(manifestPath!, JSON.stringify(manifest), { mode: 0o600 });
      } catch {}

      // Keep the legacy convenience symlink on Unix for external clients.
      if (!IS_WINDOWS) {
        try {
          fs.unlinkSync(LEGACY_LATEST_LINK);
        } catch {}
        try {
          fs.symlinkSync(endpoint, LEGACY_LATEST_LINK);
        } catch {}
      }
    });

    server.on("error", (err) => {
      ctx.ui.notify(`pi-nvim error: ${err.message}`, "error");
    });
  });

  function handleMessage(raw: string, conn: net.Socket) {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === "ping") {
        respond(conn, { ok: true, type: "pong" });
      } else if (msg.type === "prompt" && typeof msg.message === "string") {
        process.stdout.write("\x1b[?1049h\x1b[?1049l");
        pi.sendUserMessage(msg.message, { deliverAs: "followUp" });
        respond(conn, { ok: true });
      } else {
        respond(conn, { ok: false, error: `Unknown command type: ${msg.type}` });
      }
    } catch (e: any) {
      respond(conn, { ok: false, error: `Parse error: ${e.message}` });
    }
  }

  function respond(conn: net.Socket, obj: unknown) {
    try {
      conn.write(JSON.stringify(obj) + "\n");
    } catch {}
  }

  function cleanup() {
    if (server) {
      server.close();
      server = null;
    }
    if (manifest?.transport === "unix") {
      try {
        fs.unlinkSync(manifest.endpoint);
      } catch {}
      try {
        if (fs.readlinkSync(LEGACY_LATEST_LINK) === manifest.endpoint) {
          fs.unlinkSync(LEGACY_LATEST_LINK);
        }
      } catch {}
    }
    if (manifestPath) {
      try {
        fs.unlinkSync(manifestPath);
      } catch {}
    }
  }

  pi.on("session_shutdown", async () => cleanup());
  process.on("exit", cleanup);

  pi.registerCommand("pi-nvim-info", {
    description: "Show pi-nvim IPC endpoint",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        manifest ? `${manifest.transport}: ${manifest.endpoint}` : "pi-nvim not active",
        manifest ? "info" : "warning",
      );
    },
  });
}
