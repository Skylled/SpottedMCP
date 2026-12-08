import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenManager, TokenStore } from "../src/auth.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { DjService } from "../src/dj.ts";
import { SpotifyClient } from "../src/spotify.ts";
import { FakeSpotify } from "./fake-spotify.ts";

export interface Rig {
  fake: FakeSpotify;
  cfg: Config;
  store: TokenStore;
  tokens: TokenManager;
  api: SpotifyClient;
  dj: DjService;
  sleeps: number[];
  dir: string;
  close(): Promise<void>;
}

export async function rig(env: Record<string, string> = {}): Promise<Rig> {
  const fake = new FakeSpotify();
  await fake.start();
  const dir = await mkdtemp(join(tmpdir(), "spottedmcp-test-"));
  const cfg = loadConfig({
    SPOTTED_CLIENT_ID: "test-client",
    SPOTTED_TOKEN_DIR: join(dir, "tokens"),
    SPOTTED_API_BASE: `${fake.base}/v1`,
    SPOTTED_ACCOUNTS_BASE: fake.base,
    ...env,
  });
  const store = new TokenStore(cfg.tokenDir);
  await store.save({ refresh_token: fake.refreshToken, scope: "", obtained_at: "2026-12-01T00:00:00Z" });
  const tokens = new TokenManager(cfg, store);
  const sleeps: number[] = [];
  const api = new SpotifyClient(cfg, tokens, async (ms) => {
    sleeps.push(ms);
  });
  const dj = new DjService(api, cfg);
  return {
    fake, cfg, store, tokens, api, dj, sleeps, dir,
    async close() {
      await fake.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
