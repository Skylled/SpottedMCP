// Runtime configuration, read from the environment. On the host, Ground
// Control's registry sets SPOTTED_CLIENT_ID (`env:`) in the launchd job and
// there is no .env at all. For manual runs, main.ts also loads a .env from the
// working directory if one exists (loadDotEnv); the environment wins over it.

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Config {
  /** Always 127.0.0.1: the server is published, if ever, by tailscale serve. */
  host: string;
  port: number;
  /** Spotify app client ID (PKCE: no secret). Not secret, but required. */
  clientId: string;
  /** Directory holding token.json (0600). Created 0700 if missing. */
  tokenDir: string;
  /** Loopback redirect URI registered in the Spotify dashboard; `auth` listens on it. */
  redirectUri: string;
  /** Playlists are writable only if owned by the authorised account AND named with this prefix. */
  writePrefix: string;
  /** Host header values accepted by the MCP endpoint (DNS-rebinding guard). */
  allowedHosts: string[];
  /** Base URLs; only tests point these anywhere else. */
  apiBase: string;
  accountsBase: string;
  /** Longest Retry-After (seconds) a tool call will sleep through before giving up with rate_limited. */
  maxRetryAfterS: number;
  /** Per-request timeout to Spotify. */
  requestTimeoutMs: number;
}

export const SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "playlist-read-private",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-recently-played",
] as const;

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function intFrom(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/** Names a Spotify client secret might be stored under. PKCE needs none, so none may be set. */
export const SECRET_VARS = ["SPOTTED_CLIENT_SECRET", "SPOTIFY_CLIENT_SECRET"] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const secretVar = SECRET_VARS.find((v) => env[v] !== undefined);
  if (secretVar) {
    // Never echo the value. The point is that it shouldn't exist on this host at all.
    throw new Error(`${secretVar} is set. SpottedMCP uses PKCE and never needs the client secret: delete that line from .env (and the environment)`);
  }
  const port = intFrom(env.SPOTTED_PORT, 8328, "SPOTTED_PORT");
  const writePrefix = env.SPOTTED_PREFIX ?? "DJ ";
  if (writePrefix.trim() === "") throw new Error("SPOTTED_PREFIX must not be empty: it is the playlist write guard");
  const redirectUri = env.SPOTTED_REDIRECT_URI ?? "http://127.0.0.1:8888/callback";
  const ru = new URL(redirectUri);
  if (ru.protocol !== "http:" || ru.hostname !== "127.0.0.1") {
    throw new Error("SPOTTED_REDIRECT_URI must be http://127.0.0.1:<port>/... (Spotify rejects localhost)");
  }
  return {
    host: "127.0.0.1",
    port,
    clientId: env.SPOTTED_CLIENT_ID ?? "",
    tokenDir: resolve(expandHome(env.SPOTTED_TOKEN_DIR ?? "~/.config/spottedmcp")),
    redirectUri,
    writePrefix,
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`, ...splitList(env.SPOTTED_ALLOWED_HOSTS)],
    apiBase: env.SPOTTED_API_BASE ?? "https://api.spotify.com/v1",
    accountsBase: env.SPOTTED_ACCOUNTS_BASE ?? "https://accounts.spotify.com",
    maxRetryAfterS: intFrom(env.SPOTTED_MAX_RETRY_AFTER_S, 30, "SPOTTED_MAX_RETRY_AFTER_S"),
    requestTimeoutMs: intFrom(env.SPOTTED_REQUEST_TIMEOUT_MS, 15_000, "SPOTTED_REQUEST_TIMEOUT_MS"),
  };
}

/**
 * Loads `path` into process.env if it exists; variables already in the
 * environment win. Returns whether a file was loaded. A missing file is
 * silent (unlike `node --env-file-if-exists`, which prints a notice on
 * stderr on current Node), because no .env is the host's normal case.
 */
export function loadDotEnv(path = ".env"): boolean {
  if (!existsSync(path)) return false;
  process.loadEnvFile(path);
  return true;
}

/**
 * The startup warning for a .env readable by group or others, or undefined.
 * No file (the host's normal case: config comes from the environment) is
 * silent, as is any file that can't be statted. statSync follows a symlink
 * to the real file.
 */
export function envFileWarning(path = ".env"): string | undefined {
  let mode: number;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
  if (mode & 0o077) return `${path} is mode ${mode.toString(8)}; it should be 600: chmod 600 the file it points to`;
  return undefined;
}
