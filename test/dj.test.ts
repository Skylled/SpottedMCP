import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { playlistId } from "../src/dj.ts";
import { SpotError } from "../src/errors.ts";
import { ME, track } from "./fake-spotify.ts";
import { rig } from "./helpers.ts";

const code = (c: string) => (e: SpotError) => e instanceof SpotError && e.code === c;

describe("playlist references", () => {
  it("accepts IDs, URIs and open.spotify.com links; refuses anything else", () => {
    assert.equal(playlistId("37i9dQZF1DXcBWIGoYBM5M"), "37i9dQZF1DXcBWIGoYBM5M");
    assert.equal(playlistId("spotify:playlist:abc123"), "abc123");
    assert.equal(playlistId("https://open.spotify.com/playlist/abc123?si=x"), "abc123");
    assert.throws(() => playlistId("../me"), code("bad_playlist"));
  });
});

describe("write guard", () => {
  it("refuses a DJ-named playlist Kyle doesn't own, and an owned one without the prefix, without writing", async () => {
    const r = await rig();
    try {
      const theirs = r.fake.addPlaylist("DJ Party", "someone_else", []);
      const mine = r.fake.addPlaylist("Road Trip", ME, []);
      await assert.rejects(r.dj.playlistAdd({ playlist: theirs.id, uris: [track(1)], snapshot_id: r.fake.snap(theirs) }), code("not_writable"));
      await assert.rejects(r.dj.playlistAdd({ playlist: mine.id, uris: [track(1)], snapshot_id: r.fake.snap(mine) }), code("not_writable"));
      await assert.rejects(r.dj.playlistReorder({ playlist: mine.id, range_start: 0, insert_before: 1, snapshot_id: r.fake.snap(mine) }), code("not_writable"));
      await assert.rejects(r.dj.playlistRemoveUpcoming({ playlist: mine.id, uris: [track(1)], snapshot_id: r.fake.snap(mine) }), code("not_writable"));
      assert.equal(r.fake.apiCalls().filter((c) => c.method !== "GET").length, 0);
    } finally {
      await r.close();
    }
  });

  it("the prefix is case-sensitive and needs the space", async () => {
    const r = await rig();
    try {
      for (const name of ["dj Night", "DJNight", " DJ Night"]) {
        const p = r.fake.addPlaylist(name, ME, []);
        await assert.rejects(r.dj.playlistAdd({ playlist: p.id, uris: [track(1)], snapshot_id: r.fake.snap(p) }), code("not_writable"), name);
      }
    } finally {
      await r.close();
    }
  });

  it("playlist_list marks only owned DJ playlists writable", async () => {
    const r = await rig();
    try {
      r.fake.addPlaylist("DJ Mine", ME, []);
      r.fake.addPlaylist("DJ Theirs", "x", []);
      r.fake.addPlaylist("Mine", ME, []);
      const out = await r.dj.playlistList({});
      assert.deepEqual(out.playlists.map((p: { name: string; writable: boolean }) => [p.name, p.writable]), [
        ["DJ Mine", true], ["DJ Theirs", false], ["Mine", false],
      ]);
    } finally {
      await r.close();
    }
  });
});

describe("playlist_create", () => {
  it("forces the prefix, defaults to private, uses POST /me/playlists", async () => {
    const r = await rig();
    try {
      const a = await r.dj.playlistCreate({ name: "Friday Night" });
      assert.equal(a.name, "DJ Friday Night");
      assert.equal(a.created, true);
      const post = r.fake.apiCalls().find((c) => c.method === "POST")!;
      assert.equal(post.path, "/me/playlists");
      assert.deepEqual(post.body, { name: "DJ Friday Night", public: false });
      const b = await r.dj.playlistCreate({ name: "DJ Sunday" });
      assert.equal(b.name, "DJ Sunday");
    } finally {
      await r.close();
    }
  });

  it("returns an existing owned playlist of the same name instead of duplicating", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Friday Night", ME, []);
      const out = await r.dj.playlistCreate({ name: "Friday Night" });
      assert.deepEqual([out.created, out.id], [false, p.id]);
      assert.equal(r.fake.apiCalls().filter((c) => c.method === "POST").length, 0);
    } finally {
      await r.close();
    }
  });
});

