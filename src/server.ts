import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Config } from "./config.ts";
import { SEARCH_TYPES, type DjService } from "./dj.ts";
import { SpotError } from "./errors.ts";

export const VERSION = "0.1.0";

const playlist = z.string().min(1).describe("Playlist ID, spotify:playlist:… URI or open.spotify.com link");
const uri = z.string().describe("spotify:track:… or spotify:episode:… URI");
const snapshot = z.string().min(1).describe("snapshot_id from playlist_items (or from the previous edit's result). The edit is refused if the playlist changed since.");
const deviceId = z.string().optional().describe("Spotify Connect device ID from `devices`; default is the active device");

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown) {
  const body =
    err instanceof SpotError
      ? { error: err.code, message: err.message, ...(err.detail ?? {}) }
      : { error: "internal_error", message: err instanceof Error ? err.message : String(err) };
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
}

async function guarded(tool: string, fn: () => Promise<unknown>) {
  const started = Date.now();
  try {
    const out = await fn();
    console.log(`tool ${tool} ok ${Date.now() - started}ms`);
    return ok(out);
  } catch (err) {
    const code = err instanceof SpotError ? err.code : "internal_error";
    console.error(`tool ${tool} failed ${Date.now() - started}ms: ${code}: ${err instanceof Error ? err.message : String(err)}`);
    return fail(err);
  }
}

