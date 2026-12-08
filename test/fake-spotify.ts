// An in-memory stand-in for api.spotify.com and accounts.spotify.com, shaped
// after the post-February-2026 Web API (/playlists/{id}/items, entry.item,
// POST /me/playlists). Tests point SPOTTED_API_BASE / SPOTTED_ACCOUNTS_BASE at it.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  auth: string | undefined;
}

export interface FakePlaylist {
  id: string;
  name: string;
  owner: string;
  public: boolean;
  snapshot: number;
  uris: string[];
}

export const ME = "kyle_user";

export function track(n: number): string {
  return `spotify:track:${"t".repeat(2)}${String(n).padStart(20, "0")}`;
}

function trackObj(uri: string) {
  const n = Number(uri.slice(-4));
  return { type: "track", uri, name: `Song ${n}`, artists: [{ name: `Artist ${n}` }], album: { name: `Album ${n}` }, duration_ms: 200_000, explicit: false };
}

export class FakeSpotify {
  server: Server;
  base = "";
  calls: Recorded[] = [];
  playlists = new Map<string, FakePlaylist>();
  /** Response for GET /me/player; undefined = 204 nothing playing. */
  player: { context?: string; uri?: string; device?: string } | undefined;
  /** Queue of forced responses for the next matching calls: [path-prefix, status, headers]. */
  forced: Array<{ path: string; status: number; headers?: Record<string, string>; body?: unknown }> = [];
  /** Accepted access tokens. */
  validTokens = new Set<string>();
  refreshToken = "rt-initial";
  rotateRefresh = false;
  tokenSeq = 0;
  private nextId = 1;

