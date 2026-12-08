import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { authorizeUrl, pkcePair, runAuthFlow, TokenManager, TokenStore } from "../src/auth.ts";
import { loadConfig, SCOPES } from "../src/config.ts";
import { SpotError } from "../src/errors.ts";
import { FakeSpotify } from "./fake-spotify.ts";
import { rig } from "./helpers.ts";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("config", () => {
  it("defaults: port 8328, DJ prefix, 127.0.0.1 callback on 8888, loopback bind", () => {
    const c = loadConfig({});
    assert.equal(c.port, 8328);
    assert.equal(c.host, "127.0.0.1");
    assert.equal(c.writePrefix, "DJ ");
    assert.equal(c.redirectUri, "http://127.0.0.1:8888/callback");
    assert.deepEqual(c.allowedHosts, ["127.0.0.1:8328", "localhost:8328"]);
    assert.equal(loadConfig({ SPOTTED_PORT: "9001" }).port, 9001);
  });
  it("refuses to start while a client secret is configured, without echoing it", () => {
    for (const v of ["SPOTTED_CLIENT_SECRET", "SPOTIFY_CLIENT_SECRET"]) {
      assert.throws(() => loadConfig({ SPOTTED_CLIENT_ID: "cid", [v]: "s3cr3t-value" }), (e: Error) => e.message.includes(v) && !e.message.includes("s3cr3t"));
    }
  });
  it("refuses a localhost redirect URI and an empty write prefix", () => {
    assert.throws(() => loadConfig({ SPOTTED_REDIRECT_URI: "http://localhost:8888/callback" }));
    assert.throws(() => loadConfig({ SPOTTED_PREFIX: " " }));
  });
});

describe("PKCE + authorize URL", () => {
  it("challenge is the S256 of the verifier", () => {
    const { verifier, challenge } = pkcePair();
    assert.ok(verifier.length >= 43 && verifier.length <= 128);
    assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  });
  it("asks for exactly the minimum scopes and carries no secret", () => {
    const cfg = loadConfig({ SPOTTED_CLIENT_ID: "cid" });
    const u = new URL(authorizeUrl(cfg, "chal", "st"));
    assert.equal(u.origin + u.pathname, "https://accounts.spotify.com/authorize");
    assert.equal(u.searchParams.get("scope"), SCOPES.join(" "));
    assert.deepEqual([...SCOPES].sort(), [
      "playlist-modify-private", "playlist-modify-public", "playlist-read-private",
      "user-modify-playback-state", "user-read-currently-playing", "user-read-playback-state", "user-read-recently-played",
    ]);
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.equal(u.searchParams.get("redirect_uri"), "http://127.0.0.1:8888/callback");
    assert.equal(u.searchParams.get("client_secret"), null);
  });
});