export function buildMcpServer(dj: DjService, cfg: Config): McpServer {
  const server = new McpServer({ name: "spottedmcp", version: VERSION });
  const ro = { readOnlyHint: true, openWorldHint: true };
  const play = { destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const prefix = JSON.stringify(cfg.writePrefix);

  server.registerTool(
    "search",
    {
      description: "Search the Spotify catalog. Spotify caps results at 10 per type per call; page with offset.",
      inputSchema: {
        query: z.string().min(1).describe("Spotify search query; supports field filters like artist:, album:, year:, genre:"),
        types: z.array(z.enum(SEARCH_TYPES)).optional().describe("Default [\"track\"]"),
        limit: z.number().int().min(1).max(10).optional().describe("Per type, max 10 (Spotify's cap). Default 10"),
        offset: z.number().int().min(0).max(1000).optional(),
        market: z.string().length(2).optional().describe("ISO country code"),
      },
      annotations: ro,
    },
    (a) => guarded("search", () => dj.search(a)),
  );

  server.registerTool(
    "devices",
    { description: "List Kyle's Spotify Connect devices (IDs, which is active, volume).", inputSchema: {}, annotations: ro },
    () => guarded("devices", () => dj.devices()),
  );

  server.registerTool(
    "now_playing",
    {
      description: "What is playing now: track or episode, progress, context URI (playlist/album being played), device, shuffle and repeat.",
      inputSchema: {},
      annotations: ro,
    },
    () => guarded("now_playing", () => dj.nowPlaying()),
  );

  server.registerTool(
    "play",
    {
      description:
        "Start playback of a context (playlist/album/artist URI, optionally at an offset) or of a list of track URIs. Needs Premium and an available device.",
      inputSchema: {
        context_uri: z.string().optional().describe("spotify:playlist:…, spotify:album:…, spotify:artist:… or spotify:show:…"),
        offset_position: z.number().int().min(0).optional().describe("0-based position in the context (or in uris) to start at"),
        offset_uri: uri.optional().describe("Start at this track within the context"),
        uris: z.array(uri).min(1).max(100).optional().describe("Play these tracks instead of a context"),
        position_ms: z.number().int().min(0).optional(),
        device_id: deviceId,
      },
      annotations: play,
    },
    (a) => guarded("play", () => dj.play(a)),
  );

  server.registerTool(
    "playback_control",
    {
      description: "pause, resume, next, previous, seek (position_ms), volume (volume_percent), shuffle (shuffle), repeat (repeat).",
      inputSchema: {
        action: z.enum(["pause", "resume", "next", "previous", "seek", "volume", "shuffle", "repeat"]),
        position_ms: z.number().int().min(0).optional(),
        volume_percent: z.number().int().min(0).max(100).optional(),
        shuffle: z.boolean().optional(),
        repeat: z.enum(["track", "context", "off"]).optional(),
        device_id: deviceId,
      },
      annotations: play,
    },
    (a) => guarded("playback_control", () => dj.control(a)),
  );

  server.registerTool(
    "transfer",
    {
      description: "Move playback to another Spotify Connect device.",
      inputSchema: { device_id: z.string().min(1), play: z.boolean().optional().describe("true: start playing there; default keeps the current state") },
      annotations: play,
    },
    (a) => guarded("transfer", () => dj.transfer(a)),
  );

  server.registerTool(
    "queue_get",
    { description: "The currently playing item and the upcoming queue.", inputSchema: {}, annotations: ro },
    () => guarded("queue_get", () => dj.queueGet()),
  );

  server.registerTool(
    "queue_add",
    { description: "Add a track or episode to the end of the playback queue.", inputSchema: { uri, device_id: deviceId }, annotations: play },
    (a) => guarded("queue_add", () => dj.queueAdd(a)),
  );

  server.registerTool(
    "recently_played",
    {
      description: "Recently played tracks, newest first, with when and from which context.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
        before: z.number().int().optional().describe("Unix ms cursor"),
        after: z.number().int().optional().describe("Unix ms cursor"),
      },
      annotations: ro,
    },
    (a) => guarded("recently_played", () => dj.recentlyPlayed(a)),
  );

  server.registerTool(
    "playlist_list",
    {
      description: `Kyle's playlists (owned and followed), with snapshot_id and whether this server may write to each (owned by Kyle and named with the ${prefix} prefix).`,
      inputSchema: { limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().min(0).optional() },
      annotations: ro,
    },
    (a) => guarded("playlist_list", () => dj.playlistList(a)),
  );

  server.registerTool(
    "playlist_create",
    {
      description: `Create a playlist on Kyle's account. The name always gets the ${prefix} prefix (added if missing). Private unless public=true. Returns an existing owned playlist of the same name instead of a duplicate (created=false).`,
      inputSchema: { name: z.string().min(1).max(100), description: z.string().max(300).optional(), public: z.boolean().optional() },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) => guarded("playlist_create", () => dj.playlistCreate(a)),
  );

  server.registerTool(
    "playlist_items",
    {
      description: "A page of a playlist's items with 0-based positions, plus its snapshot_id (needed for every edit) and whether it is writable.",
      inputSchema: { playlist, limit: z.number().int().min(1).max(50).optional().describe("Default 50"), offset: z.number().int().min(0).optional() },
      annotations: ro,
    },
    (a) => guarded("playlist_items", () => dj.playlistItems(a)),
  );

  server.registerTool(
    "playlist_add",
    {
      description: `Add tracks to a writable (${prefix}, Kyle-owned) playlist, at the end or at a 0-based position. Returns the new snapshot_id.`,
      inputSchema: { playlist, uris: z.array(uri).min(1).max(100), snapshot_id: snapshot, position: z.number().int().min(0).optional() },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) => guarded("playlist_add", () => dj.playlistAdd(a)),
  );

  server.registerTool(
    "playlist_remove_upcoming",
    {
      description:
        `Remove tracks from a writable (${prefix}, Kyle-owned) playlist by URI. Spotify removes EVERY occurrence of a URI. ` +
        "If this playlist is what's playing, the playing track and any URI that also appears at or before it are refused. Returns the new snapshot_id.",
      inputSchema: { playlist, uris: z.array(uri).min(1).max(100), snapshot_id: snapshot },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (a) => guarded("playlist_remove_upcoming", () => dj.playlistRemoveUpcoming(a)),
  );

  server.registerTool(
    "playlist_reorder",
    {
      description: `Move range_length items starting at range_start (0-based) to before insert_before, in a writable (${prefix}, Kyle-owned) playlist. Returns the new snapshot_id.`,
      inputSchema: {
        playlist,
        range_start: z.number().int().min(0),
        insert_before: z.number().int().min(0),
        range_length: z.number().int().min(1).optional().describe("Default 1"),
        snapshot_id: snapshot,
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) => guarded("playlist_reorder", () => dj.playlistReorder(a)),
  );

  return server;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function buildHttpServer(cfg: Config, dj: DjService): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      // Process liveness only: never calls Spotify, so a Spotify outage or a
      // missing token can't make the health check flap.
      return sendJson(res, 200, { ok: true, service: "spottedmcp", version: VERSION });
    }
    if (path !== "/mcp") return sendJson(res, 404, { error: "not_found" });

    if (!cfg.allowedHosts.includes(req.headers.host ?? "")) {
      return sendJson(res, 403, { error: "host_not_allowed" });
    }

    // Stateless streamable HTTP: a fresh server + transport per request.
    const server = buildMcpServer(dj, cfg);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error(`mcp request failed: ${err instanceof Error ? err.stack : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    }
  });
}