describe("snapshot_id on every edit", () => {
  it("add, reorder and remove refuse a stale snapshot, and nothing is written", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Set", ME, [track(1), track(2)]);
      const stale = r.fake.snap(p);
      p.snapshot++;
      await assert.rejects(r.dj.playlistAdd({ playlist: p.id, uris: [track(3)], snapshot_id: stale }), (e: SpotError) => e.code === "playlist_changed" && e.detail?.current_snapshot_id === r.fake.snap(p));
      await assert.rejects(r.dj.playlistReorder({ playlist: p.id, range_start: 0, insert_before: 2, snapshot_id: stale }), code("playlist_changed"));
      await assert.rejects(r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(2)], snapshot_id: stale }), code("playlist_changed"));
      assert.equal(r.fake.apiCalls().filter((c) => c.method !== "GET").length, 0);
      assert.deepEqual(p.uris, [track(1), track(2)]);
    } finally {
      await r.close();
    }
  });

  it("chains: each edit returns the snapshot the next one needs; reorder and remove send it to Spotify", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Set", ME, [track(1), track(2)]);
      const items = await r.dj.playlistItems({ playlist: `spotify:playlist:${p.id}` });
      assert.equal(items.writable, true);
      const a = await r.dj.playlistAdd({ playlist: p.id, uris: [track(3), track(4)], snapshot_id: items.snapshot_id });
      const b = await r.dj.playlistReorder({ playlist: p.id, range_start: 3, insert_before: 0, snapshot_id: a.snapshot_id });
      assert.deepEqual(p.uris, [track(4), track(1), track(2), track(3)]);
      const c = await r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(2)], snapshot_id: b.snapshot_id });
      assert.deepEqual(p.uris, [track(4), track(1), track(3)]);
      assert.equal(c.snapshot_id, r.fake.snap(p));
      const put = r.fake.apiCalls().find((x) => x.method === "PUT")!;
      assert.deepEqual(put.body, { range_start: 3, insert_before: 0, range_length: 1, snapshot_id: a.snapshot_id });
      const del = r.fake.apiCalls().find((x) => x.method === "DELETE")!;
      assert.deepEqual(del.body, { items: [{ uri: track(2) }], snapshot_id: b.snapshot_id });
    } finally {
      await r.close();
    }
  });
});

describe("playing-item guard", () => {
  it("refuses removing the playing track when this playlist is the context", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Live", ME, [track(1), track(2), track(3)]);
      r.fake.player = { context: `spotify:playlist:${p.id}`, uri: track(2) };
      await assert.rejects(r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(3), track(2)], snapshot_id: r.fake.snap(p) }), code("protected"));
      assert.equal(r.fake.apiCalls().filter((c) => c.method === "DELETE").length, 0);
      assert.equal(p.uris.length, 3);
    } finally {
      await r.close();
    }
  });

  it("refuses a URI that also appears at or before the playing item (removal hits every occurrence)", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Live", ME, [track(1), track(2), track(3), track(1)]);
      r.fake.player = { context: `spotify:playlist:${p.id}`, uri: track(2) };
      await assert.rejects(r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(1)], snapshot_id: r.fake.snap(p) }), code("protected"));
      const ok = await r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(3)], snapshot_id: r.fake.snap(p) });
      assert.equal(ok.ok, true);
      assert.deepEqual(p.uris, [track(1), track(2), track(1)]);
    } finally {
      await r.close();
    }
  });

  it("allows removing that track when something else is the context, or nothing plays", async () => {
    const r = await rig();
    try {
      const p = r.fake.addPlaylist("DJ Later", ME, [track(1), track(2)]);
      r.fake.player = { context: "spotify:playlist:other", uri: track(2) };
      await r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(2)], snapshot_id: r.fake.snap(p) });
      r.fake.player = undefined;
      await r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(1)], snapshot_id: r.fake.snap(p) });
      assert.deepEqual(p.uris, []);
    } finally {
      await r.close();
    }
  });

  it("does not write when playback state can't be read", async () => {
    const r = await rig({ SPOTTED_MAX_RETRY_AFTER_S: "5" });
    try {
      const p = r.fake.addPlaylist("DJ Live", ME, [track(1), track(2)]);
      r.fake.forced.push({ path: "/me/player", status: 429, headers: { "retry-after": "60" } });
      await assert.rejects(r.dj.playlistRemoveUpcoming({ playlist: p.id, uris: [track(2)], snapshot_id: r.fake.snap(p) }), code("rate_limited"));
      assert.equal(p.uris.length, 2);
    } finally {
      await r.close();
    }
  });
});