  constructor() {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  addPlaylist(name: string, owner: string, uris: string[]): FakePlaylist {
    const id = `pl${String(this.nextId++).padStart(6, "0")}`;
    const p: FakePlaylist = { id, name, owner, public: false, snapshot: 1, uris: [...uris] };
    this.playlists.set(id, p);
    return p;
  }

  snap(p: FakePlaylist): string {
    return `snap-${p.id}-${p.snapshot}`;
  }

  apiCalls(): Recorded[] {
    return this.calls.filter((c) => c.path !== "/api/token");
  }

  private plJson(p: FakePlaylist) {
    return { id: p.id, uri: `spotify:playlist:${p.id}`, name: p.name, owner: { id: p.owner, display_name: p.owner }, public: p.public, snapshot_id: this.snap(p), items: { total: p.uris.length } };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body: any;
    if (raw) {
      body = req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    }
    const path = url.pathname.replace(/^\/v1/, "");
    const rec: Recorded = { method: req.method!, path, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization };
    this.calls.push(rec);
    const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers });
      res.end(json !== undefined ? JSON.stringify(json) : undefined);
    };

    if (path === "/api/token") return this.token(body ?? {}, send);

    const forced = this.forced.findIndex((f) => path.startsWith(f.path));
    if (forced !== -1) {
      const f = this.forced.splice(forced, 1)[0]!;
      return send(f.status, f.body ?? { error: { status: f.status, message: "forced" } }, f.headers);
    }
    const tok = rec.auth?.replace(/^Bearer /, "");
    if (!tok || !this.validTokens.has(tok)) return send(401, { error: { status: 401, message: "The access token expired" } });

    const m = req.method;
    let pm: RegExpExecArray | null;
    if (m === "GET" && path === "/me") return send(200, { id: ME, display_name: "Kyle", account_id: "acct-1" });
    if (m === "GET" && path === "/search") {
      const limit = Number(rec.query.limit);
      if (limit > 10) return send(400, { error: { status: 400, message: "Invalid limit" } });
      const types = (rec.query.type ?? "").split(",");
      const out: any = {};
      if (types.includes("track")) out.tracks = { total: 3, items: [1, 2, 3].slice(0, limit).map((n) => trackObj(track(n))) };
      if (types.includes("playlist")) out.playlists = { total: 1, items: [null, { uri: "spotify:playlist:x1", name: "Other", owner: { id: "someone" } }] };
      return send(200, out);
    }
    if (m === "GET" && path === "/me/player/devices") {
      return send(200, { devices: [{ id: "dev1", name: "Kitchen", type: "Speaker", is_active: true, is_private_session: false, is_restricted: false, volume_percent: 40, supports_volume: true }] });
    }
    if (m === "GET" && path === "/me/player") {
      if (!this.player) return send(204);
      return send(200, {
        is_playing: true,
        progress_ms: 12_000,
        item: this.player.uri ? trackObj(this.player.uri) : null,
        context: this.player.context ? { type: "playlist", uri: this.player.context } : null,
        device: { id: this.player.device ?? "dev1", name: "Kitchen", type: "Speaker", is_active: true, volume_percent: 40 },
        shuffle_state: false,
        repeat_state: "off",
      });
    }
    if (path.startsWith("/me/player/")) {
      if (m === "GET" && path === "/me/player/queue") return send(200, { currently_playing: this.player?.uri ? trackObj(this.player.uri) : null, queue: [trackObj(track(9))] });
      if (m === "GET" && path === "/me/player/recently-played") {
        return send(200, { items: [{ played_at: "2026-12-08T10:00:00Z", context: null, track: trackObj(track(7)) }], cursors: { after: "1", before: "0" } });
      }
      if (!this.player && path !== "/me/player/play") return send(404, { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } });
      return send(204);
    }
    if (m === "PUT" && path === "/me/player") return send(204);
    if (m === "GET" && path === "/me/playlists") {
      const all = [...this.playlists.values()];
      const offset = Number(rec.query.offset ?? 0);
      const limit = Number(rec.query.limit ?? 20);
      const page = all.slice(offset, offset + limit);
      return send(200, { total: all.length, offset, items: page.map((p) => this.plJson(p)), next: offset + limit < all.length ? "more" : null });
    }
    if (m === "POST" && path === "/me/playlists") {
      const p = this.addPlaylist(body.name, ME, []);
      p.public = body.public ?? true;
      return send(201, this.plJson(p));
    }
    if ((pm = /^\/playlists\/([^/]+)$/.exec(path)) && m === "GET") {
      const p = this.playlists.get(pm[1]!);
      return p ? send(200, this.plJson(p)) : send(404, { error: { status: 404, message: "Not found" } });
    }
    if ((pm = /^\/playlists\/([^/]+)\/items$/.exec(path))) {
      const p = this.playlists.get(pm[1]!);
      if (!p) return send(404, { error: { status: 404, message: "Not found" } });
      if (m === "GET") {
        const offset = Number(rec.query.offset ?? 0);
        const limit = Number(rec.query.limit ?? 100);
        const items = p.uris.slice(offset, offset + limit).map((u) => ({ added_at: "2026-12-01T00:00:00Z", item: trackObj(u) }));
        return send(200, { total: p.uris.length, items, next: offset + limit < p.uris.length ? "more" : null });
      }
      if (p.owner !== ME) return send(403, { error: { status: 403, message: "Forbidden" } });
      if (m === "POST") {
        const at = body.position ?? p.uris.length;
        p.uris.splice(at, 0, ...body.uris);
      } else if (m === "DELETE") {
        if (body.snapshot_id !== this.snap(p)) return send(400, { error: { status: 400, message: "Invalid snapshot id" } });
        const drop = new Set(body.items.map((i: { uri: string }) => i.uri));
        p.uris = p.uris.filter((u) => !drop.has(u));
      } else if (m === "PUT") {
        if (body.snapshot_id !== this.snap(p)) return send(400, { error: { status: 400, message: "Invalid snapshot id" } });
        const len = body.range_length ?? 1;
        const moved = p.uris.slice(body.range_start, body.range_start + len);
        const rest = [...p.uris.slice(0, body.range_start), null, ...p.uris.slice(body.range_start + len)];
        const ins = body.insert_before > body.range_start ? body.insert_before - len + 1 : body.insert_before;
        rest.splice(ins, 0, ...moved);
        p.uris = rest.filter((u): u is string => u !== null);
      }
      p.snapshot++;
      return send(m === "POST" ? 201 : 200, { snapshot_id: this.snap(p) });
    }
    return send(404, { error: { status: 404, message: `fake: no route ${m} ${path}` } });
  }

  private token(form: Record<string, string>, send: (s: number, j?: unknown) => void) {
    const issue = () => {
      const t = `at-${++this.tokenSeq}`;
      this.validTokens.add(t);
      return t;
    };
    if (form.grant_type === "authorization_code") {
      if (!form.code_verifier || form.code !== "good-code" || !form.client_id) return send(400, { error: "invalid_grant" });
      return send(200, { access_token: issue(), token_type: "Bearer", expires_in: 3600, refresh_token: this.refreshToken, scope: "playlist-read-private" });
    }
    if (form.grant_type === "refresh_token") {
      if (form.refresh_token !== this.refreshToken || !form.client_id) return send(400, { error: "invalid_grant", error_description: "Refresh token revoked" });
      const out: Record<string, unknown> = { access_token: issue(), token_type: "Bearer", expires_in: 3600 };
      if (this.rotateRefresh) {
        this.refreshToken = `rt-${this.tokenSeq}`;
        out.refresh_token = this.refreshToken;
      }
      return send(200, out);
    }
    return send(400, { error: "unsupported_grant_type" });
  }
}