describe("token store", () => {
  it("writes token.json 0600 in a 0700 dir, and tightens a loosened file on load", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spottedmcp-store-"));
    try {
      const store = new TokenStore(join(dir, "t"));
      await store.save({ refresh_token: "rt-x", scope: "s", obtained_at: "now" });
      assert.equal((await stat(store.path)).mode & 0o777, 0o600);
      assert.equal((await stat(join(dir, "t"))).mode & 0o777, 0o700);
      await chmod(store.path, 0o644);
      assert.equal((await store.load())?.refresh_token, "rt-x");
      assert.equal((await stat(store.path)).mode & 0o777, 0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("a missing file loads as undefined", async () => {
    assert.equal(await new TokenStore("/nonexistent/spottedmcp").load(), undefined);
  });
});

describe("token manager", () => {
  it("refreshes once, caches the access token, and keeps the refresh token when Spotify doesn't rotate it", async () => {
    const r = await rig();
    try {
      const a = await r.tokens.accessToken();
      assert.equal(await r.tokens.accessToken(), a);
      assert.equal(r.fake.calls.filter((c) => c.path === "/api/token").length, 1);
      const form = r.fake.calls[0]!.body;
      assert.equal(form.grant_type, "refresh_token");
      assert.equal(form.client_id, "test-client");
      assert.equal(form.client_secret, undefined);
      assert.equal((await r.store.load())?.refresh_token, "rt-initial");
    } finally {
      await r.close();
    }
  });
  it("saves a rotated refresh token", async () => {
    const r = await rig();
    try {
      r.fake.rotateRefresh = true;
      await r.tokens.accessToken();
      assert.equal((await r.store.load())?.refresh_token, r.fake.refreshToken);
      assert.notEqual(r.fake.refreshToken, "rt-initial");
      assert.equal((await stat(r.store.path)).mode & 0o777, 0o600);
    } finally {
      await r.close();
    }
  });
  it("invalid_grant becomes reauth_required without echoing the token", async () => {
    const r = await rig();
    try {
      r.fake.refreshToken = "rt-new-elsewhere";
      await assert.rejects(r.tokens.accessToken(), (e: SpotError) => e.code === "reauth_required" && !e.message.includes("rt-"));
    } finally {
      await r.close();
    }
  });
  it("no token file: reauth_required; no client id: not_configured", async () => {
    const cfg = loadConfig({ SPOTTED_CLIENT_ID: "c", SPOTTED_TOKEN_DIR: "/nonexistent/spottedmcp" });
    await assert.rejects(new TokenManager(cfg, new TokenStore(cfg.tokenDir)).accessToken(), (e: SpotError) => e.code === "reauth_required");
    const cfg2 = loadConfig({ SPOTTED_TOKEN_DIR: "/nonexistent/spottedmcp" });
    await assert.rejects(new TokenManager(cfg2, new TokenStore(cfg2.tokenDir)).accessToken(), (e: SpotError) => e.code === "not_configured");
  });
});

describe("auth command", () => {
  it("waits for a callback with the right state, exchanges the code with the verifier, and saves 0600", async () => {
    const fake = new FakeSpotify();
    await fake.start();
    const dir = await mkdtemp(join(tmpdir(), "spottedmcp-auth-"));
    try {
      const port = await freePort();
      const cfg = loadConfig({
        SPOTTED_CLIENT_ID: "cid",
        SPOTTED_TOKEN_DIR: dir,
        SPOTTED_ACCOUNTS_BASE: fake.base,
        SPOTTED_REDIRECT_URI: `http://127.0.0.1:${port}/callback`,
      });
      const lines: string[] = [];
      let gotUrl!: (u: string) => void;
      const urlP = new Promise<string>((r) => (gotUrl = r));
      const flow = runAuthFlow(cfg, (l) => {
        lines.push(l);
        if (l.startsWith(fake.base)) gotUrl(l);
      }, 10_000);
      const authUrl = new URL(await urlP);
      const state = authUrl.searchParams.get("state")!;
      const challenge = authUrl.searchParams.get("code_challenge")!;

      const forged = await fetch(`http://127.0.0.1:${port}/callback?code=good-code&state=wrong`);
      assert.equal(forged.status, 400);
      const ok = await fetch(`http://127.0.0.1:${port}/callback?code=good-code&state=${state}`);
      assert.equal(ok.status, 200);
      const saved = await flow;
      assert.equal(saved.refresh_token, "rt-initial");

      const ex = fake.calls.find((c) => c.path === "/api/token")!;
      assert.equal(ex.body.grant_type, "authorization_code");
      assert.equal(createHash("sha256").update(ex.body.code_verifier).digest("base64url"), challenge);
      assert.equal(ex.body.redirect_uri, cfg.redirectUri);
      const file = new TokenStore(dir);
      assert.equal((await stat(file.path)).mode & 0o777, 0o600);
      assert.match(await readFile(file.path, "utf8"), /rt-initial/);
      assert.ok(!lines.some((l) => l.includes("rt-initial") || l.includes("at-")), "no token in output");
    } finally {
      await fake.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
