// The only code that talks to api.spotify.com. Every request must match a
// fixed (method, path) allowlist of endpoints that still exist after the
// February 2026 Web API changes, so no code path (however a tool is called)
// can reach a delete, unfollow or library endpoint. 429s are retried after
// Retry-After; a 401 refreshes the access token once.

import type { Config } from "./config.ts";
import { SpotError } from "./errors.ts";

export interface AccessTokens {
  accessToken(): Promise<string>;
  invalidate(): void;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

const ID = "[A-Za-z0-9]{1,64}";
const ROUTES: ReadonlyArray<readonly [Method, RegExp]> = [
  ["GET", /^\/me$/],
  ["GET", /^\/search$/],
  ["GET", /^\/me\/player$/],
  ["PUT", /^\/me\/player$/], // transfer
  ["GET", /^\/me\/player\/devices$/],
  ["PUT", /^\/me\/player\/play$/],
  ["PUT", /^\/me\/player\/pause$/],
  ["POST", /^\/me\/player\/next$/],
  ["POST", /^\/me\/player\/previous$/],
  ["PUT", /^\/me\/player\/seek$/],
  ["PUT", /^\/me\/player\/volume$/],
  ["PUT", /^\/me\/player\/shuffle$/],
  ["PUT", /^\/me\/player\/repeat$/],
  ["GET", /^\/me\/player\/queue$/],
  ["POST", /^\/me\/player\/queue$/],
  ["GET", /^\/me\/player\/recently-played$/],
  ["GET", /^\/me\/playlists$/],
  ["POST", /^\/me\/playlists$/],
  ["GET", new RegExp(`^/playlists/${ID}$`)],
  ["GET", new RegExp(`^/playlists/${ID}/items$`)],
  ["POST", new RegExp(`^/playlists/${ID}/items$`)],
  ["PUT", new RegExp(`^/playlists/${ID}/items$`)], // reorder only: see request()
  ["DELETE", new RegExp(`^/playlists/${ID}/items$`)], // removes items from a DJ playlist, never the playlist
];

export function routeAllowed(method: string, path: string): boolean {
  return ROUTES.some(([m, re]) => m === method && re.test(path));
}

export interface RequestOpts {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SpotifyClient {
  private readonly cfg: Config;
  private readonly tokens: AccessTokens;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(cfg: Config, tokens: AccessTokens, sleep: (ms: number) => Promise<void> = sleepReal) {
    this.cfg = cfg;
    this.tokens = tokens;
    this.sleep = sleep;
  }

  async request<T = unknown>(method: Method, path: string, opts: RequestOpts = {}): Promise<T> {
    if (!routeAllowed(method, path)) {
      throw new SpotError("endpoint_refused", `${method} ${path} is not an endpoint this server may call`);
    }
    if (method === "PUT" && path.endsWith("/items")) {
      const b = (opts.body ?? {}) as Record<string, unknown>;
      // PUT .../items with `uris` REPLACES the whole playlist (and can empty it). Reorder only.
      if ("uris" in b || opts.query?.uris !== undefined || typeof b.snapshot_id !== "string") {
        throw new SpotError("endpoint_refused", "playlist replace is not allowed; reorder needs a snapshot_id");
      }
    }
    if (method === "DELETE" && typeof (opts.body as { snapshot_id?: unknown } | undefined)?.snapshot_id !== "string") {
      throw new SpotError("endpoint_refused", "removals need a snapshot_id");
    }

    const url = new URL(this.cfg.apiBase.replace(/\/$/, "") + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    let refreshed = false;
    let rateRetries = 0;
    for (;;) {
      const token = await this.tokens.accessToken();
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.body);
      } else if (method !== "GET") {
        headers["content-length"] = "0";
      }
      let res: Response;
      try {
        res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(this.cfg.requestTimeoutMs) });
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        throw new SpotError(
          name === "TimeoutError" ? "timeout" : "network_error",
          `${method} ${path} did not complete${method === "GET" ? "" : "; it may or may not have taken effect, so read state before retrying"}`,
        );
      }

      if (res.status === 429) {
        const raw = res.headers.get("retry-after");
        const waitS = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : 1;
        await res.body?.cancel();
        if (waitS > this.cfg.maxRetryAfterS || rateRetries >= 3) {
          throw new SpotError("rate_limited", `Spotify rate limit: retry after ${waitS}s`, { retry_after_s: waitS });
        }
        rateRetries++;
        console.warn(`spotify 429 on ${method} ${path}; waiting ${waitS}s (Retry-After)`);
        await this.sleep(waitS * 1000);
        continue; // a 429 was not executed, so retrying a write is safe
      }
      if (res.status === 401 && !refreshed) {
        await res.body?.cancel();
        refreshed = true;
        this.tokens.invalidate();
        continue;
      }
      if (res.status === 204 || res.status === 202) return undefined as T;
      const text = await res.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      if (!res.ok) {
        const e = (json as { error?: { message?: string; reason?: string } } | undefined)?.error;
        const reason = typeof e?.reason === "string" ? e.reason : undefined;
        const msg = typeof e?.message === "string" ? e.message : `HTTP ${res.status}`;
        const code =
          res.status === 404 && path.startsWith("/me/player")
            ? "no_active_device"
            : res.status === 403 && reason === "PREMIUM_REQUIRED"
              ? "premium_required"
              : res.status === 401
                ? "unauthorized"
                : res.status === 403
                  ? "forbidden"
                  : res.status === 404
                    ? "not_found"
                    : "spotify_error";
        throw new SpotError(code, `${method} ${path}: ${msg}`, { status: res.status, ...(reason ? { reason } : {}) });
      }
      return json as T;
    }
  }
}