describe("playback and reads", () => {
  it("play sends a context with an offset, or track URIs, to the chosen device", async () => {
    const r = await rig();
    try {
      await r.dj.play({ context_uri: "spotify:playlist:abc", offset_position: 3, device_id: "dev1" });
      await r.dj.play({ uris: [track(1), track(2)] });
      const [a, b] = r.fake.apiCalls().filter((c) => c.path === "/me/player/play");
      assert.deepEqual([a!.query.device_id, a!.body], ["dev1", { context_uri: "spotify:playlist:abc", offset: { position: 3 } }]);
      assert.deepEqual(b!.body, { uris: [track(1), track(2)] });
      await assert.rejects(r.dj.play({ context_uri: "spotify:playlist:abc", uris: [track(1)] }), code("bad_request"));
      await assert.rejects(r.dj.play({ context_uri: "spotify:track:abc" }), code("bad_uri"));
      await assert.rejects(r.dj.play({}), code("bad_request"));
    } finally {
      await r.close();
    }
  });

  it("playback_control maps actions to endpoints and checks required args", async () => {
    const r = await rig();
    try {
      r.fake.player = { uri: track(1) };
      await r.dj.control({ action: "seek", position_ms: 30_000 });
      await r.dj.control({ action: "volume", volume_percent: 55 });
      await r.dj.control({ action: "shuffle", shuffle: true });
      await r.dj.control({ action: "repeat", repeat: "context" });
      await r.dj.control({ action: "next" });
      await r.dj.control({ action: "resume" });
      const calls = r.fake.apiCalls().filter((c) => c.path.startsWith("/me/player/")).map((c) => `${c.method} ${c.path} ${JSON.stringify(c.query)}`);
      assert.deepEqual(calls, [
        'PUT /me/player/seek {"position_ms":"30000"}',
        'PUT /me/player/volume {"volume_percent":"55"}',
        'PUT /me/player/shuffle {"state":"true"}',
        'PUT /me/player/repeat {"state":"context"}',
        "POST /me/player/next {}",
        "PUT /me/player/play {}",
      ]);
      await assert.rejects(r.dj.control({ action: "seek" }), code("bad_request"));
    } finally {
      await r.close();
    }
  });

  it("transfer, queue_add, queue_get, recently_played", async () => {
    const r = await rig();
    try {
      r.fake.player = { uri: track(1) };
      await r.dj.transfer({ device_id: "dev2", play: true });
      assert.deepEqual(r.fake.apiCalls().at(-1)!.body, { device_ids: ["dev2"], play: true });
      await r.dj.queueAdd({ uri: track(5) });
      assert.equal(r.fake.apiCalls().at(-1)!.query.uri, track(5));
      await assert.rejects(r.dj.queueAdd({ uri: "spotify:playlist:x" }), code("bad_uri"));
      const q = await r.dj.queueGet();
      assert.equal(q.currently_playing.uri, track(1));
      assert.equal(q.queue[0].uri, track(9));
      const h = await r.dj.recentlyPlayed({});
      assert.equal(h.items[0].item.uri, track(7));
    } finally {
      await r.close();
    }
  });

  it("now_playing reports track, progress, context and device; nothing playing is not an error", async () => {
    const r = await rig();
    try {
      assert.equal((await r.dj.nowPlaying()).active, false);
      r.fake.player = { context: "spotify:playlist:abc", uri: track(4) };
      const np = await r.dj.nowPlaying();
      assert.deepEqual([np.item.uri, np.progress_ms, np.context_uri, np.device.id], [track(4), 12_000, "spotify:playlist:abc", "dev1"]);
    } finally {
      await r.close();
    }
  });

  it("search never asks for more than 10 and drops null items", async () => {
    const r = await rig();
    try {
      const out = await r.dj.search({ query: "x", types: ["track", "playlist"], limit: 50 });
      assert.equal(r.fake.apiCalls().at(-1)!.query.limit, "10");
      assert.equal(out.tracks.items.length, 3);
      assert.equal(out.playlists.items.length, 1);
    } finally {
      await r.close();
    }
  });
});
