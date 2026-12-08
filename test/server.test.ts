import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildHttpServer } from "../src/server.ts";
import { ME, track } from "./fake-spotify.ts";
import { rig, type Rig } from "./helpers.ts";

const text = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content)[0]!.text);

describe("HTTP + MCP", () => {
  let r: Rig;
  let base = "";
  let port = 0;
  let http: ReturnType<typeof buildHttpServer>;

  before(async () => {
    r = await rig({ SPOTTED_PORT: "1" });
    http = buildHttpServer(r.cfg, r.dj);
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
    port = (http.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    r.cfg.allowedHosts.push(`127.0.0.1:${port}`);
  });
  after(async () => {
    await new Promise<void>((ok) => http.close(() => ok()));
    await r.close();
  });

  it("GET /health is 200 without calling Spotify", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.equal(r.fake.calls.length, 0);
  });

  it("unknown paths 404; foreign Host headers are refused", async () => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: "evil.example", "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 403);
  });

  it("serves the fifteen tools with JSON results and structured errors", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "devices", "now_playing", "play", "playback_control", "playlist_add", "playlist_create", "playlist_items",
      "playlist_list", "playlist_remove_upcoming", "playlist_reorder", "queue_add", "queue_get", "recently_played", "search", "transfer",
    ].sort());
    for (const t of tools) assert.ok(!/delete|unfollow/i.test(t.name));

    const p = r.fake.addPlaylist("DJ Tonight", ME, [track(1)]);
    const items = text(await client.callTool({ name: "playlist_items", arguments: { playlist: p.id } }));
    const add = await client.callTool({ name: "playlist_add", arguments: { playlist: p.id, uris: [track(2)], snapshot_id: items.snapshot_id } });
    assert.equal(add.isError, undefined);
    assert.deepEqual(p.uris, [track(1), track(2)]);

    const stale = await client.callTool({ name: "playlist_add", arguments: { playlist: p.id, uris: [track(3)], snapshot_id: items.snapshot_id } });
    assert.equal(stale.isError, true);
    assert.equal(text(stale).error, "playlist_changed");

    const bad = await client.callTool({ name: "search", arguments: { query: "x", limit: 11 } });
    assert.equal(bad.isError, true);
    await client.close();
  });
});
