import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SpotError } from "../src/errors.ts";
import { routeAllowed } from "../src/spotify.ts";
import { rig } from "./helpers.ts";

describe("endpoint allowlist", () => {
  it("has no route that deletes or unfollows anything, or touches the library", () => {
    for (const [m, p] of [
      ["DELETE", "/playlists/abc/followers"],
      ["PUT", "/playlists/abc/followers"],
      ["DELETE", "/me/library"],
      ["PUT", "/me/library"],
      ["DELETE", "/me/tracks"],
      ["DELETE", "/me/following"],
      ["DELETE", "/playlists/abc"],
      ["PUT", "/playlists/abc"],
      ["DELETE", "/me/playlists"],
      ["GET", "/users/kyle/playlists"],
      ["POST", "/users/kyle/playlists"],
      ["GET", "/playlists/abc/tracks"],
      ["GET", "/playlists/../me"],
    ] as const) {
      assert.equal(routeAllowed(m, p), false, `${m} ${p}`);
    }
    assert.equal(routeAllowed("DELETE", "/playlists/abc/items"), true);
    assert.equal(routeAllowed("POST", "/me/playlists"), true);
  });

  it("refuses a playlist replace and snapshot-less removals before any request", async () => {
    const r = await rig();
    try {
      await assert.rejects(r.api.request("PUT", "/playlists/abc/items", { body: { uris: [], snapshot_id: "s" } }), (e: SpotError) => e.code === "endpoint_refused");
      await assert.rejects(r.api.request("PUT", "/playlists/abc/items", { body: { range_start: 0, insert_before: 2 } }), (e: SpotError) => e.code === "endpoint_refused");
      await assert.rejects(r.api.request("DELETE", "/playlists/abc/items", { body: { items: [] } }), (e: SpotError) => e.code === "endpoint_refused");
      await assert.rejects(r.api.request("DELETE", "/playlists/abc/followers"), (e: SpotError) => e.code === "endpoint_refused");
      assert.equal(r.fake.calls.length, 0);
    } finally {
      await r.close();
    }
  });
});

describe("429 and 401 handling", () => {
  it("waits Retry-After seconds then retries", async () => {
    const r = await rig();
    try {
      r.fake.forced.push({ path: "/me/player/devices", status: 429, headers: { "retry-after": "2" } });
      const out = await r.dj.devices();
      assert.equal(out.devices.length, 1);
      assert.deepEqual(r.sleeps, [2000]);
      assert.equal(r.fake.apiCalls().filter((c) => c.path === "/me/player/devices").length, 2);
    } finally {
      await r.close();
    }
  });

  it("gives up with rate_limited when Retry-After is beyond the cap, without sleeping", async () => {
    const r = await rig({ SPOTTED_MAX_RETRY_AFTER_S: "10" });
    try {
      r.fake.forced.push({ path: "/me/player/devices", status: 429, headers: { "retry-after": "120" } });
      await assert.rejects(r.dj.devices(), (e: SpotError) => e.code === "rate_limited" && e.detail?.retry_after_s === 120);
      assert.deepEqual(r.sleeps, []);
    } finally {
      await r.close();
    }
  });

  it("stops after three 429 retries", async () => {
    const r = await rig();
    try {
      for (let i = 0; i < 4; i++) r.fake.forced.push({ path: "/me/player/devices", status: 429, headers: { "retry-after": "1" } });
      await assert.rejects(r.dj.devices(), (e: SpotError) => e.code === "rate_limited");
      assert.deepEqual(r.sleeps, [1000, 1000, 1000]);
    } finally {
      await r.close();
    }
  });

  it("a 401 refreshes the access token once and retries", async () => {
    const r = await rig();
    try {
      await r.dj.devices();
      r.fake.validTokens.clear();
      await r.dj.devices();
      assert.equal(r.fake.calls.filter((c) => c.path === "/api/token").length, 2);
      r.fake.forced.push({ path: "/me/player/devices", status: 401 }, { path: "/me/player/devices", status: 401 });
      await assert.rejects(r.dj.devices(), (e: SpotError) => e.code === "unauthorized" && !e.message.includes("at-"));
    } finally {
      await r.close();
    }
  });

  it("maps a 404 from the player to no_active_device and PREMIUM_REQUIRED to premium_required", async () => {
    const r = await rig();
    try {
      await assert.rejects(r.dj.control({ action: "pause" }), (e: SpotError) => e.code === "no_active_device");
      r.fake.forced.push({ path: "/me/player/play", status: 403, body: { error: { status: 403, message: "Premium required", reason: "PREMIUM_REQUIRED" } } });
      await assert.rejects(r.dj.play({ uris: ["spotify:track:abc"] }), (e: SpotError) => e.code === "premium_required");
    } finally {
      await r.close();
    }
  });
});
