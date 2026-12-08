// OAuth 2 authorization code + PKCE (client ID only, no secret), the token
// file, and access-token refresh. Tokens never reach a log line or an error
// message: errors carry Spotify's `error` code only, never a response body.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { SCOPES, type Config } from "./config.ts";
import { SpotError } from "./errors.ts";

export interface StoredToken {
  refresh_token: string;
  scope: string;
  obtained_at: string;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(64).toString("base64url"); // 86 chars, within 43–128
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeUrl(cfg: Config, challenge: string, state: string): string {
  const u = new URL("/authorize", cfg.accountsBase);
  u.search = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: cfg.redirectUri,
    code_challenge_method: "S256",
    code_challenge: challenge,
    scope: SCOPES.join(" "),
    state,
  }).toString();
  return u.toString();
}

export class TokenStore {
  readonly path: string;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    this.path = join(dir, "token.json");
  }

  async load(): Promise<StoredToken | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    const st = await stat(this.path);
    if ((st.mode & 0o077) !== 0) await chmod(this.path, 0o600); // tighten a loosened file
    const parsed = JSON.parse(raw) as Partial<StoredToken>;
    if (typeof parsed.refresh_token !== "string" || parsed.refresh_token === "") return undefined;
    return { refresh_token: parsed.refresh_token, scope: parsed.scope ?? "", obtained_at: parsed.obtained_at ?? "" };
  }

  /** Atomic write: a temp file created 0600, then renamed over token.json. */
  async save(tok: StoredToken): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    const fh = await open(tmp, "w", 0o600);
    try {
      await fh.writeFile(JSON.stringify(tok, null, 2) + "\n");
      await fh.chmod(0o600);
    } finally {
      await fh.close();
    }
    await rename(tmp, this.path);
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}

async function postToken(cfg: Config, form: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(new URL("/api/token", cfg.accountsBase), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(cfg.requestTimeoutMs),
  });
  let body: TokenResponse = {};
  try {
    body = (await res.json()) as TokenResponse;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !body.access_token) {
    const code = typeof body.error === "string" ? body.error : `http_${res.status}`;
    if (code === "invalid_grant") {
      throw new SpotError("reauth_required", "Spotify refused the refresh token (expired after 6 months, or revoked). Run `npm run auth` on the host.");
    }
    throw new SpotError("token_error", `Spotify token endpoint failed: ${code}`);
  }
  return body;
}

export async function exchangeCode(cfg: Config, code: string, verifier: string): Promise<TokenResponse> {
  return postToken(cfg, {
    grant_type: "authorization_code",
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    code_verifier: verifier,
  });
}

/** Holds the access token in memory only and refreshes it from the stored refresh token. */
export class TokenManager {
  private access: { token: string; expiresAt: number } | undefined;
  private inflight: Promise<string> | undefined;

  private readonly cfg: Config;
  private readonly store: TokenStore;
  private readonly now: () => number;
  constructor(cfg: Config, store: TokenStore, now: () => number = Date.now) {
    this.cfg = cfg;
    this.store = store;
    this.now = now;
  }

  invalidate(): void {
    this.access = undefined;
  }

  async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - 60_000 > this.now()) return this.access.token;
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    if (!this.cfg.clientId) throw new SpotError("not_configured", "SPOTTED_CLIENT_ID is not set");
    const stored = await this.store.load();
    if (!stored) throw new SpotError("reauth_required", `No refresh token in ${this.store.path}. Run \`npm run auth\` on the host.`);
    const body = await postToken(this.cfg, {
      grant_type: "refresh_token",
      refresh_token: stored.refresh_token,
      client_id: this.cfg.clientId,
    });
    // Spotify may rotate the refresh token; if it doesn't, keep the old one.
    if (body.refresh_token && body.refresh_token !== stored.refresh_token) {
      await this.store.save({ refresh_token: body.refresh_token, scope: body.scope ?? stored.scope, obtained_at: stored.obtained_at });
    }
    this.access = { token: body.access_token!, expiresAt: this.now() + (body.expires_in ?? 3600) * 1000 };
    return this.access.token;
  }
}

/**
 * One-time interactive login, run by Kyle on the host: prints the authorize
 * URL, waits on the loopback redirect URI for Spotify's callback, checks
 * `state`, exchanges the code with the PKCE verifier and writes token.json.
 */
export async function runAuthFlow(cfg: Config, log: (line: string) => void = console.log, timeoutMs = 5 * 60_000): Promise<StoredToken> {
  if (!cfg.clientId) throw new SpotError("not_configured", "Set SPOTTED_CLIENT_ID to the Spotify app's client ID first (in the environment, or in .env for a manual run)");
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString("base64url");
  const redirect = new URL(cfg.redirectUri);
  const store = new TokenStore(cfg.tokenDir);

  return new Promise<StoredToken>((resolvePromise, reject) => {
    let done = false;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", cfg.redirectUri);
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      const finish = (status: number, text: string, outcome: StoredToken | Error) => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text + "\n");
        if (done) return;
        done = true;
        clearTimeout(timer);
        server.close();
        if (outcome instanceof Error) reject(outcome);
        else resolvePromise(outcome);
      };
      if (url.searchParams.get("state") !== state) {
        // A stray or forged request: refuse it but keep waiting for the real one.
        res.writeHead(400, { "content-type": "text/plain" }).end("state mismatch\n");
        return;
      }
      const error = url.searchParams.get("error");
      if (error) return finish(400, `Spotify said: ${error}`, new SpotError("auth_denied", `Spotify returned error=${error}`));
      const code = url.searchParams.get("code");
      if (!code) return finish(400, "missing code", new SpotError("auth_failed", "callback had no code"));
      try {
        const tok = await exchangeCode(cfg, code, verifier);
        if (!tok.refresh_token) throw new SpotError("auth_failed", "token response had no refresh_token");
        const stored: StoredToken = { refresh_token: tok.refresh_token, scope: tok.scope ?? "", obtained_at: new Date().toISOString() };
        await store.save(stored);
        finish(200, "SpottedMCP is authorised. You can close this tab.", stored);
      } catch (err) {
        finish(500, "token exchange failed; see the terminal", err instanceof Error ? err : new Error(String(err)));
      }
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      server.close();
      reject(new SpotError("auth_timeout", "No callback from Spotify within the time limit"));
    }, timeoutMs);
    server.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    server.listen(Number(redirect.port || 80), "127.0.0.1", () => {
      log(`Listening for Spotify's callback on ${cfg.redirectUri}`);
      log("Open this URL in a browser on this Mac and approve access:");
      log(authorizeUrl(cfg, challenge, state));
    });
  });
}
