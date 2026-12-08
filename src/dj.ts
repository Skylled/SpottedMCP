// The tools' behaviour and the guards. Every playlist write goes through
// writableMeta() (owned by the authorised account AND named with the prefix)
// and checkSnapshot() (the caller's snapshot_id must still be current), and
// passes snapshot_id on to Spotify wherever the endpoint accepts one.

import type { Config } from "./config.ts";
import { SpotError } from "./errors.ts";
import type { SpotifyClient } from "./spotify.ts";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const PLAYABLE_URI = /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/;
const CONTEXT_URI = /^spotify:(playlist|album|artist|show):[A-Za-z0-9]{1,64}$/;
const SEARCH_TYPES = ["track", "album", "artist", "playlist", "show", "episode", "audiobook"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];
const PAGE = 50;
const MAX_ITEMS_SCAN = 10_000;

export function playlistId(ref: string): string {
  const s = ref.trim();
  const m =
    /^spotify:(?:user:[^:]+:)?playlist:([A-Za-z0-9]{1,64})$/.exec(s) ??
    /^https:\/\/open\.spotify\.com\/(?:[a-z-]+\/)?playlist\/([A-Za-z0-9]{1,64})(?:[?#].*)?$/.exec(s) ??
    /^([A-Za-z0-9]{1,64})$/.exec(s);
  if (!m) throw new SpotError("bad_playlist", `Not a playlist ID, URI or open.spotify.com link: ${JSON.stringify(ref)}`);
  return m[1]!;
}

function checkUris(uris: string[]): void {
  const bad = uris.filter((u) => !PLAYABLE_URI.test(u));
  if (bad.length) throw new SpotError("bad_uri", `Expected spotify:track:… or spotify:episode:… URIs, got ${JSON.stringify(bad.slice(0, 5))}`);
}

function artists(a: unknown): string[] {
  return Array.isArray(a) ? a.map((x: Json) => x?.name).filter((n): n is string => typeof n === "string") : [];
}

/** Compact view of a track or episode, so tool results stay small. */
export function itemSummary(it: Json | null | undefined): Json | null {
  if (!it) return null;
  if (it.type === "episode") {
    return { type: "episode", uri: it.uri, name: it.name, show: it.show?.name, duration_ms: it.duration_ms };
  }
  return {
    type: it.type ?? "track",
    uri: it.uri,
    name: it.name,
    artists: artists(it.artists),
    album: it.album?.name,
    duration_ms: it.duration_ms,
    explicit: it.explicit,
    is_local: it.is_local || undefined,
  };
}

function deviceSummary(d: Json | null | undefined): Json | null {
  if (!d) return null;
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    is_active: d.is_active,
    is_restricted: d.is_restricted,
    volume_percent: d.volume_percent,
    supports_volume: d.supports_volume,
  };
}

function contextPlaylistId(ctx: Json | null | undefined): string | undefined {
  const uri = typeof ctx?.uri === "string" ? ctx.uri : "";
  return /playlist:([A-Za-z0-9]{1,64})$/.exec(uri)?.[1];
}

export type ControlAction = "pause" | "resume" | "next" | "previous" | "seek" | "volume" | "shuffle" | "repeat";

export class DjService {
  private meCache: { id: string; display_name?: string } | undefined;

  private readonly api: SpotifyClient;
  private readonly cfg: Config;
  constructor(api: SpotifyClient, cfg: Config) {
    this.api = api;
    this.cfg = cfg;
  }

  private async me(): Promise<{ id: string; display_name?: string }> {
    if (!this.meCache) {
      const me = await this.api.request<Json>("GET", "/me");
      if (typeof me?.id !== "string") throw new SpotError("spotify_error", "GET /me returned no id");
      this.meCache = { id: me.id, display_name: me.display_name };
    }
    return this.meCache;
  }

  private isWritable(p: Json, meId: string): boolean {
    return p?.owner?.id === meId && typeof p?.name === "string" && p.name.startsWith(this.cfg.writePrefix);
  }

  // ---- reads ---------------------------------------------------------------

  async search(a: { query: string; types?: SearchType[]; limit?: number; offset?: number; market?: string }): Promise<Json> {
    const types = a.types?.length ? a.types : ["track"];
    const r = await this.api.request<Json>("GET", "/search", {
      query: { q: a.query, type: types.join(","), limit: Math.min(a.limit ?? 10, 10), offset: a.offset, market: a.market },
    });
    const out: Json = {};
    for (const t of types) {
      const page = r?.[`${t}s`];
      if (!page) continue;
      const items = (page.items ?? []).filter(Boolean);
      out[`${t}s`] = {
        total: page.total,
        items: items.map((it: Json) =>
          t === "track" || t === "episode"
            ? itemSummary(it)
            : t === "playlist"
              ? { uri: it.uri, name: it.name, owner: it.owner?.display_name ?? it.owner?.id }
              : t === "album"
                ? { uri: it.uri, name: it.name, artists: artists(it.artists), release_date: it.release_date }
                : { uri: it.uri, name: it.name },
        ),
      };
    }
    return out;
  }

  async devices(): Promise<Json> {
    const r = await this.api.request<Json>("GET", "/me/player/devices");
    return { devices: (r?.devices ?? []).map(deviceSummary) };
  }

  async nowPlaying(): Promise<Json> {
    const r = await this.api.request<Json>("GET", "/me/player", { query: { additional_types: "track,episode" } });
    if (!r) return { active: false, message: "Nothing is playing on any Spotify Connect device" };
    return {
      active: true,
      is_playing: r.is_playing,
      item: itemSummary(r.item),
      progress_ms: r.progress_ms,
      context_uri: r.context?.uri ?? null,
      context_type: r.context?.type ?? null,
      device: deviceSummary(r.device),
      shuffle_state: r.shuffle_state,
      repeat_state: r.repeat_state,
    };
  }

  async queueGet(): Promise<Json> {
    const r = await this.api.request<Json>("GET", "/me/player/queue");
    return {
      currently_playing: itemSummary(r?.currently_playing),
      queue: (r?.queue ?? []).map(itemSummary),
    };
  }

  async recentlyPlayed(a: { limit?: number; before?: number; after?: number }): Promise<Json> {
    if (a.before !== undefined && a.after !== undefined) throw new SpotError("bad_request", "Give before or after, not both");
    const r = await this.api.request<Json>("GET", "/me/player/recently-played", {
      query: { limit: a.limit ?? 20, before: a.before, after: a.after },
    });
    return {
      items: (r?.items ?? []).map((h: Json) => ({ played_at: h.played_at, context_uri: h.context?.uri ?? null, item: itemSummary(h.track ?? h.item) })),
      cursors: r?.cursors ?? null,
    };
  }

  async playlistList(a: { limit?: number; offset?: number }): Promise<Json> {
    const me = await this.me();
    const r = await this.api.request<Json>("GET", "/me/playlists", { query: { limit: a.limit ?? PAGE, offset: a.offset ?? 0 } });
    return {
      total: r?.total,
      offset: r?.offset,
      write_prefix: this.cfg.writePrefix,
      playlists: (r?.items ?? []).filter(Boolean).map((p: Json) => ({
        id: p.id,
        uri: p.uri,
        name: p.name,
        owner: p.owner?.id,
        public: p.public,
        snapshot_id: p.snapshot_id,
        total: p.items?.total ?? p.tracks?.total,
        writable: this.isWritable(p, me.id),
      })),
    };
  }

  private async meta(id: string): Promise<Json> {
    const p = await this.api.request<Json>("GET", `/playlists/${id}`, { query: { fields: "id,uri,name,owner(id,display_name),public,snapshot_id" } });
    if (!p || typeof p.snapshot_id !== "string") throw new SpotError("spotify_error", "playlist response had no snapshot_id");
    return p;
  }

  private async allItems(id: string): Promise<Json[]> {
    const out: Json[] = [];
    for (let offset = 0; offset < MAX_ITEMS_SCAN; offset += PAGE) {
      const r = await this.api.request<Json>("GET", `/playlists/${id}/items`, { query: { limit: PAGE, offset, additional_types: "track,episode" } });
      const items: Json[] = r?.items ?? [];
      out.push(...items);
      if (!r?.next || items.length === 0) break;
    }
    return out;
  }

  async playlistItems(a: { playlist: string; limit?: number; offset?: number }): Promise<Json> {
    const id = playlistId(a.playlist);
    const [me, p] = await Promise.all([this.me(), this.meta(id)]);
    const offset = a.offset ?? 0;
    const r = await this.api.request<Json>("GET", `/playlists/${id}/items`, {
      query: { limit: a.limit ?? PAGE, offset, additional_types: "track,episode" },
    });
    return {
      id: p.id,
      uri: p.uri,
      name: p.name,
      owner: p.owner?.id,
      snapshot_id: p.snapshot_id,
      writable: this.isWritable(p, me.id),
      total: r?.total,
      offset,
      items: (r?.items ?? []).map((e: Json, i: number) => ({ position: offset + i, added_at: e.added_at, ...itemSummary(e.item ?? e.track) })),
    };
  }

  // ---- playback ------------------------------------------------------------

  async play(a: { context_uri?: string; offset_position?: number; offset_uri?: string; uris?: string[]; position_ms?: number; device_id?: string }): Promise<Json> {
    const body: Json = {};
    if (a.context_uri && a.uris?.length) throw new SpotError("bad_request", "Give context_uri or uris, not both");
    if (a.context_uri) {
      if (!CONTEXT_URI.test(a.context_uri)) throw new SpotError("bad_uri", `Not a playlist/album/artist/show URI: ${JSON.stringify(a.context_uri)}`);
      body.context_uri = a.context_uri;
      if (a.offset_position !== undefined && a.offset_uri !== undefined) throw new SpotError("bad_request", "Give offset_position or offset_uri, not both");
      if (a.offset_position !== undefined) body.offset = { position: a.offset_position };
      if (a.offset_uri !== undefined) {
        checkUris([a.offset_uri]);
        body.offset = { uri: a.offset_uri };
      }
    } else if (a.uris?.length) {
      checkUris(a.uris);
      body.uris = a.uris;
      if (a.offset_position !== undefined) body.offset = { position: a.offset_position };
    } else {
      throw new SpotError("bad_request", "Give context_uri or uris (to just resume, use playback_control action=resume)");
    }
    if (a.position_ms !== undefined) body.position_ms = a.position_ms;
    await this.api.request("PUT", "/me/player/play", { query: { device_id: a.device_id }, body });
    return { ok: true, started: body };
  }

  async control(a: { action: ControlAction; position_ms?: number; volume_percent?: number; shuffle?: boolean; repeat?: "track" | "context" | "off"; device_id?: string }): Promise<Json> {
    const q = { device_id: a.device_id };
    const need = <T>(v: T | undefined, name: string): T => {
      if (v === undefined) throw new SpotError("bad_request", `action ${a.action} needs ${name}`);
      return v;
    };
    switch (a.action) {
      case "pause":
        await this.api.request("PUT", "/me/player/pause", { query: q });
        break;
      case "resume":
        await this.api.request("PUT", "/me/player/play", { query: q });
        break;
      case "next":
        await this.api.request("POST", "/me/player/next", { query: q });
        break;
      case "previous":
        await this.api.request("POST", "/me/player/previous", { query: q });
        break;
      case "seek":
        await this.api.request("PUT", "/me/player/seek", { query: { ...q, position_ms: need(a.position_ms, "position_ms") } });
        break;
      case "volume":
        await this.api.request("PUT", "/me/player/volume", { query: { ...q, volume_percent: need(a.volume_percent, "volume_percent") } });
        break;
      case "shuffle":
        await this.api.request("PUT", "/me/player/shuffle", { query: { ...q, state: need(a.shuffle, "shuffle") } });
        break;
      case "repeat":
        await this.api.request("PUT", "/me/player/repeat", { query: { ...q, state: need(a.repeat, "repeat") } });
        break;
    }
    return { ok: true, action: a.action };
  }

  async transfer(a: { device_id: string; play?: boolean }): Promise<Json> {
    await this.api.request("PUT", "/me/player", { body: { device_ids: [a.device_id], ...(a.play !== undefined ? { play: a.play } : {}) } });
    return { ok: true, device_id: a.device_id };
  }

  async queueAdd(a: { uri: string; device_id?: string }): Promise<Json> {
    checkUris([a.uri]);
    await this.api.request("POST", "/me/player/queue", { query: { uri: a.uri, device_id: a.device_id } });
    return { ok: true, queued: a.uri };
  }

  // ---- playlist writes (guarded) ------------------------------------------

  private async writableMeta(ref: string): Promise<Json> {
    const id = playlistId(ref);
    const [me, p] = await Promise.all([this.me(), this.meta(id)]);
    if (p.owner?.id !== me.id) {
      throw new SpotError("not_writable", `Playlist ${JSON.stringify(p.name)} is owned by ${p.owner?.id}, not this account; it is read-only to this server`);
    }
    if (!String(p.name).startsWith(this.cfg.writePrefix)) {
      throw new SpotError("not_writable", `Only playlists named with the ${JSON.stringify(this.cfg.writePrefix)} prefix are writable; ${JSON.stringify(p.name)} is not`);
    }
    return p;
  }

  private checkSnapshot(p: Json, expected: string): void {
    if (p.snapshot_id !== expected) {
      throw new SpotError("playlist_changed", "The playlist changed since that snapshot_id was read. Call playlist_items again and redo the edit.", {
        current_snapshot_id: p.snapshot_id,
      });
    }
  }

  async playlistCreate(a: { name: string; description?: string; public?: boolean }): Promise<Json> {
    const raw = a.name.trim();
    if (!raw) throw new SpotError("bad_request", "name is empty");
    const name = raw.startsWith(this.cfg.writePrefix) ? raw : this.cfg.writePrefix + raw;
    const me = await this.me();
    // Return an existing owned playlist of that exact name rather than make a duplicate.
    for (let offset = 0; offset < 1000; offset += PAGE) {
      const r = await this.api.request<Json>("GET", "/me/playlists", { query: { limit: PAGE, offset } });
      const hit = (r?.items ?? []).find((p: Json) => p?.name === name && p?.owner?.id === me.id);
      if (hit) return { created: false, id: hit.id, uri: hit.uri, name: hit.name, snapshot_id: hit.snapshot_id };
      if (!r?.next) break;
    }
    const body: Json = { name, public: a.public ?? false };
    if (a.description) body.description = a.description;
    const p = await this.api.request<Json>("POST", "/me/playlists", { body });
    return { created: true, id: p?.id, uri: p?.uri, name: p?.name, snapshot_id: p?.snapshot_id };
  }

  async playlistAdd(a: { playlist: string; uris: string[]; snapshot_id: string; position?: number }): Promise<Json> {
    checkUris(a.uris);
    const p = await this.writableMeta(a.playlist);
    this.checkSnapshot(p, a.snapshot_id);
    // The add endpoint takes no snapshot_id; the check above is the guard.
    const r = await this.api.request<Json>("POST", `/playlists/${p.id}/items`, {
      body: { uris: a.uris, ...(a.position !== undefined ? { position: a.position } : {}) },
    });
    return { ok: true, added: a.uris.length, position: a.position ?? "end", snapshot_id: r?.snapshot_id };
  }

  async playlistReorder(a: { playlist: string; range_start: number; insert_before: number; range_length?: number; snapshot_id: string }): Promise<Json> {
    const p = await this.writableMeta(a.playlist);
    this.checkSnapshot(p, a.snapshot_id);
    const r = await this.api.request<Json>("PUT", `/playlists/${p.id}/items`, {
      body: { range_start: a.range_start, insert_before: a.insert_before, range_length: a.range_length ?? 1, snapshot_id: a.snapshot_id },
    });
    return { ok: true, snapshot_id: r?.snapshot_id };
  }

  /**
   * Removes every occurrence of each URI (the endpoint is URI-based). When the
   * playlist is the current playback context, refuses the playing item and any
   * URI that also sits at or before it, so only upcoming songs can go.
   */
  async playlistRemoveUpcoming(a: { playlist: string; uris: string[]; snapshot_id: string }): Promise<Json> {
    checkUris(a.uris);
    const p = await this.writableMeta(a.playlist);
    this.checkSnapshot(p, a.snapshot_id);

    let warning: string | undefined;
    const state = await this.api.request<Json>("GET", "/me/player", { query: { additional_types: "track,episode" } }).catch((err) => {
      if (err instanceof SpotError && err.code === "no_active_device") return undefined;
      throw err; // can't check the guard, so don't write
    });
    if (state?.item?.uri && contextPlaylistId(state.context) === p.id) {
      const playing: string = state.item.uri;
      if (a.uris.includes(playing)) {
        throw new SpotError("protected", `${playing} is playing now from this playlist; it can't be removed`, { playing_uri: playing });
      }
      const items = await this.allItems(p.id);
      const uriAt = items.map((e) => (e.item ?? e.track)?.uri as string | undefined);
      const lastPlaying = uriAt.lastIndexOf(playing);
      if (lastPlaying === -1) {
        warning = "The playing item is not in this playlist (probably from the queue); only it was protected.";
      } else {
        const earlier = a.uris.filter((u) => uriAt.slice(0, lastPlaying + 1).includes(u));
        if (earlier.length) {
          throw new SpotError(
            "protected",
            "Removal is by URI and removes every occurrence; these also appear at or before the playing item, so removing them would touch songs that already played",
            { uris: earlier, playing_uri: playing, playing_position: lastPlaying },
          );
        }
      }
    }
    const r = await this.api.request<Json>("DELETE", `/playlists/${p.id}/items`, {
      body: { items: a.uris.map((uri) => ({ uri })), snapshot_id: a.snapshot_id },
    });
    return { ok: true, removed_uris: a.uris, snapshot_id: r?.snapshot_id, ...(warning ? { warning } : {}) };
  }
}

export { SEARCH_TYPES };
